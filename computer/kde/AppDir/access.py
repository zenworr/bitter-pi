"""The local grant, its deadline and the socket that exists only while access is on."""
import asyncio
import json
import os
import re
import stat
import time

from monitor import Monitor

UNREAD = 64 * 1024 * 1024


class Refused(Exception):
    """The user declined or revoked access through the desktop."""


def constant(name):
    raise ValueError(f'{name} is not JSON')


class Client(asyncio.Protocol):
    def __init__(self, access, portal):
        self.access, self.portal = access, portal
        self.buffer = bytearray()
        self.pending = {}
        self.atspi = self.row = None

    def connection_made(self, transport):
        self.transport = transport
        if self.portal is not self.access.portal:
            transport.abort()
        else:
            self.access.clients.add(self)

    def data_received(self, data):
        start = len(self.buffer)  # Earlier bytes hold no newline.
        self.buffer.extend(data)
        while not self.transport.is_closing() and (end := self.buffer.find(b'\n', start)) >= 0:
            line = bytes(self.buffer[:end])
            del self.buffer[:end + 1]
            start = 0
            if not self.receive(line):
                return

    def receive(self, line):
        try:
            request = json.loads(line, parse_constant=constant)
            if not isinstance(request, dict):
                raise ValueError('Expected a JSON object')
            rid, method, params = request.get('id'), request.get('method'), request.get('params', {})
            if type(rid) is not int or abs(rid) >= 2 ** 53 or not isinstance(method, str):
                raise ValueError('Expected a safe integer id and a method string')
            if not isinstance(params, dict):
                raise ValueError('Expected params to be an object')
        except (ValueError, RecursionError) as error:
            self.reject(str(error))
            return False
        if self.row is None:
            self.row = self.access.monitor.join(self, request.get('client'))
        if method == 'cancel':
            # Act before tasks from earlier lines in this batch can start.
            target = params.get('id')
            cancelled = type(target) is int and any(
                task.cancel() for task, key in self.pending.items() if key == target)
            self.send({'id': rid, 'result': cancelled})
            return True
        task = asyncio.create_task(self.reply(rid, method, params))
        self.pending[task] = rid if method in ('capture', 'atspi.tree') else None
        task.add_done_callback(self.finished)
        self.access.monitor.track(self.row, task, method, params)
        return True

    def finished(self, task):
        self.pending.pop(task)
        self.access.monitor.finish(self.row, task)

    def reject(self, message):
        self.cancel()
        self.send({'error': {'message': message}})
        self.transport.close()

    async def check(self):
        await self.portal.check()
        # A reset closes the transport before connection_lost can cancel ready tasks.
        if self.transport.is_closing():
            raise asyncio.CancelledError

    async def reply(self, rid, method, params):
        try:
            if method != 'input':  # Input checks in its own turn, so a failure can release held keys.
                await self.check()
            result = await self.portal.dispatch(self, method, params)
            self.access.check()
            reply = {'id': rid, 'result': result}
            # D-Bus doubles can be NaN, which JSON cannot carry. Report that as an error.
            self.send(reply)
        except Exception as error:
            data = getattr(error, 'data', None)
            self.send({'id': rid, 'error': {
                **(data if isinstance(data, dict) else {}), 'message': str(error) or type(error).__name__}})

    def send(self, message):
        data = json.dumps(message, separators=(',', ':'), allow_nan=False).encode() + b'\n'
        try:
            self.access.check()  # Events don't pass through a request's check.
        except asyncio.CancelledError:
            return
        if self.transport.is_closing():
            return
        # A client that stops reading must not grow the helper without bound.
        if self.transport.get_write_buffer_size() > UNREAD:
            self.abort()
        else:
            self.transport.write(data)

    def cancel(self):
        """Cancel this client's work and release what it holds. Safe to repeat."""
        for task in self.pending:
            if task is not asyncio.current_task():
                task.cancel()
        self.portal.release(self)
        self.access.monitor.leave(self)

    def abort(self):
        """Also discard replies the client hasn't received."""
        self.cancel()
        self.transport.abort()

    def eof_received(self):
        # asyncio schedules connection_lost later, after already-ready tasks.
        self.abort()

    def connection_lost(self, error):
        # Until now Access could still abort a closing client with unsent replies.
        self.access.clients.discard(self)
        self.cancel()


class Access:
    """Off has no grant. A suspended grant keeps its deadline but has no portal or socket."""

    def __init__(self, path, state, changed, factory):
        self.path, self.state, self.changed, self.factory = path, state, changed, factory
        self.loop = asyncio.get_running_loop()
        self.clients = set()
        self.monitor = Monitor(self.clients)
        self.portal = self.server = self.timer = self.starting = self.grant = self.until = None
        self.reason = ''
        self.resumes = False  # Without a token the desktop would ask again, so wait for the user.
        self.ready = False  # Set once locking and sleep are being watched.
        try:
            grant = json.loads(state.read_text())
            until, token = grant['until'], grant['token']
            # The largest deadline timerfd accepts here is in 2242.
            if not (until is None or type(until) in (int, float) and time.time() < until < 2 ** 33) or \
                    not (token is None or type(token) is str):
                raise TypeError
        except FileNotFoundError:
            return
        except (ValueError, KeyError, TypeError):
            try:
                state.unlink()
            except OSError:
                pass  # An invalid grant stays off even in a read-only directory.
            return
        self.grant = {'until': until, 'token': token}
        self.resumes = token is not None
        self.arm(until)

    def check(self):
        if self.portal is None:
            raise asyncio.CancelledError
        if self.until is not None and time.time() >= self.until:
            self.stop('Expired')
            raise asyncio.CancelledError

    def arm(self, until):
        self.until = until
        if until is not None and self.timer is None:
            # Follows clock changes and counts time asleep.
            self.timer = os.timerfd_create(time.CLOCK_REALTIME)
            os.timerfd_settime(self.timer, flags=os.TFD_TIMER_ABSTIME, initial=until)
            self.loop.add_reader(self.timer, self.stop, 'Expired')

    def enable(self, until, token=None):
        if not self.ready:
            raise RuntimeError('Not watching for locking and sleep')
        self.portal = self.factory(self)
        self.arm(until)
        self.starting = self.loop.create_task(self.open(self.portal, token))
        self.reason = ''
        self.changed()
        return self.starting

    def resume(self):
        """Reconnect a suspended grant with its original deadline."""
        if self.ready and self.grant and self.portal is None:
            return self.enable(**self.grant)

    def save(self):
        partial = self.state.with_suffix('.new')
        partial.write_text(json.dumps(self.grant))
        partial.replace(self.state)

    def clear_forward(self):
        # The app holds the helper lock. Local sharing supersedes a connect forward,
        # even if SSH has already removed its socket. Never remove the target.
        try:
            link = self.path.lstat()
            if not stat.S_ISLNK(link.st_mode):
                return
            # connect uses mktemp -d /tmp/bitter-pi.XXXXXX.
            if not (re.fullmatch(r'/tmp/bitter-pi\.[A-Za-z0-9]{6}/computer/control\.sock', os.readlink(self.path))
                    and os.path.samestat(link, self.path.lstat())):
                raise RuntimeError(f'Check the symbolic link at {self.path} before reconnecting.')
            self.path.unlink()
        except FileNotFoundError:
            pass  # No link, or connect just cleaned it up.

    async def open(self, portal, token):
        try:
            self.check()
            token = await portal.start(token)
            # Restore tokens work once, so save the replacement before anything else can fail.
            self.check()
            self.grant = {'until': self.until, 'token': token}
            self.save()
            await portal.check()
            self.clear_forward()
            self.server = await self.loop.create_unix_server(
                lambda: Client(self, portal), self.path, start_serving=False)
            self.path.chmod(0o600)
            await self.server.start_serving()
            self.check()
            self.starting = None
            self.changed()
        except Exception as error:
            if self.portal is portal:
                self.stop(str(error) or type(error).__name__, keep=not isinstance(error, Refused))

    def forget(self):
        try:
            self.state.unlink(missing_ok=True)
        except PermissionError:
            # The directory may be read-only while the grant itself is still writable.
            fd = os.open(self.state, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                    raise
                os.ftruncate(fd, 0)
            finally:
                os.close(fd)

    def stop(self, reason, keep=False, resume=False):
        keep = keep and self.grant is not None
        self.resumes = resume and keep and self.grant['token'] is not None
        if self.timer is not None and not keep:
            self.loop.remove_reader(self.timer)
            os.close(self.timer)
            self.timer = None
        if self.starting and self.starting is not asyncio.current_task():
            self.starting.cancel()
        self.starting = None
        if self.server:
            self.server.close()
            self.server = None
        portal, self.portal = self.portal, None
        for client in tuple(self.clients):
            client.abort()
        if portal:
            portal.close()
        if not keep:
            self.grant = self.until = None
            try:
                self.forget()
            except OSError as error:
                reason = (f'{reason.rstrip(".")}. The saved access setting couldn’t be removed. Delete {self.state} before '
                          f'you reopen Bitter Computer, or access may turn on again. {error}')
            # Clearing a saved grant doesn't repair a failed lock/sleep watcher.
            if not self.ready and self.reason:
                reason = f'{reason.rstrip(".")}. {self.reason}'
        self.reason = reason
        self.changed()

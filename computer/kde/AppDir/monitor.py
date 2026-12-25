"""Who is connected and roughly what they are doing. Kept in memory only while they stay connected."""
import re
import time

AGENT = re.compile('[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
# Paths, control, line and bidirectional formatting characters, and surrogates GTK can't encode.
UNSAFE = re.compile(r'[/\\\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff]')
DEVICES = {'key': 'Keyboard', 'text': 'Keyboard', 'move': 'Pointer', 'button': 'Pointer', 'scroll': 'Pointer'}


def label(value):
    return '' if not isinstance(value, str) or len(value) > 1024 or UNSAFE.search(value) else value.strip()[:64].rstrip()


def describe(method, params):
    """A fixed label. Nothing the client sent may appear in it."""
    if method == 'capture':
        return 'Capturing screen'
    if method == 'atspi.subscribe':
        return 'Listening'
    if '.' in method:
        return 'Accessibility'
    events = params.get('events')
    device = None
    # Never scan a large batch twice just to refine its label.
    if method == 'input' and isinstance(events, list) and len(events) <= 64:
        for event in events:
            kind = event.get('type') if isinstance(event, dict) else None
            if kind == 'wait':
                continue
            current = DEVICES.get(kind) if isinstance(kind, str) else None
            if not current or device and current != device:
                return 'Desktop input'
            device = current
    return f'{device or "Desktop"} input'


class Row:
    """One agent run, however many connections it uses. Its labels are its own claims, not authorization."""

    def __init__(self, agent, client):
        self.agent = agent
        self.name = label(client.get('name')) or 'Unknown client'
        self.project, self.host = label(client.get('project')), label(client.get('host'))
        session = client.get('session')
        self.session = session if isinstance(session, str) and re.fullmatch('[0-9a-f]{8}', session) else ''
        self.clients, self.running = set(), {}
        self.captures = self.inputs = self.accessibility = 0
        self.finished = ''
        self.last = time.monotonic()

    @property
    def operations(self):
        return self.captures + self.inputs + self.accessibility

    @property
    def listening(self):
        return any(peer.atspi and peer.atspi.listening for peer in self.clients)

    @property
    def holding(self):
        return any(peer in peer.portal.input.holding for peer in self.clients)

    @property
    def tooltip(self):
        def count(n, unit):
            return f'{n} {unit}' + 's' * (n != 1)

        identity = ' · '.join(filter(None, (self.name, self.project, self.host)))
        session = f'Session {self.session} · ' if self.session else ''
        run = f'{session}Run {self.agent[:8]}' if isinstance(self.agent, str) else ''
        counts = ' · '.join((count(self.captures, 'capture'), count(self.inputs, 'input'),
                             count(self.accessibility, 'accessibility call')))
        return '\n'.join(filter(None, (identity, run, counts)))

    @property
    def pending(self):
        return len(self.running)

    @property
    def action(self):
        """The newest call in flight, else the last to finish. Empty before any."""
        return next(reversed(self.running.values()), self.finished)


class Monitor:
    def __init__(self, clients):
        self.clients = clients
        self.rows = {}  # In order of first connection.
        self.changed = lambda: None

    def join(self, client, claims):
        """Add a connection using the claims in its first request."""
        claims = claims if isinstance(claims, dict) else {}
        agent = claims.get('id')
        if not isinstance(agent, str) or not AGENT.fullmatch(agent):
            agent, claims = object(), {}  # Never merge clients that can't be told apart.
        row = self.rows.get(agent)
        # A reset closes the transport a turn before asyncio calls connection_lost.
        # Never attach a replacement to a stale Disconnect button in that gap.
        if row and all(peer.transport.is_closing() for peer in row.clients):
            row.clients.clear()
            del self.rows[agent]
            row = None
        if row is None:
            row = self.rows[agent] = Row(agent, claims)
        row.clients.add(client)
        self.changed()
        return row

    def leave(self, client):
        row = client.row
        if row and client in row.clients:
            row.clients.remove(client)
            if not row.clients:
                del self.rows[row.agent]
            self.changed()

    def track(self, row, task, method, params):
        if method not in ('input', 'capture') and not method.startswith(('atspi.', 'org.a11y.atspi.', 'org.freedesktop.DBus.Properties.')):
            return

        row.running[task] = describe(method, params)
        if method == 'capture':
            row.captures += 1
        elif '.' in method:
            row.accessibility += 1
        else:
            row.inputs += 1
        row.last = time.monotonic()
        self.changed()

    def finish(self, row, task):
        action = row.running.pop(task, None)
        if action:
            row.finished = action
            row.last = time.monotonic()
            self.changed()

    def disconnect(self, row):
        """Close this row's connections. A later row with the same ID is unaffected."""
        # Include rejected connections still draining buffered replies, as Off does.
        for client in tuple(self.clients):
            if client.row is row:
                client.abort()

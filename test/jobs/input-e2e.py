"""Exercise real Pi steering, follow-ups and cancellation in the terminal and over RPC."""
import fcntl, json, os, pty, select, signal, struct, subprocess, tempfile, termios, time
from pathlib import Path

from pi_fixture import jobs_cli

# Gate the tool_call hook for submissions just before execution. For submissions
# during a wait, observe the nested execution event instead. No terminal shortcuts
# or extension input filters are used to simulate steering.
PROBE = r'''
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fauxProvider, fauxAssistantMessage as reply, fauxToolCall as call, contentText } from '@earendil-works/pi-ai';
export default pi => {
  const log = (...args) => appendFileSync('events', JSON.stringify(args) + '\n');
  const f = fauxProvider({ tokenSize: { min: 10000, max: 10000 } });
  let key, kind, when, script, job;
  pi.on('session_start', () => log('start'));
  let notified = false;
  pi.on('agent_start', () => { notified = false; });
  pi.on('agent_settled', e => log(notified ? 'notified' : 'idle', key, e.aborted));
  pi.on('input', e => {
    log('input', e.text, e.streamingBehavior);
    if (e.text === 'handled') return { action: 'handled' };
  });
  pi.registerCommand('ping', { description: 'Probe', handler: async () => { log('ping'); } });
  pi.on('message_start', e => {
    const m = e.message;
    if (m.role === 'user') log('user', contentText(m.content));
    if (m.role === 'custom') {
      log('custom', key, m.content);
      if (m.customType === 'bitter-pi:mail') notified = true;
    }
  });
  pi.on('tool_call', async e => {
    if (e.toolName !== 'wait') return;
    if (when === 'before') {
      log('gate', key);
      for (let i = 0; i < 500 && !existsSync('begin-' + key); i++) await sleep(20);
    }
    log('begin', key);
  });
  pi.on('tool_execution_end', e => {
    const text = contentText(e.result.content);
    if (e.toolName === 'job_run') job = JSON.parse(text).id;
    if (['wait', 'codemode'].includes(e.toolName)) log(e.toolName, key, !!e.isError, text);
  });
  const tool = (name, args) => {
    const request = call(name, args);
    // Pi omits a blank parent ID on tool_call, but this is still a script.
    if (name === 'codemode' && kind === 'timed') request.id = '';
    return reply(request, { stopReason: 'toolUse' });
  };
  f.setResponses(Array(100).fill(({ messages }) => {
    const last = messages.at(-1), text = contentText(last.content);
    if (last.role === 'user' && text.startsWith('begin:')) {
      [, key, kind, when, script] = text.split(':');
      if (['completion', 'message', 'follow', 'withdraw', 'escape'].includes(kind)) {
        return tool('job_run', {command: `while ! test -f go-${key} && ((SECONDS < 15)); do sleep .03; done; touch done-${key}`,
          notify: kind === 'message' || kind === 'follow'});
      }
    } else if (last.toolName !== 'job_run') {
      const users = messages.filter(m => m.role === 'user' && contentText(m.content) === 'correct-' + key);
      log('resume', key, users.length);
      return reply('answered');
    }
    const args = kind === 'message' || (kind === 'follow' && script === 'direct') ? {messageFrom:job} :
      kind === 'completion' || kind === 'withdraw' ? {completionOf:job} :
      kind === 'timed' ? {timeout_ms:30000} : {};
    if (script === 'js' && when === 'before' && ['message', 'completion'].includes(kind)) args.timeout_ms = 30000;
    return script === 'js' ? tool('codemode', {code:`try { return await tools.wait(${JSON.stringify(args)}) }
      catch (e) { return 'caught: ' + e.message }`}) : tool('wait', args);
  }));
  pi.registerProvider(f.provider);
}
'''


def run(mode, d):
    tui = mode == 'tui'
    cmd, env = jobs_cli(d)
    env.update(TERM='xterm-256color', LANG='en_US.UTF-8')
    (d / 'agent').mkdir()
    (d / 'agent/settings.json').write_text(json.dumps({'defaultTools': ['+codemode'], 'compaction': {'enabled': False}}))
    probe = d / 'input.ts'
    probe.write_text(PROBE)
    cmd.extend(['--no-extensions', '-e', 'builtin:codemode', '-e', str(probe), '--provider', 'faux', '--model', 'faux-1',
                '--api-key', 'offline-test-only'])
    if tui:
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 55, 132, 0, 0))
        proc = subprocess.Popen(cmd, cwd=d, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        stdin = stdout = master
    else:
        proc = subprocess.Popen([*cmd, '--mode', 'rpc'], cwd=d, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, start_new_session=True)
        stdin, stdout = proc.stdin.fileno(), proc.stdout.fileno()
    buf = bytearray()

    def pump(t):
        end = time.monotonic() + t
        while time.monotonic() < end and select.select([stdout], [], [], min(.02, max(0, end - time.monotonic())))[0]:
            try:
                chunk = os.read(stdout, 65536)
            except OSError:
                return
            if not chunk:
                return
            buf.extend(chunk)

    def events():
        path = d / 'events'
        return [json.loads(row) for row in path.read_text().splitlines()] if path.exists() else []

    def expect(*prefix):
        end = time.monotonic() + 8
        while time.monotonic() < end and proc.poll() is None:
            pump(.04)
            for row in events():
                if row[:len(prefix)] == list(prefix):
                    return row
        raise AssertionError((mode, prefix, events()[-14:], buf[-640:]))

    def send(text, action='prompt'):
        if tui:
            if action == 'abort':
                os.write(stdin, b'\x1b')
                return
            os.write(stdin, text.encode())
            time.sleep(.045)
            os.write(stdin, b'\x1b\r' if action == 'follow_up' else b'\r')
        else:
            os.write(stdin, (json.dumps({'type': action, 'message': text}) + '\n').encode())

    try:
        expect('start')
        if tui:
            time.sleep(.25)
        for driver in ['direct', 'js']:
            for kind in ['bare', 'timed', 'message', 'completion', 'follow', 'escape', 'withdraw']:
                if kind == 'withdraw' and driver == 'js':
                    continue
                timings = {'follow': ['during'], 'escape': ['during'], 'withdraw': ['before']}
                for when in timings.get(kind, ['before', 'during']):
                    key = f'{driver}-{kind}-{when}'
                    correction = 'correct-' + key
                    send(f'begin:{key}:{kind}:{when}:{driver}')
                    expect('gate' if when == 'before' else 'begin', key)
                    if when == 'during' and kind == 'bare':
                        send('/ping')
                        expect('ping')
                        send('handled', 'steer')
                        expect('input', 'handled')
                        if tui:
                            os.write(stdin, b'unsubmitted draft')
                            time.sleep(.08)
                            os.write(stdin, b'\x15')
                        time.sleep(.06)
                        assert not any(e[:2] == ['wait', key] for e in events())
                    if kind == 'escape':
                        send('', 'abort')
                        expect('idle', key, True)
                        (d / ('go-' + key)).touch()
                        for _ in range(100):
                            if (d / ('done-' + key)).exists():
                                break
                            pump(.02)
                        assert (d / ('done-' + key)).exists(), 'Esc stopped the independent job'
                        continue
                    if kind == 'withdraw':
                        send('withdraw-me', 'steer')
                        expect('input', 'withdraw-me')
                        pump(.08)
                        if tui:
                            os.write(stdin, b'\x1b[1;3A')  # Alt+Up: put the queue back into the editor.
                            time.sleep(.06)
                            os.write(stdin, b'\x15')
                        else:
                            send('', 'clear_queue')
                    follow = kind in ('follow', 'withdraw')
                    send(correction, 'follow_up' if follow else 'steer')
                    expect('input', correction)
                    if when == 'before':
                        (d / ('begin-' + key)).touch()
                        expect('begin', key)
                    interrupts = kind == 'bare' or (driver == 'direct' and not follow)
                    gated = kind in ('message', 'completion') or follow
                    if gated and not interrupts:
                        time.sleep(.08)
                        assert not any(e[:2] == ['wait', key] for e in events()), events()[-10:]
                        (d / ('go-' + key)).touch()
                    wait = expect('wait', key)
                    expect('idle', key)
                    assert wait[2] == interrupts, wait
                    assert correction not in wait[3]
                    if interrupts:
                        assert 'interrupted by user steering' in wait[3], wait
                        if gated:
                            assert not (d / ('done-' + key)).exists()
                            (d / ('go-' + key)).touch()
                            if kind == 'message':
                                expect('notified', key, False)
                                assert json.loads(expect('custom', key)[2])['completion']['exitCode'] == 0
                        if driver == 'js':
                            assert 'caught:' in expect('codemode', key, False)[3]
                    elif kind == 'timed':
                        assert json.loads(wait[3]) == {'event': 'interrupted'}, wait
                        assert 'interrupted' in expect('codemode', key, False)[3]
                    else:
                        assert json.loads(wait[3])['event'] == 'ready', wait
                    expect('resume', key, 1)
                    assert events().count(['user', correction]) == 1
                    assert ['user', 'withdraw-me'] not in events()
                    assert not any(e[0] == 'custom' and correction in str(e) for e in events())
        print(mode, 'steering, follow-up, commands, intercepted input and abort passed')
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        if tui:
            os.close(master)


for mode in ['rpc', 'tui']:
    with tempfile.TemporaryDirectory() as home:
        run(mode, Path(home))

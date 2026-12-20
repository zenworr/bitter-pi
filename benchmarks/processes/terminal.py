"""Linux PTY: stock/0.11/candidate, then a multi-GB burst and staggered run.

Use a disk-backed TMPDIR. No inference credentials or external services.
"""
import argparse, fcntl, json, math, os, pty, re, select, shutil, signal, statistics
import struct, subprocess, sys, tempfile, termios, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CLI = ROOT / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
ANSI = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]')
now = time.monotonic


def stats(values):
    n = len(values)
    if not n:
        return {'n': 0}
    return {'n': n, 'median': round(statistics.median(values), 3), 'p95': round(sorted(values)[math.ceil(.95*n)-1], 3),
            'max': round(max(values), 3)}


def run(home, version, pattern, package, options):
    smoke = options.smoke
    cwd = home / 'project'
    (cwd / '.git').mkdir(parents=True)
    agent = home / 'agent'
    (agent / 'agents').mkdir(parents=True)
    (agent / 'agents/reader.md').write_text('---\ntools: read, bash\nextensions: false\n---\nCheck the evidence.')
    (cwd / 'note.txt').write_text('OK\n')
    combined = pattern != 'ordinary'
    count, jobs, readers = ((6, 8, 3) if smoke else (220, 250, 200)) if combined else (0, 0, 0)
    retained = (40 if smoke else 10000) if combined else 0
    exchanges = (200 if smoke else options.exchanges) if combined else 200
    spec = dict(pattern=pattern, count=count, jobs=jobs, readers=readers, retained=retained)
    env = dict(PATH=os.environ['PATH'], HOME=str(home), TMPDIR=str(home), PI_CODING_AGENT_DIR=str(agent),
               PI_CODING_AGENT_SESSION_DIR=str(home / 'sessions'), PI_OFFLINE='1', JITI_FS_CACHE=str(home / 'jiti'),
               PI_TERMINAL_CASE=json.dumps(spec), TERM='xterm-256color', LANG='en_US.UTF-8')
    (agent / 'settings.json').write_text(json.dumps({'tuiMode':'fullscreen','defaultTools':['+codemode'],
        'compaction':{'enabled':False},'retry':{'enabled':False}, 'cacheWarming':'off'}))
    (agent / 'subagents.json').write_text(json.dumps({'maxConcurrent':max(10,count),'rememberAgents':True}))
    session = home / 'fixture.jsonl'
    fixture = json.loads(subprocess.check_output(['node', HERE/'fixture.mjs',session,str(exchanges),str(retained)],cwd=cwd,env=env))
    cmd = ['node','--max-old-space-size=8192',CLI,'--offline','--session', session, '--no-approve','--no-context-files',
           '--no-skills','--no-mcp','--no-extensions','-e','builtin:codemode']
    if package:
        cmd.extend(['-e', package])
    cmd.extend(['-e', HERE/'terminal.mjs','--provider','faux','--model','bench','--api-key','offline-test-only'])
    fd, slave = pty.openpty()
    fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',38,128,0,0))
    start = now()
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    buf = bytearray()
    events = {}
    path = cwd / 'events'
    available = []
    check_at = size = 0

    def pump(t=.01):
        nonlocal check_at, size
        if now() >= check_at:
            with open('/proc/meminfo') as f:
                left = next(int(s.split()[1])/1024 for s in f if s.startswith('MemAvailable:'))
            available.append(left)
            if left < 950:
                raise RuntimeError(f'host has only {left:.0f} MiB available')
            check_at = now() + .10
        if path.exists() and path.stat().st_size != size:
            with path.open('rb') as f:
                f.seek(size)
                for line in f:
                    if not line.endswith(b'\n'):
                        break
                    size += len(line)
                    event = json.loads(line)
                    if event['event'] == 'error':
                        raise AssertionError(event)
                    events[event['event']] = event
        if select.select([fd],[],[],t)[0]:
            try:
                buf.extend(os.read(fd,65536))
            except OSError:
                pass
        if proc.poll() is not None:
            raise AssertionError(f'Pi exited ({proc.returncode})')

    def until(check, label, timeout=15):
        end = now() + timeout
        while not check():
            if now() >= end:
                raise AssertionError('timeout waiting for '+label)
            pump()

    def paint(data, expected):
        mark = len(buf)
        before = now()
        os.write(fd, data)
        until(lambda: expected in ANSI.sub(b'', buf[mark:]), expected.decode(),90)
        return (now()-before)*1000

    samples = {}
    seq = 0
    def edit(phase):
        nonlocal seq
        seq += 1
        times = samples.setdefault(phase, {'type':[], 'edit':[], 'scroll':[]})
        text = f'q{seq:04d}x'.encode()
        times['type'].append(paint(text,text))
        times['edit'].append(paint(b'\x7fz',text[:-1]+b'z'))
        os.write(fd,b'\x15')
        if seq % 3 == 1:
            elapsed = paint(b'\x1b[5~', b'Jump to latest message')
            times['scroll'].append(elapsed)
            os.write(fd,b'\x1b[1;5F')
        pump(.02)

    try:
        until(lambda:b'TERMINAL-READY' in buf,'bound terminal',120)
        startup = (now()-start)*1000
        for _ in range(3 if smoke else 16):
            edit('initial')
        time.sleep(.06)
        os.write(fd, b'exercise')
        time.sleep(.08)
        os.write(fd,b'\r')
        until(lambda:'work' in events,'initial scripted request',60)
        limit = now() + 600
        while 'settled' not in events:
            assert now() < limit, 'work did not settle'
            if combined:
                phase = 'finishing' if 'questions' in events else 'search' if 'search' in events else 'launch'
                # Exercise a sustained edit every 100 ms. Each edit also sends
                # a deletion, replacement and clear, plus periodic page keys.
                next_key = now() + .1
                edit(phase)
                while now() < next_key and 'settled' not in events:
                    pump()
            else:
                pump()
        for _ in range(3 if smoke else 16):
            edit('after')
        end = events['settled']
        assert not end['aborted'] and end['done']==count and end['started']==count, 'incomplete workload'
        if combined:
            assert {'unrelated','search','questions','history'} <= events.keys()
            assert end['links']==readers and end['inodes']==1
            assert events['history']['bytes'] > fixture['bytes']*.9
        os.write(fd,b'\x15')
        time.sleep(.10)
        os.write(fd,b'\x04')
        deadline = now()+15
        while proc.poll() is None:
            if now() > deadline:
                raise AssertionError('terminal did not close')
            if select.select([fd],[],[],.05)[0]:
                try:
                    buf.extend(os.read(fd,65536))
                except OSError:
                    pass
        assert proc.returncode==0, proc.returncode
        shutdown = json.loads(path.read_text().splitlines()[-1])
        assert shutdown['event']=='shutdown' and not shutdown['left'], shutdown
        cache = home / '.cache/bitter-pi'
        assert not (cache.exists() and any(cache.iterdir())), 'exports or logs remain after exit'
        del fixture['id']
        result = {'name':'terminal','version':version,'smoke':smoke,**spec,'fixture':fixture,'startupMs':round(startup,2),
                  'processMs':round(end['at']-events['work']['at'],2),'minAvailableMiB':min(available),
                  'lagMs':stats(end.pop('lag')),'paintMs':{k:{op:stats(v) for op,v in group.items()} for k,group in samples.items()},
                  'events':events,'exit':shutdown}
        return result
    except BaseException:
        print(version, pattern, 'events:',list(events), 'screen:', ANSI.sub(b'', buf[-3600:])[-1300:],file=sys.stderr)
        raise
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid,signal.SIGTERM)
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid,signal.SIGKILL)
                proc.wait()
        os.close(fd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--smoke',action='store_true')
    parser.add_argument('--exchanges',type=int,default=180000)
    parser.add_argument('cases',nargs='*')
    options = parser.parse_args()
    current = json.loads((ROOT/'package.json').read_text())['version']
    profiles = ['stock','0.11.0',current]
    with tempfile.TemporaryDirectory() as d:
        data = Path(d)
        assert options.smoke or shutil.disk_usage(data).free > 16*1024**3
        tar = subprocess.check_output(['npm','pack','--silent','--ignore-scripts','--pack-destination',d],cwd=ROOT,text=True).strip()
        subprocess.run(['tar','xf',data/tar],cwd=data,check=True)
        (data/'previous').mkdir()
        old = subprocess.check_output(['git','archive','v0.11.0','src','extensions','package.json'],cwd=ROOT)
        subprocess.run(['tar','xf','-'],cwd=data/'previous',input=old,check=True)
        packages = {'stock':None, '0.11.0':data/'previous',current:data/'package'}
        for pattern in options.cases or ['ordinary','staggered','burst']:
            assert pattern in ['ordinary','staggered','burst']
            for i,version in enumerate(profiles+profiles[::-1] if pattern=='ordinary' else [current]):
                with tempfile.TemporaryDirectory(dir=d) as h:
                    row = run(Path(h),version,pattern,packages[version],options)
                    print(json.dumps({**row,'pass':1 if i<3 else 2},separators=(',',':')),flush=True)


if __name__ == '__main__':
    main()

"""Exercise the packed extensions in the real Pi terminal. Linux, local models only."""
import argparse, fcntl, json, math, os, pty, re, resource, select, shutil, signal, statistics
import struct, subprocess, sys, tempfile, termios, time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CLI = ROOT / 'node_modules/.bin/pi'
ANSI = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]')
now = time.monotonic
# Saved compactions, saved agent results, concurrent agents, Bash jobs. Plus one JavaScript job.
CASES = {'smoke': (4, 16, 6, 7), 'ci': (256, 1024, 192, 63), 'stress': (1800, 8000, 760, 239)}


def stats(values):
    n = len(values)
    assert n, 'no samples'
    return {'n': n, 'median': round(statistics.median(values), 3), 'p95': round(sorted(values)[math.ceil(.95*n)-1], 3),
            'max': round(max(values), 3)}


def resize(fd, width):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 38, width, 0, 0))


def cpu():
    r = resource.getrusage(resource.RUSAGE_CHILDREN)
    return (r.ru_utime + r.ru_stime)*1000


def resident(pid):
    # One snapshot when every Bash job is blocked on input. Summed RSS
    # includes shared pages more than once; this isn't peak physical memory.
    children = Path(f'/proc/{pid}/task/{pid}/children').read_text().split()
    pages = 0
    for p in [pid, *children]:
        try:
            pages += int(Path(f'/proc/{p}/statm').read_text().split()[1])
        except FileNotFoundError:
            pass  # An unrelated foreground command can finish during the scan.
    return round(pages * os.sysconf('SC_PAGE_SIZE') / 2**20, 2)


def run(home, scale, label, package):
    cwd = home / 'project'
    (cwd / '.git').mkdir(parents=True)
    agent = home / 'agent'
    (agent / 'agents').mkdir(parents=True)
    (agent / 'agents/reader.md').write_text('---\ntools: read, bash\nextensions: false\n---\nCheck the evidence.')
    (cwd / 'note.txt').write_text('OK\n')
    cuts, retained, count, jobs = CASES[scale]
    if not package:
        count = jobs = 0
    spec = dict(count=count, jobs=jobs, readers=max(0, count-min(20, count//2)), retained=retained, cuts=cuts)
    # Same installation and transform cache on repeat launches; never reuse a profile or session.
    temp = home.parent / ('tmp-'+label)
    temp.mkdir(exist_ok=True)
    env = dict(PATH=os.environ['PATH'], HOME=str(home), TMPDIR=str(temp), PI_CODING_AGENT_DIR=str(agent),
               PI_CODING_AGENT_SESSION_DIR=str(home / 'sessions'), PI_OFFLINE='1', JITI_FS_CACHE=str(temp / 'jiti'),
               PI_TERMINAL_CASE=json.dumps(spec), BITTER_BROWSER_SOCKET='./browser.sock', TERM='xterm-256color', LANG='en_US.UTF-8')
    (agent / 'settings.json').write_text(json.dumps({'tuiMode':'fullscreen','defaultTools':['+codemode'],
        'compaction':{'enabled':False},'retry':{'enabled':False}, 'cacheWarming':'off'}))
    (agent / 'subagents.json').write_text(json.dumps({'maxConcurrent':max(10,count),'rememberAgents':True}))
    session = agent / 'sessions' / 'project' / 'fixture.jsonl'
    session.parent.mkdir(parents=True)
    fixture = json.loads(subprocess.check_output(['node', HERE/'fixture.mjs',session,str(cuts),str(retained)],cwd=cwd,env=env))
    assert fixture['cuts'] == cuts and fixture['bytes'] == session.stat().st_size
    if scale == 'stress':
        assert fixture['bytes'] >= 3_900_000_000 and fixture['entries'] >= 460000
    cmd = ['node','--max-old-space-size=8192',CLI,'--offline','--session', session, '--no-approve','--no-context-files',
           '--no-skills','--no-mcp','--no-extensions','-e','builtin:codemode']
    if package:
        cmd.extend(['-e', package])
    cmd.extend(['-e', HERE/'terminal.mjs','--provider','faux','--model','bench','--api-key','offline-test-only'])
    fd, slave = pty.openpty()
    resize(slave, 128)
    before_cpu, start = cpu(), now()
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    buf = bytearray()
    events = {}
    path = cwd / 'events'
    check_at = size = 0

    def pump(t=.01):
        nonlocal check_at, size
        if now() >= check_at:
            with open('/proc/meminfo') as f:
                left = next(int(s.split()[1])/1024 for s in f if s.startswith('MemAvailable:'))
            if left < 1152:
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
                    if event['event'] == 'search':
                        event['groupMiB'] = resident(proc.pid)
                    events[event['event']] = event
        if select.select([fd],[],[],t)[0]:
            try:
                buf.extend(os.read(fd,65536))
            except OSError:
                pass
        if proc.poll() is not None:
            raise AssertionError(f'Pi exited ({proc.returncode})')

    def until(check, label, timeout=30):
        end = now() + timeout
        while not check():
            if now() >= end:
                raise AssertionError('timeout waiting for '+label)
            pump()

    def paint(data, expected, width=None):
        buf.clear()
        before = now()
        if width:
            resize(fd, width)
            os.kill(proc.pid, signal.SIGWINCH)
        os.write(fd, data)
        until(lambda: expected in ANSI.sub(b'', buf), expected.decode(),90)
        return (now()-before)*1000

    samples, delays = {}, []
    seq = 0
    def edit(phase):
        nonlocal seq
        seq += 1
        times = samples.setdefault(phase, {})
        text = f'q{seq:04d}x'.encode()
        times.setdefault('type',[]).append(paint(text,text))
        times.setdefault('edit',[]).append(paint(b'\x7fz',text[:-1]+b'z'))
        if seq % 8 == 2:
            width = 92 if seq % 16 == 2 else 128
            times.setdefault('resize',[]).append(paint(b'', f'TERMINAL-READY:{width}'.encode(), width))
        os.write(fd,b'\x15')
        if seq % 3 == 1:
            times.setdefault('scroll',[]).append(paint(b'\x1b[5~', b'Jump to latest message'))
            if phase == 'initial':
                assert re.search(rb'REPORT-LINE-0[4-7]\d', ANSI.sub(b'', buf)), 'page up did not expose earlier rows'
            os.write(fd,b'\x1b[1;5F')
        pump(.01)

    try:
        until(lambda:b'TERMINAL-READY:128' in buf,'bound terminal',120)
        startup = (now()-start)*1000
        for _ in range(10):
            edit('initial')
        os.write(fd,b'exercise')
        until(lambda:b'exercise' in buf, 'prompt echo')
        submitted = now()
        os.write(fd,b'\r')
        due = submitted + .1
        while 'settled' not in events:
            if now()-submitted > 600:
                raise AssertionError('work did not settle')
            if now() < due:
                pump()
                continue
            phase = 'finishing' if 'questions' in events else 'search' if 'unrelated' in events else 'launch'
            edit(phase)
            # Keep a fixed clock. An edit that blocks for a second misses ten
            # opportunities, not one. Don't flood the PTY with stale keystrokes.
            end = now()
            while due <= end:
                delays.append((end-due)*1000)
                due += .1
        edit('recovery')
        end = now()
        while due <= end:
            delays.append((end-due)*1000)
            due += .1
        for _ in range(10):
            edit('after')
        done = events['settled']
        assert not done['aborted'] and done['done']==count and done['started']==count and done['asked']==count
        if count:
            assert {'unrelated','search','questions','history','archive','browser'} <= events.keys()
            assert done['links']==spec['readers'] and done['inodes']==1
            assert events['history']['bytes'] > fixture['bytes']*.25
            assert events['history']['rows'] >= fixture['entries'] - retained
            assert (cwd/'note.txt').read_text()=='checked\n'
        os.write(fd,b'\x15')
        time.sleep(.10)
        os.write(fd,b'\x04')
        deadline = now()+30
        while proc.poll() is None:
            if now() > deadline:
                raise AssertionError('terminal did not close')
            if select.select([fd],[],[],.05)[0]:
                try:
                    os.read(fd,65536)
                except OSError:
                    pass
        assert proc.returncode==0, proc.returncode
        shutdown = json.loads(path.read_text().splitlines()[-1])
        assert shutdown['event']=='shutdown' and not shutdown['left'], shutdown
        assert shutdown['fds'] <= events['start']['fds'] + 2, 'file descriptors remain open'
        assert shutdown['threads'] <= events['start']['threads'] + 2, 'workers still running'
        cache = home / '.cache/bitter-pi'
        assert not (cache.exists() and any(cache.iterdir())), 'exports or logs remain after exit'
        assert not list((home / '.cache/pi-global-memory').glob('read-*')), 'Archive view outlived the run'
        del fixture['id']
        return dict(profile=label, scale=scale, **spec, fixture=fixture, startupMs=round(startup,2),
                    workMs=round((end-submitted)*1000,2), cpuMs=round(cpu()-before_cpu,2), peakMiB=shutdown['peakMiB'],
                    lagMs=stats(done.pop('lag')), deadlineMs=stats(delays) if delays else None,
                    paintMs={k:{op:stats(v) for op,v in group.items()} for k,group in samples.items()},
                    events=events, exit=shutdown)
    except BaseException:
        print(label, 'events:',list(events),events.get('work'), 'screen:', ANSI.sub(b'', buf[-3600:])[-1300:],file=sys.stderr)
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


def pack(root, dest):
    dest.mkdir()
    tar = subprocess.check_output(['npm','pack','--silent','--ignore-scripts','--pack-destination',dest],cwd=root,text=True).strip()
    subprocess.run(['tar','xf',dest/tar],cwd=dest,check=True)
    return dest/'package'


# Per-machine comparison with a fixed release prevents slow drift. The floor
# avoids dividing by tiny timings. A hard ceiling still applies on a slow host.
# Metric: ratio, floor (ci/stress), ceiling (ci/stress). Times in milliseconds.
LIMITS = {
    'startup': (1.25, (1300, 4000), (6000, 35000)),
    'repeat': (1.25, (950, 4000), (5000, 35000)),
    'work': (1.25, (900, 6000), (14000, 90000)),
    'archive': (1.3, (300, 1800), (5000, 30000)),
    'browser': (1.4, (60, 60), (900, 3000)),
    'cpu': (1.18, (1800, 9000), (21000, 115000)),
    'peakMiB': (1.12, (400, 4400), (1700, 7200)),
    'groupMiB': (1.12, (400, 4400), (2000, 8200)),
    'idlePaint': (1.6, (10, 20), (60, 120)),
    'resize': (1.6, (50, 80), (180, 400)),
    'busyPaint': (1.45, (160, 650), (1000, 4500)),
    'loopStall': (1.4, (160, 700), (900, 4000)),
    'p95Deadline': (1.45, (160, 750), (1100, 5000)),
}


def measures(rows):
    first, *repeat = rows
    def typical(read):
        return statistics.median(read(r) for r in rows)
    def idle(r, ops):
        return max(r['paintMs'][k][op]['median'] for k in ('initial', 'after') for op in ops)
    return dict(startup=first['startupMs'], repeat=statistics.median(r['startupMs'] for r in repeat),
                work=typical(lambda r:r['workMs']), cpu=typical(lambda r:r['cpuMs']),
                archive=typical(lambda r:r['events']['archive']['ms']), browser=typical(lambda r:r['events']['browser']['ms']),
                peakMiB=max(r['peakMiB'] for r in rows), groupMiB=typical(lambda r:r['events']['search']['groupMiB']),
                idlePaint=typical(lambda r:idle(r, ('type','edit','scroll'))),
                resize=typical(lambda r:idle(r, ('resize',))),
                busyPaint=typical(lambda r:max(t['max'] for k,v in r['paintMs'].items()
                                               if k not in ('initial','after') for t in v.values())),
                loopStall=typical(lambda r:r['lagMs']['max']), p95Deadline=typical(lambda r:r['deadlineMs']['p95']))


def gate(scale, runs):
    base, current = (measures(runs[k]) for k in ('reference', 'candidate'))
    assert base.keys() == current.keys() == LIMITS.keys()
    i = int(scale == 'stress')
    failures = []
    for key, (ratio, floor, ceiling) in LIMITS.items():
        # Keep the gain from batching launches, not just parity with the old release.
        if scale == 'stress' and key in ('busyPaint', 'loopStall'):
            ratio = .85
        limit = min(ceiling[i], max(floor[i], base[key]*ratio))
        print(f'{key}: {current[key]:.2f}, reference {base[key]:.2f}, limit {limit:.2f}', file=sys.stderr)
        if not 0 < current[key] <= limit:
            failures.append(key)
    if failures:
        raise SystemExit('Performance budget exceeded: '+', '.join(failures))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('scale', choices=CASES, default='ci', nargs='?')
    parser.add_argument('--reference',type=Path,help='also run the same workload on another source checkout')
    parser.add_argument('--stock',action='store_true',help='also measure Pi alone opening and editing the same history')
    parser.add_argument('--check',action='store_true',help='compare three pairs with a fixed reference')
    args = parser.parse_args()
    if not __debug__:
        parser.error('run without -O: assertions verify the workload')
    if args.check and (not args.reference or args.scale=='smoke'):
        parser.error('--check needs --reference and either ci or stress')
    with tempfile.TemporaryDirectory() as d:
        data = Path(d)
        if args.scale=='stress':
            assert shutil.disk_usage(data).free > 10*1024**3, 'use a disk-backed TMPDIR with 10 GiB free'
        packages = {'stock':None} if args.stock else {}
        if args.reference:
            packages['reference']=pack(args.reference, data/'reference')
        packages['candidate']=pack(ROOT,data/'candidate')
        runs = {k:[] for k in packages}
        for n in range(3 if args.check else 1):
            for label in (reversed(packages) if n%2 else packages):
                if n and label == 'stock':
                    continue
                with tempfile.TemporaryDirectory(dir=d) as h:
                    row=run(Path(h),args.scale,label,packages[label])
                    runs[label].append(row)
                    print(json.dumps({**row,'run':n+1},separators=(',',':')),flush=True)
        if args.check:
            gate(args.scale, runs)


if __name__ == '__main__':
    main()

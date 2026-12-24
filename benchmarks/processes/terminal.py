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
SESSIONS = {'normal': (0, 0), 'big': (256, 1024), 'huge': (1800, 8000)}
LOADS = {'smoke': (4, 16, 6, 7), 'stress': (*SESSIONS['huge'], 1000, 239)}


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


def run(home, scale, label, package, heap):
    cwd = home / 'project'
    (cwd / '.git').mkdir(parents=True)
    agent = home / 'agent'
    (agent / 'agents').mkdir(parents=True)
    (agent / 'agents/reader.md').write_text('---\ntools: read, bash\n---\nCheck the evidence.')
    (cwd / 'note.txt').write_text('OK\n')
    cuts, retained, count, jobs = LOADS[scale] if scale in LOADS else (*SESSIONS[scale], 0, 0)
    spec = dict(count=count, jobs=jobs, readers=max(0, count-min(20, count//2)), retained=retained, cuts=cuts)
    # Same installation and transform cache on repeat launches; never reuse a profile or session.
    temp = home.parent / f'{scale}-{label}'
    temp.mkdir(exist_ok=True)
    env = dict(PATH=os.environ['PATH'], HOME=str(home), TMPDIR=str(temp), PI_CODING_AGENT_DIR=str(agent),
               PI_CODING_AGENT_SESSION_DIR=str(home / 'sessions'), PI_OFFLINE='1', JITI_FS_CACHE=str(temp / 'jiti'),
               PI_TERMINAL_CASE=json.dumps(spec), BITTER_BROWSER_SOCKET='./browser.sock', TERM='xterm-256color', LANG='en_US.UTF-8')
    (agent / 'settings.json').write_text(json.dumps({'tuiMode':'fullscreen','defaultTools':['+codemode'],
        'packages':[str(package)] if package else [],
        'compaction':{'enabled':False},'retry':{'enabled':False}, 'cacheWarming':'off'}))
    (agent / 'subagents.json').write_text(json.dumps({'maxConcurrent':max(10,count),'rememberAgents':True}))
    session = agent / 'sessions' / 'project' / 'fixture.jsonl'
    session.parent.mkdir(parents=True)
    fixture = json.loads(subprocess.check_output(['node', ROOT/'extcheck/lib/fixture.mjs',session,str(cuts),str(retained)],cwd=cwd,env=env))
    assert fixture['cuts'] == cuts and fixture['bytes'] == session.stat().st_size
    if scale in ('huge', 'stress'):
        assert fixture['bytes'] >= 3_900_000_000 and fixture['entries'] >= 460000
    cmd = ['node']
    if heap:
        cmd.append(f'--max-old-space-size={heap}')
    cmd.extend([CLI,'--offline','--session', session, '--no-approve','--no-context-files',
                '--no-skills','--no-mcp','-e','builtin:codemode'])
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

    def turn(prompt, answer):
        buf.clear()
        os.write(fd, prompt)
        until(lambda: prompt in ANSI.sub(b'', buf), 'prompt echo')
        elapsed = paint(b'\r', answer)
        until(lambda: 'settled' in events, 'turn settlement')
        assert not events['settled']['aborted']
        return round(elapsed, 2)

    def load():
        buf.clear()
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
        return round((end-submitted)*1000, 2)

    try:
        until(lambda:b'TERMINAL-READY:128' in buf,'bound terminal',120)
        startup = (now()-start)*1000
        for _ in range(10 if count else 30):
            edit('initial')
        if count:
            timings = {'workMs': load()}
            assert {'unrelated','search','questions','branch','history','archive','browser'} <= events.keys()
            assert events['settled']['links']==spec['readers'] and events['settled']['inodes']==1
            for source in ('branch','history'):
                assert events[source]['bytes'] > fixture['bytes']*.25
                assert events[source]['rows'] >= fixture['entries'] - retained
        else:
            answer = turn(b'Summarize the report.', b'Report reviewed.')
            assert events['work']['system'] == bool(package)
            assert sorted(events['work']['indirect']) == (['browser','store_keys'] if package else [])
            del events['settled']
            timings = {'replyMs': answer, 'changeMs': turn(b'Update and verify the note.', b'Change verified.')}
        for _ in range(10):
            edit('after')
        done = events['settled']
        assert not done['aborted'] and done['done']==count and done['started']==count and done['asked']==count
        direct = {'read', 'bash', 'edit', 'write', 'codemode'}
        if package:
            direct.update({'agent_run','job_run','archive','session','compact','processes','send','wait','stop','history'})
        assert set(events['work']['declarations']) == direct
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
        return dict(profile=label, scale=scale, oldSpaceMiB=heap, **spec, fixture=fixture, startupMs=round(startup,2),
                    **timings, cpuMs=round(cpu()-before_cpu,2), peakMiB=shutdown['peakMiB'],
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


# Allow the larger of a proportional and a fixed overhead, up to a hard ceiling.
# First launch includes the one-time TypeScript transform, even for a tiny file.
# Metric: ratio, fixed overhead, ceiling. Times are in milliseconds.
OVERHEAD = {
    'startup': (1.25, 1000, 35000), 'repeat': (1.25, 250, 35000),
    'reply': (1.5, 100, 2500), 'change': (1.20, 150, 6000),
    'idlePaint': (1.6, 20, 120), 'resize': (1.6, 80, 400),
    'cpu': (1.18, 350, 45000), 'peakMiB': (1.12, 210, 7200),
}
# Stock Pi cannot run the load. Check absolute limits for the whole workload.
STRESS = {
    'startup': 35000, 'repeat': 35000, 'work': 60000, 'archive': 10000, 'browser': 1000,
    'cpu': 85000, 'peakMiB': 7200, 'groupMiB': 8200, 'idlePaint': 20, 'resize': 80,
    'busyPaint': 4500, 'loopStall': 4000, 'p95Deadline': 5000,
}


def measures(rows):
    first, *repeat = rows
    def typical(read):
        return statistics.median(read(r) for r in rows)
    def idle(r, ops):
        return max(r['paintMs'][k][op]['median'] for k in ('initial', 'after') for op in ops)
    common = dict(startup=first['startupMs'], repeat=statistics.median(r['startupMs'] for r in repeat),
                  cpu=typical(lambda r:r['cpuMs']), peakMiB=max(r['peakMiB'] for r in rows),
                  idlePaint=typical(lambda r:idle(r, ('type','edit','scroll'))),
                  resize=typical(lambda r:idle(r, ('resize',))))
    if not first['count']:
        return dict(**common, reply=typical(lambda r:r['replyMs']), change=typical(lambda r:r['changeMs']))
    return dict(**common, work=typical(lambda r:r['workMs']), groupMiB=typical(lambda r:r['events']['search']['groupMiB']),
                archive=typical(lambda r:r['events']['archive']['ms']), browser=typical(lambda r:r['events']['browser']['ms']),
                busyPaint=typical(lambda r:max(t['max'] for k,v in r['paintMs'].items()
                                               if k not in ('initial','after') for t in v.values())),
                loopStall=typical(lambda r:r['lagMs']['max']), p95Deadline=typical(lambda r:r['deadlineMs']['p95']))


def gate(scale, runs):
    current = measures(runs['bitter'])
    limits = STRESS
    if 'stock' in runs:
        base = measures(runs['stock'])
        limits = {k:min(ceiling, max(base[k]+extra, base[k]*ratio)) for k, (ratio, extra, ceiling) in OVERHEAD.items()}
    assert current.keys() == limits.keys()
    failures = []
    for key, limit in limits.items():
        control = f", stock {base[key]:.2f}" if 'stock' in runs else ''
        print(f'{scale} {key}: {current[key]:.2f}{control}, limit {limit:.2f}', file=sys.stderr)
        if not 0 < current[key] <= limit:
            failures.append(key)
    if failures:
        raise SystemExit('Performance budget exceeded: '+', '.join(failures))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('workload', choices=['compare', *LOADS])
    parser.add_argument('--heap-mib', type=int, help='set Node old space in MiB (default: Node setting for compare, 8192 for stress)')
    parser.add_argument('--check', action='store_true', help='enforce timing and memory budgets')
    args = parser.parse_args()
    if args.heap_mib is None and args.workload == 'stress':
        args.heap_mib = 8192
    if args.heap_mib is not None and args.heap_mib < 1:
        parser.error('--heap-mib must be positive')
    if not __debug__:
        parser.error('run without -O: assertions verify the workload')
    if args.check and args.workload == 'smoke':
        parser.error('--check needs compare or stress')
    with tempfile.TemporaryDirectory() as d:
        data = Path(d)
        if args.workload != 'smoke':
            assert shutil.disk_usage(data).free > 10*1024**3, 'use a disk-backed TMPDIR with 10 GiB free'
        packages = {'bitter':pack(ROOT, data/'bitter')}
        versions = dict(node=subprocess.check_output(['node','-v'],text=True).strip(),
                        pi=json.loads((ROOT/'node_modules/@earendil-works/pi-coding-agent/package.json').read_text())['version'],
                        bitter=json.loads((packages['bitter']/'package.json').read_text())['version'])
        if args.workload == 'compare':
            packages = {'stock':None, **packages}
        for scale in SESSIONS if args.workload == 'compare' else [args.workload]:
            runs = {k:[] for k in packages}
            for n in range({'smoke':1, 'stress':3, 'compare':6}[args.workload]):
                for label in (reversed(packages) if n%2 else packages):
                    with tempfile.TemporaryDirectory(dir=d) as h:
                        row = run(Path(h), scale, label, packages[label], args.heap_mib)
                        runs[label].append(row)
                        print(json.dumps({**row,'run':n+1,'versions':versions},separators=(',',':')),flush=True)
            assert all(row['fixture'] == runs['bitter'][0]['fixture'] for rows in runs.values() for row in rows)
            if args.check:
                gate(scale, runs)


if __name__ == '__main__':
    main()

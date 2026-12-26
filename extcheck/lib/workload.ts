import { latest } from './turn.ts';
// The whole suite at once: subagents, Bash jobs with open pipes, a JavaScript job, history,
// Archive, Browser, the store and messages. No tool is replaced. The model is scripted, and
// every reply is checked, so a run that did less work can't count as a fast one.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { contentText, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import type { Limit, Request, Scenario, Tools } from 'pi-extcheck';
import { load as loadFor } from './load.mjs';

process.env.BITTER_BROWSER_SOCKET = '/tmp/browser.sock';
const PROGRESS = 1024;
const expectedLines = `Array.from({length:${PROGRESS}},(_,n)=>'sample '+n+': checked\\n').join('')`;

interface Options { grows: string; sizes: [number, number] | [number]; limits: Record<string, Limit>; slow?: boolean; timeout?: number; heapMiB?: number }

const scroll = { scroll: /Jump to latest message/ };

export function workload({ heapMiB, ...options }: Options): Scenario {
  // Pi loads one size per process, so this state belongs to one run.
  let root = '', turns = 0, asked = 0, done = 0, started = 0, groupMiB = 0, baseline = { fds: 0, threads: 0 };
  let home = '', entries = 0, bytes = 0, sessionMs = 0;
  const files: string[] = [], inodes = new Set<number>(), browserMs: number[] = [], archiveMs: number[] = [];
  const must = (ok: unknown, what: string) => { if (!ok) throw Error(what); };
  // An export that leaves most of the session out would be fast too.
  const whole = (rows: number, size: number, retained: number) => must(rows >= entries - retained && size > bytes / 4, `incomplete history: ${rows} rows, ${size} bytes`);
  const held = () => ({
    fds: readdirSync('/proc/self/fd').length,
    threads: Number(/^Threads:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))![1]),
  });
  // All jobs are blocked on input here. Shared pages count more than once.
  function group() {
    const children = readFileSync(`/proc/self/task/${process.pid}/children`, 'utf8').split(' ').filter(Boolean);
    let kiB = 0;
    for (const pid of [process.pid, ...children]) {
      try { kiB += Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0); } catch { /* It just finished. */ }
    }
    return kiB / 1024;
  }
  // The page is scripted. Browser still transports the full UTF-8 reply.
  const bridge = createServer(socket => {
    createInterface({ input: socket }).on('line', line => {
      const { id, method } = JSON.parse(line);
      const value = method === 'Runtime.evaluate' ? 'Révision: checked offsets and labels.\n'.repeat(40000) + 'REPORT-LINE-104' : 'unexpected request';
      socket.write(JSON.stringify({ id, result: { result: { type: 'string', value } } }) + '\n');
    });
  });

  async function reader({ messages }: Request, t: Tools) {
    const count = t.size, { jobs } = loadFor(count), readers = Math.max(0, count - Math.min(20, count >> 1));
    const last = latest(messages), text = contentText(last.content);
    const i = Number(contentText(messages.find(m => m.role === 'user').content).split('task-').at(-1));
    must(i >= 0 && i < count, 'unexpected task ID');
    if (last.role === 'user') {
      must(getCurrentTools(messages).some(tool => tool.name === 'archive'), 'reader extensions disabled');
      started++;
      await t.until('launch');
      // Both names for the launch snapshot must share one export, even under contention.
      return i < readers ? t.call('history', { id: i === 1 ? 'parent' : root }) : t.call('processes', {});
    }
    must(!last.isError, `${last.toolName}: ${text.slice(0, 150)}`);
    if (last.toolName === 'history') {
      const { path, count: rows } = JSON.parse(text), info = statSync(path);
      must(!(info.mode & 0o222), 'bad history grant');
      whole(rows, info.size, loadFor(count).retained);
      inodes.add(info.ino);
      files.push(path);
      // Search two whole transcripts at once. The other readers look at the first row.
      if (i === 0) return t.call('bash', { command: `rg -o 'MATCH-HISTORY-PROBE|REPORT-LINE-104|discarded-branch-marker' ${JSON.stringify(path)}` });
      if (i === 1) return t.call('bash', { command: `test $(wc -l < ${JSON.stringify(path)}) -eq ${rows} && echo verified` });
      const fd = openSync(path, 'r'), bytes = Buffer.alloc(65536);
      try { readSync(fd, bytes, 0, bytes.length, 0); } finally { closeSync(fd); }
      const first = JSON.parse(bytes.toString().split('\n')[0]);
      must(first.role === 'assistant' || first.role === 'toolCall', 'history edit');
    }
    if (last.toolName === 'processes') {
      const snap = JSON.parse(text), rows = readFileSync(snap.path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      must(rows.length === snap.count && rows.length >= count + jobs + 2 && rows.some(r => r.id === snap.self && r.parentId === root), 'discovery');
      must(!rows.some(r => r.result || r.outputFile), 'peer result leak');
      if (i === readers) { // One reader floods the session's socket first.
        const session = rows.find(r => r.kind === 'session' && r.id === root), path = realpathSync(session.socket);
        must(session.state === 'working', 'session socket');
        await Promise.all(Array.from({ length: jobs }, async (_, j) => {
          const client = createConnection(path);
          client.end(JSON.stringify({ from: 'sensor-' + j, input: 'révision-' + j }) + '\n');
          await once(client, 'close');
        }));
      }
    }
    if (last.toolName === 'bash') must(text.trim() === (i ? 'verified' : 'MATCH-HISTORY-PROBE\nREPORT-LINE-104'), `history lookup: ${text.slice(0, 120)}`);
    if (last.toolName === 'send') { asked++; return t.call('wait', { messageFrom: root }); }
    if (last.toolName === 'wait') {
      must(JSON.parse(text).message.input === 'answer-' + i, 'mismatched reply');
      done++;
      return t.reply('checked-' + i);
    }
    return t.call('send', { to: root, input: 'question-' + i });
  }

  async function lead({ messages, sessionId }: Request, t: Tools) {
    const count = t.size, { jobs, cuts, retained } = loadFor(count), readers = Math.max(0, count - Math.min(20, count >> 1));
    const last = latest(messages), text = contentText(last.content);
    // Distinguish the current inference from both live calls and the saved history.
    const script = (code: string) => t.call('codemode', { code }, {
      usage: { input: turns, output: 2 * turns, cacheRead: 3 * turns, cacheWrite: 4 * turns },
    });
    root = sessionId;
    turns++;
    if (turns === 1) {
      const prompt = getCurrentSystemPrompt(messages);
      must(prompt.includes('<bitter_pi>') && prompt.includes('Subagents are separate'), 'System prompt');
      // The JavaScript job checks the complete logs on disk, not the results of the wait.
      const audit = `
        await tools.send({to:'${root}',input:'running'});
        const paths=JSON.parse((await tools.wait({messageFrom:'${root}'})).message.input);
        const lines=${expectedLines};
        await Promise.all(paths.map(async (path,i)=>{
          if ((await tools.read({path}))!==lines+'pipe-'+(i+1)+':progress') throw Error('bad log '+i);
        }));
        return 'verified:'+paths.length;`;
      return script(`
      const program = await tools.job_run({code:${JSON.stringify(audit)}});
      store('program',program);
      const agents = await Promise.all(Array.from({length:${count}},(_,i)=>tools.agent_run({
        prompt:'task-'+i,description:'Check '+i,subagent_type:'reader',inherit_context:i<${readers},notify:false})));
      agents.forEach(({id},i)=>store('task-'+i,{id,label:'Révision '+i}));
      const jobs = await Promise.all(Array.from({length:${jobs}},(_,i)=>tools.job_run({
        command:'read -r marker; for ((n=0;n<${PROGRESS};n++)); do echo sample $n: checked; done; printf "pipe-'+i+'%s" "$marker"; exec cat',
        stdin:true})));
      store('agents',agents); store('jobs',jobs);
      if((await tools.wait({messageFrom:program.id})).message?.input!=='running') throw Error('JS job did not start');
      return [agents.length,jobs.length];`);
    }
    must(!last.isError, text.slice(0, 300));
    if (turns === 2) {
      await t.arrived('launch', count);
      groupMiB = group();
      // fixture.mjs charges each tool exchange, 20 verification exchanges and one
      // cache warm per cut. Compute the oracle without scanning the session again.
      const exchanges = (c: number) => 24 + 18 * ((c * 5 + 4) % 9);
      let charges = 0;
      for (let c = 0; c < cuts; c++) charges += exchanges(c) + 21;
      return script(`
      const [a,b] = await Promise.all([tools.processes(),tools.processes()]);
      if (a.count!==b.count || a.count!==${count + jobs + retained + 2}) throw Error('inventory '+a.count);
      const rows=(await tools.bash({command:'grep -c '+JSON.stringify('"accepts":"stdin"')+' '+JSON.stringify(a.path)})).output;
      if (Number(rows)!==${jobs}) throw Error('open pipes: '+rows);
      const start = Date.now();
      const {compactions,usage} = await tools.session();
      const sessionMs = Date.now() - start;
      if (compactions.count!==${cuts} || compactions.last?.tokensBefore!==${90000 + exchanges(cuts - 1) * 500})
        throw Error('wrong compaction totals');
      const matches = (u,live,saved=0) => u && u.input===820*saved+live && u.output===216*saved+2*live &&
        u.cacheRead===8192*saved+3*live && u.cacheWrite===4*live && u.costUsd===0;
      if (!matches(usage.lastInference,2) || !matches(usage.sinceInput.direct,3) ||
          !matches(usage.session.direct,3,${charges}) || usage.session.subagents || usage.sinceInput.subagents)
        throw Error('wrong session usage: '+JSON.stringify(usage));
      const keys=new Map((await tools.store_keys()).map(v=>[v.key,v.chars]));
      if (load('proof')!=='saved' || !keys.has('proof')) throw Error('lost store');
      load('agents').forEach(({id},i)=>{
        const key='task-'+i, value=JSON.stringify({id,label:'Révision '+i});
        if (JSON.stringify(load(key))!==value || keys.get(key)!==key.length+value.length) throw Error('bad store '+key);
      });
      await Promise.all(load('jobs').slice(1).map(({id})=>tools.send({to:id,input:':progress\\n'})));
      const times={}, timed=async(name,work)=>{const from=Date.now(), value=await work; times[name]=Date.now()-from; return value;};
      const [branch,archive,page]=await Promise.all([
        tools.history({}), timed('archive',tools.archive({})),
        timed('browser',tools.browser({method:'Runtime.evaluate',tabId:1,params:{expression:'document.body.innerText',returnByValue:true},file:true}))
      ]);
      // Assemble needles here so the saved script cannot match itself.
      const files=[branch,archive,page].map(f=>JSON.stringify(f.path)).join(' ');
      const found=await tools.bash({command:"rg -l 'REPORT-LINE-10[4]' "+files+' | wc -l'});
      if (archive.count<${cuts}*15 || Number(found.output)!==3) throw Error('report mismatch');
      const path=JSON.stringify(branch.path), marker='MATCH-'+'HISTORY-PROBE', fork='discarded-'+'branch-marker';
      const match=await tools.bash({command:'test $(wc -l < '+path+') -eq '+branch.count+" && rg -o '"+marker+'|'+fork+"' "+path});
      if (match.output.trim()!==marker) throw Error('wrong branch transcript');
      const size=await tools.bash({command:'stat -c %s '+path});
      const evidence=await tools.read({path:'note.txt'});
      await tools.edit({path:'note.txt',edits:[{oldText:'OK',newText:'checked'}]});
      if ((await tools.bash({command:'cat note.txt'})).output.trim()!=='checked') throw Error('bad edit');
      return 'unrelated:'+evidence.trim()+' timings:'+times.archive+','+times.browser+','+sessionMs+' branch:'+branch.count+','+size.output.trim();`);
    }
    if (turns === 3) {
      must(text.includes('unrelated:OK'), text.slice(0, 300));
      const [archive, browser, session] = /timings:([\d.]+),([\d.]+),(\d+) /.exec(text)!.slice(1).map(Number);
      const [rows, size] = /branch:(\d+),(\d+)/.exec(text)!.slice(1).map(Number);
      whole(rows, size, retained);
      archiveMs.push(archive);
      browserMs.push(browser);
      sessionMs = session;
      t.signal('launch');
      return script(`
      const agents=load('agents'), jobs=load('jobs'), program=load('program');
      const received=await Promise.all(agents.map(({id})=>tools.wait({messageFrom:id})));
      if (!received.every((r,i)=>r.message?.input==='question-'+i && r.message.from===agents[i].id)) throw Error('sender mismatch');
      const mail=await Promise.all(jobs.map((_,i)=>tools.wait({messageFrom:'sensor-'+i})));
      if (!mail.every(({message:m},i)=>m?.from==='sensor-'+i && m.input==='révision-'+i) ||
        (await tools.wait({timeout_ms:0})).event!=='timeout') throw Error('missing or duplicate socket mail');
      const stop=await tools.stop({id:jobs[0].id});
      const cancelled=await tools.wait({completionOf:stop.id});
      if(cancelled.results[0].reason!=='cancelled') throw Error('not stopped');
      const deliver=async i=>{
        const ops=[];
        if(i<agents.length)ops.push(tools.send({to:agents[i].id,input:'answer-'+i}));
        if(i&&i<jobs.length)ops.push(tools.send({to:jobs[i].id,input:null}));
        await Promise.all(ops);
      };
      await Promise.all(Array.from({length:Math.max(agents.length,jobs.length)},(_,i)=>deliver(i)));
      const {results}=await tools.wait({completionOf:[...agents,...jobs].map(t=>t.id)});
      if(!agents.every(({id},i)=>results[i].id===id && results[i].state==='completed' && results[i].result==='checked-'+i))
        throw Error('agent result');
      const logs=results.slice(agents.length+1), lines=${expectedLines};
      if(logs.length!==jobs.length-1 || !logs.every((r,i)=>r.exitCode===0 && !r.outputIncomplete && r.outputFile &&
        r.id===jobs[i+1].id && r.output===lines+'pipe-'+(i+1)+':progress')) throw Error('job result');
      await tools.send({to:program.id,input:JSON.stringify(logs.map(r=>r.outputFile))});
      const [audit]=(await tools.wait({completionOf:program.id})).results;
      if(audit.reason!=='completed' || !audit.output.trim().endsWith('verified:'+logs.length)) throw Error('JS job: '+audit.output);
      return 'verified:'+(results.length+1);`);
    }
    must(text.includes(`verified:${count + jobs + 1}`), text.slice(0, 300));
    must(files.length === readers && inodes.size === 1, 'duplicate exports');
    return t.reply('Complete.');
  }

  return {
    ...options,
    accept: [{ finding: 'src/session/info.ts', why: 'the agent asked for the session totals once, through the session tool' }],
    session: 'lib/session.mjs',
    pi: { settings: { defaultTools: ['+codemode'] }, extensions: ['builtin:codemode'], heapMiB },
    files: count => ({
      'project/note.txt': 'OK\n',
      'agent/agents/reader.md': '---\ntools: read, bash\n---\nCheck the evidence.',
      'agent/subagents.json': JSON.stringify({ maxConcurrent: Math.max(10, count), rememberAgents: true }),
    }),
    model: (request, t) => request.agent ? reader(request, t) : lead(request, t),
    async run(t) {
      const start = performance.now(), file = t.session;
      bytes = statSync(file).size;
      entries = Number(execFileSync('wc', ['-l', file], { encoding: 'utf8' }).split(' ')[0]) - 1; // Without the header
      t.check(t.size < 1000 || bytes >= 3_900_000_000 && entries >= 460_000, `the session is too small: ${bytes} bytes, ${entries} entries`);
      const cpu = process.cpuUsage();
      home = t.home;
      baseline = held();
      t.value('start ms', start);
      await new Promise<void>(resolve => bridge.listen(process.env.BITTER_BROWSER_SOCKET, resolve));
      await t.press('pageUp', { shows: /REPORT-LINE-0[4-7]\d/ });
      await t.press('\x1b[1;5F', { shows: /REPORT-LINE-10\d/ });
      await t.typing('typing before', () => t.sleep(3000), scroll);
      const from = performance.now();
      await t.typing('typing while they work', () => t.prompt('exercise'), scroll);
      t.value('work ms', performance.now() - from);
      t.check(turns === 4 && started === t.size && asked === t.size && done === t.size, `settled early: ${started}/${asked}/${done}/${turns}`);
      t.check(readFileSync(`${t.project}/note.txt`, 'utf8') === 'checked\n', 'the note was not edited');
      await t.typing('typing afterwards', () => t.sleep(3000), scroll);
      const used = process.cpuUsage(cpu);
      t.value('session ms', sessionMs);
      t.value('archive ms', archiveMs[0]);
      t.value('browser ms', browserMs[0]);
      t.value('CPU ms', (used.user + used.system) / 1000);
      t.value('peak memory MiB', process.resourceUsage().maxRSS / 1024);
      t.value('memory with all jobs MiB', groupMiB);
      bridge.close();
    },
    exit(t) {
      const now = held(), cache = `${home}/.cache/bitter-pi`, views = `${home}/.cache/pi-global-memory`;
      t.check(!files.some(existsSync), 'history exports remain after exit');
      t.check(!existsSync(cache) || !readdirSync(cache).length, 'exports or logs remain after exit');
      t.check(!existsSync(views) || !readdirSync(views).some(name => name.startsWith('read-')), 'an Archive view outlived the run');
      t.check(now.fds <= baseline.fds + 2, `file descriptors remain open: ${baseline.fds} before, ${now.fds} after`);
      t.check(now.threads <= baseline.threads + 2, `workers still running: ${baseline.threads} threads before, ${now.threads} after`);
    },
  };
}

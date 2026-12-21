// Loaded into a real interactive Pi by terminal.py. No tool implementations or
// queues are replaced. Only the provider and the workload barriers are scripted.
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { appendFileSync, closeSync, existsSync, openSync, readSync, readFileSync, readdirSync, statSync } from 'node:fs';
import {
  contentText,
  fauxProvider,
  fauxAssistantMessage as reply,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai';

export default function probe(pi) {
  const { count, jobs, retained, cuts, readers } = JSON.parse(process.env.PI_TERMINAL_CASE);
  const emit = (event, data = {}) =>
    appendFileSync('events', JSON.stringify({ event, at: performance.now(), ...data }) + '\n');
  const check = (v, reason) => {
    if (!v) throw Error(reason);
  };
  const call = (name, args) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });
  const script = code => call('codemode', { code });
  const f = fauxProvider({ tokenSize: { min: 50000, max: 50000 }, models: [{ id: 'bench', contextWindow: 200000 }] });
  let root,
    phase = 0,
    started = 0,
    done = 0,
    asked = 0,
    timer,
    due;
  const lag = [],
    files = [],
    inodes = new Set(),
    ready = Promise.withResolvers(),
    launch = Promise.withResolvers();
  const now = () => performance.now();
  const usage = () => ({
    rssMiB: process.memoryUsage.rss() / 2 ** 20,
    peakMiB: process.resourceUsage().maxRSS / 1024,
    cpuMs: (process.resourceUsage().userCPUTime + process.resourceUsage().systemCPUTime) / 1000,
    heapMiB: process.memoryUsage().heapUsed / 2 ** 20,
    fds: readdirSync('/proc/self/fd').length,
    availableMiB: process.availableMemory() / 2 ** 20,
    threads: +/^Threads:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))[1],
    bytesWritten: +/^write_bytes:\s+(\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1],
  });
  // The page and the model are scripted. Browser still transports the full
  // UTF-8 reply and Archive still reads the actual saved session in a worker.
  const bridge = createServer(socket => {
    createInterface({ input: socket }).on('line', line => {
      const { id, method } = JSON.parse(line);
      check(method === 'Runtime.evaluate', 'unexpected browser request');
      const value = 'Révision: checked offsets and labels.\n'.repeat(40000) + 'REPORT-LINE-104';
      socket.write(JSON.stringify({ id, result: { result: { type: 'string', value } } }) + '\n');
    });
  });
  pi.on('session_start', async (_, ctx) => {
    if (count) await new Promise(resolve => bridge.listen(process.env.BITTER_BROWSER_SOCKET, resolve));
    check(ctx.sessionManager.getSessionName() === 'Sample review', 'missing session name');
    root = ctx.sessionManager.getSessionId();
    ctx.ui.setWidget('bench', tui => ({ render: () => [`TERMINAL-READY:${tui.terminal.columns}`], invalidate() {} }));
    emit('start', usage());
  });
  // Account for every missed deadline, including the tail of the last turn.
  function sample() {
    const at = now();
    while (due <= at) { lag.push(at - due); due += 5; }
  }
  pi.on('before_agent_start', () => {
    emit('submit');
    due = now() + 5;
    timer = setInterval(sample, 5).unref();
  });
  pi.on('agent_settled', event => {
    if (count && (done !== count || phase !== 4))
      emit('error', { message: `settled early: ${started}/${asked}/${done}/${phase}` });
    clearInterval(timer);
    sample();
    emit('settled', {
      ...usage(),
      started,
      asked,
      done,
      inodes: inodes.size,
      links: files.length,
      lag,
      aborted: event.aborted,
    });
  });
  pi.on('session_shutdown', () => {
    clearInterval(timer);
    if (bridge.listening) bridge.close();
    emit('shutdown', { ...usage(), left: files.filter(existsSync).length });
  });
  const times = new Map();
  pi.on('tool_execution_start', e => {
    if (e.toolName === 'browser' || e.toolName === 'archive') times.set(e.toolCallId, now());
  });
  pi.on('tool_execution_end', e => {
    if (times.has(e.toolCallId)) {
      emit(e.toolName, { ms: now() - times.get(e.toolCallId) });
      times.delete(e.toolCallId);
    }
    if (e.isError) emit('error', { message: `${e.toolName}: ${contentText(e.result.content).slice(0, 300)}` });
  });
  f.setResponses(
    Array(count * 8 + 12).fill(async ({ messages }, opts, _, model) => {
      try {
        await opts.onPayload?.({ messages }, model);
        const last = messages.at(-1),
          text = contentText(last.content);
        if (getCurrentSystemPrompt(messages).includes('<active_agent ')) {
          const i = +contentText(messages.find(m => m.role === 'user').content)
            .split('task-')
            .at(-1);
          check(i >= 0 && i < count, 'unexpected task ID');
          if (last.role === 'user') {
            check(getCurrentTools(messages).some(t => t.name === 'archive'), 'reader extensions disabled');
            if (++started === count) {
              emit('children', usage());
              ready.resolve();
            }
            await launch.promise;
            if (i < readers) return call('history', { id: root });
            return call('processes', {});
          }
          check(!last.isError, `${last.toolName}: ${text.slice(0, 150)}`);
          if (last.toolName === 'history') {
            const { path, count: rows } = JSON.parse(text);
            const info = statSync(path);
            check(rows > 100 && !(info.mode & 0o222), 'bad history grant');
            inodes.add(info.ino);
            files.push(path);
            if (files.length === 1) emit('history', { bytes: info.size, rows, ...usage() });
            // Search two whole transcripts concurrently. The other readers inspect
            // their own first row rather than reading another terabyte of data.
            if (i === 0) return call('bash', { command:
              `rg -o 'MATCH-HISTORY-PROBE|REPORT-LINE-104|discarded-branch-marker' ${JSON.stringify(path)}` });
            if (i === 1) return call('bash', { command: `test $(wc -l < ${JSON.stringify(path)}) -eq ${rows} && echo verified` });
            const fd = openSync(path, 'r');
            const bytes = Buffer.alloc(65536);
            try {
              readSync(fd, bytes, 0, bytes.length, 0);
            } finally {
              closeSync(fd);
            }
            const first = JSON.parse(bytes.toString().split('\n')[0]);
            check(first.role === 'assistant' || first.role === 'toolCall', 'history edit');
          }
          if (last.toolName === 'processes') {
            const snap = JSON.parse(text),
              rows = readFileSync(snap.path, 'utf8').trim().split('\n').map(JSON.parse);
            check(
              rows.length === snap.count &&
                rows.length >= count + jobs + 2 &&
                rows.some(r => r.id === snap.self && r.parentId === root),
              'discovery'
            );
            check(!rows.some(r => r.result || r.outputFile), 'peer result leak');
          }
          if (last.toolName === 'bash') check(text.trim() === (i ? 'verified' : 'MATCH-HISTORY-PROBE\nREPORT-LINE-104'),
            `history lookup: ${text.slice(0, 120)}`);
          if (last.toolName === 'send') {
            if (++asked === count) emit('questions', usage());
            return call('wait', { messageFrom: root });
          }
          if (last.toolName === 'wait') {
            check(JSON.parse(text).message.input === 'answer-' + i, 'mismatched reply');
            done++;
            return reply('checked-' + i);
          }
          return call('send', { to: root, input: 'question-' + i });
        }
        if (!phase++) {
          const declarations = getCurrentTools(messages).map(t => t.name);
          emit('work', { declarations, ...usage() });
          if (!count) return script(`return (await tools.read({path:'note.txt'})).trim()`);
          check(declarations.includes('agent_run') && declarations.includes('job_run'), 'missing tools');
          return script(`
          const program = await tools.job_run({code:"await tools.send({to:'${root}',input:'running'}); return (await tools.wait()).message.input;"});
          store('program',program);
          const agents = await Promise.all(Array.from({length:${count}},(_,i)=>tools.agent_run({
            prompt:'task-'+i,description:'Check '+i,subagent_type:'reader',inherit_context:i<${readers},notify:false})));
          const jobs = await Promise.all(Array.from({length:${jobs}},(_,i)=>tools.job_run({command:'printf pipe-'+i+'; exec cat',stdin:true})));
          store('agents',agents); store('jobs',jobs);
          if((await tools.wait({messageFrom:program.id})).message?.input!=='running') throw Error('JS job did not start');
          return [agents.length,jobs.length];`);
        }
        check(!last.isError, text.slice(0, 300));
        if (!count) {
          check(text.includes('OK'), 'foreground read failed');
          return reply('Complete.');
        }
        if (phase === 2) {
          await ready.promise;
          emit('search', usage());
          return script(`
          const [a,b] = await Promise.all([tools.processes(),tools.processes()]);
          if (a.count!==b.count || a.count!==${count + jobs + retained + 2}) throw Error('inventory '+a.count);
          const rows=(await tools.bash({command:'grep -c '+JSON.stringify('"accepts":"stdin"')+' '+JSON.stringify(a.path)})).output;
          if (Number(rows)!==${jobs}) throw Error('open pipes: '+rows);
          if ((await tools.session()).compactions.count!==${cuts}) throw Error('wrong compaction count');
          if (load('proof')!=='saved' || !(await tools.store_keys()).some(v=>v.key==='proof')) throw Error('lost store');
          await Promise.all(load('jobs').slice(1).map(({id})=>tools.send({to:id,input:':progress'})));
          const [archive,page]=await Promise.all([
            tools.archive({}),
            tools.browser({method:'Runtime.evaluate',tabId:1,params:{expression:'document.body.innerText',returnByValue:true},file:true})
          ]);
          const files=[archive,page].map(f=>JSON.stringify(f.path)).join(' ');
          const found=await tools.bash({command:'rg -l REPORT-LINE-104 '+files+' | wc -l'});
          if (archive.count<${cuts}*15 || Number(found.output)!==2) throw Error('report mismatch');
          const evidence=await tools.read({path:'note.txt'});
          await tools.edit({path:'note.txt',edits:[{oldText:'OK',newText:'checked'}]});
          if ((await tools.bash({command:'cat note.txt'})).output.trim()!=='checked') throw Error('bad edit');
          return 'unrelated:'+evidence.trim();`);
        }
        if (phase === 3) {
          check(text.includes('unrelated:OK'), text.slice(0, 300));
          emit('unrelated', usage());
          launch.resolve();
          return script(`
          const agents=load('agents'), jobs=load('jobs'), program=load('program');
          const received=await Promise.all(agents.map(({id})=>tools.wait({messageFrom:id})));
          if (!received.every((r,i)=>r.message?.input==='question-'+i && r.message.from===agents[i].id)) throw Error('sender mismatch');
          const stop=await tools.stop({id:jobs[0].id});
          const cancelled=await tools.wait({completionOf:stop.id});
          if(cancelled.results[0].reason!=='cancelled') throw Error('not stopped');
          const deliver=async i=>{
            const ops=[];
            if(i<agents.length)ops.push(tools.send({to:agents[i].id,input:'answer-'+i}));
            if(i&&i<jobs.length)ops.push(tools.send({to:jobs[i].id,input:null}));
            await Promise.all(ops);
          };
          await tools.send({to:program.id,input:'verified'});
          await Promise.all(Array.from({length:Math.max(agents.length,jobs.length)},(_,i)=>deliver(i)));
          const results=await tools.wait({completionOf:[...agents,...jobs,program].map(t=>t.id)});
          if(!results.results.at(-1).output?.includes('verified')) throw Error('JS job result');
          if(!agents.every((r,i)=>results.results[i].result==='checked-'+i)) throw Error('agent result');
          if(!jobs.slice(1).every((r,i)=>results.results[i+agents.length+1].output==='pipe-'+(i+1)+':progress')) throw Error('job result');
          return 'verified:'+results.results.length;`);
        }
        check(text.includes(`verified:${count + jobs + 1}`), text.slice(0, 300));
        check(files.length === readers && inodes.size === 1, 'duplicate exports');
        return reply('Complete.');
      } catch (error) {
        emit('error', { message: String(error) });
        return reply('Failed.');
      }
    })
  );
  pi.registerProvider(f.provider);
}

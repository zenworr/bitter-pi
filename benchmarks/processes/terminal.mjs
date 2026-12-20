// Loaded into a real interactive Pi by terminal.py. No tool implementations or
// queues are replaced. Only the provider and the workload barriers are scripted.
import { appendFileSync, closeSync, existsSync, openSync, readSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  contentText,
  fauxProvider,
  fauxAssistantMessage as reply,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai';

export default function probe(pi) {
  const { count, jobs, retained, pattern, readers } = JSON.parse(process.env.PI_TERMINAL_CASE);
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
    began,
    timer,
    prev,
    peak = 0;
  const lag = [],
    files = [],
    inodes = new Set(),
    ready = Promise.withResolvers(),
    launch = Promise.withResolvers();
  const now = () => performance.now();
  const usage = () => ({
    rssMiB: process.memoryUsage.rss() / 2 ** 20,
    heapMiB: process.memoryUsage().heapUsed / 2 ** 20,
    fds: readdirSync('/proc/self/fd').length,
    availableMiB: process.availableMemory() / 2 ** 20,
    threads: +/^Threads:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))[1],
    bytesWritten: +/^write_bytes:\s+(\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1],
  });
  pi.on('session_start', (_, ctx) => {
    root = ctx.sessionManager.getSessionId();
    ctx.ui.setWidget('bench', ['TERMINAL-READY']);
    emit('start', usage());
    prev = now();
    timer = setInterval(() => {
      const at = now();
      lag.push(Math.max(0, at - prev - 5));
      prev = at;
      peak = Math.max(peak, process.memoryUsage.rss());
    }, 5).unref();
  });
  pi.on('agent_settled', event => {
    if (count && (done !== count || phase !== 4))
      emit('error', { message: `settled early: ${started}/${asked}/${done}/${phase}` });
    const cpu = process.cpuUsage(began);
    emit('settled', {
      ...usage(),
      started,
      asked,
      done,
      inodes: inodes.size,
      links: files.length,
      peakMiB: peak / 2 ** 20,
      lag,
      cpuMs: (cpu.user + cpu.system) / 1000,
      aborted: event.aborted,
    });
  });
  pi.on('session_shutdown', () => {
    clearInterval(timer);
    emit('shutdown', { ...usage(), left: files.filter(existsSync).length });
  });
  pi.on('tool_execution_end', e => {
    if (e.isError) emit('error', { message: `${e.toolName}: ${contentText(e.result.content).slice(0, 300)}` });
  });
  f.setResponses(
    Array(count * 8 + 12).fill(async ({ messages }) => {
      try {
        const last = messages.at(-1),
          text = contentText(last.content);
        if (getCurrentSystemPrompt(messages).includes('<active_agent ')) {
          const i = +contentText(messages.find(m => m.role === 'user').content)
            .split('task-')
            .at(-1);
          check(i >= 0 && i < count, 'unexpected task ID');
          if (last.role === 'user') {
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
            if (i < 2) return call('bash', { command: `rg -c 'Inspect sample 2"' ${JSON.stringify(path)}` });
            const fd = openSync(path, 'r');
            const bytes = Buffer.alloc(4096);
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
                rows.length >= count + jobs + 1 &&
                rows.some(r => r.id === snap.self && r.parentId === root),
              'discovery'
            );
            check(!rows.some(r => r.result || r.outputFile), 'peer result leak');
          }
          if (last.toolName === 'bash') check(text.trim() === '1', `history lookup: ${text.slice(0, 120)}`);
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
          began = process.cpuUsage();
          lag.length = 0;
          prev = now();
          const declarations = getCurrentTools(messages).map(t => t.name);
          emit('work', { declarations, ...usage() });
          if (!count) return reply('Complete.');
          return script(`
          const agents = await Promise.all(Array.from({length:${count}},(_,i)=>tools.agent_run({
            prompt:'task-'+i,description:'Check '+i,subagent_type:'reader',inherit_context:i<${readers},notify:false})));
          const jobs = await Promise.all(Array.from({length:${jobs}},(_,i)=>tools.job_run({command:'printf pipe-'+i+'; exec cat',stdin:true})));
          store('agents',agents); store('jobs',jobs);
          return [agents.length,jobs.length];`);
        }
        check(!last.isError, text.slice(0, 300));
        if (phase === 2) {
          await ready.promise;
          emit('search', usage());
          return script(`
          const [a,b] = await Promise.all([tools.processes(),tools.processes()]);
          if (a.count!==b.count || a.count!==${count + jobs + retained + 1}) throw Error('inventory '+a.count);
          const rows=(await tools.bash({command:'grep -c '+JSON.stringify('"accepts":"stdin"')+' '+JSON.stringify(a.path)})).output;
          if (Number(rows)!==${jobs}) throw Error('open pipes: '+rows);
          const evidence=await tools.read({path:'note.txt'});
          return 'unrelated:'+evidence.trim();`);
        }
        if (phase === 3) {
          check(text.includes('unrelated:OK'), text.slice(0, 300));
          emit('unrelated', usage());
          launch.resolve();
          return script(`
          const agents=load('agents'), jobs=load('jobs');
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
          const width=${pattern === 'burst' ? Math.max(count, jobs) : Math.min(10, count)};
          for(let offset=0;offset<Math.max(agents.length,jobs.length);offset+=width){
            await Promise.all(Array.from({length:width},(_,i)=>deliver(offset+i)));
            ${pattern === 'burst' ? '' : "await tools.bash({command:'sleep .05'})"}
          }
          const results=await tools.wait({completionOf:[...agents,...jobs].map(t=>t.id)});
          if(!agents.every((r,i)=>results.results[i].result==='checked-'+i)) throw Error('agent result');
          if(!jobs.slice(1).every((r,i)=>results.results[i+agents.length+1].output==='pipe-'+(i+1))) throw Error('job result');
          return 'verified:'+results.results.length;`);
        }
        check(text.includes(`verified:${count + jobs}`), text.slice(0, 300));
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

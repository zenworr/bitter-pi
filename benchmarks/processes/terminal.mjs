// Loaded into a real interactive Pi by terminal.py. No tool implementations or
// queues are replaced. Only the provider and the workload barriers are scripted.
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { appendFileSync, closeSync, existsSync, openSync, readSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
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
  const indirect = () => [...pi.getActiveTools().filter(name => name === 'browser' || name === 'computer'),
    ...pi.getAllTools().filter(tool => tool.name === 'store_keys').map(tool => tool.name)];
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
  const progress = 1024;
  const expectedLines = `Array.from({length:${progress}},(_,n)=>'sample '+n+': checked\\n').join('')`;
  const times = new Map(), successes = {};
  pi.on('tool_execution_start', e => {
    if (['browser', 'archive', 'history'].includes(e.toolName)) times.set(e.toolCallId, now());
  });
  pi.on('tool_execution_end', e => {
    if (times.has(e.toolCallId)) {
      const ms = now() - times.get(e.toolCallId);
      if (e.toolName === 'history' && !e.isError) {
        const { path, count: rows } = e.result.structuredContent;
        emit('branch', { ms, rows, bytes: statSync(path).size });
      } else emit(e.toolName, { ms });
      times.delete(e.toolCallId);
    }
    if (e.isError) emit('error', { message: `${e.toolName}: ${contentText(e.result.content).slice(0, 300)}` });
    else if (count) successes[e.toolName] = (successes[e.toolName] ?? 0) + 1;
  });
  f.setResponses(
    Array(count * 8 + 12).fill(async ({ messages }, opts, _, model) => {
      try {
        await opts.onPayload?.({ messages }, model);
        // Only the provider sees the turn meter. Never skip over an unexpected result.
        const tail = messages.at(-1);
        const metered = tail.role === 'user' && contentText(tail.content).startsWith('[Pi] ctx ');
        const last = metered ? messages.at(-2) : tail, text = contentText(last.content);
        if (metered) check(last.role === 'toolResult', 'misplaced tool meter');
        if (!count) {
          switch (++phase) {
            case 1:
              emit('work', {
                declarations: getCurrentTools(messages).map(t => t.name),
                system: getCurrentSystemPrompt(messages).includes('You decide how to organize the work'),
                indirect: indirect(),
              });
              return reply('Report reviewed.');
            case 2: return call('read', { path: 'note.txt' });
            case 3:
              check(last.toolName === 'read' && text.trim() === 'OK', 'foreground read failed');
              return call('edit', { path: 'note.txt', edits: [{ oldText: 'OK', newText: 'checked' }] });
            case 4: return call('bash', { command: 'cat note.txt' });
            case 5:
              check(last.toolName === 'bash' && text.trim() === 'checked', 'foreground verification failed');
              return reply('Change verified.');
            default: throw Error('unexpected foreground request');
          }
        }
        const prompt = getCurrentSystemPrompt(messages);
        if (prompt.includes('<active_agent ')) {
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
              snap.depth === 1 && snap.maxDepth === null && snap.slotLimit === Math.max(10, count) &&
                snap.freeSlots === snap.slotLimit - count && rows.length === snap.count &&
                rows.length >= count + jobs + 2 &&
                rows.some(r => r.id === snap.self && r.parentId === root),
              'discovery'
            );
            check(!rows.some(r => r.result || r.outputFile), 'peer result leak');
            // Finish the burst before this reader asks its question. The main
            // script is still waiting for the agents, not for outside mail.
            if (i === readers) {
              const session = rows.find(r => r.kind === 'session' && r.id === root);
              const path = realpathSync(session.socket);
              check(session.state === 'working' && path.startsWith(realpathSync(process.env.TMPDIR) + '/'), 'session socket');
              await Promise.all(Array.from({ length: jobs }, async (_, j) => {
                const client = createConnection(path);
                client.end(JSON.stringify({ from: 'sensor-' + j, input: 'révision-' + j }) + '\n');
                await once(client, 'close');
              }));
            }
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
          emit('work', { declarations, indirect: indirect(), ...usage() });
          check(prompt.startsWith('You are a coding agent running inside Pi.') && prompt.includes('<bitter_pi>') &&
            prompt.includes('Subagents are separate') && prompt.includes('Bash commands or JavaScript programs'), 'System prompt');
          // The JavaScript job audits the complete on-disk logs, not the
          // foreground wait result. Include the pipe marker in every check.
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
            command:'read -r marker; for ((n=0;n<${progress};n++)); do echo sample $n: checked; done; printf "pipe-'+i+'%s" "$marker"; exec cat',
            stdin:true})));
          store('agents',agents); store('jobs',jobs);
          if((await tools.wait({messageFrom:program.id})).message?.input!=='running') throw Error('JS job did not start');
          return [agents.length,jobs.length];`);
        }
        check(!last.isError, text.slice(0, 300));
        if (phase === 2) {
          await ready.promise;
          emit('search', usage());
          return script(`
          const [a,b] = await Promise.all([tools.processes(),tools.processes()]);
          if (![a,b].every(s=>s.depth===0 && s.maxDepth===null && s.slotLimit===${Math.max(10, count)} &&
            s.freeSlots===s.slotLimit-${count})) throw Error('root capacity');
          if (a.count!==b.count || a.count!==${count + jobs + retained + 2}) throw Error('inventory '+a.count);
          const rows=(await tools.bash({command:'grep -c '+JSON.stringify('"accepts":"stdin"')+' '+JSON.stringify(a.path)})).output;
          if (Number(rows)!==${jobs}) throw Error('open pipes: '+rows);
          if ((await tools.session()).compactions.count!==${cuts}) throw Error('wrong compaction count');
          const keys=new Map((await tools.store_keys()).map(v=>[v.key,v.chars]));
          if (load('proof')!=='saved' || !keys.has('proof')) throw Error('lost store');
          load('agents').forEach(({id},i)=>{
            const key='task-'+i, value=JSON.stringify({id,label:'Révision '+i});
            if (JSON.stringify(load(key))!==value || keys.get(key)!==key.length+value.length) throw Error('bad store '+key);
          });
          await Promise.all(load('jobs').slice(1).map(({id})=>tools.send({to:id,input:':progress\\n'})));
          const [branch,archive,page]=await Promise.all([
            tools.history({}), tools.archive({}),
            tools.browser({method:'Runtime.evaluate',tabId:1,params:{expression:'document.body.innerText',returnByValue:true},file:true})
          ]);
          // Assemble needles here so the saved script cannot match itself.
          const files=[branch,archive,page].map(f=>JSON.stringify(f.path)).join(' ');
          const found=await tools.bash({command:"rg -l 'REPORT-LINE-10[4]' "+files+' | wc -l'});
          if (archive.count<${cuts}*15 || Number(found.output)!==3) throw Error('report mismatch');
          const path=JSON.stringify(branch.path), marker='MATCH-'+'HISTORY-PROBE', fork='discarded-'+'branch-marker';
          const match=await tools.bash({command:'test $(wc -l < '+path+') -eq '+branch.count+" && rg -o '"+marker+'|'+fork+"' "+path});
          if (match.output.trim()!==marker) throw Error('wrong branch transcript');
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
        check(text.includes(`verified:${count + jobs + 1}`), text.slice(0, 300));
        check(files.length === readers && inodes.size === 1, 'duplicate exports');
        emit('verified', { promptChars: prompt.length, foregroundTools: successes, storeKeys: count,
          socketMessages: jobs, auditedLogs: jobs - 1, progressLines: (jobs - 1) * progress });
        return reply('Complete.');
      } catch (error) {
        emit('error', { message: String(error) });
        return reply('Failed.');
      }
    })
  );
  pi.registerProvider(f.provider);
}

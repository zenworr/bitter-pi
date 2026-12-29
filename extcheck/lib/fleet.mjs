import { once } from 'node:events';
import { createConnection } from 'node:net';

// Code Mode input becomes part of the measured history. Keep each driver's
// original indentation, including inside the JavaScript job's saved source.
const indent = (code, spaces) => code.replaceAll('\n  ', '\n' + ' '.repeat(spaces));

export function startFleet({ root, count, readers, jobs, progress, expectedLines }, spaces) {
  // Read every finished log independently of the foreground wait results.
  const audit = indent(`
  await tools.send({to:'${root}',input:'running'});
  const paths=JSON.parse((await tools.wait({messageFrom:'${root}'})).message.input);
  const lines=${expectedLines};
  await Promise.all(paths.map(async (path,i)=>{
    if ((await tools.read({path}))!==lines+'pipe-'+(i+1)+':progress') throw Error('bad log '+i);
  }));
  return 'verified:'+paths.length;`, spaces + 2);
  return indent(`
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
  return [agents.length,jobs.length];`, spaces);
}

export function answerAndCollect(spaces) {
  return indent(`
  const deliver=async i=>{
    const ops=[];
    if(i<agents.length)ops.push(tools.send({to:agents[i].id,input:'answer-'+i}));
    if(i&&i<jobs.length)ops.push(tools.send({to:jobs[i].id,input:null}));
    await Promise.all(ops);
  };
  await Promise.all(Array.from({length:Math.max(agents.length,jobs.length)},(_,i)=>deliver(i)));
  const {results}=await tools.wait({completionOf:[...agents,...jobs].map(t=>t.id)});`, spaces).trimStart();
}

export function sendSensors(path, jobs) {
  return Promise.all(Array.from({ length: jobs }, async (_, j) => {
    const client = createConnection(path);
    client.end(JSON.stringify({ from: 'sensor-' + j, input: 'révision-' + j }) + '\n');
    await once(client, 'close');
  }));
}

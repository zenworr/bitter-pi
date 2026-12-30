import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import pkg from '../../package.json' with { type: 'json' };

// A development checkout can hide undeclared imports, broken extension filters and missing files.
test('the bundled Pi CLI loads the packed suite without a build or node_modules', { timeout: 60000 }, t => {
  const root = resolve(import.meta.dirname, '../..');
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bitter-pack-')));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const archive = process.env.BITTER_PI_TARBALL;
  const tarball = archive ? resolve(archive) : execFileSync('npm',
    ['pack', '--silent', '--ignore-scripts', '--pack-destination', cwd], { cwd: root, encoding: 'utf8' }).trim();
  execFileSync('tar', ['xzf', tarball], { cwd });
  const source = join(cwd, 'package');
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert(!existsSync(join(source, 'node_modules')));
  assert(existsSync(join(source, 'src/archive/export.mjs')));
  const browser = join(source, 'src/browser');
  for (const file of ['bitter-browser', 'extension/manifest.json', 'extension/switch.js', 'extension/debugger.js',
    'extension/popup.html', 'extension/popup.js', 'extension/bitter-pi.svg']) assert(existsSync(join(browser, file)), file);
  const manifest = JSON.parse(readFileSync(join(browser, 'extension/manifest.json')));
  assert.equal(manifest.version, pkg.version);
  const off = manifest.action.default_icon;
  const on = Object.fromEntries(Object.keys(off).map(n => [n, `icons/on-${n}.png`]));
  for (const icons of [manifest.icons, off, on]) {
    for (const [size, file] of Object.entries(icons)) {
      const png = readFileSync(join(browser, 'extension', file));
      assert.equal(png.readUInt32BE(16), Number(size));
      assert.equal(png.readUInt32BE(20), Number(size));
    }
  }
  // The desktop launcher runs without Pi. Exercise all three lazy imports from the tarball.
  const launcher = join(source, pkg.bin['bitter-pi']);
  for (const command of ['computer', 'browser', 'connect']) {
    const help = execFileSync(launcher, [command, '--help'], {
      cwd, encoding: 'utf8', env: { HOME: cwd, PATH: process.env.PATH },
    });
    assert(help.includes(`bitter-pi ${command}`), help);
  }
  const cli = join(root, 'node_modules/.bin/pi');
  const probe = join(cwd, 'probe.ts');
  writeFileSync(probe, `import {writeFileSync} from 'node:fs';
    export default pi => pi.on('session_shutdown', () => {
      writeFileSync('loaded.json', JSON.stringify({ active: pi.getActiveTools(),
        commands: pi.getCommands().map(c => c.name), tools: pi.getAllTools().map(t => [t.name,t.exposure]) }));
    });`);
  const tools = ['agent_run', 'job_run', 'processes', 'send', 'wait', 'stop',
    'history', 'archive', 'store_keys', 'session', 'compact', 'browser', 'computer'];
  for (const [extensions, expected] of [
    [undefined, tools],
    [['extensions/browser.ts'], ['browser']],
    [['extensions/computer.ts'], ['computer']],
    [['extensions/agents.ts'], tools.slice(0, 7).filter(t => t !== 'job_run')],
    [['extensions/jobs.ts'], tools.slice(1, 6)],
    [['extensions/jobs.ts', 'extensions/agents.ts'], tools.slice(0, 7)],
    [['extensions/history.ts', 'extensions/agents.ts'], tools.slice(0, 7).filter(t => t !== 'job_run')],
    [['extensions/history.ts'], ['history']],
    [['extensions/session.ts'], ['session', 'compact']],
  ]) {
    writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ packages: [{ source, extensions }], defaultTools: ['+codemode'] }));
    const result = join(cwd, 'loaded.json');
    rmSync(result, { force: true });
    execFileSync(process.execPath, [cli, '--offline', '--mode', 'rpc', '--no-session', '-e', probe], {
      cwd, input: '', timeout: 25000,
      env: { HOME: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    });
    const { commands, tools: registered } = JSON.parse(readFileSync(result));
    const loaded = new Map(registered);
    assert.deepEqual(tools.filter(k => loaded.has(k)), expected);
    for (const name of ['browser', 'computer']) {
      assert.equal(commands.includes(name), expected.includes(name), name);
      if (expected.includes(name)) assert.equal(loaded.get(name), 'direct');
    }
    if (expected.includes('session')) {
      assert.equal(loaded.get('session'), 'direct');
      assert.equal(loaded.get('compact'), 'model-only');
    }
    assert(!loaded.has('SubagentWorkflow'));
    if (!extensions) assert.equal(loaded.get('store_keys'), 'codemode');
  }

  // Explicit paths from three independent checkouts, not one shared module cache.
  const copy = join(cwd,'second'), third = join(cwd,'third');
  cpSync(source,copy,{recursive:true});
  cpSync(source,third,{recursive:true});
  const paths = [join(source,'extensions/agents.ts'),join(copy,'extensions/jobs.ts'),join(third,'extensions/history.ts')];
  const cross = join(cwd,'cross.ts');
  const script = `
    const a=await tools.agent_run({subagent_type:'general-purpose',prompt:'format',description:'review',notify:false});
    const j=await tools.job_run({command:'printf pipe'});
    const {results}=await tools.wait({completionOf:[a.id,j.id]});
    const snapshot=await tools.processes();
    const parent=await tools.history(), child=await tools.history({id:a.id});
    return [snapshot.count,parent.count>0,child.count>0,results[0].result,results[1].output];`;
  writeFileSync(cross, `import { fauxProvider, fauxAssistantMessage as reply, fauxToolCall as call, contentText } from '@earendil-works/pi-ai';
    export default pi => {
      const faux = fauxProvider();
      faux.setResponses([() => reply(call('codemode',{code:${JSON.stringify(script)}}),{stopReason:'toolUse'}),
        () => reply('checked'), ({ messages }) => reply(contentText(messages.at(-1).content))]);
      pi.registerProvider(faux.provider);
    };`);
  writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  for(const order of [paths,paths.toReversed()]) {
    const answer=execFileSync(process.execPath,[cli,'--offline','--no-session','--no-extensions','-e','builtin:codemode',
      ...order.flatMap(p=>['-e',p]),'-e',cross,'--provider','faux','--model','faux-1','--api-key','offline-test-only','-p','cross'], {
      cwd, input:'',encoding:'utf8',timeout:20000,
      env:{HOME:cwd,PATH:process.env.PATH,PI_CODING_AGENT_DIR:cwd,PI_OFFLINE:'1'},
    });
    assert.match(answer,/\[3,true,true,"checked","pipe"\]/);
  }

  // Registration at session_start must honor the CLI's allowlist and exclusions.
  writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ packages: [source] }));
  for (const [args, expected] of [
    [['--no-tools'], []],
    [['--tools', 'browser'], ['browser']],
    [['--exclude-tools', 'browser'], tools.filter(name => name !== 'browser')],
    [['--tools', 'computer'], ['computer']],
    [['--exclude-tools', 'computer'], tools.filter(name => name !== 'computer')],
    [['--tools', 'read,processes,wait,job_run'], ['job_run', 'processes', 'wait']],
    [['--exclude-tools', 'wait,history'], tools.filter(name => !['wait', 'history'].includes(name))],
    [['--exclude-tools', 'job_*'], tools.filter(name => name !== 'job_run')],
    [['--exclude-tools', 'agent_*'], tools.filter(name => name !== 'agent_run')],
    [['--exclude-tools', 'agent,agent_result,job_read'], tools],
  ]) {
    const result = join(cwd, 'loaded.json');
    rmSync(result, { force: true });
    execFileSync(process.execPath, [cli, '--offline', '--mode', 'rpc', '--no-session', '-e', probe, ...args], {
      cwd, input: '', timeout: 25000, stdio: 'pipe',
      env: { HOME: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    });
    const { active, tools: registered } = JSON.parse(readFileSync(result));
    const loaded = new Map(registered);
    assert.deepEqual(tools.filter(k => loaded.has(k)), expected, args.join(' '));
    assert.deepEqual(tools.filter(k => active.includes(k)), expected.filter(k => k !== 'store_keys'), args.join(' '));
  }

  // Check both columns of the prompt comparison against the prompts the packaged CLI actually sends.
  writeFileSync(probe, `import { fauxProvider, fauxAssistantMessage, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
    export default pi => {
      const faux = fauxProvider();
      faux.setResponses([({ messages }) => fauxAssistantMessage(getCurrentSystemPrompt(messages))]);
      pi.registerProvider(faux.provider);
    };`);
  const prompts = [['-extensions/system.ts'], undefined].map(extensions => {
    writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ packages: [{ source, extensions }], defaultTools: ['+codemode'] }));
    return execFileSync(process.execPath, [cli, '--offline', '--no-session', '-nc', '-e', probe,
      '--provider', 'faux', '--model', 'faux-1', '--api-key', 'offline-test-only', '-p', 'probe'], {
      cwd, input: '', encoding: 'utf8', timeout: 25000,
      env: { HOME: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    });
  });
  const section = readFileSync(join(source, 'docs/system.md'), 'utf8').split('## Comparing the prompts\n')[1].split('\n## ')[0];
  const rows = section.split('\n').filter(line => line.startsWith('| ')).slice(2);
  assert(rows.length > 0);
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1);
    assert.equal(cells.length, prompts.length);
    cells.forEach((cell, i) => {
      for (const quote of cell.trim().replaceAll('`', '').split('<br><br>')) {
        if (quote !== '—') assert(prompts[i].includes(quote), quote);
      }
    });
  }

  function runJob(body, extensions, mode = 'on') {
    const code = `const job = await tools.job_run({ code: ${JSON.stringify(body)}, timeoutSeconds: 10 });
      const [result] = (await tools.wait({ completionOf: job.id, timeout_ms: 12000 })).results;
      const file = await tools.processes();
      const row = (await tools.read({ path: file.path })).trim().split('\\n').map(JSON.parse).find(r=>r.id===job.id);
      if (file.count !== 2 || row.id !== job.id || row.outputFile !== result.outputFile) throw Error('job snapshot');
      return result;`;
    writeFileSync(probe, `import { fauxProvider, fauxAssistantMessage as reply, fauxToolCall as call, contentText } from '@earendil-works/pi-ai';
      export default pi => {
        const faux = fauxProvider();
        faux.setResponses([() => reply(call('codemode', {code: ${JSON.stringify(code)}}), {stopReason:'toolUse'}),
          ({messages}) => reply(contentText(messages.findLast(m => m.role === 'toolResult').content))]);
        pi.registerProvider(faux.provider);
      };`);
    writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ packages: [{ source, extensions }],
      defaultTools: ['+codemode'], codemode: { mode } }));
    return execFileSync(process.execPath, [cli, '--offline', '--no-session', '-nc', '-e', probe,
      '--provider', 'faux', '--model', 'faux-1', '--api-key', 'offline-test-only', '-p', 'probe'], {
      cwd, input: '', encoding: 'utf8', timeout: 20000,
      env: { HOME: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    });
  }

  // Resolve the packed references inside a job without connecting to a browser.
  const answer = runJob("return await tools.browser({ method: 'schema' });", ['extensions/jobs.ts', 'extensions/browser.ts']);
  const parseOutput = text => JSON.parse(text.slice(text.indexOf('{')));
  const result = parseOutput(answer);
  assert.equal(result.reason, 'completed', answer);
  const schema = parseOutput(result.output);
  if (process.platform === 'darwin') assert.equal(schema.socket, join(cwd, 'Library/Caches/bitter-browser/control.sock'));
  const references = { browser: 'browser_protocol.json', javascript: 'js_protocol.json', extensions: 'chrome.d.ts' };
  for (const [key, file] of Object.entries(references)) {
    assert.equal(schema[key], join(browser, 'reference', file));
    assert(existsSync(schema[key]), file);
  }

  // Computer's references and desktop sources ship too.
  const desktop = parseOutput(parseOutput(runJob("return await tools.computer({ method: 'schema' });",
    ['extensions/jobs.ts', 'extensions/computer.ts'])).output);
  const manuals = join(source, 'src/computer/reference');
  assert.equal(desktop.protocol, join(manuals, 'protocol.md'));
  assert.equal(resolve(desktop.accessibility['at-spi2']), join(manuals, 'atspi'));
  for (const path of [desktop.protocol, ...Object.values(desktop.accessibility)]) assert(existsSync(path), path);
  assert(readdirSync(desktop.accessibility['at-spi2']).includes('Action.xml'));
  assert.equal(desktop.accessibility.ax, join(manuals, 'ax.md'));
  assert.match(desktop.socket, /bitter-computer\/control\.sock$/);
  assert(existsSync(join(source, 'computer/kde/AppDir/AppRun')));
  assert(existsSync(join(source, 'computer/macos/Sources/App/main.swift')));

  // Cross the model -> Code Mode -> Jobs -> Code Mode boundary with a real
  // late stdio MCP registration. No development dependencies in the package.
  const log = join(cwd, 'reads.jsonl');
  writeFileSync(join(cwd, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: { command: process.execPath,
    args: [join(root, 'test/suite/thread.mjs'), log], exposure: 'codemode' } } }));
  const body = `
    const read = async () => JSON.parse((await tools.mcp__fixture__replies({ key: 'ticket', change: 4 })).content[0].text);
    const seen = new Set((await read()).messages.map(m => m.id));
    for (let i=0; i<5; i++) {
      await tools.sleep({ seconds: .01 });
      const replies = (await read()).messages.filter(m => !seen.has(m.id));
      if (replies.length) return replies;
    }`;
  for (const [mode, extensions] of [['on', ['extensions/jobs.ts']], ['only', undefined]]) {
    rmSync(log, { force: true });
    const answer = runJob(body, extensions, mode);
    assert.match(answer, /"reason":"completed"/);
    assert.match(answer, /new:ticket!/);
    assert.doesNotMatch(answer, /earlier/);
    const reads = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(x => x.key);
    assert.deepEqual(reads.map(e => e.seq), [1, 2, 3, 4]);
    assert.equal(new Set(reads.map(e => e.pid)).size, 1);
  }
});

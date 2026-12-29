// A scripted provider captures exactly what Pi would send to a model.
import { fauxProvider, fauxAssistantMessage as reply, fauxToolCall } from '@earendil-works/pi-ai';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export default function (pi) {
  const mode = process.env.TEST_BROWSER_MODE;
  if (process.env.TEST_DISABLE_CODEMODE === '1') {
    pi.on('session_start', () => pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'codemode')));
  }
  if (process.env.TEST_READ_ONLY === '1') {
    pi.on('before_agent_start', () => pi.setActiveTools(['read']));
  }
  const faux = fauxProvider();
  // Provider IDs are opaque: even direct calls can look like Pi's nested IDs.
  let sequence = 0;
  const call = (name, args) => reply(fauxToolCall(name, args, { id: `provider/${++sequence}` }), { stopReason: 'toolUse' });
  const js = {
    method: 'Runtime.evaluate',
    tabId: 7,
    params: { expression: 'document.title', returnByValue: true },
  };
  const tree = { method: 'Accessibility.getFullAXTree', tabId: 7 };
  const shot = { method: 'Page.captureScreenshot', tabId: 7, params: { format: 'jpeg' } };
  const code = `
    const apiDoc = [await describeTool('browser'), await api('browser')];
    const schema = await tools.browser({method:'schema'});
    const [value, tree] = await Promise.all([
      tools.browser(${JSON.stringify(js)}), tools.browser(${JSON.stringify(tree)})
    ]);
    const failure = args => tools.browser(args).then(() => 'unexpected success', e => e.message);
    const timeout = await failure({method:'tabs.get', params:[7], timeoutMs:50});
    const tab = await tools.browser({method:'tabs.create',params:[{active:false}]});
    const error = await failure({method:'tabs.get', params:[404]});
    image(await tools.browser(${JSON.stringify(shot)}));
    return [apiDoc, schema, value.result.value.length, tree.nodes.length, tab.id, timeout, error];`;
  const steps = {
    direct: [
      { method: 'schema' },
      js,
      tree,
      { method: 'tabs.get', params: [7], file: true },
      { method: 'debugger.events', tabId: 7 },
      { method: 'debugger.events', targetId: 'worker' },
      shot,
    ].map((args) => call('browser', args)),
    nested: [call('codemode', { code })],
    excluded: [],
  }[mode];
  if (mode === 'direct') steps.push(async ({ messages }) => {
    // EOF may arrive separately from the screenshot. Reconnect only once observed.
    const log = messages.findLast(m => m.role === 'toolResult' && m.content[0]?.type === 'text');
    const { path } = JSON.parse(log.content[0].text);
    while (!readFileSync(path, 'utf8').includes('debugger.onDisconnect')) await sleep(5);
    return call('browser', { method: 'tabs.get', params: [8], timeoutMs: 0 });
  });
  faux.setResponses([
    ...steps,
    async ({ messages }) => {
      if (mode === 'direct') {
        // Inspect temporary files before agent_settled removes them.
        const files = {};
        for (const m of messages) {
          if (m.role !== 'toolResult' || m.isError || m.content[0].type !== 'text') continue;
          const { path } = JSON.parse(m.content[0].text);
          if (path) files[path] = readFileSync(path, 'utf8');
        }
        writeFileSync('files.json', JSON.stringify(files));
      }
      writeFileSync('messages.json', JSON.stringify(messages));
      return reply('done');
    },
  ]);
  pi.registerProvider(faux.provider);
}

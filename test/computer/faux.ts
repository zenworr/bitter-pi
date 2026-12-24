// A scripted provider captures exactly what Pi would send to a model.
import { fauxProvider, fauxAssistantMessage as reply, fauxToolCall } from '@earendil-works/pi-ai';
import { readFileSync, writeFileSync } from 'node:fs';

export default function (pi) {
  const used = [];
  pi.events.on('bitter-pi:computer:used', event => { used.push(event); });
  const faux = fauxProvider();
  // Provider IDs are opaque: even direct calls can look like Pi's nested IDs.
  let sequence = 0;
  const call = (name, args) => reply(fauxToolCall(name, args, { id: `provider/${++sequence}` }), { stopReason: 'toolUse' });
  const code = `
    const docs = [await describeTool('computer'), await api('computer')];
    const documented = docs.every(doc => ['capture.sources', 'view.pixels', 'timeoutMs'].every(key => doc.includes(key)));
    const [shot, tree] = await Promise.all([
      tools.computer({ method: 'capture' }), tools.computer({ method: 'atspi.tree' })]);
    image(shot);
    const input = await tools.computer({ method: 'input', params: { view: shot.view, events: [{ type: 'move', x: 0, y: 0 }] } });
    const error = await tools.computer({ method: 'org.a11y.atspi.Action.DoAction', params: { args: [9] } }).catch(e => e.message);
    return [documented, tree.length, input.submitted, error];`;
  const steps = process.env.TEST_COMPUTER_MODE === 'nested' ? [call('codemode', { code })] : [
    { method: 'schema' },
    { method: 'capture' },
    { method: 'capture', file: true },
    { method: 'atspi.tree' },
    { method: 'atspi.subscribe', params: { events: ['object:state-changed:focused'] } },
  ].map(args => call('computer', args));
  faux.setResponses([
    ...steps,
    ({ messages }) => {
      const files = {};
      for (const m of messages) {
        if (m.role !== 'toolResult' || m.toolName !== 'computer') continue;
        const { path } = JSON.parse(m.content.at(-1).text);
        if (path) files[path] = readFileSync(path, 'base64');
      }
      writeFileSync('result.json', JSON.stringify({ messages, files, used }));
      return reply('done');
    },
  ]);
  pi.registerProvider(faux.provider);
}

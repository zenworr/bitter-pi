import { load } from './lib/load.ts';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { SDKScenario, SDKTools } from 'pi-extcheck/sdk';

const remove = { id: 'missing-meter', root: 'A', phase: 'continuation' };
let held: AbortSignal | undefined;

// Neither baseline loads Bitter Pi. A prompt stopped during preparation must not
// reach the provider. Once there, it must be the provider's own signal that fires.
async function cancellation(t: SDKTools, root: 'preflight' | 'held') {
  const host = await t.open(root, () => ({
    extensionFactories: root === 'preflight' ? [pi => {
      pi.on('before_agent_start', () => t.until(root));
    }] : [],
  }));
  let aborted = false;
  host.session.subscribe(event => {
    if (event.type === 'agent_settled') aborted = event.aborted;
  });
  const pending = host.prompt('Cancel this run', root);
  await Promise.race([t.arrived(root), pending]);
  t.check(!host.session.isIdle, `${root}: prompt is still active`);
  if (root === 'held') t.check(held && !held.aborted, 'live provider signal before disposal');
  const closing = host.close();
  if (root === 'preflight') t.signal(root);
  await Promise.all([closing, pending]);
  t.check(aborted, `${root}: prompt settled as aborted`);
  if (root === 'held') {
    t.check(held?.aborted, 'disposal aborted the provider before release');
    t.signal(root);
  }
}

// A dispatched operation can outlive cancellation. Start the new conversation
// without waiting for the old tool to return, then observe both settlements.
async function replace(t: SDKTools, session: ExtensionFactory | undefined, sample: number) {
  const retiring = `retiring-${sample}`, replacement = `replacement-${sample}`;
  const extensions = session ? [session] : [];
  const revoked = Promise.withResolvers<void>();
  let returned = false;
  const old = await t.open(retiring, () => ({
    extensionFactories: extensions, tools: ['deferred'],
    customTools: [{
      name: 'deferred', label: 'Deferred', description: 'A slow read', parameters: { type: 'object', properties: {} },
      async execute(_, _args, signal) {
        if (!signal || signal.aborted) throw Error('Expected a live read');
        signal.addEventListener('abort', () => revoked.resolve(), { once: true });
        await t.until(retiring);
        returned = true;
        return { content: [{ type: 'text', text: 'STALE RESULT' }], details: {} };
      },
    }],
  }));
  const pending = old.prompt('STALE INPUT', retiring);
  await t.arrived(retiring);
  const closing = old.close();
  try {
    const fresh = await t.measure('replacement open', () => t.open(replacement, () => ({
      extensionFactories: extensions, noTools: 'builtin',
    })));
    let answer: Promise<void>;
    await t.measure('first dispatch', async () => {
      answer = fresh.prompt('FRESH INPUT', replacement);
      await t.arrived(replacement);
    });
    await t.measure('delivery', () => { t.signal(replacement); return answer; });
    const delivered = fresh.session.messages.length, last = fresh.session.messages.at(-1);
    t.check(!returned && last?.role === 'assistant' && last.stopReason === 'stop' &&
      fresh.session.getLastAssistantText() === 'FRESH ANSWER', 'fresh answer while the previous read was still held');
    await revoked.promise;
    await t.measure('late settlement', () => { t.signal(retiring); return Promise.all([pending, closing]); });
    t.check(returned, 'previous read settled');
    t.assert(!JSON.stringify(fresh.session.messages).includes('STALE') && fresh.session.messages.length === delivered,
      { id: 'stale-delivery', root: replacement, phase: 'settled' });
    await fresh.close();
  } finally { t.signal(retiring); }
}

// Fresh sessions keep long documents out of the next sample's history.
interface Probe { token: string; bytes: number; calls: number; meter?: boolean }
const probes = new Map<string, Probe>();
async function pair(t: SDKTools, sample: number, stock: boolean, session: ExtensionFactory | undefined) {
  const name = stock ? 'stock' : 'peer';
  const open = async (side: string, bytes: number) => {
    const root = `${stock ? 'stock-' : ''}${side}${sample || ''}`;
    const probe: Probe = { token: `nonce-${side}-${sample}`, bytes, calls: 0 };
    probes.set(root, probe);
    const host = await t.open(root, () => ({
      extensionFactories: !stock && session ? [session] : [],
      systemPrompt: 'Household only', noTools: 'builtin', excludeTools: ['compact', 'session'],
      customTools: [{
        name: 'document', label: 'Document', description: 'Read the document', parameters: { type: 'object', properties: {} },
        async execute() {
          probe.calls++;
          t.assert(probe.calls === 1, { id: 'duplicate-effect', root, phase: 'document' });
          if (side === 'A') await t.until(root);
          return { content: [{ type: 'text', text: probe.token.padEnd(bytes, 'x') }], details: {} };
        },
      }],
    }));
    return { root, probe, host, prompt: () => host.prompt(probe.token, root) };
  };
  const [a, b] = await Promise.all([open('A', t.size), open('B', 32)]);
  const pending = a.prompt();
  await Promise.race([t.arrived(a.root), pending]);
  t.check(a.probe.calls === 1 && !a.host.session.isIdle, 'A is inside its document tool');
  // Schedule B before releasing A. The external clock includes dispatch delay;
  // this doesn't assume B reaches the provider before A finishes.
  const peer = sample ? t.measure(name, b.prompt) : b.prompt();
  t.signal(a.root);
  await Promise.all([pending, peer]);
  const missing: string[] = [];
  for (const { root, host, probe } of [a, b]) {
    const last = host.session.messages.at(-1);
    const complete = last?.role === 'assistant' && last.stopReason === 'stop' && probe.calls === 1 &&
      probe.meter !== undefined && host.session.getLastAssistantText() === `done:${probe.token}`;
    t.check(complete, `${root}: one document and completed continuation`);
    if (stock) t.check(!probe.meter, `${root}: no meter on stock Pi`);
    else if (complete && !probe.meter) missing.push(root);
    probes.delete(root);
    await host.close();
  }
  return missing;
}

export default {
  sizes: [64 * 1024, 2 * 1024 * 1024],
  grows: 'Bytes in A’s document result while B requests a 32-byte document',
  limits: { peer: { worstMs: 90, why: 'Catch a tenth-second interruption of a short in-memory peer request.' } },
  proofs: { remove, stall: { window: 'peer' } },
  async model({ root, run, attempt, kind, signal, messages, tools }, t) {
    t.check(kind === 'main' && run === root, `${root}: attributed root request`);
    if (root.startsWith('retiring-')) {
      t.assert(attempt === 1, { id: 'unexpected-send', root, phase: 'retired' });
      return attempt === 1 ? t.call('deferred', {}, { mayFail: true }) : 'Unexpected follow-up';
    }
    if (root.startsWith('replacement-')) {
      t.assert(attempt === 1 && !JSON.stringify(messages).includes('STALE') && !tools.some(tool => tool.name === 'deferred'),
        { id: 'stale-context', root, phase: 'dispatch' });
      t.check(messages.some(m => m.role === 'user' && t.ai.contentText(m.content) === 'FRESH INPUT'), 'replacement prompt');
      await t.until(root);
      return 'FRESH ANSWER';
    }
    if (root === 'held') {
      t.assert(attempt === 1, { id: 'unexpected-send', root, phase: 'held' });
      held = signal;
      await t.until(root);
      return 'released';
    }
    const probe = probes.get(root);
    if (!probe) {
      t.assert(false, { id: 'unexpected-send', root, phase: root === 'preflight' ? 'preflight' : 'retired' });
      return 'unexpected';
    }
    t.assert(attempt <= 2, { id: 'unexpected-send', root, phase: 'continuation' });
    const users = messages.filter(m => m.role === 'user').map(m => t.ai.contentText(m.content));
    t.check(users[0] === probe.token && tools.map(tool => tool.name).join() === 'document', `${root}: own prompt and tool only`);
    if (attempt === 1) return t.call('document', {});
    const doc = messages.find(m => m.role === 'toolResult' && m.toolName === 'document');
    const text = doc?.content[0]?.text;
    const own = attempt === 2 && !doc?.isError && text?.length === probe.bytes && text.startsWith(probe.token);
    t.check(own, `${root}: own document`);
    if (own) probe.meter = users.some(line => line.startsWith('[Pi] ctx ') && line.includes(' • tools +'));
    return `done:${probe.token}`;
  },
  async run(t) {
    await cancellation(t, 'preflight');
    await cancellation(t, 'held');
    t.check((t.proof === 'remove') === (t.target === null), 'only removal has no target');
    const session = t.target ? (await load(t, 'session')).default : undefined;
    for (let sample = 1; sample <= 6; sample++) await replace(t, session, sample);
    const missing: string[] = [];
    for (let sample = 0; sample <= 6; sample++) {
      for (const stock of sample % 2 ? [false, true] : [true, false]) {
        missing.push(...await pair(t, sample, stock, session));
      }
    }
    // Report the first affected root and retain every completed omission in the detail.
    t.assert(!missing.length, { ...remove, root: missing[0] ?? remove.root }, `No meter at ${missing.join(', ')}`);
  },
} satisfies SDKScenario;

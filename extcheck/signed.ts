import type { Scenario } from 'pi-extcheck';

// Anthropic's checkpoint is a signed block that also carries readable text. It must go back
// byte for byte, and moving to another provider must not cost an extra request.
type Block = Record<string, unknown>;
const signed = (n: number) => ({ type: 'compaction', content: `signed-summary-${n}`, signature: `signature-${n}`, encrypted_content: `sealed-${n}` });
const long = (what: string) => `${what} `.repeat(40).trim();

function stream(id: string, block: Block, stop_reason: string) {
  const text = block.type === 'text';
  const events: { type: string; [key: string]: unknown }[] = [
    { type: 'message_start', message: { id, model: 'claude-haiku-5-5', role: 'assistant', content: [], usage: { input_tokens: 90, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: text ? { type: 'text', text: '' } : { ...block, content: null } },
    { type: 'content_block_delta', index: 0, delta: text ? { type: 'text_delta', text: block.text } : { type: 'compaction_delta', content: block.content } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason }, usage: { input_tokens: 90, output_tokens: 10 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

let other = 0;
export default {
  session: 0,
  pi: {
    env: { ANTHROPIC_API_KEY: 'offline-fixture' },
    settings: { cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 40 } },
  },
  model({ kind, messages }, t) {
    const text = JSON.stringify(messages);
    t.check(kind === 'main' && text.includes('signed-summary-2') && text.includes('second-tail') && !/signature-|sealed-|old-evidence/.test(text), 'the other provider needs the readable text only');
    other++;
    return long('other-reply');
  },
  async run(t) {
    const original = globalThis.fetch, seen: string[] = [];
    let cuts = 0;
    // Pi continues a thread with only the new messages. Check what the server would have in all.
    const threads = new Map<string, any[]>();
    globalThis.fetch = async (url, init) => {
      t.check(new URL(String(url)).origin === 'https://api.anthropic.com', `unexpected endpoint: ${url}`);
      const body = JSON.parse(String(init?.body)), earlier = body.thread?.type === 'continue' ? threads.get(body.thread.previous_message_id) : [];
      if (!earlier) throw Error('continued an unknown thread');
      const messages = [...earlier, ...body.messages], text = JSON.stringify(messages), id = `msg_${threads.size}`;
      const answer = (block: Block, reason: string) => {
        threads.set(id, [...messages, { role: 'assistant', content: [block] }]);
        return stream(id, block, reason);
      };
      const blocks = messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []).filter((b: any) => b.type === 'compaction');
      const last = JSON.stringify(messages.findLast((m: any) => m.role === 'user')), replayed = messages[0].content[0];
      const whole = (n: number) => t.check(blocks.length === 1 && JSON.stringify(replayed) === JSON.stringify(signed(n)) && !text.includes('old-evidence'), `block ${n} was not replayed exactly: ${text.slice(0, 300)}`);
      if (body.compaction) {
        seen.push('cut');
        t.check(body.compaction.type === 'summarize', 'wrong compaction request');
        if (cuts) whole(1); else t.check(text.includes('old-evidence') && !blocks.length, 'the first cut lost the conversation');
        return answer(signed(++cuts), 'compaction');
      }
      const what = /(first|second|third|back|reject|after)-prompt/.exec(last)?.[1];
      t.check(what, `unexpected request: ${last.slice(0, 200)}`);
      if (what === 'reject' && !seen.includes('reject')) {
        whole(2);
        seen.push('reject');
        return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'messages.0.content.0: invalid compaction signature' } }, { status: 400 });
      }
      if (what === 'reject' || what === 'after') t.check(!blocks.length && text.includes('signed-summary-2'), `the retry needs the saved text: ${text.slice(0, 300)}`);
      else if (cuts) whole(cuts);
      seen.push(what === 'reject' ? 'retry' : what!);
      return answer({ type: 'text', text: long(`${what}-tail`) }, 'end_turn');
    };
    try {
      await t.prompt('/model anthropic/claude-haiku-5-5');
      await t.prompt('old-evidence first-prompt');
      await t.prompt('/compact');
      await t.prompt('second-prompt');
      await t.prompt('/compact');
      await t.prompt('third-prompt');
      await t.prompt('/model faux/bench');
      await t.prompt('ask-elsewhere');
      await t.prompt('/model anthropic/claude-haiku-5-5');
      await t.prompt('back-prompt');
      await t.prompt('reject-prompt');
      await t.sees(/reject-tail/);
      await t.prompt('after-prompt');
      t.check(other === 1 && seen.join() === 'first,cut,second,cut,third,back,reject,retry,after', `other requests: ${other}/${seen}`);
    } finally { globalThis.fetch = original; }
  },
} satisfies Scenario;

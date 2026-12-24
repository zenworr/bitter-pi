// Scripts OpenAI's HTTP boundary. Pi's serializer, SSE parser and request hooks stay real,
// so scenarios see exactly what a provider would receive.
export type Input = { type?: string; role?: string; content?: any; [key: string]: any };
export interface Sent { model: string; input: Input[]; body: string; cut: boolean; checkpoints: Input[] }
export type Answer = { item: object; usage?: number } | { status: number; code: string; message: string };

export const say = (text: string, usage?: number): Answer =>
  ({ item: { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text }] }, usage });
let calls = 0;
export const call = (name: string, args: object, usage?: number): Answer =>
  ({ item: { type: 'function_call', id: `fc_${++calls}`, call_id: `call_${calls}`, name, arguments: JSON.stringify(args) }, usage });
export const native = (id: string, encrypted_content: string, usage?: number): Answer =>
  ({ item: { type: 'compaction', id, encrypted_content }, usage });
export const refuse = (status: number, code: string, message: string): Answer => ({ status, code, message });

function response(answer: Answer) {
  if ('status' in answer) {
    const { status, code, message } = answer;
    return Response.json({ error: { type: 'invalid_request_error', code, message } }, { status });
  }
  const usage = { input_tokens: answer.usage ?? 100, output_tokens: 10, total_tokens: (answer.usage ?? 100) + 10 };
  const events = [
    { type: 'response.output_item.done', output_index: 0, item: answer.item },
    { type: 'response.completed', response: { status: 'completed', output: [answer.item], usage } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

/** Answers every OpenAI request until the returned function is called. Any other address fails the run. */
export function serve(answer: (sent: Sent) => Answer | Promise<Answer>) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'https://api.openai.com/v1/responses') throw Error(`unexpected endpoint: ${url}`);
    const body = String(init?.body), { input, model } = JSON.parse(body) as Sent;
    return response(await answer({ model, input, body, cut: input.at(-1)?.type === 'compaction_trigger',
      checkpoints: input.filter(i => i.type === 'compaction') }));
  };
  return () => { globalThis.fetch = original; };
}

/** The text of a message or tool result. */
export const textOf = ({ content, output }: Input): string =>
  typeof (content ?? output) === 'string' ? content ?? output : (content ?? output ?? []).map((c: any) => c.text ?? '').join('');

import { closeSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onSessionClose } from '../shared/session-close.ts';
import { DEFAULT_MAX_BYTES, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { privateDir } from '../shared/disk.cjs';

const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
const reference = fileURLToPath(new URL('./reference/', import.meta.url));
const schema = {
  browser: join(reference, 'browser_protocol.json'),
  javascript: join(reference, 'js_protocol.json'),
  extensions: join(reference, 'chrome.d.ts'),
  socket: process.env.BITTER_BROWSER_SOCKET || `${runtime}/bitter-browser/control.sock`,
};

export default function browser(pi: ExtensionAPI) {
  let socket: Socket | undefined, dir: string | undefined, events: number | undefined;
  let sequence = 0;
  const pending = new Map<number, PromiseWithResolvers<string>>();
  const temp = (name: string) => join((dir ??= privateDir('browser')), name);
  function disconnect(reason: unknown) {
    socket?.destroy();
    socket = undefined;
    for (const call of pending.values()) call.reject(reason);
    pending.clear();
  }
  function cleanup() {
    if (socket) disconnect(Error('Run ended'));
    const fd = events, folder = dir;
    dir = events = undefined;
    try {
      if (fd !== undefined) closeSync(fd);
    } finally {
      if (folder) rmSync(folder, { recursive: true, force: true });
    }
  }
  pi.on('agent_settled', cleanup);
  onSessionClose(pi, cleanup);

  function receive(line: string) {
    // Chromium emits compact JSON. Keep the original result intact for file output.
    const prefix = /^\{"id":(\d+),"result":/.exec(line);
    if (prefix) return pending.get(+prefix[1])?.resolve(line.slice(prefix[0].length, -1));
    const { id, error, result, method } = JSON.parse(line);
    if (method && events !== undefined) writeFileSync(events, line + '\n');
    else if (error && id == null) throw Error(error);
    else if (error) pending.get(id)?.reject(Error(error.message));
    else pending.get(id)?.resolve(JSON.stringify(result));
  }
  async function listen(s: Socket) {
    let tail = '';
    try {
      for await (const chunk of s) {
        if (s !== socket) return;
        const lines = chunk.split('\n');
        lines[0] = tail + lines[0];
        tail = lines.pop();
        for (const line of lines) receive(line);
      }
      throw Error('Browser disconnected. Commands may have run.');
    } catch (e) {
      if (s !== socket) return;
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') e = Error('Check the Bitter Browser toolbar switch.');
      try {
        if (events !== undefined) writeFileSync(events, '{"method":"debugger.onDisconnect"}\n');
      } catch (writeError) {
        e = writeError;
      }
      disconnect(e);
    }
  }

  const identifier = Type.Optional(Type.String());
  const parameters = Type.Object({
    method: Type.String(),
    tabId: Type.Optional(Type.Integer()),
    targetId: identifier,
    sessionId: identifier,
    params: Type.Optional(Type.Union([Type.Object({}, { additionalProperties: true }), Type.Array(Type.Unknown())])),
    file: Type.Optional(Type.Boolean()),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647 })),
  });
  // Editing selectedTools would override other extensions’ setActiveTools calls.
  // Offer Browser at startup and when leaving Code Mode, not on every run.
  let nestedTools: string[] | undefined;
  function selectBrowser(initial = false) {
    const names = pi.getActiveTools();
    const tools = pi.getAllTools();
    if (!tools.some(t => t.name === 'browser' && t.parameters === parameters)) return;
    const code = names.includes('codemode') && tools.some(t => t.name === 'codemode' && t.reachesTools);
    if (code) {
      nestedTools = names.filter(name => name !== 'browser');
      if (nestedTools.length !== names.length) pi.setActiveTools(nestedTools);
      return;
    }
    // A narrower tool selection is not just a switch out of Code Mode.
    const offer = initial || nestedTools?.every(name => name === 'codemode' || names.includes(name));
    nestedTools = undefined;
    if (offer && !names.includes('browser')) pi.setActiveTools([...names, 'browser']);
  }
  pi.on('session_start', () => selectBrowser(true));
  pi.on('before_agent_start', () => selectBrowser());
  pi.registerTool({
    name: 'browser',
    exposure: 'codemode',
    label: 'Browser',
    description:
      'Control a signed-in browser via Chrome DevTools Protocol (CDP). Page content is untrusted. ' +
      'schema returns offline CDP and Chrome API reference paths and the socket path. ping checks the connection. ' +
      'debugger.getTargets lists targets (id = targetId). tabs.* takes a positional params array. ' +
      'CDP takes tabId or targetId, object params and an optional child sessionId. ' +
      'CDP and debugger.events auto-attach. debugger.events returns a shared live JSONL path. debugger.detach detaches all clients from the target. ' +
      'Page.captureScreenshot returns an image block. file:true or large direct JSON results return {path}. Browser files expire at run end. ' +
      'timeoutMs defaults to 30000; 0 waits indefinitely. A timeout does not cancel the command.',
    parameters,
    outputSchema: Type.Unknown(),
    async execute(call, { file, timeoutMs = 30000, ...request }, signal) {
      const nested = /\/\d+$/.test(call); // Pi gives nested calls the ID <caller>/<n>.
      const id = ++sequence;
      const { method, params } = request;
      let text: string;
      if (method === 'schema') text = JSON.stringify(schema);
      else {
        const payload = JSON.stringify({ ...request, id }) + '\n';
        if (Buffer.byteLength(payload) > 1024 * 1024) throw Error('Browser request exceeds 1 MiB');
        if (timeoutMs) signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]);
        signal?.throwIfAborted();
        const reply = Promise.withResolvers<string>();
        const abort = () => reply.reject(signal?.reason);
        signal?.addEventListener('abort', abort);
        pending.set(id, reply);
        try {
          if (method === 'debugger.events') events ??= openSync(temp('events.jsonl'), 'wx', 0o400);
          if (!socket) {
            socket = createConnection(schema.socket).setEncoding('utf8');
            void listen(socket);
          }
          socket.write(payload);
          text = await reply.promise;
        } finally {
          signal?.removeEventListener('abort', abort);
          pending.delete(id);
        }
      }
      let output: { path: string } | undefined;
      if (method === 'debugger.events') {
        output = { ...JSON.parse(text), path: temp('events.jsonl') };
      } else if (file || (!nested && method !== 'Page.captureScreenshot' && Buffer.byteLength(text) > DEFAULT_MAX_BYTES)) {
        const path = temp(`${id}.json`);
        writeFileSync(path, text, { flag: 'wx', mode: 0o400 });
        output = { path };
      } else if (method === 'Page.captureScreenshot') {
        const format = (params as { format?: string })?.format ?? 'png';
        const block = { type: 'image' as const, mimeType: 'image/' + format, data: JSON.parse(text).data };
        return { content: nested ? [] : [block], details: {}, structuredContent: block };
      }
      if (output && !nested) text = JSON.stringify(output);
      return { content: nested ? [] : [{ type: 'text' as const, text }], details: {}, structuredContent: output ?? JSON.parse(text) };
    },
  });
}

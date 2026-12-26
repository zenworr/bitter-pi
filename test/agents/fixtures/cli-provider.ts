import { writeFileSync } from 'node:fs';
import {
  contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolCall, type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

function call(name: string, args: ToolCall['arguments']) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
}

function delegate(prompt: string, notify: boolean) {
  return call('agent_run', { subagent_type: 'general-purpose', description: prompt, prompt, notify });
}

// Sessions share this provider. Route by transcript, never by the order requests arrive.
function reply({ messages }: TranscriptContext) {
  const last = messages.findLast(m => m.role !== 'system' && !(m.role === 'user' && contentText(m.content).startsWith('[Pi] Depth ')));
  if (!last || last.role === 'assistant') throw Error('Expected a task or tool result');
  const text = contentText(last.content).trim();
  if (last.role === 'toolResult') {
    if (last.isError) throw Error(text);
    if (last.toolName === 'bash') return fauxAssistantMessage(text);
    if (last.toolName === 'agent_run') {
      const prompt = messages.find(m=>m.role==='user')!;
      if (['collect', 'delegate again'].includes(contentText(prompt.content))) return call('wait', {completionOf:JSON.parse(text).id});
      return fauxAssistantMessage('started');
    }
    if (last.toolName !== 'wait') throw Error('Unexpected tool: ' + last.toolName);
    if (JSON.parse(text).event === 'timeout') return fauxAssistantMessage('WAIT_TOKEN_25');
    const token = text.match(/\b\w+_TOKEN_\d+\b/)?.[0];
    if (!token) throw Error('Missing child answer: ' + text);
    return fauxAssistantMessage(token);
  }
  // A background receipt is not an answer: only relay the subsequent completion.
  if (text.startsWith('{')) {
    const { state, result } = JSON.parse(text).completion;
    if (state !== 'completed' || typeof result !== 'string') throw Error('Expected inline completion: ' + text);
    const previous = messages.findLast(m => m.role === 'assistant');
    if (!previous || contentText(previous.content) !== 'started') throw Error('Missing initial reply');
    return fauxAssistantMessage(result);
  }

  switch (text) {
    case 'timed wait': return call('wait', { timeout_ms: 400 });
    case 'delegate wait': return delegate('timed wait', true);
    case 'collect': return delegate('answer directly', false);
    case 'answer directly': return fauxAssistantMessage('FG_TOKEN_31');
    case 'background': return delegate('echo background', true);
    case 'json': return delegate('echo json', true);
    case 'nested': return delegate('delegate again', true);
    case 'delegate again': return delegate('echo nested', false);
    // Keep the leaf busy past the parent's initial reply, using Pi's actual bash tool.
    case 'echo background': return call('bash', { command: 'sleep 0.3; echo BG_TOKEN_47' });
    case 'echo json': return call('bash', { command: 'sleep 0.3; echo JSON_TOKEN_84' });
    case 'echo nested': return call('bash', { command: 'sleep 0.3; echo NESTED_TOKEN_58' });
    default: throw Error('Unexpected request: ' + text);
  }
}

export default function (pi: ExtensionAPI) {
  const faux = fauxProvider();
  faux.setResponses(Array(12).fill(reply));
  pi.registerProvider(faux.provider);
  pi.on('session_start', () => {
    if (!pi.getActiveTools().includes('agent_run')) throw Error('Agents did not load');
  });
  pi.on('session_shutdown', ({ reason }) => {
    writeFileSync('shutdown.json', JSON.stringify({ reason, calls: faux.state.callCount }));
  });
}

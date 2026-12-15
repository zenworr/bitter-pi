import { writeFileSync } from 'node:fs';
import {
  contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, type ToolCall, type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

function call(name: string, args: ToolCall['arguments']) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
}

function delegate(prompt: string, background: boolean) {
  return call('Agent', { subagent_type: 'general-purpose', description: prompt, prompt, run_in_background: background });
}

// Sessions share this provider. Route by transcript, never by the order requests arrive.
function reply({ messages }: TranscriptContext) {
  const last = messages.findLast(m => m.role !== 'system');
  if (!last || last.role === 'assistant') throw Error('Expected a task or tool result');
  const text = contentText(last.content).trim();
  if (last.role === 'toolResult') {
    if (last.isError) throw Error(text);
    if (last.toolName === 'bash') return fauxAssistantMessage(text);
    if (last.toolName !== 'Agent') throw Error('Unexpected tool: ' + last.toolName);
    if (text.startsWith('Agent ID:')) return fauxAssistantMessage('started');
    // Foreground results, including the grandchild's, must travel back through Agent.
    const token = text.match(/\b\w+_TOKEN_\d+\b/)?.[0];
    if (!token) throw Error('Missing child answer: ' + text);
    return fauxAssistantMessage(token);
  }
  // A background receipt is not an answer: only relay the subsequent completion.
  if (text.startsWith('{')) {
    const { status, result } = JSON.parse(text);
    if (status !== 'completed' || typeof result !== 'string') throw Error('Expected inline completion: ' + text);
    const previous = messages.findLast(m => m.role === 'assistant');
    if (!previous || contentText(previous.content) !== 'started') throw Error('Missing initial reply');
    return fauxAssistantMessage(result);
  }

  switch (text) {
    case 'foreground': return delegate('answer directly', false);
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
  faux.setResponses(Array(8).fill(reply));
  pi.registerProvider(faux.provider);
  pi.on('session_start', () => {
    if (!pi.getActiveTools().includes('Agent')) throw Error('Agents did not load');
  });
  pi.on('session_shutdown', ({ reason }) => {
    writeFileSync('shutdown.json', JSON.stringify({ reason, calls: faux.state.callCount }));
  });
}

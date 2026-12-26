import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Change Pi's real selection without depending on the terminal's tool picker.
export default function select(pi: ExtensionAPI) {
  let reads = 0;
  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName === 'read' && ++reads === 2) await pi.setModel(ctx.modelRegistry.find('faux', 'other')!);
  });
  pi.registerCommand('select-tools', {
    handler: async names => pi.setActiveTools(names.split(' ')),
  });
  pi.on('before_agent_start', (event) => {
    const { systemPromptOptions } = event;
    if (event.messageType === 'user' && event.prompt === 'temporary override') systemPromptOptions.customPrompt = 'Temporary policy.';
    systemPromptOptions.promptGuidelines.push('Keep local notes.');
  });
}

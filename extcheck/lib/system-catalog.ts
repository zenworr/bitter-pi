import { readFileSync, writeFileSync } from 'node:fs';
import type { ExtensionAPI, NormalizedBuildSystemPromptOptions as Options } from '@earendil-works/pi-coding-agent';

// Many tools with their own hints, as MCP servers and other extensions add. tools.json has the count.
export default function catalog(pi: ExtensionAPI) {
  const count = Number(readFileSync('tools.json', 'utf8'));
  for (let i = 0; i < count; i++) pi.registerTool({
    name: `catalog_${i}`, label: `Catalog ${i}`, description: `Read catalog ${i}.`, parameters: { type: 'object', properties: {} } as any,
    promptSnippet: `Read section ${i} of the catalog`, promptGuidelines: [`Cite catalog ${i} by revision.`, 'Catalog entries are read-only.'],
    async execute() { return { content: [{ type: 'text', text: `section ${i}` }], details: {} }; },
  });
  pi.registerCommand('use-tools', { handler: async names => pi.setActiveTools(names.split(' ')) });

  let options: Options;
  pi.on('before_agent_start', event => {
    options = event.systemPromptOptions;
    if (event.messageType === 'user' && event.prompt === 'temporary override') options.customPrompt = 'Temporary policy.';
  });
  // Microbenchmark only: reread the last request's sections after dispatch. Excludes eager preparation.
  pi.registerCommand('describe-tools', { handler: async () => {
    const from = performance.now();
    let chars = 0;
    for (let i = 0; i < 5; i++) chars = options.customPrompt!.length + options.sections.bitter_pi.length;
    let policies = 0;
    const ms = (performance.now() - from) / 5;
    pi.events.emit('bitter-pi:system:policy', () => { policies++; });
    writeFileSync('described.json', JSON.stringify({ ms, chars, policies }));
  } });
}

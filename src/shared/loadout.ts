import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ToolDefinition, ToolInfo } from '@earendil-works/pi-coding-agent';

// Callers check selection separately; SDK factories need not have a file path.
export function isCodeMode(tool: ToolInfo | undefined): boolean {
  if (tool?.name !== 'codemode' || tool.exposure !== 'model-only' || typeof tool.reachesTools !== 'function') return false;
  const schema = tool.parameters as { properties?: { code?: { type?: string } } };
  return schema.properties?.code?.type === 'string';
}

// Pi loads the real file but reports the configured path, which can include symlinks.
const paths = new Map<string, string>();
export function owns(path: string | undefined, extension: string) {
  if (!path) return false;
  const entry = fileURLToPath(new URL(`../../extensions/${extension}.ts`, import.meta.url));
  if (path === entry) return true;
  if (!paths.has(path)) {
    try { paths.set(path, realpathSync(path)); } catch { return false; }
  }
  return paths.get(path) === entry;
}

const hints = { browser: 'tools.browser (CDP)', computer: 'tools.computer (desktop)' };

// Let Pi select the tools. Hide only the duplicate declaration, not the tool.
// Pi keeps the last replacement description, so each hook must include the other's hint.
export function codeLoadout(pi: ExtensionAPI, self: keyof typeof hints): ToolDefinition['prepareLoadout'] {
  return ({ declared }) => {
    const code = declared.find(tool => tool.name === 'codemode');
    if (!code) return;
    const tools = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
    if (!tools.get('codemode')?.reachesTools) return;
    // In only mode Pi already hides and documents active direct tools.
    if (pi.getSettings().codemode?.mode === 'only') return;
    // Another package may own a tool with the same name.
    const lines = Object.entries(hints).filter(([name]) => name === self ||
      (declared.some(tool => tool.name === name) && owns(tools.get(name)?.sourceInfo.path, name)));
    return {
      hiddenDeclarations: [self],
      descriptions: { codemode: [code.description, ...lines.map(([, hint]) => hint)].join('\n') },
    };
  };
}

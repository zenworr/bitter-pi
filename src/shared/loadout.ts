import type { ExtensionAPI, ToolDefinition, ToolInfo } from '@earendil-works/pi-coding-agent';

// Callers check selection separately; SDK factories need not have a file path.
export function isCodeMode(tool: ToolInfo | undefined): boolean {
  if (tool?.name !== 'codemode' || tool.exposure !== 'model-only' || typeof tool.reachesTools !== 'function') return false;
  const schema = tool.parameters as { type?: string; properties?: { code?: { type?: string } }; required?: string[] };
  return schema.type === 'object' && schema.properties?.code?.type === 'string' &&
    schema.required?.length === 1 && schema.required[0] === 'code';
}

// SDK factories and independent package copies share the symbol, not a path.
// Pi preserves schema identity; the marker stays out of declarations on the wire.
const brand = Symbol.for('bitter-pi');
export function ours<T extends object>(parameters: T, value: true | 'branch-history' = true): T {
  return Object.defineProperty(parameters, brand, { value });
}

export function owns(tool: ToolInfo | undefined): boolean {
  return !!tool && Object.hasOwn(tool.parameters, brand);
}

export function exportsBranch(tool: ToolInfo | undefined): boolean {
  return tool?.name === 'history' && Object.getOwnPropertyDescriptor(tool.parameters, brand)?.value === 'branch-history';
}

// api(name) can resolve a same-named MCP namespace before the tool.
const hints = {
  browser: "tools.browser (Chromium tabs and CDP): describeTool('browser')",
  computer: "tools.computer (desktop and native apps): describeTool('computer')",
};

// Let Pi select the tools. Hide only the duplicate declaration, not the tool.
// Pi keeps the last replacement description, so each hook must include the other's hint.
export function codeLoadout(pi: ExtensionAPI, self: keyof typeof hints): ToolDefinition['prepareLoadout'] {
  return ({ declared }) => {
    const code = declared.find(tool => tool.name === 'codemode');
    if (!code) return;
    const tools = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
    if (!isCodeMode(tools.get('codemode'))) return;
    // In only mode Pi already hides and documents active direct tools.
    if (pi.getSettings().codemode?.mode === 'only') return;
    // Another package may own a tool with the same name.
    const lines = Object.entries(hints).filter(([name]) => name === self ||
      (declared.some(tool => tool.name === name) && owns(tools.get(name))));
    return {
      hiddenDeclarations: [self],
      descriptions: { codemode: [code.description, ...lines.map(([, hint]) => hint)].join('\n') },
    };
  };
}

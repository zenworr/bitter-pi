import { createCodemodeExtension, type CodemodeExtensionOptions, type ExtensionFactory, type ToolInfo } from '@earendil-works/pi-coding-agent';

// Pi exposes the driver schema, not its closed-over models option. The
// stock schema is shared across registrations: annotate a private copy only.
const grant = Symbol.for('bitter-pi:codemode-models');

function marked<T extends object>(schema: T, models: boolean): T {
  return Object.defineProperty({ ...schema }, grant, { value: models });
}

export function createJobCodemode({ models = true, ...options }: CodemodeExtensionOptions = {}): ExtensionFactory {
  const driver = createCodemodeExtension({ ...options, models });
  return pi => driver({ ...pi, registerTool(tool) {
    pi.registerTool({ ...tool, parameters: marked(tool.parameters, models) });
  } });
}

export function jobModels(driver: ToolInfo | undefined, terminal: boolean) {
  if (!driver) return false;
  const explicit = Object.getOwnPropertyDescriptor(driver.parameters, grant);
  // The actual CLI built-in calls createCodemodeExtension() with defaults.
  return explicit ? explicit.value === true : terminal && driver.sourceInfo.path === 'builtin:codemode';
}

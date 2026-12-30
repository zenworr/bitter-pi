import type { SDKTools } from 'pi-extcheck/sdk';

// Exercise the public SDK entry in both forms. t.load resolves .ts to .js in a release.
export function load(t: SDKTools, capability: string) {
  return t.load(`sdk/${capability}.ts`);
}

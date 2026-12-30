// Release checks run slow scenarios off CI. Match pi-extcheck's top-level NAME.ts discovery.
import { readdirSync } from 'node:fs';

const slow = [];
export const regular = [];
for (const file of readdirSync(import.meta.dirname, { withFileTypes: true })) {
  if (!file.isFile() || !file.name.endsWith('.ts') || file.name.endsWith('.d.ts')) continue;
  const scenario = await import(new URL(encodeURIComponent(file.name), import.meta.url));
  (scenario.default.slow ? slow : regular).push(file.name.slice(0, -3));
}
if (import.meta.main) {
  if (!slow.length) throw Error('No slow scenarios');
  console.log(JSON.stringify(slow.sort()));
}

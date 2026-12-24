const file = 'extensions/store.ts';
export default [{
  breaks: 'listings on one branch include keys from another', file, expect: /listing contains keys from the (main|sibling) branch/,
  from: 'const values = new Map<string, unknown>();', to: 'const values: Map<string, unknown> = (globalThis as any).keptValues ??= new Map();',
}, {
  breaks: 'deleted keys stay in the listing', file, expect: /initial listing contains a deleted key/,
  from: 'for (const key of data.delete) values.delete(key);', to: '',
}];

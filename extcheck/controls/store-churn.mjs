const file = 'extensions/store.ts', expect = /strictly deep-equal/;
export default [{
  breaks: 'listings on one branch include keys from another', file, expect,
  from: 'const values = new Map<string, unknown>();', to: 'const values: Map<string, unknown> = (globalThis as any).keptValues ??= new Map();',
}, {
  breaks: 'deleted keys stay in the listing', file, expect,
  from: 'for (const key of data.delete) values.delete(key);', to: '',
}];

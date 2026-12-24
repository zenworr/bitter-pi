export default [{
  breaks: 'two policy listeners answer one request', file: 'extensions/system.ts',
  from: "pi.on('session_shutdown', off);", to: "pi.events.on('bitter-pi:system:policy', reply => reply(policy()));", expect: /expected one System policy reply, got 2/,
}, {
  breaks: 'inactive tools are described', file: 'src/system/index.ts',
  from: 'for (const name of active) {', to: 'for (const name of tools.keys()) {', expect: /while inactive/,
}, {
  breaks: 'all tools are looked up again for each active one', file: 'src/system/index.ts',
  from: 'const builtin = tools.get(name)?.sourceInfo', to: 'const builtin = new Map(pi.getAllTools().map(t => [t.name, t])).get(name)?.sourceInfo',
  expect: /"description reread ms" is too high/,
}];

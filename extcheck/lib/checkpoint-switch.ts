import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function checkpointSwitch(pi: ExtensionAPI) {
  // The HTTP fixture selects the next model while the original request is in flight.
  pi.on('session_start', (_, ctx) => {
    Reflect.set(globalThis, Symbol.for('extcheck:switch-model'), () => pi.setModel(ctx.modelRegistry.find('faux', 'bench')!));
  });
  pi.registerCommand('go-back', {
    async handler(id, ctx) { await ctx.navigateTree(id); },
  });
}

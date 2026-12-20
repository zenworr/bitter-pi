import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// SDK disposal can skip session_shutdown. Its callback is synchronous and
// process-wide, so filter by owner and handle async cleanup failures here.
export function onSessionClose(pi: ExtensionAPI, reset: () => void | Promise<void>) {
  let release: (() => void) | undefined;
  function close() {
    release?.();
    release = undefined;
    return reset();
  }
  pi.on('session_start', (_, ctx) => {
    const owner = ctx.sessionManager.getSessionId();
    release?.();
    release = registerSessionResourceCleanup(id => {
      if (id === undefined || id === owner) close()?.catch(console.error);
    });
  });
  pi.on('session_shutdown', close);
}

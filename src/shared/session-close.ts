import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// SDK disposal can skip session_shutdown. Pi broadcasts it by session ID, but
// several SDK sessions can share one. Only the disposed session's API is stale.
export function onDispose(pi: ExtensionAPI, owner: string | undefined, close: () => void) {
  const release = registerSessionResourceCleanup(id => {
    if (id !== undefined) {
      if (id !== owner) return;
      try { pi.getActiveTools(); return; } catch { /* disposed */ }
    }
    release();
    close();
  });
  return release;
}

// The callback is synchronous, so handle async cleanup failures here.
export function onSessionClose(pi: ExtensionAPI, reset: () => void | Promise<void>) {
  let release: (() => void) | undefined;
  function close() {
    release?.();
    release = undefined;
    return reset();
  }
  pi.on('session_start', (_, ctx) => {
    release?.();
    release = onDispose(pi, ctx.sessionManager.getSessionId(), () => { close()?.catch(console.error); });
  });
  pi.on('session_shutdown', close);
}

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

// Pi supplies a no-op UI in headless mode. Keep diagnostics off the public
// lifecycle bus, and don't let a failed notification replace the original outcome.
export function notify(ctx: ExtensionContext | undefined, message: string, level: 'info' | 'warning' | 'error' = 'warning') {
  try { if (ctx?.hasUI) ctx.ui.notify(message, level); else console.error('Bitter Pi:', message); }
  catch (error) { console.error('Bitter Pi notification failed:', message, error); }
}

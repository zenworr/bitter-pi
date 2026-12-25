// Labels for the popup's list of connected agents. Nothing here authorizes anything.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const alias = /^[0-9a-f]{8}$/;
const unsafe = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}/\\]/u;
function clean(label) {
  if (typeof label !== 'string' || label.length > 1024 || unsafe.test(label)) return '';
  return [...label.trim()].slice(0, 64).join('').trimEnd();
}
// Clients describe themselves. Without a usable ID, a connection stays on its own.
export function identify(client) {
  const known = typeof client?.id === 'string' && uuid.test(client.id);
  const { id, session, name, project, host } = known ? client : {};
  return {
    key: id, name: clean(name) || 'Unknown client', project: clean(project), host: clean(host),
    session: typeof session === 'string' && alias.test(session) ? session : '', run: id?.slice(0, 8) ?? '',
  };
}

// Show only these fixed labels, never the caller's method or parameters.
const labels = [
  [/^debugger\.events$/, 'Listening'],
  [/^(Page\.(captureScreenshot|startScreencast)|tabs\.captureVisibleTab)$/, 'Capturing page'],
  [/^Input\.(dispatchKeyEvent|insertText|imeSetComposition)$/, 'Keyboard input'],
  [/^Input\.(dispatch(Mouse|Touch|Drag)Event|emulateTouchFromMouseEvent|synthesize\w+Gesture)$/, 'Pointer input'],
  [/^Input\./, 'Browser input'],
  // These may read across tabs or the whole profile, not just the current page.
  [/\.(get|query|describe|search|captureSnapshot)/, 'Reading browser data'],
];
export const describe = (method) => labels.find(([pattern]) => pattern.test(method))?.[1] ?? 'Browser action';
export const counter = (action) =>
  action === 'Capturing page' ? 'captures' : action.endsWith(' input') ? 'inputs' : 'calls';

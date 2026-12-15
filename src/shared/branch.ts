import type { ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
type Manager = ExtensionContext['sessionManager'];

// Pi's getBranch materializes the entire path, even for an incremental read.
export function* walk(sm: Manager, leaf: SessionEntry | undefined) {
  for (let e = leaf; e; e = e.parentId ? sm.getEntry(e.parentId) : undefined) yield e;
}
export const ancestors = (sm: Manager) => walk(sm, sm.getLeafEntry());

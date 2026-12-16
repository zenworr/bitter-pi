import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerInfo } from '../src/session/info.ts';
import { registerCompact } from '../src/session/compact.ts';

export default function session(pi: ExtensionAPI) {
  registerInfo(pi);
  registerCompact(pi);
}

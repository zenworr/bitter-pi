import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import checkpoints from '../extensions/checkpoints.ts';

const register: ExtensionFactory = checkpoints;
export default register;

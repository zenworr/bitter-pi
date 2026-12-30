import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import system from '../extensions/system.ts';

const register: ExtensionFactory = system;
export default register;

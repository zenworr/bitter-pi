import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import history from '../extensions/history.ts';

const register: ExtensionFactory = history;
export default register;

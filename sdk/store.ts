import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import store from '../extensions/store.ts';

const register: ExtensionFactory = store;
export default register;

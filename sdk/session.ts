import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import session from '../extensions/session.ts';

const register: ExtensionFactory = session;
export default register;

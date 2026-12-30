import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createBrowser as browser } from '../extensions/browser.ts';

export const createBrowser: (socket: string) => ExtensionFactory = browser;

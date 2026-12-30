import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createComputer as computer } from '../extensions/computer.ts';

export const createComputer: (socket: string) => ExtensionFactory = computer;

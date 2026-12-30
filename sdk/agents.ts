import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { ExecutionInputs } from '../src/shared/inputs.js';
import { createAgents as agents } from '../extensions/agents.ts';

export type { ExecutionInputs, Profile, Settings } from '../src/shared/inputs.js';
export const createAgents: (inputs: ExecutionInputs) => ExtensionFactory = agents;

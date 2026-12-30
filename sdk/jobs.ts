import type { CodemodeExtensionOptions, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { JobInputs } from '../src/shared/inputs.js';
import { createJobCodemode as driver, createJobs as jobs } from '../extensions/jobs.ts';

export type { ExecutionInputs, JobInputs } from '../src/shared/inputs.js';
export const createJobs: (inputs: JobInputs) => ExtensionFactory = jobs;
/** Pi Code Mode with an explicit models grant (default true) inherited by JavaScript jobs. */
export const createJobCodemode: (options?: CodemodeExtensionOptions) => ExtensionFactory = driver;

import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { JobInputs } from '../src/shared/inputs.ts';
import { bindJobs } from '../src/shared/execution.ts';
import { isChild } from '../src/shared/children.ts';
import { registerWorkers } from '../src/shared/workers.ts';
import jobs from '../src/jobs/index.ts';

export { createJobCodemode } from '../src/jobs/codemode.ts';

function install(pi: ExtensionAPI, inputs?: JobInputs) {
  if (isChild(pi)) return;
  registerWorkers(pi, inputs?.settings);
  jobs(pi, inputs);
}

export default function background(pi: ExtensionAPI) {
  install(pi);
}

export function createJobs(inputs: JobInputs): ExtensionFactory {
  const bound = bindJobs(inputs);
  return pi => install(pi, bound);
}

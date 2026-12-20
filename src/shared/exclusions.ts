import { matchesGlob } from 'node:path';
import { parseArgs } from '@earendil-works/pi-coding-agent';

// Translate only names that Pi can no longer match. Pi still resolves its
// own selection, including --tools, defaultTools and current exclusions.
const retired: Record<string, string[]> = {
  agent: ['agent_run'],
  agent_steer: ['send'],
  agent_stop: ['stop'],
  job_cancel: ['stop'],
  agent_result: ['processes', 'wait'],
  job_read: ['processes', 'wait'],
  job_list: ['processes'],
  agent_history: ['history'],
  parent_history: ['history'],
  job_watch: [],
};
export function exclusions(names: string[]) {
  return [
    ...new Set(
      names.flatMap(name => {
        if (!Object.hasOwn(retired, name)) return [name];
        const tools = retired[name];
        if (name !== 'agent' && tools.length)
          console.warn(`Excluding ${name} excludes the shared ${tools.join(', ')} operation(s).`);
        return tools;
      })
    ),
  ];
}
const patterns = parseArgs(process.argv.slice(2)).excludeTools ?? [];
export const legacyExcludes = new Set(
  exclusions(
    Object.keys(retired).filter(name => patterns.some(pattern => /^[\w*]+$/.test(pattern) && matchesGlob(name, pattern)))
  )
);

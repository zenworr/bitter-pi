import { existsSync, readFileSync } from 'node:fs';

// Record every delivery, including duplicates and events with the wrong session ID.
export function observe(channel: string) {
  return { 'agent/extensions/observer.ts': `
    import { appendFileSync } from 'node:fs';
    export default function (pi) {
      pi.events.on(${JSON.stringify(channel)}, data => appendFileSync('notifications.jsonl', JSON.stringify(data) + '\\n'));
    }` };
}

export function notifications(project: string) {
  const file = `${project}/notifications.jsonl`;
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}

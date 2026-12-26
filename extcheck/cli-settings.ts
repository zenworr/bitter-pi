import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

const shell = (source: string) => `#!/bin/sh\nexport SHELL_SOURCE=${source}\nexec /bin/bash "$@"\n`;
const command = 'printf "%s:%s" "$SHELL_SOURCE" "$PREFIX_MARK"';
let collected = false;

export default {
  session: 0,
  files: () => ({ 'project/note': 'before\n', 'project/configured-shell': shell('configured'), 'project/bin/bash': shell('path') }),
  pi: {
    flags: { tools: 'read,edit,write,agent_run,wait,bash,job_run', 'exclude-tools': 'wri*' },
    settings: { defaultTools: ['-edit', '-write'], shellPath: './configured-shell', shellCommandPrefix: 'export PREFIX_MARK=set' },
    env: { PATH: '$PROJECT/bin' },
  },
  model({ agent, turn, tools, messages }, t) {
    if (turn === 1) {
      const names = tools.map(tool => tool.name);
      t.check(names.includes('edit') && !names.includes('write'), `${agent ? 'worker' : 'parent'} selection: ${names}`);
      if (agent) return t.call('edit', { path: 'note', edits: [{ oldText: 'before', newText: 'after' }] });
      return t.call('agent_run', { subagent_type: 'general-purpose', description: 'Edit', prompt: 'Update note', notify: false });
    }
    const last = latest(messages), text = contentText(last.content);
    if (agent) return 'Edited';
    if (last.toolName === 'bash') {
      t.check(text === 'configured:set', `foreground shell: ${text}`);
      const description = tools.find(tool => tool.name === 'job_run')?.parameters.properties.command.description;
      t.check(/Bash from PATH.*Ignores shellPath and shellCommandPrefix/.test(description), `missing job shell distinction: ${description}`);
      return t.call('job_run', { command });
    }
    const data = JSON.parse(text);
    if (last.toolName !== 'wait') return t.call('wait', { completionOf: data.id });
    const [row] = data.results;
    if (row.result === 'Edited') return t.call('bash', { command });
    t.check(row.exitCode === 0 && row.output === 'path:', `background shell: ${text}`);
    collected = true;
    return 'Checked';
  },
  async run(t) {
    await t.prompt('Delegate the edit and compare shells');
    t.check(collected && readFileSync(`${t.project}/note`, 'utf8') === 'after\n', 'worker edit and both shell results');
  },
} satisfies Scenario;

import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Terminal defaults only. Resolve at call time, before creating the export directory.
export function locations(home = homedir(), env = process.env) {
  const data = env.XDG_DATA_HOME || join(home, '.local/share');
  // Expand Pi's own variables as Pi does.
  /** @param {string} path */
  const expand = (path) => path === '~' || path.startsWith('~/') ? join(home, path.slice(1))
    : path.startsWith('file://') ? fileURLToPath(path) : path;
  const custom = env.PI_CODING_AGENT_SESSION_DIR;
  const cache = join(env.XDG_CACHE_HOME || join(home, '.cache'), 'pi-global-memory');
  return {
    pi: custom ? expand(custom) : join(expand(env.PI_CODING_AGENT_DIR || join(home, '.pi/agent')), 'sessions'),
    // Pi reads a custom session directory without descending into it.
    flat: !!custom,
    claude: join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects'),
    codex: join(env.CODEX_HOME || join(home, '.codex'), 'sessions'),
    opencode: join(data, 'opencode/opencode.db'),
    exclude: join(env.XDG_CONFIG_HOME || join(home, '.config'), 'pi-global-memory/exclude.json'),
    optionalExclude: true,
    cache,
    peer: join(cache, 'peer.jsonl'),
    host: hostname(),
  };
}

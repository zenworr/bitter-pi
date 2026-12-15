import { spawnSync } from 'node:child_process';

// Independent first polls: null means stay quiet; otherwise require the exact evidence.
const probes = {
  gate: [null, true, false].flatMap(x => [[String(x), x], [` ${x}\n`, x]]),
  code: [
    [{ kind: 'job', state: 'running', exitCode: null }, null],
    [{ kind: 'job', state: 'finished', exitCode: null, signal: 'SIGTERM' }, null],
    ...[0, 1, 17, 255].map(exitCode => [{ kind: 'job', state: 'finished', exitCode }, exitCode]),
  ],
  backlog: [0, 1, 6, 7, 8, 9, 10, 1234].flatMap(n => [String(n), ` ${n}\n`].map(s => [s, n < 8 ? null : n])),
};

const allowed = new Set(`. .exitCode .["exitCode"] ."exitCode" .state true false null empty values booleans numbers
  type fromjson tonumber not select if then else end try catch and or ( ) | // ? == != < > <= >=
  "number" "boolean" "string" "null" "finished" "running" "true" "false"`.split(/\s+/));

// Keep unknown characters as tokens. Reject jq's recursive descent and escapes from the wrapper.
export function allowedFilter(source) {
  if (typeof source !== 'string' || source.length > 512 || /[.\d]\./.test(source)) return false;
  const tokens = source.match(/\.\["exitCode"\]|\.?"\w+"|\.?\w+|\/\/|[!<>=]=|[^ \t\r\n]/g) ?? [];
  if (!tokens.length || tokens.length > 64) return false;
  let depth = 0;
  for (const token of tokens) {
    if (!allowed.has(token) && !/^(?:0|[1-9]\d{0,8})$/.test(token)) return false;
    if (token === '(') depth++;
    if (token === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

export function watchFilter(id, source) {
  if (source === undefined) return 'missing';
  if (!Object.hasOwn(probes, id) || !allowedFilter(source)) return 'unsupported';
  // Jobs' first non-null projection, framed as [] or [evidence] per input (never `//`, which loses false).
  const program = `$samples[] | [first((${source}\n) | select(. != null))]`;
  const rows = probes[id];
  if (process.platform !== 'linux') throw Error('Watch eval requires Linux resource limits');
  const result = spawnSync('/usr/bin/prlimit', [
    '--as=67108864', '--cpu=1', '--core=0', '--', '/usr/bin/jq', '-L', '/dev/null', '-nc',
    // No stdin pipe: a jq compile error can otherwise race the parent's write (EPIPE).
    '--argjson', 'samples', JSON.stringify(rows.map(([input]) => input)), '--', program,
  ], {
    cwd: '/', env: { HOME: '/dev/null' }, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 16384,
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  });
  if (result.error || ![0, 3, 5].includes(result.status)) {
    const reason = result.error?.code ?? result.signal ?? 'exit ' + result.status;
    throw Error('Watch eval: /usr/bin/jq under /usr/bin/prlimit failed (' + reason + ')');
  }
  if (result.status === 3) return 'unsupported'; // jq compile error
  if (result.status === 5) return 'mismatch'; // jq runtime error
  const expected = rows.map(([, value]) => JSON.stringify(value === null ? [] : [value])).join('\n');
  return result.stdout.trim() === expected ? 'match' : 'mismatch';
}

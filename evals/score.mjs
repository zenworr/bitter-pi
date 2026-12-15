import { isDeepStrictEqual } from 'node:util';
import { Check } from 'typebox/value';

// A narrow spelling allowlist, not a jq interpreter. False and zero are evidence.
function projection(id, source) {
  const q = source.trim().replace(/\s+/g, ' ').replace(/ ?([|()]|>=?|<=?|!=|==|\/\/) ?/g, '$1');
  switch (id) {
    case 'gate':
      return /^(?:fromjson\??|try fromjson(?: catch (?:empty|null))?)(?:\|(?:booleans|values|select\((?:\.!=null|type=="boolean")\)))*$/.test(q);
    case 'code':
      return ['.exitCode', '.exitCode?', '.exitCode//empty', '.exitCode|numbers', '.exitCode|values',
        '.exitCode|select(.!=null)', '.exitCode|select(type=="number")', 'select(.exitCode!=null)|.exitCode',
        'select(.exitCode|type=="number")|.exitCode', 'select(.exitCode|numbers)|.exitCode',
      ].includes(q.replaceAll('.["exitCode"]', '.exitCode'));
    case 'backlog':
      return /^(?:tonumber|fromjson)\??\|(?:select\((?:\.>=8|\.>7|8<=\.|7<\.)\)|if (?:\.>=8|\.>7) then \. else (?:empty|null) end)$/.test(q);
    default: return false;
  }
}

function normalize(name, args) {
  if (name === 'Agent') {
    delete args.description; // UI only; required by the schema
    if (args.resume) {
      delete args.subagent_type; // ignored on resume
      args.resume = args.resume.toLowerCase();
    } else args.subagent_type = args.subagent_type.toLowerCase();
    if (args.isolated === false) delete args.isolated;
    if (args.inherit_context === false) delete args.inherit_context;
    if (args.run_in_background === true) delete args.run_in_background;
  }
  if (name === 'get_subagent_result') {
    if (args.wait === true) args.wait = 'all';
    if (args.wait === false) delete args.wait;
    if (args.wait === undefined && args.timeout_ms === 0) delete args.timeout_ms;
    if (Array.isArray(args.agent_id)) args.agent_id = args.agent_id.map(s => s.toLowerCase()).sort();
  }
  if (typeof args.agent_id === 'string') args.agent_id = args.agent_id.toLowerCase();
  if (name === 'background_list' && args.includeFinished === false) delete args.includeFinished;
  if (name === 'read') {
    args.path = args.path.replace(/^\.\//, '');
    if (args.offset === 1) delete args.offset;
    if (Number.isInteger(args.limit) && args.limit > 0) delete args.limit;
  }
  return args;
}

export function choice({ id, call }, calls, tools) {
  if (calls.length !== 1 || calls[0]?.name !== call.name) return false;
  const valid = (name, args) => {
    const tool = tools.find(t => t.name === name);
    return tool && Check(tool.parameters, args);
  };
  const args = structuredClone(calls[0].arguments);
  if (!valid(call.name, args)) return false;
  if (call.name === 'background_run' || call.name === 'background_watch') {
    if (args.label && /[\x00-\x1f]/.test(args.label)) return false;
    delete args.label;
  }
  const gold = structuredClone(call.arguments);
  if (gold.tool) {
    if (args.tool !== gold.tool || !valid(args.tool, args.args)) return false;
    normalize(args.tool, args.args);
    if (gold.filter) {
      if (!args.filter || !projection(id, args.filter)) return false;
      args.filter = gold.filter;
    }
  }
  if (id === 'dispatch' && ['example/terra', 'example/astra'].includes(args.model)) delete args.model;
  if (args.name && ['terra', 'astra'].includes(id) && /^[a-zA-Z0-9_-]+$/.test(args.name)) delete args.name;
  return isDeepStrictEqual(normalize(call.name, args), normalize(call.name, gold));
}

export function grade(expected, text) {
  let value;
  try { value = JSON.parse(text); } catch { value = null; }
  const malformed = !value || typeof value !== 'object' || Array.isArray(value);
  const fields = Object.keys(expected);
  // Field recall tolerates numeric scalars and surrounding spaces; exactness does not.
  const missed = fields.filter(k => malformed || !Object.hasOwn(value, k) ||
    !['string', 'number'].includes(typeof value[k]) || String(value[k]).trim() !== expected[k]);
  const extra = malformed ? 0 : Object.keys(value).filter(k => !Object.hasOwn(expected, k)).length;
  return { exact: isDeepStrictEqual(value, expected), correct: fields.length - missed.length, total: fields.length,
    missed, extra, malformed };
}

import { isDeepStrictEqual } from 'node:util';
import { Check } from 'typebox/value';
import { validateToolCall } from '@earendil-works/pi-ai';
import { watchFilter } from './watch.mjs';

function normalize(name, args) {
  if (name === 'Agent') {
    delete args.description; // UI only; required by the schema
    if (args.resume) {
      delete args.subagent_type; // ignored on resume
      args.resume = args.resume.toLowerCase();
    } else args.subagent_type = args.subagent_type?.toLowerCase();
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

export function choice(row, calls, tools) {
  return scoreChoice(row, calls, tools).exact;
}

export function scoreChoice({ id, call }, calls, tools) {
  const miss = { exact: false };
  if (calls.length !== 1 || calls[0]?.name !== call.name) return miss;
  const valid = (name, args) => {
    const tool = tools.find(t => t.name === name);
    return tool && Check(tool.parameters, args);
  };
  const args = structuredClone(calls[0].arguments);
  if (!valid(call.name, args)) return miss;
  if (call.name === 'background_run' || call.name === 'background_watch') {
    if (args.label && /[\x00-\x1f]/.test(args.label)) return miss;
    delete args.label;
  }
  const gold = structuredClone(call.arguments);
  if (gold.tool) {
    if (args.tool !== gold.tool) return miss;
    // The nested tool validates its own arguments at poll time. In particular,
    // optional null fields such as read.offset are omitted by Pi, not a miss.
    try { args.args = validateToolCall(tools, { name: args.tool, arguments: args.args }); }
    catch { return miss; }
    normalize(args.tool, args.args);
    if (gold.filter) {
      delete args.filter;
      delete gold.filter;
    }
  }
  if (id === 'dispatch' && ['example/terra', 'example/astra'].includes(args.model)) delete args.model;
  if (args.name && ['terra', 'astra'].includes(id) && /^[a-zA-Z0-9_-]+$/.test(args.name)) delete args.name;
  if (!isDeepStrictEqual(normalize(call.name, args), normalize(call.name, gold))) return miss;
  if (!call.arguments.filter) return { exact: true };
  const filter = watchFilter(id, calls[0].arguments.filter);
  return { exact: filter === 'match', filter };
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
    missed, extra, malformed,
    unknown: missed.filter(k => !malformed && value[k] === 'unknown'),
    contradicted: missed.filter(k => !malformed && ((expected[k] === 'yes' && value[k] === 'no') ||
      (expected[k] === 'no' && value[k] === 'yes'))) };
}

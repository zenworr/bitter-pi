import { isDeepStrictEqual } from 'node:util';
import { Check } from 'typebox/value';

function normalize(name, args) {
  if (name === 'agent') {
    delete args.description; // UI only; required by the schema
    if (args.resume) {
      delete args.subagent_type; // ignored on resume
      args.resume = args.resume.toLowerCase();
    } else args.subagent_type = args.subagent_type?.toLowerCase();
    if (args.isolated === false) delete args.isolated;
    if (args.inherit_context === false) delete args.inherit_context;
    if (args.run_in_background === true) delete args.run_in_background;
  }
  if (name === 'agent_result') {
    if (args.wait === true) args.wait = 'all';
    if (args.wait === false) delete args.wait;
    if (args.wait === undefined && args.timeout_ms === 0) delete args.timeout_ms;
    if (Array.isArray(args.agent_id)) args.agent_id = args.agent_id.map(s => s.toLowerCase()).sort();
  }
  if (typeof args.agent_id === 'string') args.agent_id = args.agent_id.toLowerCase();
  if (name === 'job_list' && args.includeFinished === false) delete args.includeFinished;
  if (name === 'job_run' && args.wakeOnExit === false) delete args.wakeOnExit;
  if (name === 'job_read' && args.cursor === 0) delete args.cursor;
  return args;
}

export function choice({ id, call }, calls, tools) {
  if (calls.length !== 1 || calls[0]?.name !== call.name) return false;
  const tool = tools.find(t => t.name === call.name);
  const args = structuredClone(calls[0].arguments);
  if (!tool || !Check(tool.parameters, args)) return false;
  if (call.name === 'job_read' && args.view !== undefined && args.cursor !== undefined) return false;
  const gold = structuredClone(call.arguments);
  if (call.name === 'job_run') {
    if (args.label && /[\x00-\x1f\x7f-\x9f]/.test(args.label)) return false;
    if (gold.label === undefined) delete args.label;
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
    missed, extra, malformed,
    unknown: missed.filter(k => !malformed && value[k] === 'unknown'),
    contradicted: missed.filter(k => !malformed && ((expected[k] === 'yes' && value[k] === 'no') ||
      (expected[k] === 'no' && value[k] === 'yes'))) };
}

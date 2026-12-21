import { isDeepStrictEqual } from 'node:util';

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

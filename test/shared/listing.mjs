import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export function listing({ path, count }) {
  const text = readFileSync(path, 'utf8');
  const rows = text ? text.trimEnd().split('\n').map(JSON.parse) : [];
  assert.equal(rows.length, count);
  return rows;
}

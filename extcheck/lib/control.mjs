import { stripVTControlCharacters } from 'node:util';

// A broken workflow can prevent measurement. A slowdown needs a verdict on that metric.
export function missedFinding(scenario, { expect, exceeds }, findings) {
  const failure = exceeds && `${scenario}: "${exceeds}" is too high`;
  const actual = [];
  for (const { level, title, details } of findings) {
    if (level !== 'fail' && level !== 'unclear') continue;
    const text = stripVTControlCharacters([title, ...details].join('\n'));
    if (failure ? level === 'fail' && title === failure : text.startsWith(`${scenario}: `) && expect.test(text)) return;
    actual.push(`${level}: ${text}`);
  }
  return `expected ${failure ? `fail: ${failure}` : expect}, got:\n${actual.join('\n').slice(0, 2000)}`;
}

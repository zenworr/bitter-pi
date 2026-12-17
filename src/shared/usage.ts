import type { Usage } from '@earendil-works/pi-ai';

export function add(total: Usage | undefined, delta: Usage) {
  if (!total) return { ...delta, cost: { ...delta.cost } };
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    total[k] += delta[k];
    total.cost[k] += delta.cost[k];
  }
  for (const k of ['reasoning', 'imageOutput', 'cacheWrite1h'] as const) {
    if (delta[k] != null) total[k] = (total[k] ?? 0) + delta[k];
  }
  if (total.cost.totalFromProvider && !delta.cost.totalFromProvider) total.cost.totalFromProvider = false;
  total.totalTokens += delta.totalTokens;
  total.cost.total += delta.cost.total;
  return total;
}

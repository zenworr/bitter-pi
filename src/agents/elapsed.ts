/**
 * `4s`, `12m 43s`, `3h 37m 17s`, `1d 2h 3m`: elapsed time on screens a person
 * reads. Whole seconds
 * under a minute, rounded down; past that the seconds round, carrying upward.
 * Text the model reads keeps `formatMs` (`763.0s`) instead.
 */
export function formatElapsed(ms: number): string {
  const t = Math.max(0, ms);
  if (t < 60_000) return `${Math.floor(t / 1000)}s`;
  let days = Math.floor(t / 86_400_000);
  let hours = Math.floor((t % 86_400_000) / 3_600_000);
  let minutes = Math.floor((t % 3_600_000) / 60_000);
  let seconds = Math.round((t % 60_000) / 1000);
  if (seconds === 60) { seconds = 0; minutes++; }
  if (minutes === 60) { minutes = 0; hours++; }
  if (hours === 24) { hours = 0; days++; }
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * `4s`, `1m05s`, `3h05m`, `1d02h`: the compact two-unit form for list rows,
 * such as fleet rows. Rounded down throughout.
 */
export function formatElapsedCompact(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${pad2(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${pad2(minutes % 60)}m`;
  return `${Math.floor(hours / 24)}d${pad2(hours % 24)}h`;
}

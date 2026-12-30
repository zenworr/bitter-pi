type Timer = { t?: NodeJS.Timeout; cancelled: boolean };

// Node fires delays over ~24.8 days immediately. Chain timers instead.
const MAX = 2 ** 31 - 1;

function later(fn: () => void, ms: number, ref: boolean = false) {
  const h: Timer = { cancelled: false };
  function step(left = Math.max(0, ms)) {
    h.t = setTimeout(() => {
      if (h.cancelled) return;
      left > MAX ? step(left - MAX) : fn();
    }, Math.min(left, MAX));
    if (!ref) h.t.unref();
  }
  step();
  return h;
}

function cancel(h?: Timer) {
  if (!h) return;
  h.cancelled = true;
  clearTimeout(h.t);
}

export { later, cancel };

'use strict';
/** @import { Timer } from './types.ts' */

// Node fires delays over ~24.8 days immediately. Chain timers instead.
const MAX = 2 ** 31 - 1;

/** @param {() => void} fn @param {number} ms @param {boolean} [ref] */
function later(fn, ms, ref = false) {
  /** @type {Timer} */ const h = { cancelled: false };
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

/** @param {Timer} [h] */
function cancel(h) {
  if (!h) return;
  h.cancelled = true;
  clearTimeout(h.t);
}

module.exports = { later, cancel };

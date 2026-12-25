'use strict';
/** @param {number} n */
function bytes(n) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0;
  while (n >= 1024) { n /= 1024; i++; }
  return Number(n.toFixed(1)) + " " + units[i];
}

// Distinguish unlabeled runs without treating arbitrary arguments as display text.
/** @param {unknown} id */
function shortId(id) {
  const match = typeof id === "string" && /^job_([0-9a-f]{6})[0-9a-f]{2}-/i.exec(id);
  return match ? "Job #" + match[1] : "";
}

// Pi keeps reading for a moment after Bash exits. The recorded state stays "draining".
/** @param {string} state */
const stateLabel = state => state === "draining" ? "finishing" : state;

module.exports = { bytes, shortId, stateLabel };

'use strict';
const { homedir } = require('node:os');
const { mkdirSync, mkdtempSync } = require('node:fs');
const { join } = require('node:path');

// /tmp and XDG_RUNTIME_DIR are often tmpfs. Logs and multi-GB transcripts
// belong on the user's cache volume. Each lifetime gets a private directory.
/** @param {string} name */
exports.privateDir = function privateDir(name) {
  const base = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'bitter-pi');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(base, name + '-'));
};

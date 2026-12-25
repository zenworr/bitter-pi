#!/usr/bin/env node
// Desktop setup also works on a machine without Pi.
const [command, ...args] = process.argv.slice(2);
const help = `Usage: bitter-pi <command>

  computer   Set up and open Bitter Computer on this desktop
  browser    Set up Bitter Browser for Chrome, Chromium, Brave or Edge
  connect    Let Pi use this desktop, browser or both over SSH

Run bitter-pi <command> --help for details.`;

try {
  let setup;
  switch (command) {
    case 'computer': setup = await import('../src/computer/setup.mjs'); break;
    case 'browser': setup = await import('../src/browser/setup.mjs'); break;
    case 'connect': setup = await import('../src/shared/connect.mjs'); break;
    case undefined: case '-h': case '--help': console.log(help); break;
    default: throw Error(help);
  }
  if (setup) {
    const message = await setup.run(args);
    if (message) console.log(message);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

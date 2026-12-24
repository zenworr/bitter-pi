// pi-extcheck runs this as: node session.mjs FILE AGENTS
import { load } from './load.mjs';
const [node, script, file, agents] = process.argv;
const { cuts, retained } = load(+agents);
process.argv = [node, script, file, String(cuts), String(retained)];
await import('./fixture.mjs');

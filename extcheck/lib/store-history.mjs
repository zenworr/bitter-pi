// The same store behind more history.
import { createSession } from './store-session.mjs';
const [file, entries] = process.argv.slice(2);
createSession(file, { entries: +entries, commits: 500, keys: 640 });

// More keys and commits in the same length of history.
import { createSession } from './store-session.mjs';
const [file, keys] = process.argv.slice(2);
createSession(file, { entries: 12_000, commits: keys * 8, keys: +keys });

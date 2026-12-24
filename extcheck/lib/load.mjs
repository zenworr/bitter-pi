// What a session with this many subagents contains: saved compactions, saved
// agent results and Bash jobs. A JavaScript job is added to every load.
export const load = agents => agents >= 1000
  ? { cuts: 1800, retained: 8000, jobs: 239 }
  : { cuts: 16, retained: 16, jobs: agents + 1 };

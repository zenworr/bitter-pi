// The source and release have different filenames. Match the precise work
// instead of excusing arbitrary history walks anywhere in a bundled extension.
export const sessionTotals = (why: string) => [
  { finding: ': getEntries copies the list of all entries, 1 time in all', why },
  { finding: ': buildSessionProjection rebuilds the context from the session, 1 time in all', why },
];

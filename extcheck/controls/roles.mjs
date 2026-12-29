export default [
  {
    breaks: 'a profile edit takes effect silently after the caller saw the old entry',
    file: 'src/agents/controls.ts',
    from: '!shown.includes(entry)',
    to: 'false',
    expect: /queued launch did not report the edited profile entry/,
  },
  {
    breaks: 'the launch receipt implies that queued work has already started',
    file: 'src/shared/cards.cjs',
    from: "queued && 'queued at launch'",
    to: 'false',
    expect: /launch must show identity and initial queue state/,
  },
  {
    breaks: 'a narrow panel drops the role instead of secondary counters',
    file: 'src/agents/roster.cjs',
    from: 'const roleSize = space >= 13',
    to: 'const roleSize = width >= 50 && space >= 13',
    expect: /lost profiles on a phone/,
  },
  {
    breaks: 'the profile shows configured extensions even though isolation disables them',
    file: 'src/agents/menu-view.ts',
    from: "k === 'extensions' || k === 'skills'",
    to: "k === 'skills'",
    expect: /profile obscured isolated settings/,
  },
  {
    breaks: 'queued work on another branch looks like it will start normally',
    file: 'src/agents/menu-view.ts',
    from: 'Other branch · return to that branch before a slot opens, or this run will stop.',
    to: 'Other branch',
    expect: /timed out waiting for .*before a slot opens/,
  },
];

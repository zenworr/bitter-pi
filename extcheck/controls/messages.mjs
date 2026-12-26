const file = 'src/shared/cards.cjs';
export default [
  {
    breaks: 'wait shows the incoming reply before expansion',
    file,
    from: '`From ${label(sender)',
    to: '`From ${label(m.input)} ${label(sender)',
    expect: /wrong direct message heading or preview/,
  },
  {
    breaks: 'automatic mail loses the preview',
    file,
    from: ': ${label(row.input)}',
    to: '',
    expect: /wrong automatic message heading or preview/,
  },
  {
    breaks: 'only the error count identifies a failed check in a batch',
    file,
    from: 'if (failures.length === 1) return oneError',
    to: 'if (false) return oneError',
    expect: /missing failed check in notification/,
  },
  {
    breaks: 'collecting a group omits the failing check',
    file,
    from: 'if (failure && !expanded) return oneError',
    to: 'if (false) return oneError',
    expect: /missing failed check in wait/,
  },
  {
    breaks: 'an omitted answer has no route to the agent inspector',
    file,
    from: 'Answer omitted · see /agents',
    to: 'Answer omitted',
    expect: /missing agent inspector/,
  },
  {
    breaks: 'shortened output has no route to the job inspector',
    file,
    from: 'Output shortened · see /jobs',
    to: 'Output shortened',
    expect: /missing job inspector/,
  },
];

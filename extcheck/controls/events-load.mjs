export default [
  {
    breaks: 'a burst reports each job completion twice',
    file: 'src/jobs/controller.ts',
    from: 'pi.events.emit(END, end);',
    to: 'pi.events.emit(END, end); pi.events.emit(END, end);',
    expect: /unexpected or repeated end/,
  },
];

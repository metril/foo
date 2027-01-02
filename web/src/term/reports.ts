// What xterm.js sends that nobody typed, as far as it gets past `queries.ts`:
// focus reports, which it also sends while it reads output, and the colours
// asked for beside ones being set.

const REPORT = /^\x1b(\[[IO]|\](4;\d+|1[012]);rgb:[\da-f/]+(\x1b\\|\x07))$/;

export const isReport = (data: string) => REPORT.test(data);

export const FOCUS_IN = "\x1b[I";
export const FOCUS_OUT = "\x1b[O";

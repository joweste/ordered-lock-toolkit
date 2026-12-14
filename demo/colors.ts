/**
 * Minimal ANSI color helpers for the demo's console output. No dependency
 * on an external "chalk"-style package for something this small.
 */
const isColorSupported = process.stdout.isTTY === true || process.env.FORCE_COLOR === '1';

function wrap(code: string): (text: string) => string {
  return (text: string) => (isColorSupported ? `\u001b[${code}m${text}\u001b[0m` : text);
}

export const color = {
  green: wrap('32'),
  red: wrap('31'),
  yellow: wrap('33'),
  cyan: wrap('36'),
  gray: wrap('90'),
  bold: wrap('1'),
  magenta: wrap('35'),
};

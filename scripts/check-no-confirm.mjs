// Fails when src/ calls window.confirm directly. In the desktop app the dialog plugin replaces window.confirm
// with an async function, so `if (!confirm(…)) return` tests a Promise (always truthy) and never asks.
// Use `await confirmAsync(…)` from src/confirmDialog.ts instead.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RULES = [
  [/(^|[^\w.$])confirm\s*\(/, 'confirm(…)'],
  [/\b(window|globalThis|self)\.confirm\b/, 'window.confirm'],
];

const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|mjs)$/.test(name) && !/\.d\.ts$/.test(name)) files.push(p);
  }
};
walk(join(ROOT, 'src'));

const problems = [];
for (const file of files) {
  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    const code = line.trim();
    if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
    const bare = line.replace(/\/\/.*$/, '');
    for (const [re, what] of RULES) {
      if (re.test(bare)) problems.push(`${relative(ROOT, file).split(sep).join('/')}:${i + 1}: ${what}`);
    }
  });
}

if (problems.length) {
  console.error('Direct confirm() is not allowed (async in the desktop app); use confirmAsync from src/confirmDialog.ts:');
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}
console.log(`check-no-confirm: ${files.length} files clean`);

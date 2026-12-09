import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const required = [
  'public/vendor/katex/katex.min.js',
  'public/vendor/katex/katex.min.css',
  'public/vendor/mermaid/mermaid.min.js',
];
for (const rel of required) {
  if (!existsSync(resolve(root, rel))) {
    throw new Error(`Missing local offline editor asset: ${rel}`);
  }
}

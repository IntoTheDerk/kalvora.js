import { statSync } from 'node:fs';
import { join } from 'node:path';

const requiredFiles = [
  'index.js', 'index.d.ts', 'index.mjs', 'index.cjs',
  'wallet.js', 'wallet.d.ts', 'native.js', 'native.d.ts'
];

export function checkBuildFiles(distDir: string) {
  return requiredFiles.map(file => {
    const stats = statSync(join(distDir, file), { throwIfNoEntry: false });
    if (!stats) return { file, error: 'missing' };
    if (!stats.isFile()) return { file, error: 'not a regular file' };
    if (!stats.size) return { file, error: 'empty' };
    return { file, error: null };
  });
}

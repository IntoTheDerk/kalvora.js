import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { checkBuildFiles } from '../../scripts/build-files.js';

it('checks every build output, including the wallet entry and declarations', () => {
  const dist = mkdtempSync(join(tmpdir(), 'kalvora-build-files-'));
  try {
    const files = [
      'index.js', 'index.d.ts', 'index.mjs', 'index.cjs',
      'wallet.js', 'wallet.d.ts', 'native.js', 'native.d.ts'
    ];
    for (const file of files) writeFileSync(join(dist, file), 'output');
    expect(checkBuildFiles(dist)).toEqual(files.map(file => ({ file, error: null })));

    rmSync(join(dist, 'index.d.ts'));
    writeFileSync(join(dist, 'wallet.js'), '');
    const dir = join(dist, 'wallet.d.ts');
    rmSync(dir);
    mkdirSync(dir);
    writeFileSync(join(dir, 'stub'), 'output');
    expect(checkBuildFiles(dist).filter(result => result.error)).toEqual([
      { file: 'index.d.ts', error: 'missing' },
      { file: 'wallet.js', error: 'empty' },
      { file: 'wallet.d.ts', error: 'not a regular file' }
    ]);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

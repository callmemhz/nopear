import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { prepareLocalAppDeployArgs } from './app-bundler';

describe('Worker local app_deploy bundler (prepareLocalAppDeployArgs)', () => {
  it('packs nested publicDir assets, skips .env/symlinks, and bundles multi-file TypeScript apiEntry via esbuild', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-app-bundler-'));
    try {
      mkdirSync(join(dir, 'dist/assets'), { recursive: true });
      mkdirSync(join(dir, 'api/lib'), { recursive: true });

      writeFileSync(join(dir, 'dist/index.html'), '<!doctype html><h1>Hello</h1>', 'utf8');
      writeFileSync(join(dir, 'dist/assets/app.js'), 'console.log("hi");', 'utf8');
      writeFileSync(join(dir, 'dist/.env'), 'SECRET=should-never-pack', 'utf8');
      writeFileSync(join(dir, 'dist/.env.production'), 'SECRET2=should-never-pack', 'utf8');
      writeFileSync(join(dir, 'outside.txt'), 'outside', 'utf8');
      symlinkSync(join(dir, 'outside.txt'), join(dir, 'dist/leak.txt'));

      writeFileSync(
        join(dir, 'api/lib/math.ts'),
        'export function double(n: number): number { return n * 2; }',
        'utf8',
      );
      writeFileSync(
        join(dir, 'api/index.ts'),
        `import { double } from './lib/math';
         export default {
           async fetch(_req: Request): Promise<Response> {
             return Response.json({ value: double(21) });
           }
         };`,
        'utf8',
      );

      const out = await prepareLocalAppDeployArgs(
        {
          slug: 'calc-app',
          title: 'Calc',
          publicDir: './dist',
          apiEntry: './api/index.ts',
          visibility: 'public',
        },
        dir,
      );

      assert.equal(out.publicDir, undefined);
      assert.equal(out.apiEntry, undefined);
      assert.equal(typeof out.bundleBase64, 'string');

      const unpacked = JSON.parse(gunzipSync(Buffer.from(String(out.bundleBase64), 'base64')).toString('utf8')) as {
        v: number;
        files: Array<{ path: string; b64: string }>;
        apiCode?: string;
      };
      assert.equal(unpacked.v, 1);
      assert.deepEqual(
        unpacked.files.map((f) => f.path),
        ['assets/app.js', 'index.html'],
      );
      assert.match(String(unpacked.apiCode), /double/);
      assert.match(String(unpacked.apiCode), /module\.exports/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

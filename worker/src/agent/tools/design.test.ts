import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDesignCanvasTool, readSessionDesignDoc } from './design';

test('createDesignCanvasTool: presents, upserts, gets, removes, and clears artboards for a session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nopear-design-test-'));
  try {
    const tool = createDesignCanvasTool({ nopearHome: dir, sessionId: 'cli_test_1' });

    await tool.execute('c1', {
      action: 'present',
      title: '首页改版对比',
      artboards: [
        { id: 'v-a', title: '方案 A · 极简', width: 1280, height: 800, html: '<main>Variant A</main>' },
        { id: 'v-b', title: '方案 B · 卡片', width: 390, height: 844, html: '<main>Variant B</main>' },
      ],
    });

    let doc = await readSessionDesignDoc(dir, 'cli_test_1');
    assert.equal(doc.title, '首页改版对比');
    assert.deepEqual(
      doc.artboards.map((a) => [a.id, a.width, a.height]),
      [
        ['v-a', 1280, 800],
        ['v-b', 390, 844],
      ],
    );

    // Upsert updates v-b in place and appends v-c
    await tool.execute('c2', {
      action: 'upsert',
      artboards: [
        { id: 'v-b', title: '方案 B · 手机优化版', width: 390, height: 844, html: '<main>Variant B v2</main>' },
        { id: 'v-c', title: '方案 C', html: '<main>Variant C</main>' },
      ],
    });

    doc = await readSessionDesignDoc(dir, 'cli_test_1');
    assert.deepEqual(
      doc.artboards.map((a) => a.id),
      ['v-a', 'v-b', 'v-c'],
    );
    assert.equal(doc.artboards[1]?.html, '<main>Variant B v2</main>');
    assert.equal(doc.artboards[2]?.width, 1200);

    // Get returns metadata summary
    const got = await tool.execute('c3', { action: 'get' });
    const parsed = JSON.parse((got.content[0] as { type: 'text'; text: string }).text) as {
      title: string;
      artboards: Array<{ id: string }>;
    };
    assert.equal(parsed.title, '首页改版对比');
    assert.deepEqual(
      parsed.artboards.map((a) => a.id),
      ['v-a', 'v-b', 'v-c'],
    );

    // Remove deletes v-a
    await tool.execute('c4', { action: 'remove', removeIds: ['v-a'] });
    doc = await readSessionDesignDoc(dir, 'cli_test_1');
    assert.deepEqual(
      doc.artboards.map((a) => a.id),
      ['v-b', 'v-c'],
    );

    // Clear resets artboards
    await tool.execute('c5', { action: 'clear' });
    doc = await readSessionDesignDoc(dir, 'cli_test_1');
    assert.deepEqual(doc.artboards, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

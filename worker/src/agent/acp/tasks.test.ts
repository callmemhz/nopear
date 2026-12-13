import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { BackgroundTask, Message } from '@nopear/protocol';
import {
  AcpTaskTracker,
  parseBackgroundTaskFromToolResult,
  parseTaskCompletionsFromText,
  readTaskOutputTail,
} from './tasks';

describe('ACP background task tracker', () => {
  it('parses Claude Code background command and subagent tool results', () => {
    const cmd = parseBackgroundTaskFromToolResult(
      'Command running in background with ID: bervw7d61. Output is being written to: /tmp/claude-1000/-home-zhaohe-makeplay/sess-1/tasks/bervw7d61.output. You will be notified when it completes.',
      'Terminal',
      { command: 'glab ci trace', description: 'Watch MR !2417 CI pipeline' },
    );
    assert.deepEqual(cmd, {
      id: 'bervw7d61',
      agent: 'bash',
      goal: 'Watch MR !2417 CI pipeline',
      outputFile: '/tmp/claude-1000/-home-zhaohe-makeplay/sess-1/tasks/bervw7d61.output',
    });

    const sub = parseBackgroundTaskFromToolResult(
      'Async agent launched successfully.\nagentId: a9f3c21\noutput_file: /tmp/claude-1000/x/tasks/a9f3c21.output',
      'Agent',
      { prompt: 'Audit frontend dual-write' },
    );
    assert.deepEqual(sub, {
      id: 'a9f3c21',
      agent: 'subagent',
      goal: 'Audit frontend dual-write',
      outputFile: '/tmp/claude-1000/x/tasks/a9f3c21.output',
    });
  });

  it('parses task completion notifications and stop messages', () => {
    const notifs = parseTaskCompletionsFromText(
      '<task-notification><task-id>bervw7d61</task-id><status>completed</status><summary>Pipeline passed</summary></task-notification>',
    );
    assert.deepEqual(notifs, [{
      id: 'bervw7d61',
      state: 'complete',
      summary: 'Pipeline passed',
      outputFile: undefined,
    }]);

    const stopped = parseTaskCompletionsFromText('Successfully stopped task: bervw7d61');
    assert.deepEqual(stopped, [{ id: 'bervw7d61', state: 'stopped' }]);
  });

  it('hydrates from messages, reads live tail output, handles ACP async_task updates, and reads transcript tail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nopear-acp-tasks-'));
    try {
      const outPath = join(dir, 'bervw7d61.output');
      writeFileSync(outPath, '\x1b[32mStep 1 ok\x1b[0m\nPipeline #3170808156 running\n', 'utf8');

      const snapshots: BackgroundTask[][] = [];
      const tracker = new AcpTaskTracker((tasks) => snapshots.push(tasks));

      const history: Message[] = [
        {
          id: 'a1',
          sessionId: 'cli_1',
          role: 'assistant',
          ts: new Date().toISOString(),
          status: 'complete',
          blocks: [{ type: 'tool_call', id: 'tc1', name: 'Terminal', input: { command: 'glab ci trace' } }],
        },
        {
          id: 't1',
          sessionId: 'cli_1',
          role: 'tool',
          ts: new Date().toISOString(),
          status: 'complete',
          blocks: [{
            type: 'tool_result',
            toolCallId: 'tc1',
            toolName: 'Terminal',
            text: `Command running in background with ID: bervw7d61. Output is being written to: ${outPath}. You will be notified when it completes.`,
            isError: false,
          }],
        },
      ];

      tracker.hydrateFromMessages(history);
      assert.equal(tracker.hasActive(), true);
      const cur = tracker.current();
      assert.equal(cur.length, 1);
      assert.equal(cur[0]!.id, 'bervw7d61');
      assert.equal(cur[0]!.state, 'running');
      assert.equal(cur[0]!.goal, 'glab ci trace');
      assert.equal(cur[0]!.activity?.output, 'Pipeline #3170808156 running');
      assert.deepEqual(cur[0]!.transcript, { runId: 'bervw7d61', step: 0 });

      // Tail transcript read strips ANSI
      const tail = await readTaskOutputTail(outPath);
      assert.equal(tail.truncated, false);
      assert.match(tail.text, /Step 1 ok/);
      assert.doesNotMatch(tail.text, /\x1b\[/);

      // Native ACP async_task_* lifecycle
      assert.equal(tracker.observeAcpUpdate({
        sessionUpdate: 'async_task_spawned',
        asyncTaskId: 'bg2',
        taskType: 'local_bash',
        description: 'Run tests',
      }), true);
      assert.equal(tracker.current().length, 2);

      assert.equal(tracker.observeAcpUpdate({
        sessionUpdate: 'async_task_state_update',
        asyncTaskId: 'bg2',
        state: 'completed',
        summary: 'All passed',
      }), true);
      assert.equal(tracker.getTask('bg2')?.state, 'complete');
      assert.ok(snapshots.length >= 2);

      tracker.markStopped('bervw7d61');
      assert.equal(tracker.hasActive(), false);
      assert.equal(tracker.getTask('bervw7d61')?.state, 'stopped');

      tracker.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

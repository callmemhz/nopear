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
      { prompt: 'Audit frontend dual-write', subagent_type: 'Explore' },
    );
    assert.deepEqual(sub, {
      id: 'a9f3c21',
      agent: 'Explore',
      goal: 'Audit frontend dual-write',
      outputFile: '/tmp/claude-1000/x/tasks/a9f3c21.output',
      isSubagent: true,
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

  it('tracks Claude Code raw SDK background tasks & subagents while ignoring foreground commands', () => {
    const snapshots: BackgroundTask[][] = [];
    const tracker = new AcpTaskTracker((tasks) => snapshots.push(tasks));

    // 1. Foreground Bash command (`is_backgrounded: false`) must NOT enter active background tasks
    tracker.observeToolCall('tc_fg', 'Bash', { command: 'ls -la' });
    assert.equal(
      tracker.observeClaudeSdkMessage({
        type: 'system',
        subtype: 'task_started',
        task_id: 'fg_1',
        task_type: 'local_bash',
        description: 'List workspace files',
        is_backgrounded: false,
        tool_use_id: 'tc_fg',
      }),
      null,
    );
    assert.equal(tracker.activeCount(), 0);
    assert.equal(
      tracker.observeClaudeSdkMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'fg_1',
        status: 'completed',
        summary: 'Listed 10 files',
        tool_use_id: 'tc_fg',
      }),
      null,
    );
    assert.equal(tracker.current().length, 0);

    // 2. Foreground command later promoted to background via `task_updated` (`is_backgrounded: true`)
    assert.equal(
      tracker.observeClaudeSdkMessage({
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg_promoted',
        task_type: 'local_bash',
        description: 'Run full Playwright suite',
        is_backgrounded: false,
      }),
      null,
    );
    assert.equal(tracker.activeCount(), 0);
    assert.equal(
      tracker.observeClaudeSdkMessage({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'bg_promoted',
        patch: { is_backgrounded: true },
      }),
      null,
    );
    assert.equal(tracker.activeCount(), 1);
    assert.equal(tracker.getTask('bg_promoted')?.goal, 'Run full Playwright suite');

    const promotedDone = tracker.observeClaudeSdkMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg_promoted',
      status: 'completed',
      summary: 'Playwright 36/36 passed',
      output_file: '/tmp/claude-1000/sess/tasks/bg_promoted.output',
    });
    assert.deepEqual(promotedDone, {
      id: 'bg_promoted',
      agent: 'bash',
      goal: 'Run full Playwright suite',
      state: 'complete',
      summary: 'Playwright 36/36 passed',
      outputFile: '/tmp/claude-1000/sess/tasks/bg_promoted.output',
      isSubagent: false,
    });
    assert.equal(tracker.activeCount(), 0);

    // 3. Background Subagent (`subagent_type` + `is_backgrounded: true`) sets `hasActiveSubagent()`
    tracker.observeToolCall('tc_sub', 'Agent', {
      description: 'Audit payment webhook retries',
      subagent_type: 'Explore',
      run_in_background: true,
    });
    tracker.observeClaudeSdkMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'sub_42',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      description: 'Audit payment webhook retries',
      is_backgrounded: true,
      tool_use_id: 'tc_sub',
    });
    assert.equal(tracker.activeCount(), 1);
    assert.equal(tracker.hasActiveSubagent(), true);

    tracker.observeClaudeSdkMessage({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'sub_42',
      last_tool_name: 'Grep',
      summary: 'Inspecting stripe webhook handler',
    });
    assert.equal(tracker.getTask('sub_42')?.lastTool, 'Grep');
    assert.equal(tracker.getTask('sub_42')?.lastOutput, 'Inspecting stripe webhook handler');

    // `task_updated` terminal patch followed by `task_notification` still delivers full summary once
    tracker.observeClaudeSdkMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'sub_42',
      patch: { status: 'completed' },
    });
    const subDone = tracker.observeClaudeSdkMessage({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'sub_42',
      status: 'completed',
      summary: 'Found 2 idempotency gaps in webhook retry queue',
    });
    assert.deepEqual(subDone, {
      id: 'sub_42',
      agent: 'Explore',
      goal: 'Audit payment webhook retries',
      state: 'complete',
      summary: 'Found 2 idempotency gaps in webhook retry queue',
      outputFile: undefined,
      isSubagent: true,
    });
    // Duplicate notification is deduplicated
    assert.equal(
      tracker.observeClaudeSdkMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'sub_42',
        status: 'completed',
        summary: 'Found 2 idempotency gaps in webhook retry queue',
      }),
      null,
    );
    assert.equal(tracker.hasActiveSubagent(), false);
    assert.equal(tracker.activeCount(), 0);
    assert.ok(snapshots.length >= 4);

    tracker.dispose();
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  evaluateEntryCloseGuard,
  inspectSessionStaleCloseBlockers,
  isPotentiallyStaleTaskRefusalReason,
  remediateStaleTasksForBotChatClose,
  resolveAuthoritativeLineage,
  resolveEntryCloseStrategy,
  translateBotChatCloseReason,
} from './worker.ts';

function createTempOrcaDbs() {
  const dir = mkdtempSync(join(tmpdir(), 'bot-radar-close-guard-'));
  const orch = new DatabaseSync(join(dir, 'orchestration.db'));
  orch.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      coordinator_orca_session_id TEXT,
      coordinator_orca_session_id_generation INTEGER,
      consumer_generation INTEGER,
      coordinator_pane_key TEXT,
      coordinator_handle TEXT
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      status TEXT
    );
    CREATE TABLE dispatch_contexts (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      task_id TEXT,
      assignee_orca_session_id TEXT,
      creator_orca_session_id TEXT,
      creator_dispatch_id TEXT,
      assignee_handle TEXT,
      assignee_pane_key TEXT,
      status TEXT,
      last_failure TEXT,
      created_at TEXT
    );
    CREATE TABLE worker_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      state TEXT,
      worktree_id TEXT,
      agent_terminal_handle TEXT
    );
    CREATE TABLE worker_terminal_resources (
      owner_dispatch_id TEXT,
      origin_dispatch_id TEXT,
      terminal_handle TEXT,
      pane_key TEXT,
      ownership_state TEXT,
      release_state TEXT,
      retained_reason TEXT
    );
    CREATE TABLE decision_gates (
      id TEXT PRIMARY KEY,
      run_id TEXT,
      task_id TEXT,
      status TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      type TEXT,
      from_handle TEXT,
      to_handle TEXT,
      sender_pane_key TEXT,
      subject TEXT,
      body TEXT,
      read INTEGER,
      reply_to TEXT,
      payload TEXT,
      sequence INTEGER,
      created_at TEXT
    );
    CREATE TABLE bot_requests (
      message_id TEXT PRIMARY KEY,
      taken_by TEXT,
      awaiting INTEGER
    );
    CREATE TABLE worker_dock_delegations (
      source TEXT,
      target TEXT,
      last_at INTEGER
    );
  `);

  const asd = new DatabaseSync(join(dir, 'agent-session-domain.db'));
  asd.exec(`
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT
    );
    CREATE TABLE journal_chat_state (
      session_id TEXT PRIMARY KEY,
      epoch TEXT
    );
    CREATE TABLE journal_items (
      session_id TEXT,
      epoch TEXT,
      ordinal INTEGER,
      hidden INTEGER,
      kind TEXT,
      message_role TEXT,
      payload_json TEXT
    );
  `);

  const items = new DatabaseSync(join(dir, 'bot-items.sqlite'));
  items.exec(`
    CREATE TABLE items (
      uid TEXT PRIMARY KEY,
      chat_id TEXT,
      status TEXT
    );
    CREATE TABLE item_links (
      item_uid TEXT,
      kind TEXT,
      ref TEXT
    );
  `);

  return {
    dir,
    orch,
    asd,
    items,
    cleanup() {
      try { orch.close(); } catch {}
      try { asd.close(); } catch {}
      try { items.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('evaluateEntryCloseGuard and resolveEntryCloseStrategy stay strictly aligned across settled, silent NO_REPLY, interrupted, and active sessions', () => {
  const ff25Isomorphic = {
    isHome: false,
    hasHomeContext: false,
    isBotFolder: true,
    isBot: true,
    isDispatchedWorker: false,
    bucket: 'closable' as const,
    rawState: 'done',
    waitingOnChildren: false,
    hasPendingDecisionGate: false,
    itemStatus: null,
    sessionId: 'ff25de35-ecb4-4ea9-a17c-a0d4ca313864',
    botName: 'MacMini-04-功能开发⚙️',
    inBotChats: true,
    dispatchId: null,
    canWorkerRelease: false,
    livePtyTerminalId: null,
    inTabBar: true,
    worktreeTabCount: 2,
    worktreePtyCount: 0,
  };

  assert.equal(evaluateEntryCloseGuard(ff25Isomorphic, { allowInterrupted: true }).allowed, true);
  assert.equal(evaluateEntryCloseGuard(ff25Isomorphic, { allowInterrupted: false }).allowed, true);
  assert.equal(resolveEntryCloseStrategy(ff25Isomorphic), 'bot_chat_native');

  // Interrupted sub-session: allowed on single close, skipped on batch close
  const interruptedSub = { ...ff25Isomorphic, bucket: 'interrupted' as const };
  assert.equal(evaluateEntryCloseGuard(interruptedSub, { allowInterrupted: true }).allowed, true);
  assert.equal(evaluateEntryCloseGuard(interruptedSub, { allowInterrupted: false }).allowed, false);
  assert.equal(resolveEntryCloseStrategy(interruptedSub), 'bot_chat_native');

  // Negative protection cases MUST all be rejected by BOTH guard & strategy
  const blockedCases = [
    { label: 'Home Chat', patch: { isHome: true, hasHomeContext: false } },
    { label: 'Active working bucket', patch: { bucket: 'working' as const, rawState: 'working' } },
    { label: 'Stale bucket but live rawState=running', patch: { bucket: 'closable' as const, rawState: 'running' } },
    { label: 'Needs you bucket', patch: { bucket: 'needs_you' as const, rawState: 'blocked' } },
    { label: 'Waiting on children', patch: { waitingOnChildren: true } },
    { label: 'Pending decision gate', patch: { hasPendingDecisionGate: true } },
    { label: 'Open bot item needs_you', patch: { itemStatus: 'needs_you' as const } },
    { label: 'Open bot item waiting', patch: { itemStatus: 'waiting' as const } },
    { label: 'Unread just_done', patch: { bucket: 'just_done' as const } },
  ];

  for (const tc of blockedCases) {
    const entry = { ...ff25Isomorphic, ...tc.patch };
    assert.equal(
      evaluateEntryCloseGuard(entry, { allowInterrupted: true }).allowed,
      false,
      `[${tc.label}] close guard MUST refuse`
    );
    assert.equal(
      resolveEntryCloseStrategy(entry),
      'none',
      `[${tc.label}] close strategy MUST be none`
    );
  }
});

test('ff25de35 reproduction: settled silent NO_REPLY chat with orphaned worker-stop blocked task is safely remediated via official task-update and closed', async () => {
  const env = createTempOrcaDbs();
  try {
    const sid = 'ff25de35-ecb4-4ea9-a17c-a0d4ca313864';
    const runId = 'run_9762fe8f72a3';

    env.asd.prepare(`INSERT INTO agent_session_records VALUES (?, ?)`).run(
      sid,
      JSON.stringify({
        sessionId: sid,
        lastTurn: { state: 'settled', outcome: 'success', at: 1798613197524 },
      })
    );
    env.orch.prepare(`INSERT INTO runs VALUES (?, ?, 1, 1, NULL, NULL)`).run(runId, sid);
    // Task 1: stopped via worker-stop -> left in status='blocked'
    env.orch.prepare(`INSERT INTO tasks VALUES (?, ?, ?)`).run('task_d762c0565e6a', runId, 'blocked');
    env.orch.prepare(`INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?)`).run(
      'ctx_e820a6cfec7c',
      runId,
      'task_d762c0565e6a',
      'b31b0d0a-8900-4df0-b0a7-4cb8859fe5bb',
      sid,
      'structworker_ab051b94-4c61-486b-9396-a1b765f281e8',
      'failed',
      'stopped',
      '2026-12-30 06:36:57'
    );
    env.orch.prepare(`INSERT INTO worker_dispatches VALUES (?, ?, ?, ?)`).run(
      'ctx_e820a6cfec7c',
      'stopped',
      'folder:e0346117',
      'structworker_ab051b94-4c61-486b-9396-a1b765f281e8'
    );
    env.orch.prepare(`INSERT INTO worker_terminal_resources VALUES (?, ?, ?, ?, ?, ?, NULL)`).run(
      'ctx_e820a6cfec7c',
      'ctx_e820a6cfec7c',
      'structworker_ab051b94-4c61-486b-9396-a1b765f281e8',
      'structured-agent-session-b31b0d0a-8900-4df0-b0a7-4cb8859fe5bb',
      'released',
      'released'
    );

    // Task 2: replacement worker succeeded & released
    env.orch.prepare(`INSERT INTO tasks VALUES (?, ?, ?)`).run('task_1afc1f7b8f8d', runId, 'completed');
    env.orch.prepare(`INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?)`).run(
      'ctx_d0ddd5f16f3d',
      runId,
      'task_1afc1f7b8f8d',
      '36200fce-892f-460e-b2ed-2f4e6e59e084',
      sid,
      'structworker_48f4a313-d3c0-48a3-a636-76adf86f4cc5',
      'completed',
      '2026-12-30 06:38:11'
    );
    env.orch.prepare(`INSERT INTO worker_dispatches VALUES (?, ?, ?, ?)`).run(
      'ctx_d0ddd5f16f3d',
      'succeeded',
      'folder:e0346117',
      'structworker_48f4a313-d3c0-48a3-a636-76adf86f4cc5'
    );
    env.orch.prepare(`INSERT INTO worker_terminal_resources VALUES (?, ?, ?, ?, ?, ?, NULL)`).run(
      'ctx_d0ddd5f16f3d',
      'ctx_d0ddd5f16f3d',
      'structworker_48f4a313-d3c0-48a3-a636-76adf86f4cc5',
      'structured-agent-session-36200fce-892f-460e-b2ed-2f4e6e59e084',
      'released',
      'released'
    );

    // Messages all read, requests not awaiting
    env.orch.prepare(`INSERT INTO messages VALUES (?, 'question', 'orca_session_id:20d5cfad-130a-42bd-8a2c-0c8599e9980e', ?, NULL, 'subj', 'body', 1, NULL, '{}', 1, '2026-12-30 06:37:27')`).run(
      'msg_4a43e2dd2156',
      `run:${runId}`
    );
    env.orch.prepare(`INSERT INTO messages VALUES (?, 'status', ?, 'orca_session_id:20d5cfad-130a-42bd-8a2c-0c8599e9980e', NULL, 'Re:', 'done', 1, 'msg_4a43e2dd2156', '{"requestId":"msg_4a43e2dd2156"}', 2, '2026-12-30 06:46:34')`).run(
      'msg_8c417546020b',
      `orca_session_id:${sid}`
    );
    env.orch.prepare(`INSERT INTO bot_requests VALUES (?, ?, NULL)`).run('msg_4a43e2dd2156', `session:${sid}`);

    // 1. Authoritative lineage confirms NOT in pendingParentSids and identifies the stale stopped task
    const lineage = await resolveAuthoritativeLineage({ sessionIds: [sid], dbDir: env.dir });
    assert.equal(lineage.pendingParentSids.has(sid), false);
    const lin = lineage.bySession.get(sid);
    assert.equal(lin?.hasPendingDecisionGate, false);
    assert.deepEqual(lin?.staleStoppedTasks, [{ runId, taskId: 'task_d762c0565e6a', status: 'blocked' }]);

    // 2. Read-only blocker inspection confirms safe remediation
    const check = await inspectSessionStaleCloseBlockers(sid, env.dir);
    assert.equal(check.safeToCancelStaleTasks, true);
    assert.deepEqual(check.activeBlockers, []);
    assert.deepEqual(check.staleTasks, [{ runId, taskId: 'task_d762c0565e6a', status: 'blocked' }]);

    // 3. Remediation invokes official `orca orchestration task-update --status failed --result cancelled` then retries `bot chats close`
    const calls: string[][] = [];
    const res = await remediateStaleTasksForBotChatClose({
      bin: 'orca',
      botName: 'MacMini-04-功能开发⚙️',
      sessionId: sid,
      rawRefusalReason: 'chat has work in progress',
      dbDir: env.dir,
      sleepMs: async () => {},
      runCli: async (args) => {
        calls.push(args);
        if (args[0] === 'orchestration' && args[1] === 'task-update') {
          return { stdout: JSON.stringify({ ok: true, result: { id: 'task_d762c0565e6a', status: 'failed' } }) };
        }
        if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'close') {
          return { stdout: JSON.stringify({ ok: true, result: { chats: [{ chatId: sid, status: 'closed' }] } }) };
        }
        throw new Error(`unexpected cli args: ${args.join(' ')}`);
      },
    });

    assert.equal(res.remediated, true);
    assert.equal(res.closed, true);
    assert.deepEqual(res.cancelledTaskIds, ['task_d762c0565e6a']);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], [
      'orchestration',
      'task-update',
      '--id',
      'task_d762c0565e6a',
      '--run',
      runId,
      '--from',
      `orca_session_id:${sid}`,
      '--status',
      'failed',
      '--result',
      'cancelled',
      '--json',
    ]);
    assert.deepEqual(calls[1], [
      'bot',
      'chats',
      'close',
      `chat:${sid}`,
      '--bot',
      'MacMini-04-功能开发⚙️',
      '--json',
    ]);
  } finally {
    env.cleanup();
  }
});

test('Active protections: open turn, pending decision gate, active dispatch, unreleased worker, unread mail, awaiting request, or open bot item MUST block stale-task cancellation', async () => {
  const scenarios: Array<{
    name: string;
    expectedBlocker: string;
    mutate: (env: ReturnType<typeof createTempOrcaDbs>, sid: string, runId: string) => void;
  }> = [
    {
      name: 'live open turn',
      expectedBlocker: 'live_turn_open',
      mutate: (env, sid) => {
        env.asd.prepare(`UPDATE agent_session_records SET record_json = ? WHERE session_id = ?`).run(
          JSON.stringify({ sessionId: sid, lastTurn: { state: 'open' } }),
          sid
        );
      },
    },
    {
      name: 'pending decision gate',
      expectedBlocker: 'pending_decision_gate',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO decision_gates VALUES ('gate_1', ?, 'task_blocked', 'pending')`).run(runId);
      },
    },
    {
      name: 'active worker dispatch',
      expectedBlocker: 'active_dispatch',
      mutate: (env, sid, runId) => {
        env.orch.prepare(`INSERT INTO tasks VALUES ('task_active', ?, 'dispatched')`).run(runId);
        env.orch.prepare(`INSERT INTO dispatch_contexts VALUES ('ctx_active', ?, 'task_active', '11111111-1111-1111-1111-111111111111', ?, NULL, 'structworker_active', NULL, 'dispatched', NULL, '2026-12-30 10:00:00')`).run(runId, sid);
        env.orch.prepare(`INSERT INTO worker_dispatches VALUES ('ctx_active', 'ready', 'folder:1', 'structworker_active')`).run();
      },
    },
    {
      name: 'unreleased worker resource',
      expectedBlocker: 'unreleased_worker',
      mutate: (env) => {
        env.orch.prepare(`UPDATE worker_terminal_resources SET ownership_state = 'owned', release_state = 'retained' WHERE owner_dispatch_id = 'ctx_stopped'`).run();
      },
    },
    {
      name: 'unread mail targeting run',
      expectedBlocker: 'unread_mail',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO messages VALUES ('msg_unread', 'question', 'orca_session_id:22222222-2222-2222-2222-222222222222', ?, NULL, 's', 'b', 0, NULL, '{}', 9, '2026-12-30 10:00:00')`).run(`run:${runId}`);
      },
    },
    {
      name: 'awaiting bot request',
      expectedBlocker: 'awaiting_bot_request',
      mutate: (env, sid) => {
        env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_wait', ?, 1)`).run(`session:${sid}`);
      },
    },
    {
      name: 'open bot item',
      expectedBlocker: 'open_bot_item',
      mutate: (env, sid) => {
        env.items.prepare(`INSERT INTO items VALUES ('item_1', ?, 'needs_you')`).run(sid);
      },
    },
  ];

  for (const sc of scenarios) {
    const env = createTempOrcaDbs();
    try {
      const sid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const runId = 'run_guard_test';
      env.asd.prepare(`INSERT INTO agent_session_records VALUES (?, ?)`).run(
        sid,
        JSON.stringify({ sessionId: sid, lastTurn: { state: 'settled', outcome: 'success' } })
      );
      env.orch.prepare(`INSERT INTO runs VALUES (?, ?, 1, 1, NULL, NULL)`).run(runId, sid);
      env.orch.prepare(`INSERT INTO tasks VALUES ('task_blocked', ?, 'blocked')`).run(runId);
      env.orch.prepare(`INSERT INTO dispatch_contexts VALUES ('ctx_stopped', ?, 'task_blocked', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', ?, NULL, 'structworker_stopped', NULL, 'failed', 'stopped', '2026-12-30 06:00:00')`).run(runId, sid);
      env.orch.prepare(`INSERT INTO worker_dispatches VALUES ('ctx_stopped', 'stopped', 'folder:1', 'structworker_stopped')`).run();
      env.orch.prepare(`INSERT INTO worker_terminal_resources VALUES ('ctx_stopped', 'ctx_stopped', 'structworker_stopped', 'pane', 'released', 'released', NULL)`).run();

      sc.mutate(env, sid, runId);

      const check = await inspectSessionStaleCloseBlockers(sid, env.dir);
      assert.equal(check.safeToCancelStaleTasks, false, `[${sc.name}] MUST NOT allow stale task cancellation`);
      assert.ok(
        check.activeBlockers.includes(sc.expectedBlocker),
        `[${sc.name}] expected blocker ${sc.expectedBlocker}, got ${JSON.stringify(check.activeBlockers)}`
      );

      let cliCalled = false;
      const rem = await remediateStaleTasksForBotChatClose({
        bin: 'orca',
        botName: 'MacMini-04-功能开发⚙️',
        sessionId: sid,
        rawRefusalReason: 'chat is working',
        dbDir: env.dir,
        runCli: async () => {
          cliCalled = true;
          return { stdout: '{}' };
        },
      });
      assert.equal(cliCalled, false, `[${sc.name}] MUST NOT execute any CLI mutation`);
      assert.equal(rem.remediated, false);
      assert.equal(rem.closed, false);

      if (sc.expectedBlocker === 'pending_decision_gate') {
        const lineage = await resolveAuthoritativeLineage({ sessionIds: [sid], dbDir: env.dir });
        assert.equal(lineage.pendingParentSids.has(sid), true, 'pending decision gate must promote parent to pendingParentSids');
        assert.equal(lineage.bySession.get(sid)?.hasPendingDecisionGate, true);
      }
    } finally {
      env.cleanup();
    }
  }
});

test('Refusal reason classification distinguishes worker, task, working, and hard non-remediable refusals', () => {
  assert.equal(isPotentiallyStaleTaskRefusalReason('chat is working or waits for an answer'), true);
  assert.equal(isPotentiallyStaleTaskRefusalReason('has work in progress'), true);
  assert.equal(isPotentiallyStaleTaskRefusalReason('has an open task'), true);
  assert.equal(isPotentiallyStaleTaskRefusalReason('home chat cannot be closed'), false);
  assert.equal(isPotentiallyStaleTaskRefusalReason('someone is viewing this tab'), false);
  assert.equal(isPotentiallyStaleTaskRefusalReason('has open items'), false);
  assert.equal(isPotentiallyStaleTaskRefusalReason('has unread mail'), false);
  assert.equal(isPotentiallyStaleTaskRefusalReason('bound to an automation'), false);

  assert.equal(
    translateBotChatCloseReason('a worker is still running'),
    '该对话仍有运行中或未释放的 Worker，暂不可关闭'
  );
  assert.equal(
    translateBotChatCloseReason('chat has an open task'),
    '该对话关联未结束的编排任务，暂不可关闭'
  );
  assert.equal(
    translateBotChatCloseReason('chat is working or waits for an answer'),
    '该对话仍在运行或等待回复，已禁止关闭'
  );
});

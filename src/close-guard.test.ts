import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  HIDDEN_STALE_STORAGE_KEY,
  HIDDEN_STALE_UPDATED_TOLERANCE_MS,
  ORCA_CALLER_IDENTITY_ENV_KEYS,
  applyHiddenStaleFilter,
  buildStaleTaskRecoveryCommand,
  closeBotChatsNative,
  deserializeHiddenStaleMap,
  evaluateEntryCloseGuard,
  executeRemoveStaleAction,
  formatStructuredCloseBlockersReason,
  inspectSessionStaleCloseBlockers,
  inspectSessionTabStateInProfileDb,
  isLiveTurnRawState,
  parseBotChatsCloseOutput,
  parseSessionAutomationsMap,
  recordHiddenStaleEntry,
  resolveAuthoritativeLineage,
  resolveEntryCloseStrategy,
  sanitizeOrcaCallerIdentityEnv,
  shouldPromoteToScheduledWait,
  shouldResetHiddenStale,
  translateBotChatCloseReason,
  type HiddenStaleMap,
} from './worker.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ORCA_COMPOUND_REFUSAL = 'It has running workers, unread mail or an unanswered request.';
const FUTURE_UNKNOWN_REFUSAL = 'Refused by future Orca build v99';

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
    CREATE TABLE open_bot_requests (
      from_handle TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (from_handle, message_id)
    );
    CREATE TABLE bot_request_outcomes (
      message_id TEXT PRIMARY KEY,
      outcome TEXT
    );
    CREATE TABLE bot_conversation_acts_for (
      session_id TEXT PRIMARY KEY,
      principals_json TEXT,
      automation_id TEXT
    );
    CREATE TABLE question_threads (
      message_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      asker_handle TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE remote_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      task_settled_here INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE remote_run_links (
      conversation_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'open'
    );
    CREATE TABLE remote_placements (
      task_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      state TEXT NOT NULL
    );
    CREATE TABLE remote_owned_questions (
      message_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      ended TEXT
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

  mkdirSync(join(dir, 'profiles', 'local-default'), { recursive: true });
  const profile = new DatabaseSync(join(dir, 'profiles', 'local-default', 'profile-state.db'));
  profile.exec(`
    CREATE TABLE profile_state_document_parts (
      domain TEXT,
      part_key TEXT,
      payload TEXT
    );
  `);

  return {
    dir,
    orch,
    asd,
    items,
    profile,
    cleanup() {
      try { orch.close(); } catch {}
      try { asd.close(); } catch {}
      try { items.close(); } catch {}
      try { profile.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Anti-fragility architecture contract: all fragile natural-language flow-control regexes & dead cross-chat remediation are removed from src/worker.ts', () => {
  const workerSource = readFileSync(join(HERE, 'worker.ts'), 'utf8');
  assert.doesNotMatch(workerSource, /isPotentiallyStaleTaskRefusalReason/);
  assert.doesNotMatch(workerSource, /remediateStaleTasksForBotChatClose/);
  assert.doesNotMatch(workerSource, /isViewingRefusalReason/);
  assert.doesNotMatch(workerSource, /MODEL_ERROR_RE/);
  assert.doesNotMatch(workerSource, /撤回\|取消\|停止\|stop\|cancel/);
  assert.doesNotMatch(workerSource, /unknown command\|did you mean/);
  assert.doesNotMatch(workerSource, /st\.includes\('retained'\)/);
  assert.doesNotMatch(workerSource, /\/\^Tidy-up:\//);
  assert.doesNotMatch(workerSource, /\/\^memory tidy\//);
});

test('buildStaleTaskRecoveryCommand formats exact single-task, multi-task same-run, and multi-run commands', () => {
  assert.equal(buildStaleTaskRecoveryCommand([]), null);

  assert.equal(
    buildStaleTaskRecoveryCommand([
      { runId: 'run_9762fe8f72a3', taskId: 'task_d762c0565e6a', status: 'blocked' },
    ]),
    'orca orchestration run-use --id run_9762fe8f72a3 && orca orchestration task-update --id task_d762c0565e6a --run run_9762fe8f72a3 --status failed --result cancelled'
  );

  assert.equal(
    buildStaleTaskRecoveryCommand([
      { runId: 'run_aaa', taskId: 'task_1', status: 'blocked' },
      { runId: 'run_aaa', taskId: 'task_2', status: 'blocked' },
      { runId: 'run_aaa', taskId: 'task_1', status: 'blocked' }, // duplicate deduplicated
    ]),
    'orca orchestration run-use --id run_aaa && orca orchestration task-update --id task_1 --run run_aaa --status failed --result cancelled && orca orchestration task-update --id task_2 --run run_aaa --status failed --result cancelled'
  );

  assert.equal(
    buildStaleTaskRecoveryCommand([
      { runId: 'run_bad;rm -rf', taskId: 'task_1', status: 'blocked' },
    ]),
    null
  );
});

test('evaluateEntryCloseGuard & resolveEntryCloseStrategy align strictly across closable, Plan A stale_task_blocked, scheduled_wait, automation_bound, and active states', () => {
  const baseClosable = {
    isHome: false,
    hasHomeContext: false,
    isBotFolder: true,
    isBot: true,
    isDispatchedWorker: false,
    bucket: 'closable' as const,
    rawState: 'done',
    waitingOnChildren: false,
    hasPendingDecisionGate: false,
    hasActiveWait: false,
    hasEnabledAutomation: false,
    waitName: null as string | null,
    staleBlockedTasks: null as Array<{ runId: string; taskId: string; status: string }> | null,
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

  assert.equal(evaluateEntryCloseGuard(baseClosable, { allowInterrupted: true }).allowed, true);
  assert.equal(evaluateEntryCloseGuard(baseClosable, { allowInterrupted: false }).allowed, true);
  assert.equal(resolveEntryCloseStrategy(baseClosable), 'bot_chat_native');

  // Plan A: stale_task_blocked is excluded from close guard and routed to 'stale_task_blocked'
  const staleBlocked = {
    ...baseClosable,
    bucket: 'stale_task_blocked' as const,
    staleBlockedTasks: [{ runId: 'run_9762fe8f72a3', taskId: 'task_d762c0565e6a', status: 'blocked' }],
  };
  const staleGuard = evaluateEntryCloseGuard(staleBlocked, { allowInterrupted: true });
  assert.equal(staleGuard.allowed, false);
  assert.match(staleGuard.reason || '', /1 条已停 Worker 残留任务阻断关闭/);
  assert.match(staleGuard.reason || '', /删除/);
  assert.doesNotMatch(staleGuard.reason || '', /复制终端恢复命令|task_d762c0565e6a|run_9762fe8f72a3/);
  assert.equal(resolveEntryCloseStrategy(staleBlocked), 'stale_task_blocked');

  // Active one-shot Wait (`scheduled_wait`) is blocked from closing and distinct from waitingOnChildren
  const scheduledWait = {
    ...baseClosable,
    bucket: 'scheduled_wait' as const,
    waitingOnChildren: false,
    hasActiveWait: true,
    hasEnabledAutomation: true,
    waitName: '客户端v2.0.3打包结束后立即接棒去毛边锐化',
  };
  const waitGuard = evaluateEntryCloseGuard(scheduledWait, { allowInterrupted: true });
  assert.equal(waitGuard.allowed, false);
  assert.match(waitGuard.reason || '', /定时等待任务/);
  assert.match(waitGuard.reason || '', /客户端v2\.0\.3/);
  assert.equal(resolveEntryCloseStrategy(scheduledWait), 'none');

  // Recurring enabled automation (`automation_bound`) is blocked from closing
  const recurringAuto = {
    ...baseClosable,
    bucket: 'automation_bound' as const,
    hasActiveWait: false,
    hasEnabledAutomation: true,
  };
  const autoGuard = evaluateEntryCloseGuard(recurringAuto, { allowInterrupted: true });
  assert.equal(autoGuard.allowed, false);
  assert.match(autoGuard.reason || '', /自动化任务/);
  assert.equal(resolveEntryCloseStrategy(recurringAuto), 'none');

  // Interrupted sub-session allows single close but blocks batch close
  const interruptedSub = { ...baseClosable, bucket: 'interrupted' as const };
  assert.equal(evaluateEntryCloseGuard(interruptedSub, { allowInterrupted: true }).allowed, true);
  assert.equal(evaluateEntryCloseGuard(interruptedSub, { allowInterrupted: false }).allowed, false);
  assert.equal(resolveEntryCloseStrategy(interruptedSub), 'bot_chat_native');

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
    { label: 'Closable bucket but hasActiveWait flag set', patch: { hasActiveWait: true } },
    { label: 'Closable bucket but hasEnabledAutomation flag set', patch: { hasEnabledAutomation: true } },
  ];

  for (const tc of blockedCases) {
    const entry = { ...baseClosable, ...tc.patch };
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

test('parseSessionAutomationsMap strictly matches Orca ZEo rules: active one-shot Wait, recurring enabled automation, disabled automation, and non-chat automation', () => {
  const sidWait = 'da5b1fd3-37b7-400c-95d3-69e05b22dd25';
  const sidRecur = '22222222-2222-4222-8222-222222222222';
  const sidDisabled = '33333333-3333-4333-8333-333333333333';

  const map = parseSessionAutomationsMap([
    {
      id: 'auto-wait-1',
      name: '客户端v2.0.3打包结束后立即接棒去毛边锐化',
      enabled: true,
      once: { by: 1798627500000 },
      nextRunAt: null,
      rrule: null,
      bot: {
        botId: 'bot-1',
        runsIn: 'chat',
        chat: { sessionId: sidWait, title: '星流UI优化' },
        resultsTo: 'chat',
      },
    },
    {
      id: 'auto-recur-1',
      name: '每小时健康巡检',
      enabled: true,
      once: null,
      nextRunAt: 1798646400000,
      rrule: 'FREQ=HOURLY;BYMINUTE=0',
      bot: {
        botId: 'bot-1',
        runsIn: 'chat',
        chat: { sessionId: sidRecur, title: '巡检专窗' },
      },
    },
    {
      id: 'auto-disabled-1',
      name: '已关闭的一次性等待',
      enabled: false,
      once: { by: 1798629000000 },
      bot: {
        botId: 'bot-1',
        runsIn: 'chat',
        chat: { sessionId: sidDisabled, title: '已禁用' },
      },
    },
    {
      id: 'auto-runs-in-new',
      name: '每次新建会话运行',
      enabled: true,
      once: { by: 1798629000000 },
      bot: {
        botId: 'bot-1',
        runsIn: 'new',
        chat: { sessionId: sidDisabled },
      },
    },
    {
      id: 'auto-no-chat-sid',
      name: '首尔服务器安全巡检（无固定 chat.sessionId）',
      enabled: true,
      rrule: '0 */6 * * *',
      bot: {
        botId: 'bot-1',
        runsIn: 'chat',
      },
    },
  ]);

  assert.equal(map.size, 2);

  // One-shot Wait
  const waitBinding = map.get(sidWait);
  if (!waitBinding) throw new Error('expected waitBinding');
  assert.equal(waitBinding.activeWaits.length, 1);
  assert.equal(waitBinding.enabledAutomations.length, 1);
  assert.equal(waitBinding.primaryWaitName, '客户端v2.0.3打包结束后立即接棒去毛边锐化');
  assert.equal(waitBinding.nextWaitAt, 1798627500000);
  assert.equal(waitBinding.activeWaits[0].kind, 'once_wait');

  // Recurring enabled chat-bound automation: blocks closing, NOT an active one-shot Wait
  const recurBinding = map.get(sidRecur);
  if (!recurBinding) throw new Error('expected recurBinding');
  assert.equal(recurBinding.activeWaits.length, 0);
  assert.equal(recurBinding.enabledAutomations.length, 1);
  assert.equal(recurBinding.enabledAutomations[0].kind, 'recurring');
  assert.equal(recurBinding.enabledAutomations[0].rrule, 'FREQ=HOURLY;BYMINUTE=0');
  assert.equal(recurBinding.primaryWaitName, null);

  // Disabled / runsIn:'new' / missing chat.sessionId -> never included
  assert.equal(map.has(sidDisabled), false);
});

test('Plan A DB inspection & closeBotChatsNative: detects ff25de35 orphaned blocked task without calling task-update, and works identically for arbitrary unknown refusal text', async () => {
  for (const refusalText of [ORCA_COMPOUND_REFUSAL, FUTURE_UNKNOWN_REFUSAL]) {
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
      env.orch.prepare(`INSERT INTO messages VALUES (?, 'question', 'orca_session_id:20d5cfad-130a-42bd-8a2c-0c8599e9980e', ?, NULL, 'subj', 'body', 1, NULL, '{}', 1, '2026-12-30 06:37:27')`).run(
        'msg_4a43e2dd2156',
        `run:${runId}`
      );
      env.orch.prepare(`INSERT INTO bot_requests VALUES (?, ?, NULL)`).run('msg_4a43e2dd2156', `session:${sid}`);

      const lineage = await resolveAuthoritativeLineage({ sessionIds: [sid], dbDir: env.dir });
      assert.equal(lineage.pendingParentSids.has(sid), false);
      assert.deepEqual(lineage.bySession.get(sid)?.staleStoppedTasks, [
        { runId, taskId: 'task_d762c0565e6a', status: 'blocked' },
      ]);

      const check = await inspectSessionStaleCloseBlockers(sid, env.dir);
      assert.equal(check.safeToClose, false);
      assert.equal(check.hasStaleBlockedTasks, true);
      assert.deepEqual(check.activeBlockers, []);
      assert.equal(
        check.recoveryCommand,
        'orca orchestration run-use --id run_9762fe8f72a3 && orca orchestration task-update --id task_d762c0565e6a --run run_9762fe8f72a3 --status failed --result cancelled'
      );

      const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
      const pollutedEnv: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        ORCA_TERMINAL_HANDLE: 'term_other_caller',
        ORCA_SESSION_ID: '99999999-9999-9999-9999-999999999999',
        ORCA_AGENT_SESSION_ID: '99999999-9999-9999-9999-999999999999',
      };

      const closeRes = await closeBotChatsNative(
        'orca',
        'MacMini-04-功能开发⚙️',
        [sid],
        'a8322ec3-4846-4cff-ac2f-eda700780c6f',
        {
          dbDir: env.dir,
          env: pollutedEnv,
          sleepMs: async () => {},
          runCli: async (args, _timeoutMs, passedEnv) => {
            calls.push({ args, env: passedEnv });
            assert.notEqual(args[1], 'task-update', 'Plan A must never call invalid cross-chat task-update --from');
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { chats: [{ chatId: sid, status: 'refused', reason: refusalText }] },
              }),
            };
          },
        }
      );

      assert.equal(closeRes.closedIds.size, 0);
      assert.equal(calls.length, 1);
      assert.deepEqual(closeRes.staleBlockedTasksBySid.get(sid), [
        { runId, taskId: 'task_d762c0565e6a', status: 'blocked' },
      ]);
      const msg = closeRes.refused.get(sid) || '';
      assert.match(msg, /1 条已停 Worker 残留任务阻断关闭/);
      assert.match(msg, /删除/);
      assert.doesNotMatch(msg, /请复制终端恢复命令|task_d762c0565e6a|run_9762fe8f72a3/);
      for (const k of ORCA_CALLER_IDENTITY_ENV_KEYS) {
        assert.equal(calls[0].env?.[k], undefined);
      }
    } finally {
      env.cleanup();
    }
  }
});

test('Active-tab focus-shift retry is driven 100% by structured profile-state.db activeTabId (independent of refusal English text)', async () => {
  const env = createTempOrcaDbs();
  try {
    const sid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const homeSid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    env.profile.prepare(`INSERT INTO profile_state_document_parts VALUES ('workspaceSession', '["tabGroups","folder:bot"]', ?)`).run(
      JSON.stringify([{ id: 'grp-1', activeTabId: `structured-agent-session-${sid}` }])
    );

    const tabState = await inspectSessionTabStateInProfileDb(sid, env.dir);
    assert.equal(tabState.isActiveTab, true);
    assert.equal(tabState.isPinned, false);

    const calls: string[][] = [];
    let closeCalls = 0;
    const res = await closeBotChatsNative('orca', 'MacMini-04-功能开发⚙️', [sid], homeSid, {
      dbDir: env.dir,
      sleepMs: async () => {},
      runCli: async (args) => {
        calls.push(args);
        if (args[2] === 'close') {
          closeCalls++;
          if (closeCalls === 1) {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { chats: [{ chatId: sid, status: 'refused', reason: FUTURE_UNKNOWN_REFUSAL }] },
              }),
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { chats: [{ chatId: sid, status: 'closed' }] },
            }),
          };
        }
        return { stdout: JSON.stringify({ ok: true, result: { focused: true } }) };
      },
    });

    assert.equal(res.focusShifted, true);
    assert.equal(res.closedIds.has(sid), true);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1], ['bot', 'chats', 'open', `chat:${homeSid}`, '--bot', 'MacMini-04-功能开发⚙️', '--focus', '--json']);
  } finally {
    env.cleanup();
  }
});

test('Structured DB + automations blockers: every FIT+WIT+profile-state+automation blocker produces exact Chinese reason independent of Orca English text', async () => {
  const scenarios: Array<{
    name: string;
    expectedBlocker: string;
    expectedChineseSubstring: string;
    mutate: (env: ReturnType<typeof createTempOrcaDbs>, sid: string, runId: string) => void;
    automations?: unknown[];
  }> = [
    {
      name: 'pinned tab in profile-state.db',
      expectedBlocker: 'pinned_tab',
      expectedChineseSubstring: '标签已固定（Pinned）',
      mutate: (env, sid) => {
        env.profile.prepare(`INSERT INTO profile_state_document_parts VALUES ('workspaceSession', '["unifiedTabs","folder:bot"]', ?)`).run(
          JSON.stringify([{ id: `structured-agent-session-${sid}`, entityId: sid, isPinned: true }])
        );
      },
    },
    {
      name: 'live open turn',
      expectedBlocker: 'live_turn_open',
      expectedChineseSubstring: '仍有进行中的回复轮次',
      mutate: (env, sid) => {
        env.asd.prepare(`UPDATE agent_session_records SET record_json = ? WHERE session_id = ?`).run(
          JSON.stringify({ sessionId: sid, lastTurn: { state: 'open' } }),
          sid
        );
      },
    },
    {
      name: 'open bot item',
      expectedBlocker: 'open_bot_item',
      expectedChineseSubstring: '关联未完成的待办/Item',
      mutate: (env, sid) => {
        env.items.prepare(`INSERT INTO items VALUES ('item_1', ?, 'needs_you')`).run(sid);
      },
    },
    {
      name: 'unread mail targeting run',
      expectedBlocker: 'unread_mail',
      expectedChineseSubstring: '存在未读的跨 Bot 消息',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO messages VALUES ('msg_unread', 'question', 'orca_session_id:22222222-2222-2222-2222-222222222222', ?, NULL, 's', 'b', 0, NULL, '{}', 9, '2026-12-30 10:00:00')`).run(`run:${runId}`);
      },
    },
    {
      name: 'awaiting bot request',
      expectedBlocker: 'awaiting_bot_request',
      expectedChineseSubstring: '存在等待答复的跨 Bot 请求',
      mutate: (env, sid) => {
        env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_wait', ?, 1)`).run(`session:${sid}`);
      },
    },
    {
      name: 'open_bot_requests from session/run handle (FIT/WIT)',
      expectedBlocker: 'open_bot_request',
      expectedChineseSubstring: '存在尚未收回的对外 Bot 请求',
      mutate: (env, sid) => {
        env.orch.prepare(`INSERT INTO open_bot_requests VALUES (?, 'msg_open_req_1')`).run(`orca_session_id:${sid}`);
      },
    },
    {
      name: 'automation_chat in bot_conversation_acts_for',
      expectedBlocker: 'automation_chat',
      expectedChineseSubstring: '绑定了启用中的 Orca 自动化任务',
      mutate: (env, sid) => {
        env.orch.prepare(`INSERT INTO bot_conversation_acts_for VALUES (?, '[]', 'auto_123')`).run(sid);
      },
    },
    {
      name: 'pending question_threads row (WIT)',
      expectedBlocker: 'pending_question_thread',
      expectedChineseSubstring: '存在待回复的提问线程',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO question_threads VALUES ('msg_qt_1', ?, 'ctx_stopped', 'structworker_x', 'pending')`).run(runId);
      },
    },
    {
      name: 'pending decision gate (WIT)',
      expectedBlocker: 'pending_decision_gate',
      expectedChineseSubstring: '存在待决决策门（Decision Gate）',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO decision_gates VALUES ('gate_1', ?, 'task_blocked', 'pending')`).run(runId);
      },
    },
    {
      name: 'active worker dispatch (WIT)',
      expectedBlocker: 'active_dispatch',
      expectedChineseSubstring: '存在运行中的 Worker 调度',
      mutate: (env, sid, runId) => {
        env.orch.prepare(`INSERT INTO tasks VALUES ('task_active', ?, 'dispatched')`).run(runId);
        env.orch.prepare(`INSERT INTO dispatch_contexts VALUES ('ctx_active', ?, 'task_active', '11111111-1111-1111-1111-111111111111', ?, NULL, 'structworker_active', NULL, 'dispatched', NULL, '2026-12-30 10:00:00')`).run(runId, sid);
        env.orch.prepare(`INSERT INTO worker_dispatches VALUES ('ctx_active', 'ready', 'folder:1', 'structworker_active')`).run();
      },
    },
    {
      name: 'unreleased worker resource',
      expectedBlocker: 'unreleased_worker',
      expectedChineseSubstring: '存在尚未释放的 Worker 终端',
      mutate: (env) => {
        env.orch.prepare(`UPDATE worker_terminal_resources SET ownership_state = 'owned', release_state = 'retained' WHERE owner_dispatch_id = 'ctx_stopped'`).run();
      },
    },
    {
      name: 'active remote_dispatches with task_settled_here=0 (WIT)',
      expectedBlocker: 'active_remote_dispatch',
      expectedChineseSubstring: '存在运行中的远端 Worker 调度',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO remote_dispatches VALUES ('rdisp_1', 'conv_1', ?, 'env_1', 'task_remote', 'dispatched', 0)`).run(runId);
      },
    },
    {
      name: 'open remote_run_links + reserved remote_placements (WIT)',
      expectedBlocker: 'reserved_remote_placement',
      expectedChineseSubstring: '存在远端预留中的调度资源',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO remote_run_links VALUES ('conv_res', ?, 'open')`).run(runId);
        env.orch.prepare(`INSERT INTO remote_placements VALUES ('task_res', ?, 'conv_res', 'reserved')`).run(runId);
      },
    },
    {
      name: 'open remote_owned_questions with ended IS NULL (WIT)',
      expectedBlocker: 'open_remote_question',
      expectedChineseSubstring: '存在未结束的远端提问',
      mutate: (env, _sid, runId) => {
        env.orch.prepare(`INSERT INTO remote_owned_questions VALUES ('msg_roq_1', 'conv_q', ?, 'env_1', 'rdisp_q', NULL)`).run(runId);
      },
    },
    {
      name: 'active one-shot Wait via orca automations list (ZEo)',
      expectedBlocker: 'active_scheduled_wait',
      expectedChineseSubstring: '存在启用中的定时等待任务',
      mutate: () => {},
      automations: [
        {
          id: 'wait-1',
          name: '定时接棒',
          enabled: true,
          once: { by: 1798627500000 },
          bot: { botId: 'b1', runsIn: 'chat', chat: { sessionId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } },
        },
      ],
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

      if (!sc.automations) {
        const check = await inspectSessionStaleCloseBlockers(sid, env.dir);
        assert.equal(check.safeToClose, false);
        assert.equal(check.hasStaleBlockedTasks, false, `[${sc.name}] MUST NOT classify as stale-only when real blocker exists`);
        assert.ok(
          check.activeBlockers.includes(sc.expectedBlocker),
          `[${sc.name}] expected blocker ${sc.expectedBlocker}, got ${JSON.stringify(check.activeBlockers)}`
        );
      }

      const automationsBySid = sc.automations ? parseSessionAutomationsMap(sc.automations) : null;
      const closeRes = await closeBotChatsNative('orca', 'MacMini-04-功能开发⚙️', [sid], null, {
        dbDir: env.dir,
        automationsBySid,
        sleepMs: async () => {},
        runCli: async () => ({
          stdout: JSON.stringify({
            ok: true,
            result: { chats: [{ chatId: sid, status: 'refused', reason: FUTURE_UNKNOWN_REFUSAL }] },
          }),
        }),
      });

      assert.equal(closeRes.closedIds.size, 0);
      const errMsg = closeRes.refused.get(sid) || '';
      assert.ok(
        errMsg.includes(sc.expectedChineseSubstring),
        `[${sc.name}] expected structured reason containing "${sc.expectedChineseSubstring}", got "${errMsg}"`
      );
    } finally {
      env.cleanup();
    }
  }
});

test('Older Orca orchestration.db missing optional FIT/WIT tables degrades safely without crashing and settled remote_dispatches do not block', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-radar-legacy-db-'));
  const orch = new DatabaseSync(join(dir, 'orchestration.db'));
  try {
    const sid = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const runId = 'run_legacy';
    orch.exec(`
      CREATE TABLE runs (id TEXT PRIMARY KEY, coordinator_orca_session_id TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT, status TEXT);
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, status TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, to_handle TEXT, read INTEGER);
    `);
    orch.prepare(`INSERT INTO runs VALUES (?, ?)`).run(runId, sid);
    orch.prepare(`INSERT INTO tasks VALUES ('task_old_blocked', ?, 'blocked')`).run(runId);
    orch.prepare(`INSERT INTO dispatch_contexts VALUES ('ctx_old_stopped', ?, 'task_old_blocked', 'failed')`).run(runId);

    const check = await inspectSessionStaleCloseBlockers(sid, dir);
    assert.equal(check.hasStaleBlockedTasks, true);
    assert.deepEqual(check.activeBlockers, []);
    assert.deepEqual(check.staleTasks, [{ runId, taskId: 'task_old_blocked', status: 'blocked' }]);

    orch.exec(`
      CREATE TABLE remote_dispatches (
        dispatch_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        task_settled_here INTEGER NOT NULL DEFAULT 0
      );
    `);
    orch.prepare(`INSERT INTO remote_dispatches VALUES ('rdisp_settled', ?, 'dispatched', 1)`).run(runId);
    const check2 = await inspectSessionStaleCloseBlockers(sid, dir);
    assert.equal(check2.hasStaleBlockedTasks, true);
    assert.deepEqual(check2.activeBlockers, []);
  } finally {
    try { orch.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('closeBotChatsNative detects unsupportedCommand strictly via structured JSON error.code (zero English regex)', async () => {
  const sid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const res = await closeBotChatsNative('orca', 'MacMini-04-功能开发⚙️', [sid], null, {
    sleepMs: async () => {},
    runCli: async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'unknown_command', message: 'Arbitrary localized message' },
      }),
    }),
  });
  assert.equal(res.unsupportedCommand, true);

  const parsed = parseBotChatsCloseOutput(
    JSON.stringify({ ok: false, error: { code: 'unknown_command', message: 'x' } }),
    [sid]
  );
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errorCode, 'unknown_command');
});

test('sanitizeOrcaCallerIdentityEnv strips all caller attestation env vars case-insensitively while keeping standard runtime env', () => {
  const input: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin',
    ORCA_USER_DATA_PATH: '/tmp/orca',
    ORCA_TERMINAL_HANDLE: 'structworker_abc',
    orca_session_id: '11111111-1111-1111-1111-111111111111',
    ORCA_AGENT_SESSION_ID: '11111111-1111-1111-1111-111111111111',
    ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND: 'local',
    ORCA_ORCHESTRATION_COMPATIBILITY_ATTACHMENT: 'secret',
  };
  const out = sanitizeOrcaCallerIdentityEnv(input);
  assert.equal(out.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(out.ORCA_USER_DATA_PATH, '/tmp/orca');
  assert.equal(out.ORCA_TERMINAL_HANDLE, undefined);
  assert.equal(out.orca_session_id, undefined);
  assert.equal(out.ORCA_AGENT_SESSION_ID, undefined);
  assert.equal(out.ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND, undefined);
  assert.equal(out.ORCA_ORCHESTRATION_COMPATIBILITY_ATTACHMENT, undefined);
});

test('formatStructuredCloseBlockersReason & display-only translateBotChatCloseReason behave cleanly', () => {
  assert.equal(
    formatStructuredCloseBlockersReason(['unread_mail', 'open_bot_request', 'unread_mail']),
    '该对话存在未读的跨 Bot 消息、存在尚未收回的对外 Bot 请求，暂不可关闭'
  );
  assert.equal(
    formatStructuredCloseBlockersReason(['pinned_tab', 'active_scheduled_wait']),
    '该对话标签已固定（Pinned），请先取消固定、存在启用中的定时等待任务，暂不可关闭'
  );
  const staleReason = formatStructuredCloseBlockersReason([], [{ runId: 'run_1', taskId: 'task_1', status: 'blocked' }]);
  assert.match(staleReason, /1 条已停 Worker 残留任务阻断关闭/);
  assert.match(staleReason, /删除/);
  assert.doesNotMatch(staleReason, /复制终端恢复命令|task_1|run_1/);
  assert.equal(
    translateBotChatCloseReason('It is a Home Chat.'),
    '这是 Bot 主入口（Home Chat），不可关闭'
  );
  assert.equal(
    translateBotChatCloseReason(FUTURE_UNKNOWN_REFUSAL),
    'Orca 保护策略阻止关闭该对话（请检查会话状态或进入标签手动关闭）'
  );
});

test('v2.17.10 Reused bot_mail child C created by closed parent A attaches to open parent B on active unreplied question via bot_requests.taken_by fallback', async () => {
  const env = createTempOrcaDbs();
  try {
    const parentA = '11111111-1111-4111-8111-111111111111';
    const parentB = '22222222-2222-4222-8222-222222222222';
    const parentClosedD = '44444444-4444-4444-8444-444444444444';
    const childC = '33333333-3333-4333-8333-333333333333';

    // Child C was originally born from closed parent A (stored permanently in agent-session-domain.db)
    env.asd.prepare(`INSERT INTO journal_chat_state VALUES (?, 'ep1')`).run(childC);
    env.asd.prepare(`INSERT INTO journal_items VALUES (?, 'ep1', 1, 0, 'message', 'user', ?)`).run(
      childC,
      JSON.stringify({
        body: {
          blocks: [{ text: `──── From: orca_session_id:${parentA} ────\nSubject: Old task` }],
        },
      })
    );

    // Historical answered question from A -> C
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_old_a', 'question', ?, ?, NULL, 'Old', 'old', 1, NULL, NULL, 10, '2026-12-29 03:28:17')`
    ).run(`orca_session_id:${parentA}`, `orca_session_id:${childC}`);
    env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_old_a', ?, NULL)`).run(`session:${childC}`);
    env.orch.prepare(`INSERT INTO bot_request_outcomes VALUES ('msg_old_a', 'answered')`).run();

    // New active unreplied question from open parent B -> run:run_unmapped (not in runs table!)
    // Authoritative target session C is only present in bot_requests.taken_by (mixed case)
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_new_b', 'question', ?, 'run:run_unmapped_9d2028', NULL, 'New', 'new', 1, NULL, NULL, 20, '2026-12-31 08:40:50')`
    ).run(`orca_session_id:${parentB}`);
    env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_new_b', ?, 1)`).run(`SESSION:${childC.toUpperCase()}`);
    env.orch.prepare(`INSERT INTO open_bot_requests VALUES (?, 'msg_new_b')`).run(`orca_session_id:${parentB}`);

    // Even if a later active inbound came from a closed parent D, open parent B must still win
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_closed_d', 'question', ?, 'run:run_unmapped_closed', NULL, 'ClosedD', 'd', 1, NULL, NULL, 25, '2026-12-31 08:41:00')`
    ).run(`orca_session_id:${parentClosedD}`);
    env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_closed_d', ?, 1)`).run(`session:${childC}`);
    env.orch.prepare(`INSERT INTO open_bot_requests VALUES (?, 'msg_closed_d')`).run(`orca_session_id:${parentClosedD}`);

    const res = await resolveAuthoritativeLineage({
      sessionIds: [parentB, childC],
      openSids: new Set([parentB, childC]),
      dbDir: env.dir,
    });

    const linC = res.bySession.get(childC);
    assert.ok(linC, 'child C lineage should exist');
    assert.equal(linC.originKind, 'bot_mail');
    assert.equal(linC.parentSessionId, parentB, 'reused child C must attach to active open parent B, not closed birth parent A or closed D');
    assert.equal(linC.activeHomeDelegatorSid, parentB);
    assert.equal(res.pendingParentSids.has(parentB), true);
  } finally {
    env.cleanup();
  }
});

test('v2.17.10 Reused bot_mail and unflushed unknown child C stay attached to still-open parent B via latestOpenMailParent even after replying', async () => {
  const env = createTempOrcaDbs();
  try {
    const parentA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const parentB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const childC = 'cccccccc-3333-4333-8333-333333333333';
    const unknownChildU = 'dddddddd-4444-4444-8444-444444444444';

    // Child C born from closed parent A
    env.asd.prepare(`INSERT INTO journal_chat_state VALUES (?, 'ep1')`).run(childC);
    env.asd.prepare(`INSERT INTO journal_items VALUES (?, 'ep1', 1, 0, 'message', 'user', ?)`).run(
      childC,
      JSON.stringify({
        body: {
          blocks: [{ text: `──── From: orca_session_id:${parentA} ────\nSubject: Archived` }],
        },
      })
    );

    // Historical answered round from closed A -> C
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_a1', 'question', ?, ?, NULL, 'A', 'a', 1, NULL, NULL, 10, '2026-12-29 03:28:17')`
    ).run(`orca_session_id:${parentA}`, `orca_session_id:${childC}`);
    env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_a1', ?, NULL)`).run(`session:${childC}`);
    env.orch.prepare(`INSERT INTO bot_request_outcomes VALUES ('msg_a1', 'answered')`).run();

    // Recent answered round from still-open B -> C (resolved via taken_by)
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_b1', 'question', ?, 'run:run_reused_c', NULL, 'B', 'b', 1, NULL, NULL, 20, '2026-12-31 06:39:28')`
    ).run(`orca_session_id:${parentB}`);
    env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_b1', ?, NULL)`).run(`session:${childC}`);
    env.orch.prepare(`INSERT INTO bot_request_outcomes VALUES ('msg_b1', 'answered')`).run();
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_b1_reply', 'status', ?, ?, NULL, 'Re: B', 'done', 1, 'msg_b1', NULL, 21, '2026-12-31 06:58:50')`
    ).run(`orca_session_id:${childC}`, `orca_session_id:${parentB}`);

    // Unflushed brand-new 'unknown' child U (no journal_items row): A earlier (closed), B later (open, answered)
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_u_a', 'question', ?, ?, NULL, 'UA', 'ua', 1, NULL, NULL, 30, '2026-12-29 03:28:17')`
    ).run(`orca_session_id:${parentA}`, `orca_session_id:${unknownChildU}`);
    env.orch.prepare(`INSERT INTO bot_request_outcomes VALUES ('msg_u_a', 'answered')`).run();
    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_u_b', 'question', ?, 'bot:bot-3', NULL, 'UB', 'ub', 1, NULL, NULL, 35, '2026-12-31 07:00:00')`
    ).run(`orca_session_id:${parentB}`);
    env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_u_b', ?, NULL)`).run(`session:${unknownChildU}`);
    env.orch.prepare(`INSERT INTO bot_request_outcomes VALUES ('msg_u_b', 'answered')`).run();

    const res = await resolveAuthoritativeLineage({
      sessionIds: [parentB, childC, unknownChildU],
      openSids: new Set([parentB, childC, unknownChildU]),
      dbDir: env.dir,
    });

    const linC = res.bySession.get(childC);
    assert.ok(linC);
    assert.equal(linC.originKind, 'bot_mail');
    assert.equal(linC.parentSessionId, parentB, 'after replying to B, child C must remain nested under still-open B via latestOpenMailParent');
    assert.equal(linC.activeHomeDelegatorSid, null);

    const linU = res.bySession.get(unknownChildU);
    assert.ok(linU);
    assert.equal(linU.originKind, 'unknown');
    assert.equal(linU.parentSessionId, parentB, 'unknown child U must follow active/latestOpenMailParent priority chain to open parent B');
  } finally {
    env.cleanup();
  }
});

test('v2.17.10 Human-initiated chat is never swallowed into a parent (parentSessionId stays null) even when receiving bot mail', async () => {
  const env = createTempOrcaDbs();
  try {
    const parentB = '22222222-aaaa-4aaa-8aaa-222222222222';
    const humanH = '99999999-aaaa-4aaa-8aaa-999999999999';

    env.asd.prepare(`INSERT INTO journal_chat_state VALUES (?, 'ep1')`).run(humanH);
    env.asd.prepare(`INSERT INTO journal_items VALUES (?, 'ep1', 1, 0, 'message', 'user', ?)`).run(
      humanH,
      JSON.stringify({
        body: {
          blocks: [{ text: '帮我检查下星流控制台页面排版' }],
        },
      })
    );

    env.orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, subject, body, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_to_human', 'question', ?, 'run:run_human', NULL, 'Ping', 'ping', 1, NULL, NULL, 10, '2026-12-31 08:40:50')`
    ).run(`orca_session_id:${parentB}`);
    env.orch.prepare(`INSERT INTO bot_requests VALUES ('msg_to_human', ?, 1)`).run(`session:${humanH}`);
    env.orch.prepare(`INSERT INTO open_bot_requests VALUES (?, 'msg_to_human')`).run(`orca_session_id:${parentB}`);

    const res = await resolveAuthoritativeLineage({
      sessionIds: [parentB, humanH],
      openSids: new Set([parentB, humanH]),
      dbDir: env.dir,
    });

    const linH = res.bySession.get(humanH);
    assert.ok(linH);
    assert.equal(linH.originKind, 'human');
    assert.equal(linH.parentSessionId, null, 'human-initiated chat must never be swallowed under another session');
    assert.equal(linH.activeHomeDelegatorSid, parentB, 'Home chat activeHomeDelegatorSid tracking still works');
  } finally {
    env.cleanup();
  }
});

test('v2.17.10 Legacy orchestration.db where bot_requests lacks taken_by column degrades safely without throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-radar-legacy-botreq-'));
  const orch = new DatabaseSync(join(dir, 'orchestration.db'));
  try {
    const parentB = '55555555-5555-4555-8555-555555555555';
    const childC = '66666666-6666-4666-8666-666666666666';
    orch.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        type TEXT,
        from_handle TEXT,
        to_handle TEXT,
        sender_pane_key TEXT,
        read INTEGER,
        reply_to TEXT,
        payload TEXT,
        sequence INTEGER,
        created_at TEXT
      );
      CREATE TABLE bot_requests (
        message_id TEXT PRIMARY KEY,
        awaiting INTEGER
      );
    `);
    orch.prepare(
      `INSERT INTO messages (id, type, from_handle, to_handle, sender_pane_key, read, reply_to, payload, sequence, created_at)
       VALUES ('msg_legacy_req', 'question', ?, ?, NULL, 0, NULL, NULL, 1, '2026-12-31 08:40:50')`
    ).run(`orca_session_id:${parentB}`, `orca_session_id:${childC}`);
    orch.prepare(`INSERT INTO bot_requests (message_id, awaiting) VALUES ('msg_legacy_req', 1)`).run();

    const res = await resolveAuthoritativeLineage({
      sessionIds: [parentB, childC],
      openSids: new Set([parentB, childC]),
      dbDir: dir,
    });

    assert.equal(res.dbAvailable, true);
    const linC = res.bySession.get(childC);
    assert.ok(linC);
    assert.equal(linC.parentSessionId, parentB);
    assert.equal(res.pendingParentSids.has(parentB), true);
  } finally {
    try { orch.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.17.11 hiddenStaleMap fault-tolerant deserialization, snapshot filtering, and auto-unhide on new activity or bucket change', () => {
  assert.equal(HIDDEN_STALE_STORAGE_KEY, 'botRadar.hiddenStale.v1');
  assert.equal(HIDDEN_STALE_UPDATED_TOLERANCE_MS, 2000);

  // Fault-tolerant deserialization ignores corrupt/non-object payloads cleanly
  assert.deepEqual(deserializeHiddenStaleMap(null), {});
  assert.deepEqual(deserializeHiddenStaleMap(['bad']), {});
  assert.deepEqual(
    deserializeHiddenStaleMap({
      '': { hiddenAt: 1000, updatedAt: 500 },
      bad1: null,
      bad2: { hiddenAt: 'NaN', updatedAt: 500 },
      bad3: { hiddenAt: 0, updatedAt: 500 },
      bad4: { hiddenAt: 1000, updatedAt: -1 },
      'ws::ok': { hiddenAt: 200_000, updatedAt: 100_000 },
    }),
    { 'ws::ok': { hiddenAt: 200_000, updatedAt: 100_000 } }
  );

  const sid = '88888888-8888-4888-8888-888888888881';
  const map: HiddenStaleMap = {};
  recordHiddenStaleEntry(map, {
    key: `folder:bot4::${sid}`,
    sessionId: sid,
    updatedAt: 100_000,
    now: 200_000,
  });

  // 1. stale_task_blocked with updatedAt <= record.updatedAt + 2000 -> filtered out completely
  const atBoundary = applyHiddenStaleFilter(
    [
      { key: `folder:bot4::${sid}`, sessionId: sid, bucket: 'stale_task_blocked', updatedAt: 102_000 },
      { key: 'folder:bot4::other', sessionId: null, bucket: 'closable', updatedAt: 100_000 },
    ],
    map
  );
  assert.equal(atBoundary.removedCount, 1);
  assert.equal(atBoundary.unhiddenCount, 0);
  assert.equal(atBoundary.changed, false);
  assert.deepEqual(atBoundary.entries.map((e) => e.key), ['folder:bot4::other']);

  // 2. stale_task_blocked with updatedAt > record.updatedAt + 2000 -> auto-unhidden & deleted from map
  const onNewActivity = applyHiddenStaleFilter(
    [{ key: `folder:bot4::${sid}`, sessionId: sid, bucket: 'stale_task_blocked', updatedAt: 102_001 }],
    map
  );
  assert.equal(onNewActivity.removedCount, 0);
  assert.equal(onNewActivity.unhiddenCount, 1);
  assert.equal(onNewActivity.changed, true);
  assert.equal(onNewActivity.entries.length, 1);
  assert.deepEqual(map, {});

  // 3. Re-hide and transition bucket !== 'stale_task_blocked' (even without updatedAt increase) -> auto-unhidden & restored
  recordHiddenStaleEntry(map, {
    key: `folder:bot4::${sid}`,
    sessionId: sid,
    updatedAt: 100_000,
    now: 210_000,
  });
  const onBucketChange = applyHiddenStaleFilter(
    [{ key: `open::${sid}`, sessionId: sid, bucket: 'working', updatedAt: 100_000 }],
    map
  );
  assert.equal(onBucketChange.removedCount, 0);
  assert.equal(onBucketChange.unhiddenCount, 1);
  assert.equal(onBucketChange.changed, true);
  assert.equal(onBucketChange.entries.length, 1);
  assert.equal(`sid:${sid}` in map, false);
});

test('v2.17.11 removeStale action (native closed vs persistent hidden fallback) and resetCaches restore contract', async () => {
  const sid = '99999999-9999-4999-8999-999999999991';
  const baseTarget = {
    key: `folder:bot4::${sid}`,
    sessionId: sid,
    botName: 'MacMini-04-功能开发⚙️',
    workspaceId: 'folder:bot4',
    isBot: true,
    isHome: false,
    isDispatchedWorker: false,
    bucket: 'stale_task_blocked' as const,
    waitingOnChildren: false,
    itemStatus: null,
    updatedAt: 500_000,
  };

  // Case A: Native close succeeds -> mode === 'closed', calls markRecentlyClosed, does NOT persist hiddenStale
  {
    const map: HiddenStaleMap = {};
    const closedMarks: Array<{ key: string; sid: string | null }> = [];
    let saveCalls = 0;
    const res = await executeRemoveStaleAction({
      target: baseTarget,
      hiddenStaleMap: map,
      now: 600_000,
      tryNativeClose: async () => ({ closed: true, focusShifted: false }),
      onClosed: (key, s) => closedMarks.push({ key, sid: s }),
      onSaveHiddenStale: async () => {
        saveCalls++;
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'closed');
    assert.deepEqual(closedMarks, [{ key: baseTarget.key, sid }]);
    assert.equal(saveCalls, 0);
    assert.deepEqual(map, {});
  }

  // Case B: Still blocked by Orca stale task -> degrades to persistent hiddenStaleMap & returns mode === 'hidden'
  {
    const map: HiddenStaleMap = {};
    let saveCalls = 0;
    const res = await executeRemoveStaleAction({
      target: baseTarget,
      hiddenStaleMap: map,
      now: 610_000,
      tryNativeClose: async () => ({ closed: false }),
      onSaveHiddenStale: async () => {
        saveCalls++;
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'hidden');
    assert.equal(saveCalls, 1);
    assert.deepEqual(map[baseTarget.key], { hiddenAt: 610_000, updatedAt: 500_000 });
    assert.deepEqual(map[`sid:${sid}`], { hiddenAt: 610_000, updatedAt: 500_000 });

    // Filtered out on next snapshot build
    const hiddenPass = applyHiddenStaleFilter([baseTarget], map);
    assert.equal(hiddenPass.removedCount, 1);
    assert.equal(hiddenPass.entries.length, 0);

    // resetCaches clears hiddenStaleMap for 'dismissed', 'ignored', and 'all' -> entry restores immediately
    assert.equal(shouldResetHiddenStale('dismissed'), true);
    assert.equal(shouldResetHiddenStale('ignored'), true);
    assert.equal(shouldResetHiddenStale('all'), true);
    assert.equal(shouldResetHiddenStale(undefined), true);
    for (const k of Object.keys(map)) delete map[k];
    const restoredPass = applyHiddenStaleFilter([baseTarget], map);
    assert.equal(restoredPass.removedCount, 0);
    assert.equal(restoredPass.entries.length, 1);
  }

  // Case C: Active working entry refuses removal safely
  {
    const map: HiddenStaleMap = {};
    const res = await executeRemoveStaleAction({
      target: { ...baseTarget, bucket: 'working' },
      hiddenStaleMap: map,
      onSaveHiddenStale: async () => {},
    });
    assert.equal(res.ok, false);
    assert.deepEqual(map, {});
  }

  // Case D: Source contract verifies worker wires removeStale RPC, loadHiddenStale, and resetCaches
  const workerSrc = readFileSync(join(HERE, 'worker.ts'), 'utf8');
  assert.match(workerSrc, /orca\.panels\.handle\('removeStale'/);
  assert.match(workerSrc, /await loadHiddenStale\(\);/);
  assert.match(workerSrc, /if \(shouldResetHiddenStale\(scope\)\)/);
});

test('v2.17.13 shouldPromoteToScheduledWait promotes passive itemStatus=waiting without overriding active turn or real waitingOnChildren', () => {
  // 1. Live turn rawState helper
  assert.equal(isLiveTurnRawState('working'), true);
  assert.equal(isLiveTurnRawState('running'), true);
  assert.equal(isLiveTurnRawState('WORKING'), true);
  assert.equal(isLiveTurnRawState('done'), false);
  assert.equal(isLiveTurnRawState('idle'), false);
  assert.equal(isLiveTurnRawState(null), false);

  // 2. Passive item waiting (`itemStatus === 'waiting'`, `!waitingOnChildren`, non-live rawState) -> MUST promote to scheduled_wait
  assert.equal(
    shouldPromoteToScheduledWait({
      bucket: 'working',
      rawState: 'done',
      waitingOnChildren: false,
      itemStatus: 'waiting',
    }),
    true
  );
  assert.equal(
    shouldPromoteToScheduledWait({
      bucket: 'working',
      rawState: 'idle',
      waitingOnChildren: false,
      itemStatus: 'waiting',
    }),
    true
  );

  // 3. Standard idle/closable/just_done/home_idle entries -> promote to scheduled_wait
  for (const bucket of ['closable', 'just_done', 'home_idle'] as const) {
    assert.equal(
      shouldPromoteToScheduledWait({
        bucket,
        rawState: 'done',
        waitingOnChildren: false,
        itemStatus: null,
      }),
      true
    );
  }

  // 4. Real waitingOnChildren === true -> MUST stay working (等待回流), NEVER overwritten
  assert.equal(
    shouldPromoteToScheduledWait({
      bucket: 'working',
      rawState: 'done',
      waitingOnChildren: true,
      itemStatus: 'waiting',
    }),
    false
  );
  assert.equal(
    shouldPromoteToScheduledWait({
      bucket: 'working',
      rawState: 'done',
      waitingOnChildren: true,
      itemStatus: null,
    }),
    false
  );

  // 5. Actively running a turn (`rawState === 'working' | 'running'`) -> MUST stay working (工作中), NEVER overwritten
  for (const rawState of ['working', 'running'] as const) {
    assert.equal(
      shouldPromoteToScheduledWait({
        bucket: 'working',
        rawState,
        waitingOnChildren: false,
        itemStatus: 'waiting',
      }),
      false
    );
    assert.equal(
      shouldPromoteToScheduledWait({
        bucket: 'working',
        rawState,
        waitingOnChildren: false,
        itemStatus: null,
      }),
      false
    );
  }

  // 6. Other priority states (needs_you, interrupted, stale_task_blocked) -> NEVER overwritten
  for (const bucket of ['needs_you', 'interrupted', 'stale_task_blocked'] as const) {
    assert.equal(
      shouldPromoteToScheduledWait({
        bucket,
        rawState: 'done',
        waitingOnChildren: false,
        itemStatus: 'waiting',
      }),
      false
    );
  }

  // 7. Close guard on promoted scheduled_wait with itemStatus === 'waiting' still blocks close with scheduled_wait reason
  const guardRes = evaluateEntryCloseGuard({
    isHome: false,
    waitingOnChildren: false,
    itemStatus: 'waiting',
    bucket: 'scheduled_wait',
    rawState: 'done',
    hasActiveWait: true,
    waitName: '验收星流 Windows CI 17:50 重跑产物上传',
  });
  assert.equal(guardRes.allowed, false);
  assert.match(guardRes.reason || '', /定时等待任务（验收星流 Windows CI 17:50 重跑产物上传）/);

  // 8. Source contract: worker uses shouldPromoteToScheduledWait, does not blindly force waitingOnChildren for cls.kind === 'waiting',
  //    and still propagates real activeParentSessionIds into waitingOnChildren when bucket === 'working' && itemStatus === 'waiting'
  const workerSrc = readFileSync(join(HERE, 'worker.ts'), 'utf8');
  assert.match(workerSrc, /if \(shouldPromoteToScheduledWait\(e\)\)/);
  const waitingBranchMatch = workerSrc.match(/else if \(cls\.kind === 'waiting'\) \{[\s\S]*?\} else if \(cls\.kind === 'in_progress_active'\)/);
  assert.ok(waitingBranchMatch, 'cls.kind === waiting branch must exist');
  assert.doesNotMatch(waitingBranchMatch[0], /e\.waitingOnChildren\s*=\s*true/);
  assert.match(workerSrc, /\(e\.bucket === 'working' && e\.itemStatus === 'waiting' && !isLiveTurnRawState\(e\.rawState\)\)/);
});

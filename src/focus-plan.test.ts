import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  formatEntryWorkspaceLabel,
  inspectSessionTabStateInProfileDb,
  isLivePtyTerminalHandle,
  readBotJsonMeta,
  resolveCanonicalBotName,
  resolveFocusOutcome,
  resolveFocusPlan,
} from './worker.ts';

test('isLivePtyTerminalHandle rejects structured chat workers and session IDs while accepting real PTY handles', () => {
  assert.equal(isLivePtyTerminalHandle('term_198bc46e-c0ec-4f08-afda-4e4177e0a7f2'), true);
  assert.equal(isLivePtyTerminalHandle('structworker_f77cf9b0-53f1-40fa-8820-39e9f32a5c7e'), false);
  assert.equal(isLivePtyTerminalHandle('dispatch:ctx_b68b1775a4de'), false);
  assert.equal(isLivePtyTerminalHandle('orca_session_id:c3433a96-f3df-4c05-89fa-7cb2cd51f7c6'), false);
  assert.equal(isLivePtyTerminalHandle('chat:c3433a96-f3df-4c05-89fa-7cb2cd51f7c6'), false);
  assert.equal(isLivePtyTerminalHandle(''), false);
  assert.equal(isLivePtyTerminalHandle(null), false);
});

test('resolveFocusPlan skips doomed terminal.focus and bot_chat for Git-worktree chat workers (wb-browser-speed-queue)', () => {
  const plan = resolveFocusPlan({
    workspaceId: '15538c48-434b-4f5d-bcc8-26635edfbd39::/Volumes/SN770/WorkspaceData/orca/starflow-workbench/wb-browser-speed-queue',
    terminalId: 'structworker_f77cf9b0-53f1-40fa-8820-39e9f32a5c7e',
    sessionId: 'c3433a96-f3df-4c05-89fa-7cb2cd51f7c6',
    botName: 'MacMini-04-功能开发⚙️',
    isBot: false,
    isDispatchedWorker: true,
  });

  assert.deepEqual(plan, [
    {
      kind: 'workspace',
      workspaceId: '15538c48-434b-4f5d-bcc8-26635edfbd39::/Volumes/SN770/WorkspaceData/orca/starflow-workbench/wb-browser-speed-queue',
    },
  ]);
});

test('resolveFocusPlan focuses Bot-folder dispatched chat workers directly via bot_chat before workspace fallback', () => {
  const plan = resolveFocusPlan({
    workspaceId: 'folder:e0346117-fb93-4cfb-8ba9-89a0747575d3',
    terminalId: 'structworker_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    sessionId: 'orca_session_id:5c0cbe35-1236-4db7-b2ab-734fee893377',
    botName: 'MacMini-04-功能开发⚙️',
    isBot: false,
    isDispatchedWorker: true,
  });

  assert.deepEqual(plan, [
    {
      kind: 'bot_chat',
      botName: 'MacMini-04-功能开发⚙️',
      sessionId: '5c0cbe35-1236-4db7-b2ab-734fee893377',
    },
    {
      kind: 'workspace',
      workspaceId: 'folder:e0346117-fb93-4cfb-8ba9-89a0747575d3',
    },
  ]);
});

test('resolveFocusPlan preserves PTY terminal focus first for CLI/PTY workers and standalone terminals', () => {
  const ptyWorkerPlan = resolveFocusPlan({
    workspaceId: 'repo::/tmp/wt-cli',
    terminalId: 'term_4469a736-136e-4430-9fe3-465516f3816e',
    sessionId: '11111111-2222-3333-4444-555555555555',
    botName: 'MacMini-04-功能开发⚙️',
    isBot: false,
    isDispatchedWorker: true,
  });
  assert.deepEqual(ptyWorkerPlan, [
    { kind: 'terminal', terminalId: 'term_4469a736-136e-4430-9fe3-465516f3816e' },
    { kind: 'workspace', workspaceId: 'repo::/tmp/wt-cli' },
  ]);

  const standalonePlan = resolveFocusPlan({
    workspaceId: 'repo::/tmp/wt-main',
    terminalId: 'term_ed11e262-131b-4df8-9b68-302d3e88986b',
    sessionId: null,
    botName: null,
    isBot: false,
    isDispatchedWorker: false,
  });
  assert.deepEqual(standalonePlan, [
    { kind: 'terminal', terminalId: 'term_ed11e262-131b-4df8-9b68-302d3e88986b' },
    { kind: 'workspace', workspaceId: 'repo::/tmp/wt-main' },
  ]);
});

test('resolveFocusPlan preserves normal Bot Home/Side chat focus with zero terminal hijack and fallback when sessionId is missing', () => {
  const botChatPlan = resolveFocusPlan({
    workspaceId: 'folder:f80c3af5-9f94-4b1f-b562-4e943dae18fb',
    terminalId: 'term_should_be_ignored',
    sessionId: 'chat:da5b1fd3-37b7-400c-95d3-69e05b22dd25',
    botName: 'MacMini-01-招财💰',
    isBot: true,
    isDispatchedWorker: false,
  });
  assert.deepEqual(botChatPlan, [
    {
      kind: 'bot_chat',
      botName: 'MacMini-01-招财💰',
      sessionId: 'da5b1fd3-37b7-400c-95d3-69e05b22dd25',
    },
  ]);

  const botNoSessionPlan = resolveFocusPlan({
    workspaceId: 'folder:fc2c8c0b-3ea2-4bf7-912e-2f0b6d67f3ba',
    terminalId: null,
    sessionId: null,
    botName: 'MacMini-05-视频制作🎬',
    isBot: true,
    isDispatchedWorker: false,
  });
  assert.deepEqual(botNoSessionPlan, [
    {
      kind: 'workspace',
      workspaceId: 'folder:fc2c8c0b-3ea2-4bf7-912e-2f0b6d67f3ba',
    },
  ]);
});

test('resolveFocusOutcome reports workspace_only ONLY when workspace fallback lands on non-active tab of multi-tab workspace', () => {
  // Multi-tab Git worktree structured chat where target tab is NOT active -> workspace_only with labels
  assert.deepEqual(
    resolveFocusOutcome({
      focusedStepKind: 'workspace',
      hasTargetSessionId: true,
      worktreeTabCount: 3,
      isActiveTab: false,
      targetTitle: '只读核查：A-0187 及 Item538 四端',
      workspaceLabel: 'ca-workspace · develop_V2.2.0',
    }),
    {
      ok: true,
      focusMode: 'workspace_only',
      targetTitle: '只读核查：A-0187 及 Item538 四端',
      workspaceLabel: 'ca-workspace · develop_V2.2.0',
    }
  );

  // Multi-tab Git worktree where target tab IS ALREADY active -> exact (silent)
  assert.deepEqual(
    resolveFocusOutcome({
      focusedStepKind: 'workspace',
      hasTargetSessionId: true,
      worktreeTabCount: 3,
      isActiveTab: true,
      targetTitle: '只读核查：A-0187',
      workspaceLabel: 'ca-workspace · develop_V2.2.0',
    }),
    { ok: true, focusMode: 'exact' }
  );

  // Single-tab Git worktree -> exact (silent)
  assert.deepEqual(
    resolveFocusOutcome({
      focusedStepKind: 'workspace',
      hasTargetSessionId: true,
      worktreeTabCount: 1,
      isActiveTab: false,
      targetTitle: '单标签会话',
      workspaceLabel: 'starflow-cloud · main',
    }),
    { ok: true, focusMode: 'exact' }
  );

  // Bot chat or PTY terminal focus -> always exact
  assert.deepEqual(
    resolveFocusOutcome({
      focusedStepKind: 'bot_chat',
      hasTargetSessionId: true,
      worktreeTabCount: 5,
      isActiveTab: false,
    }),
    { ok: true, focusMode: 'exact' }
  );
  assert.deepEqual(
    resolveFocusOutcome({
      focusedStepKind: 'terminal',
      hasTargetSessionId: true,
      worktreeTabCount: 5,
      isActiveTab: false,
    }),
    { ok: true, focusMode: 'exact' }
  );

  // Bot-folder worker whose bot_chat failed and fell back to workspace with >1 tab & non-active -> workspace_only
  assert.deepEqual(
    resolveFocusOutcome({
      focusedStepKind: 'workspace',
      hasTargetSessionId: true,
      worktreeTabCount: 4,
      isActiveTab: false,
      targetTitle: '后台派发 Worker',
      workspaceLabel: 'MacMini-04-功能开发⚙️',
    }),
    {
      ok: true,
      focusMode: 'workspace_only',
      targetTitle: '后台派发 Worker',
      workspaceLabel: 'MacMini-04-功能开发⚙️',
    }
  );
});

test('inspectSessionTabStateInProfileDb returns accurate isActiveTab and groupTabCount for multi-tab workspaces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-radar-focus-db-'));
  try {
    const profDir = join(dir, 'profiles', 'local-default');
    mkdirSync(profDir, { recursive: true });
    const db = new DatabaseSync(join(profDir, 'profile-state.db'));
    db.exec(`CREATE TABLE profile_state_document_parts (domain TEXT, part_key TEXT, payload TEXT)`);

    const activeSid = '11111111-1111-4111-8111-111111111111';
    const inactiveSid = '22222222-2222-4222-8222-222222222222';
    const wsKey = 'repo-1::/tmp/ca-workspace';
    db.prepare(`INSERT INTO profile_state_document_parts VALUES ('workspaceSession', ?, ?)`).run(
      JSON.stringify(['tabGroups', wsKey]),
      JSON.stringify([
        {
          id: 'grp-ca',
          worktreeId: wsKey,
          activeTabId: `structured-agent-session-${activeSid}`,
          tabOrder: [
            'term-tab-0',
            `structured-agent-session-${activeSid}`,
            `structured-agent-session-${inactiveSid}`,
          ],
        },
      ])
    );
    db.close();

    const activeState = await inspectSessionTabStateInProfileDb(activeSid, dir);
    assert.equal(activeState.isActiveTab, true);
    assert.equal(activeState.groupTabCount, 3);

    const inactiveState = await inspectSessionTabStateInProfileDb(inactiveSid, dir);
    assert.equal(inactiveState.isActiveTab, false);
    assert.equal(inactiveState.groupTabCount, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readBotJsonMeta + resolveCanonicalBotName protects bot chats focus against sidebar workspace renames', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-radar-botjson-'));
  try {
    writeFileSync(
      join(dir, 'bot.json'),
      JSON.stringify({ id: '1456018d-9f99-4286-ba8c-751c401754b7', name: 'MacMini-04-旧名称' }),
      'utf8'
    );
    const meta = readBotJsonMeta(dir);
    assert.deepEqual(meta, { id: '1456018d-9f99-4286-ba8c-751c401754b7', name: 'MacMini-04-旧名称' });

    const byId = new Map([['1456018d-9f99-4286-ba8c-751c401754b7', 'MacMini-04-功能开发⚙️']]);
    const names = new Set(['MacMini-04-功能开发⚙️', 'MacMini-01-招财💰']);

    // Priority 1: live `orca bot list --json` name matched by bot.json `id` wins over renamed sidebar displayName
    assert.equal(
      resolveCanonicalBotName({
        psBot: null,
        displayName: '自定义侧边栏别名',
        botJsonMeta: meta,
        botListById: byId,
        botListNames: names,
      }),
      'MacMini-04-功能开发⚙️'
    );

    // Priority 2: when `orca bot list` is temporarily unavailable, bot.json `name` wins over renamed sidebar displayName
    assert.equal(
      resolveCanonicalBotName({
        psBot: null,
        displayName: '自定义侧边栏别名',
        botJsonMeta: meta,
        botListById: new Map(),
        botListNames: new Set(),
      }),
      'MacMini-04-旧名称'
    );

    // Fallback when no bot.json exists: known displayName in botListNames still resolves cleanly
    assert.equal(
      resolveCanonicalBotName({
        psBot: null,
        displayName: 'MacMini-01-招财💰',
        botJsonMeta: null,
        botListById: byId,
        botListNames: names,
      }),
      'MacMini-01-招财💰'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatEntryWorkspaceLabel formats Git worktree and Bot labels cleanly', () => {
  assert.equal(
    formatEntryWorkspaceLabel({
      isBot: false,
      isBotFolder: false,
      project: 'ca-workspace',
      name: 'develop_V2.2.0',
    }),
    'ca-workspace · develop_V2.2.0'
  );
  assert.equal(
    formatEntryWorkspaceLabel({
      isBot: true,
      isBotFolder: true,
      botName: 'MacMini-04-功能开发⚙️',
      name: 'MacMini-04-功能开发⚙️',
      project: 'Bots',
    }),
    'MacMini-04-功能开发⚙️'
  );
});

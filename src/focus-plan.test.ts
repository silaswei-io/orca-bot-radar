import test from 'node:test';
import assert from 'node:assert/strict';
import { isLivePtyTerminalHandle, resolveFocusPlan } from './worker.ts';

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

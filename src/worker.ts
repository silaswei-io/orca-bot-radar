import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { OrcaWorkerApi } from 'orca/worker';
import {
  EMPTY_SESSION_TOKEN_METRICS,
  TranscriptTokenCache,
  extractHumanPromptTimestampMs,
  parseDbTurnTokenStep,
  type SessionTokenMetrics,
  type TranscriptTokenStep,
  type TurnTokenScope,
} from './token-metrics.ts';

const execFileAsync = promisify(execFile);
const DEFAULT_UPSTREAM_REPO = 'https://github.com/silaswei-io/orca-bot-radar.git';
const RUNNING_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type BucketKind =
  | 'interrupted'
  | 'needs_you'
  | 'working'
  | 'scheduled_wait'
  | 'just_done'
  | 'stale_task_blocked'
  | 'automation_bound'
  | 'closable'
  | 'home_idle';
export type ContextLevel = 'ok' | 'warn' | 'high' | 'critical';
export type SessionOriginKind = 'dispatched_worker' | 'bot_mail' | 'human' | 'unknown';
export type CloseStrategy =
  | 'bot_chat_native'
  | 'worker_release_native'
  | 'terminal_native'
  | 'worktree_chat_gui'
  | 'home_reset_native'
  | 'stale_task_blocked'
  | 'manual_only'
  | 'none';

export interface SessionBirthEnvelope {
  kind: SessionOriginKind;
  parentSid: string | null;
}

export interface StaleOrchestrationTask {
  runId: string;
  taskId: string;
  status: string;
}

export interface ScheduledWaitItem {
  id: string;
  name: string;
  kind: 'once_wait' | 'recurring';
  triggerAt: number | null;
  rrule: string | null;
}

export interface SessionAutomationBinding {
  enabledAutomations: ScheduledWaitItem[];
  activeWaits: ScheduledWaitItem[];
  nextWaitAt: number | null;
  primaryWaitName: string | null;
}

export interface SessionLineage {
  originKind: SessionOriginKind;
  parentSessionId: string | null;
  dispatchId: string | null;
  dispatchTerminalHandle: string | null;
  activeDispatch: boolean;
  canWorkerRelease: boolean;
  workerReleaseState: string | null;
  activeHomeDelegatorSid: string | null;
  hasPendingDecisionGate?: boolean;
  isAutomationChat?: boolean;
  staleStoppedTasks?: StaleOrchestrationTask[];
}

export interface EntryCloseGuardResult {
  allowed: boolean;
  reason?: string;
}

export interface AuthoritativeLineageResult {
  dbAvailable: boolean;
  bySession: Map<string, SessionLineage>;
  pendingParentSids: Set<string>;
}

export interface AuthoritativeOpenTabRecord {
  sessionId: string;
  tabId: string | null;
  position: number;
  workspaceId: string;
  workspaceKind: string;
  provider: string | null;
  conversationName: string | null;
  updatedAt: number;
  lastTurnState: string | null;
  lastTurnOutcome: string | null;
  lastTurnAt: number | null;
  lastPrompt: string | null;
  lastReply: string | null;
  claimStatus: string | null;
  inTabBar: boolean;
}

export interface AuthoritativeOpenTabsResult {
  dbAvailable: boolean;
  tabsBySid: Map<string, AuthoritativeOpenTabRecord>;
  liveBgBySid: Map<string, AuthoritativeOpenTabRecord>;
  tabCountByWorkspace: Map<string, number>;
}

export interface RadarEntry {
  key: string;
  workspaceId: string;
  terminalId: string | null;
  sessionId: string | null;
  name: string;
  botName: string | null;
  project: string;
  isBot: boolean;
  isBotFolder?: boolean;
  isDispatchedWorker?: boolean;
  originKind?: SessionOriginKind;
  dispatchId?: string | null;
  canWorkerRelease?: boolean;
  hasPendingDecisionGate?: boolean;
  isAutomationChat?: boolean;
  hasActiveWait?: boolean;
  hasEnabledAutomation?: boolean;
  scheduledWaits?: ScheduledWaitItem[] | null;
  enabledAutomations?: ScheduledWaitItem[] | null;
  waitUntilAt?: number | null;
  waitName?: string | null;
  staleBlockedTasks?: StaleOrchestrationTask[] | null;
  staleTaskRecoveryCommand?: string | null;
  inTabBar?: boolean;
  worktreeTabCount?: number;
  closeStrategy?: CloseStrategy;
  isHome: boolean;
  hasHomeContext?: boolean;
  canDirectClose: boolean;
  agentType: string | null;
  title: string;
  bucket: BucketKind;
  rawState: string;
  outcome: string | null;
  interruptReason: string | null;
  justCompletedAt: number | null;
  waitingOnChildren: boolean;
  itemNumber?: number | null;
  itemStatus?: 'needs_you' | 'waiting' | 'in_progress' | null;
  itemTitle?: string | null;
  toolName: string | null;
  lastMessage: string;
  lastHumanPrompt?: string | null;
  lastHumanPromptAt?: number | null;
  delegatedFrom: string | null;
  delegatedFromSessionId: string | null;
  delegationLabel: string;
  updatedAt: number;
  stateStartedAt: number;
  sessionCreatedAt?: number | null;
  firstTurnStartedAt?: number | null;
  lastTurnStartedAt?: number | null;
  lastTurnCompletedAt?: number | null;
  lastTurnDurationMs?: number | null;
  totalActiveDurationMs?: number | null;
  turnCount?: number | null;
  turnInputTokens?: number | null;
  turnCacheReadTokens?: number | null;
  turnOutputTokens?: number | null;
  turnTotalTokens?: number | null;
  turnCacheHitRate?: number | null;
  turnTokenScope?: TurnTokenScope | null;
  sessionInputTokens?: number | null;
  sessionCacheReadTokens?: number | null;
  sessionOutputTokens?: number | null;
  sessionTotalTokens?: number | null;
  sessionCacheHitRate?: number | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
  contextPercent?: number | null;
  contextLevel?: ContextLevel | null;
  lastCompactedAt?: number | null;
  justCompacted?: boolean;
}

export type UiLang = 'zh' | 'en';
export type LanguagePreference = 'auto' | 'zh' | 'en';

export function normalizeLanguagePreference(raw: unknown): LanguagePreference {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'zh' || v === 'en' || v === 'auto') return v;
  return 'auto';
}

export function resolveEffectiveLanguage(
  preference: unknown,
  hostLocale?: string | null
): UiLang {
  const pref = normalizeLanguagePreference(preference);
  if (pref === 'zh') return 'zh';
  if (pref === 'en') return 'en';
  const loc = String(hostLocale || '').trim().toLowerCase();
  return loc.startsWith('zh') ? 'zh' : 'en';
}

export const HOST_LOCALE_STORAGE_KEY = 'botRadar.hostLocale.v1';

export interface RadarSettings {
  language: LanguagePreference;
  notifyOnNeedsYou: boolean;
  notifyOnDone: boolean;
  onlyBotsDefault: boolean;
  pollIntervalSeconds: number;
  orcaCliPath: string;
  contextWarnTokens: number;
  contextHighTokens: number;
}

export interface RadarSnapshot {
  version: string;
  updatedAt: number;
  hostLocale?: string;
  counts: {
    interrupted: number;
    needsYou: number;
    working: number;
    waiting: number;
    scheduledWait?: number;
    closable: number;
    closableDirect: number;
    closableHomes: number;
    staleTaskBlocked?: number;
    justCompleted: number;
    homeIdle: number;
    totalBots: number;
    heavyContext: number;
    maxContextTokens: number;
  };
  platform: string;
  entries: RadarEntry[];
  settings: RadarSettings;
  cliAvailable: boolean;
}

interface LiveEventRecord {
  workspaceId: string | null;
  workspaceListId?: string;
  paneKey: string;
  terminalId?: string;
  title?: string;
  state: 'working' | 'blocked' | 'waiting' | 'done';
  outcome?: string;
  receivedAt: number;
  stateStartedAt: number;
  sessionId?: string;
}

interface PsAgent {
  paneKey?: string;
  orcaSessionId?: string | null;
  parentPaneKey?: string | null;
  state?: string | null;
  interrupted?: boolean;
  mainAgent?: {
    state?: string | null;
    outcome?: string | null;
    stateStartedAt?: number | null;
  } | null;
  agentType?: string | null;
  prompt?: string | null;
  taskTitle?: string | null;
  displayName?: string | null;
  conversationName?: string | null;
  lastAssistantMessage?: string | null;
  toolName?: string | null;
  updatedAt?: number | null;
  lastActivityAt?: number | null;
}

interface PsWorktree {
  worktreeId?: string;
  parentWorktreeId?: string | null;
  childWorktreeIds?: string[];
  repo?: string;
  path?: string;
  branch?: string | null;
  bot?: string | null;
  botHome?: boolean;
  displayName?: string;
  status?: string | null;
  unread?: boolean;
  lastActivityAt?: number | null;
  agents?: PsAgent[];
}

interface BotChatMeta {
  id: string;
  title?: string;
  lastActivityAt?: number;
  lastAsked?: string | null;
  lastSaid?: string | null;
  lastTurn?: { state?: string | null; outcome?: string | null; at?: number | null } | null;
  home?: boolean;
  closed?: boolean;
}

export interface BotItemMeta {
  number: number;
  title?: string | null;
  status?: string | null;
  owner?: { botId?: string; name?: string } | null;
  assignee?: { kind?: string; botId?: string; name?: string } | null;
  chat?: { id?: string | null; kind?: string | null; title?: string | null } | null;
  question?: unknown;
  wait?: { text?: string | null; at?: number | null } | null;
  links?: { kind?: string; state?: string | null }[] | null;
  updatedAt?: number | null;
  lastActivityAt?: number | null;
}

interface OpenAgentItem {
  orcaSessionId?: string | null;
  kind?: string | null;
  agent?: string | null;
  state?: string | null;
  worktreeId?: string | null;
  workspace?: string | null;
  repo?: string | null;
  paneKey?: string | null;
  title?: string | null;
  lastAssistantMessage?: string | null;
  updatedAt?: number | null;
}

const JUST_COMPLETED_STORAGE_KEY = 'justCompletedMap';
export const HIDDEN_STALE_STORAGE_KEY = 'botRadar.hiddenStale.v1';
export const HIDDEN_STALE_UPDATED_TOLERANCE_MS = 2000;

export interface HiddenStaleRecord {
  hiddenAt: number;
  updatedAt: number;
}

export type HiddenStaleMap = Record<string, HiddenStaleRecord>;

export function deserializeHiddenStaleMap(raw: unknown): HiddenStaleMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: HiddenStaleMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k !== 'string' || k.trim().length === 0) continue;
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const rec = v as Record<string, unknown>;
    const hiddenAt = typeof rec.hiddenAt === 'number' ? rec.hiddenAt : Number(rec.hiddenAt);
    const updatedAt = typeof rec.updatedAt === 'number' ? rec.updatedAt : Number(rec.updatedAt);
    if (!Number.isFinite(hiddenAt) || hiddenAt <= 0) continue;
    if (!Number.isFinite(updatedAt) || updatedAt < 0) continue;
    result[k] = { hiddenAt, updatedAt };
  }
  return result;
}

export function shouldResetHiddenStale(scope: string | undefined): boolean {
  const s = scope || 'all';
  return s === 'dismissed' || s === 'ignored' || s === 'all';
}

export function recordHiddenStaleEntry(
  map: HiddenStaleMap,
  params: { key?: string | null; sessionId?: string | null; updatedAt: number; now?: number }
): HiddenStaleRecord {
  const hiddenAt = typeof params.now === 'number' && Number.isFinite(params.now) && params.now > 0
    ? params.now
    : Date.now();
  const updatedAt = typeof params.updatedAt === 'number' && Number.isFinite(params.updatedAt) && params.updatedAt >= 0
    ? params.updatedAt
    : hiddenAt;
  const rec: HiddenStaleRecord = { hiddenAt, updatedAt };
  const key = (params.key || '').trim();
  if (key) map[key] = rec;
  const cleanSid = normalizeSessionUuid(params.sessionId || null);
  if (cleanSid) map[`sid:${cleanSid}`] = rec;
  return rec;
}

export function applyHiddenStaleFilter<
  T extends { key: string; sessionId?: string | null; bucket: BucketKind; updatedAt: number }
>(
  entries: readonly T[],
  map: HiddenStaleMap,
  toleranceMs = HIDDEN_STALE_UPDATED_TOLERANCE_MS
): { entries: T[]; removedCount: number; unhiddenCount: number; changed: boolean } {
  const kept: T[] = [];
  let removedCount = 0;
  let unhiddenCount = 0;
  let changed = false;

  for (const e of entries) {
    const key = (e.key || '').trim();
    const cleanSid = normalizeSessionUuid(e.sessionId || null);
    const sidKey = cleanSid ? `sid:${cleanSid}` : '';
    const recByKey = key ? map[key] : undefined;
    const recBySid = sidKey ? map[sidKey] : undefined;
    const rec =
      recByKey && recBySid
        ? (recByKey.hiddenAt >= recBySid.hiddenAt ? recByKey : recBySid)
        : (recByKey || recBySid);

    if (!rec) {
      kept.push(e);
      continue;
    }

    if (e.bucket === 'stale_task_blocked' && e.updatedAt <= rec.updatedAt + toleranceMs) {
      removedCount++;
      continue;
    }

    // Auto-unhide when session leaves `stale_task_blocked` OR has new activity (`updatedAt > record.updatedAt + 2000`)
    if (key && key in map) {
      delete map[key];
      changed = true;
    }
    if (sidKey && sidKey in map) {
      delete map[sidKey];
      changed = true;
    }
    unhiddenCount++;
    kept.push(e);
  }

  return { entries: kept, removedCount, unhiddenCount, changed };
}

export interface RemoveStaleTarget {
  key: string;
  sessionId?: string | null;
  botName?: string | null;
  workspaceId?: string;
  isBot?: boolean;
  isHome?: boolean;
  isDispatchedWorker?: boolean;
  bucket: BucketKind;
  waitingOnChildren?: boolean;
  itemStatus?: 'needs_you' | 'waiting' | 'in_progress' | null;
  updatedAt: number;
}

export async function executeRemoveStaleAction(params: {
  target: RemoveStaleTarget | null | undefined;
  payloadKey?: string | null;
  payloadSessionId?: string | null;
  payloadBotName?: string | null;
  hiddenStaleMap: HiddenStaleMap;
  now?: number;
  lang?: UiLang;
  tryNativeClose?: (botName: string, sessionId: string) => Promise<{ closed: boolean; focusShifted?: boolean }>;
  onClosed?: (key: string, sessionId: string | null) => void;
  onSaveHiddenStale: () => Promise<void>;
}): Promise<{ ok: boolean; mode?: 'closed' | 'hidden'; focusShifted?: boolean; error?: string }> {
  const lang: UiLang = params.lang === 'en' ? 'en' : 'zh';
  const now = typeof params.now === 'number' && Number.isFinite(params.now) && params.now > 0
    ? params.now
    : Date.now();
  const payloadKey = (params.payloadKey || '').trim();
  const cleanPayloadSid = normalizeSessionUuid(params.payloadSessionId || null);

  if (!params.target) {
    const alreadyHidden = Boolean(
      (payloadKey && payloadKey in params.hiddenStaleMap) ||
      (cleanPayloadSid && `sid:${cleanPayloadSid}` in params.hiddenStaleMap)
    );
    return { ok: true, mode: alreadyHidden ? 'hidden' : 'closed' };
  }

  const target = params.target;
  if (
    target.bucket === 'working' ||
    target.bucket === 'needs_you' ||
    target.bucket === 'scheduled_wait' ||
    target.waitingOnChildren ||
    target.itemStatus === 'needs_you' ||
    target.itemStatus === 'waiting'
  ) {
    return {
      ok: false,
      error:
        lang === 'en'
          ? 'This chat is currently active or awaiting confirmation; removal cancelled'
          : '该对话当前正在运行或待确认，已取消删除',
    };
  }

  const cleanSid = normalizeSessionUuid(target.sessionId || params.payloadSessionId || null);
  const botName = (target.botName || params.payloadBotName || '').trim();
  const canTryNativeBotClose = Boolean(
    target.isBot && !target.isHome && !target.isDispatchedWorker && cleanSid && botName && params.tryNativeClose
  );

  let focusShifted = false;
  if (canTryNativeBotClose) {
    try {
      const nativeRes = await params.tryNativeClose!(botName, cleanSid!);
      if (nativeRes.focusShifted) focusShifted = true;
      if (nativeRes.closed) {
        params.onClosed?.(target.key, cleanSid);
        let clearedHidden = false;
        if (target.key && target.key in params.hiddenStaleMap) {
          delete params.hiddenStaleMap[target.key];
          clearedHidden = true;
        }
        if (cleanSid && `sid:${cleanSid}` in params.hiddenStaleMap) {
          delete params.hiddenStaleMap[`sid:${cleanSid}`];
          clearedHidden = true;
        }
        if (clearedHidden) {
          await params.onSaveHiddenStale();
        }
        return { ok: true, mode: 'closed', focusShifted };
      }
    } catch {
      // Fall through to persistent workspace hiding when native close fails or is blocked
    }
  }

  recordHiddenStaleEntry(params.hiddenStaleMap, {
    key: target.key || payloadKey,
    sessionId: cleanSid,
    updatedAt: target.updatedAt,
    now,
  });
  await params.onSaveHiddenStale();
  return { ok: true, mode: 'hidden', focusShifted };
}
const JUST_COMPLETED_TTL_MS = 24 * 60 * 60 * 1000;
const JUST_DONE_FRESH_MS = 15 * 60 * 1000;
const NOTIFY_COOLDOWN_MS = 30 * 1000;
const BOT_ITEMS_CACHE_TTL_MS = 10 * 1000;
const AUTOMATIONS_CACHE_TTL_MS = 10 * 1000;
const CONTEXT_METRICS_CACHE_TTL_MS = 4 * 1000;
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionContextMetric extends SessionTokenMetrics {
  sessionId: string;
  tokens: number | null;
  windowTokens: number | null;
  lastCompactedAt: number | null;
  justCompacted: boolean;
  sessionCreatedAt: number | null;
  firstTurnStartedAt: number | null;
  lastTurnStartedAt: number | null;
  lastTurnCompletedAt: number | null;
  lastTurnDurationMs: number | null;
  totalActiveDurationMs: number | null;
  turnCount: number;
  lastHumanPrompt: string | null;
  lastHumanPromptAt: number | null;
}

export function parseContextUsageJson(raw: string | null | undefined): {
  tokens: number;
  windowTokens: number | null;
} | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as {
      used?: {
        kind?: string;
        usedTokens?: number;
        windowTokens?: number;
        usage?: {
          inputTokens?: number;
          cacheReadInputTokens?: number;
        };
      };
      window?: {
        tokens?: number;
      };
    };
    const used = parsed?.used;
    if (!used || typeof used !== 'object') return null;

    if (used.kind === 'report' && typeof used.usedTokens === 'number' && Number.isFinite(used.usedTokens) && used.usedTokens >= 0) {
      const win =
        typeof used.windowTokens === 'number' && used.windowTokens > 0
          ? used.windowTokens
          : typeof parsed?.window?.tokens === 'number' && parsed.window.tokens > 0
            ? parsed.window.tokens
            : null;
      return { tokens: Math.round(used.usedTokens), windowTokens: win ? Math.round(win) : null };
    }

    if (used.kind === 'estimate' && used.usage && typeof used.usage === 'object') {
      const input = typeof used.usage.inputTokens === 'number' && Number.isFinite(used.usage.inputTokens) ? used.usage.inputTokens : 0;
      const cacheRead =
        typeof used.usage.cacheReadInputTokens === 'number' && Number.isFinite(used.usage.cacheReadInputTokens)
          ? used.usage.cacheReadInputTokens
          : 0;
      const total = Math.round(input + cacheRead);
      if (total <= 0) return null;
      const win = typeof parsed?.window?.tokens === 'number' && parsed.window.tokens > 0 ? Math.round(parsed.window.tokens) : null;
      return { tokens: total, windowTokens: win };
    }
  } catch {
    return null;
  }
  return null;
}

export function classifyContextLevel(
  tokens: number | null | undefined,
  windowTokens: number | null | undefined,
  warnTokens = 90_000,
  highTokens = 160_000
): { level: ContextLevel; percent: number | null } {
  const safeWarn = Math.max(20_000, warnTokens);
  const safeHigh = Math.max(safeWarn + 20_000, highTokens);
  const criticalTokens = Math.max(safeHigh + 100_000, Math.round(safeHigh * 1.6));
  const win = typeof windowTokens === 'number' && windowTokens > 0 ? windowTokens : null;

  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
    return { level: 'ok', percent: null };
  }
  const percent = win ? Math.min(100, Math.round((tokens / win) * 100)) : null;
  const isSmallWindow = Boolean(win && win <= 400_000);

  if (tokens >= criticalTokens || (isSmallWindow && percent !== null && percent >= 80)) {
    return { level: 'critical', percent };
  }
  if (tokens >= safeHigh || (isSmallWindow && percent !== null && percent >= 65)) {
    return { level: 'high', percent };
  }
  if (tokens >= safeWarn || (isSmallWindow && percent !== null && percent >= 45)) {
    return { level: 'warn', percent };
  }
  return { level: 'ok', percent };
}

export function formatContextTokensShort(tokens: number | null | undefined): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1000)}k`;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function resolveOrcaDataDir(): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'orca');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'orca');
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'orca');
}

export function resolveOrcaDbPath(dbFilename: string, baseDir?: string): string {
  return join(baseDir || resolveOrcaDataDir(), dbFilename);
}

function resolveSqlite3Cli(): string | null {
  const candidates =
    process.platform === 'win32'
      ? ['sqlite3.exe']
      : ['/usr/bin/sqlite3', '/opt/homebrew/bin/sqlite3', '/usr/local/bin/sqlite3', 'sqlite3'];
  for (const c of candidates) {
    if (!c.includes('/') && !c.includes('\\')) return c;
    if (existsSync(c)) return c;
  }
  return null;
}

type NodeSqliteCtor = new (path: string, opts?: { readOnly?: boolean }) => {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
};

let cachedNodeSqliteCtor: NodeSqliteCtor | null | undefined = undefined;

async function getNodeSqliteCtor(): Promise<NodeSqliteCtor | null> {
  if (cachedNodeSqliteCtor !== undefined) return cachedNodeSqliteCtor;
  try {
    const mod = (await import('node:sqlite')) as { DatabaseSync?: NodeSqliteCtor };
    cachedNodeSqliteCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedNodeSqliteCtor = null;
  }
  return cachedNodeSqliteCtor;
}

export async function queryOrcaSqliteRows(
  dbFilename: string,
  sql: string,
  baseDir?: string
): Promise<Record<string, unknown>[] | null> {
  const dbPath = resolveOrcaDbPath(dbFilename, baseDir);
  if (!existsSync(dbPath)) return null;

  const DatabaseSync = await getNodeSqliteCtor();
  if (DatabaseSync) {
    let db: InstanceType<NodeSqliteCtor> | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      return db.prepare(sql).all();
    } catch {
      // Fall through to sqlite3 CLI fallback
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  const cli = resolveSqlite3Cli();
  if (!cli) return null;
  try {
    const { stdout } = await execFileAsync(
      cli,
      ['-readonly', '-json', dbPath, `PRAGMA query_only = ON; PRAGMA busy_timeout = 1000; ${sql}`],
      { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
  } catch {
    return null;
  }
}

async function queryOrcaSessionDbRows(sql: string, baseDir?: string): Promise<Record<string, unknown>[] | null> {
  return queryOrcaSqliteRows('agent-session-domain.db', sql, baseDir);
}

export type NormalizedItemStatus = 'needs_you' | 'waiting' | 'in_progress' | 'planned' | 'done' | 'canceled' | '';

export function normalizeItemStatus(status: string | null | undefined): NormalizedItemStatus {
  const s = (status || '').trim().toLowerCase().replace(/-/g, '_');
  if (s === 'needs_you') return 'needs_you';
  if (s === 'waiting') return 'waiting';
  if (s === 'in_progress' || s === 'working') return 'in_progress';
  if (s === 'planned') return 'planned';
  if (s === 'done') return 'done';
  if (s === 'canceled' || s === 'cancelled') return 'canceled';
  return '';
}

export function extractItemQuestionText(item: BotItemMeta): string {
  const q = item.question;
  if (typeof q === 'string' && q.trim()) return q.trim();
  if (q && typeof q === 'object') {
    const obj = q as Record<string, unknown>;
    if (typeof obj.prompt === 'string' && obj.prompt.trim()) return obj.prompt.trim();
    if (typeof obj.text === 'string' && obj.text.trim()) return obj.text.trim();
    if (typeof obj.context === 'string' && obj.context.trim()) return obj.context.trim();
    if (Array.isArray(obj.questions)) {
      for (const sub of obj.questions) {
        if (sub && typeof sub === 'object' && typeof (sub as Record<string, unknown>).prompt === 'string') {
          const p = String((sub as Record<string, unknown>).prompt).trim();
          if (p) return p;
        }
      }
    }
  }
  return (item.title || '').trim();
}

export type ClassifiedItemKind = 'needs_you' | 'waiting' | 'in_progress_active' | 'in_progress_passive' | 'ignore';

export const CLASSIFIED_ITEM_PRIORITY: Record<ClassifiedItemKind, number> = {
  needs_you: 0,
  waiting: 1,
  in_progress_active: 2,
  in_progress_passive: 3,
  ignore: 9,
};

export function classifyBotItemForRadar(item: BotItemMeta): {
  kind: ClassifiedItemKind;
  summary: string;
} {
  const st = normalizeItemStatus(item.status);
  if (!st || st === 'done' || st === 'canceled') {
    return { kind: 'ignore', summary: '' };
  }
  if (st === 'needs_you' || item.assignee?.kind === 'owner') {
    return {
      kind: 'needs_you',
      summary: cleanSnippet(extractItemQuestionText(item) || item.title),
    };
  }
  if (st === 'waiting') {
    return {
      kind: 'waiting',
      summary: cleanSnippet(item.wait?.text || item.title),
    };
  }
  if (st === 'in_progress') {
    const hasLiveLink =
      Array.isArray(item.links) &&
      item.links.some((l) => {
        const ls = (l?.state || '').toLowerCase();
        return ls === 'working' || ls === 'running' || ls === 'blocked' || ls === 'waiting' || ls === 'permission';
      });
    return {
      kind: hasLiveLink ? 'in_progress_active' : 'in_progress_passive',
      summary: cleanSnippet(item.title),
    };
  }
  return { kind: 'ignore', summary: '' };
}

const BUCKET_PRIORITY: Record<BucketKind, number> = {
  interrupted: 0,
  needs_you: 1,
  working: 2,
  scheduled_wait: 2.7,
  just_done: 3,
  stale_task_blocked: 3.5,
  automation_bound: 3.7,
  closable: 4,
  home_idle: 5,
};

export function detectInterruptReason(params: {
  rawState: string;
  outcome?: string | null;
  interrupted?: boolean;
  lastMessage?: string;
  rawLastMessage?: string | null;
  prompt?: string | null;
  isHome?: boolean;
  lang?: UiLang;
}): string | null {
  const lang: UiLang = params.lang === 'en' ? 'en' : 'zh';
  const s = (params.rawState || '').toLowerCase();
  if (s === 'working' || s === 'running' || s === 'blocked' || s === 'waiting' || s === 'permission') {
    return null;
  }
  const out = (params.outcome || '').toLowerCase();
  // Structured turn outcomes take sole authority — zero prose-text keyword regexes
  if (out === 'cancellation' || out === 'cancelled' || out === 'canceled') return null;
  if (out === 'failure') return lang === 'en' ? 'Execution failed' : '执行失败';
  if (out === 'interruption') return lang === 'en' ? 'Session interrupted' : '会话中断';
  if (params.interrupted) return lang === 'en' ? 'Session interrupted unexpectedly' : '会话异常中断';
  if (out === 'success') return null;

  // Intentional silent finish (e.g. multi-bot reply ending with NO_REPLY) is not an empty-reply interruption
  const rawTrim = (params.rawLastMessage || '').trim();
  if (rawTrim === 'NO_REPLY') return null;

  // Non-home chat stopped in `done` with zero assistant reply and non-trivial prompt, while outcome is not confirmed success
  const msg = (params.lastMessage || '').trim();
  const p = (params.prompt || '').trim();
  if (!params.isHome && s === 'done' && !msg && p && p !== 'Getting set up') {
    return lang === 'en' ? 'Interrupted with no reply' : '无回复异常中断';
  }
  return null;
}

function resolveOrcaCli(customPath: string): string | null {
  const custom = customPath?.trim();
  const candidates: string[] = [];
  if (custom) candidates.push(custom);
  if (process.env.ORCA_CLI_COMMAND) candidates.push(process.env.ORCA_CLI_COMMAND);

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    if (localApp) {
      candidates.push(`${localApp}\\Programs\\Orca\\resources\\bin\\orca.exe`);
      candidates.push(`${localApp}\\Programs\\orca\\resources\\bin\\orca.exe`);
      candidates.push(`${localApp}\\Orca\\orca.exe`);
    }
    candidates.push(`${progFiles}\\Orca\\resources\\bin\\orca.exe`);
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    );
  } else {
    const home = process.env.HOME || '';
    if (home) candidates.push(`${home}/.local/bin/orca`);
    candidates.push('/usr/local/bin/orca', '/usr/bin/orca', '/opt/Orca/resources/bin/orca');
  }

  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return process.platform === 'win32' ? 'orca.exe' : 'orca';
}

function cleanHumanPrompt(text: string | null | undefined, maxLen = 140, lang: UiLang = 'zh'): string {
  if (!text) return '';
  // Strip any system/orca metadata blocks or leading tags if present
  const stripped = text
    .replace(/\[(?:Orca|Your MEMORY\.md)[^\]]*\][\s\S]*?>>>\s*/g, '')
    .replace(/\[(?:Orca|Your MEMORY\.md)[^\]]*\]\s*/g, '')
    .replace(/\[Image #\d+\]\s*/g, lang === 'en' ? '[Image] ' : '[图片] ')
    .trim();
  if (
    !stripped ||
    stripped.startsWith('──── From:') ||
    stripped.startsWith('You are working inside Orca') ||
    /^\/[a-z0-9_-]+(?:\s|$)/i.test(stripped)
  ) {
    return '';
  }
  return cleanSnippet(stripped, maxLen);
}

function cleanSnippet(text: string | null | undefined, maxLen = 360): string {
  if (!text) return '';
  const compact = text
    .replace(/\[([^\]]+)\]\((?:file|https?|conversation):\/\/[^)]+\)/gi, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^#+\s*/g, '')
    .trim();
  if (!compact || compact === 'NO_REPLY') return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function normalizeFsPath(p: string | null | undefined): string {
  if (!p) return '';
  let s = p.trim();
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) {
    s = s.slice(0, -1);
  }
  return s;
}

function extractWorktreePath(worktreeId: string | null | undefined): string {
  if (!worktreeId) return '';
  const idx = worktreeId.indexOf('::');
  if (idx === -1) return '';
  return normalizeFsPath(worktreeId.slice(idx + 2));
}

function looksLikeBotHome(path: string, project?: string | null, botHome?: boolean): boolean {
  if (botHome === true) return true;
  const norm = (path || '').replace(/\\/g, '/');
  if (norm && norm.includes('/.orca/bots/')) return true;
  if (project && project.toLowerCase() === 'bots' && !norm.includes('/orca/')) return true;
  return false;
}

function normalizeSessionUuid(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase();
  return SESSION_UUID_RE.test(cleaned) ? cleaned : null;
}

function extractSessionUuid(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = text.match(/orca_session_id:([0-9a-f-]{36})/i)
    || text.match(/structured-agent-session-([0-9a-f-]{36})/i);
  return m ? m[1].toLowerCase() : null;
}

export function isReplyOrStatusPrompt(prompt: string | null | undefined): boolean {
  if (!prompt) return false;
  if (/────\s*From:[^\n]*\((status|reply|worker_done)\)\s*────/i.test(prompt)) return true;
  if (/────\s*From:[^\n]*────\s*Subject:\s*Re:/i.test(prompt)) return true;
  return false;
}

export function extractDelegatorSessionUuid(
  prompt: string | null | undefined,
  parentPaneKey?: string | null
): string | null {
  if (prompt && !isReplyOrStatusPrompt(prompt)) {
    const u = extractSessionUuid(prompt);
    if (u) return u;
  }
  return extractSessionUuid(parentPaneKey);
}

const TERMINAL_DISPATCH_STATUSES = new Set([
  'completed',
  'succeeded',
  'failed',
  'cancelled',
  'canceled',
  'abandoned',
  'stopped',
  'circuit_broken',
]);

const TERMINAL_WD_STATES = new Set([
  'succeeded',
  'failed',
  'abandoned',
  'stopped',
  'cancelled',
  'canceled',
]);

export function parseSessionBirthEnvelope(
  txt: string | null | undefined,
  selfSid?: string | null
): SessionBirthEnvelope {
  const selfLower = normalizeSessionUuid(selfSid) || (selfSid || '').trim().toLowerCase();
  if (typeof txt !== 'string') {
    return { kind: 'unknown', parentSid: null };
  }
  const trimmed = txt.trimStart();
  if (!trimmed) {
    return { kind: 'unknown', parentSid: null };
  }

  // 1. Dispatched worker birth prompt: "You are working inside Orca..."
  if (trimmed.startsWith('You are working inside Orca')) {
    let parentSid: string | null = null;
    const coordMatch = trimmed.match(
      /coordinator['’]?s\s+Orca\s+session\s+ID\s+is:\s*(?:orca_session_id:)?([0-9a-f-]{36})/i
    );
    if (coordMatch) {
      const cand = coordMatch[1].toLowerCase();
      if (cand && cand !== selfLower) parentSid = cand;
    }
    if (!parentSid) {
      const fallback = extractSessionUuid(trimmed);
      if (fallback && fallback !== selfLower) parentSid = fallback;
    }
    return { kind: 'dispatched_worker', parentSid };
  }

  // 2. Bot-to-Bot orchestration mail birth prompt: "──── From: ..." (excluding reply/status envelopes)
  if (trimmed.startsWith('──── From:') && !isReplyOrStatusPrompt(trimmed)) {
    const parentUid = extractSessionUuid(trimmed);
    return {
      kind: 'bot_mail',
      parentSid: parentUid && parentUid !== selfLower ? parentUid : null,
    };
  }

  // 3. Any other non-empty first visible user message is confirmed human-initiated
  return { kind: 'human', parentSid: null };
}

function isWorkerOrchestrationHandle(handle: string | null | undefined): boolean {
  if (!handle) return false;
  const h = handle.trim().toLowerCase();
  return h.startsWith('dispatch:') || h.startsWith('structworker_');
}

export async function resolveAuthoritativeLineage(options: {
  sessionIds: string[];
  openSids?: Set<string> | null;
  birthCache?: Map<string, { envelope: SessionBirthEnvelope; fetchedAt: number }>;
  dbDir?: string;
}): Promise<AuthoritativeLineageResult> {
  const cleanIds = Array.from(
    new Set(
      options.sessionIds
        .map((s) => normalizeSessionUuid(s))
        .filter((s): s is string => Boolean(s))
    )
  );
  const normalizedOpenSids: Set<string> | null = options.openSids
    ? new Set(
        Array.from(options.openSids)
          .map((s) => normalizeSessionUuid(s))
          .filter((s): s is string => Boolean(s))
      )
    : null;
  const liveOpenSids = normalizedOpenSids ?? new Set(cleanIds);
  const dbDir = options.dbDir;
  const birthCache = options.birthCache;

  // Layer 1 queries: orchestration.db + bot-items.sqlite (read-only)
  const orchDbExists = existsSync(resolveOrcaDbPath('orchestration.db', dbDir));
  const orchTableRows = orchDbExists
    ? await queryOrcaSqliteRows('orchestration.db', `SELECT name FROM sqlite_master WHERE type = 'table'`, dbDir)
    : null;
  const orchTables = new Set(
    (orchTableRows || [])
      .map((r) => (typeof r.name === 'string' ? r.name.trim().toLowerCase() : ''))
      .filter(Boolean)
  );
  const queryOrchIfExists = (tables: string[], sql: string) =>
    orchDbExists && tables.every((t) => orchTables.has(t))
      ? queryOrcaSqliteRows('orchestration.db', sql, dbDir)
      : Promise.resolve(null);

  const botReqColRows =
    orchDbExists && orchTables.has('bot_requests')
      ? await queryOrcaSqliteRows('orchestration.db', `PRAGMA table_info(bot_requests)`, dbDir)
      : null;
  const botReqCols = new Set(
    (botReqColRows || [])
      .map((r) => (typeof r.name === 'string' ? r.name.trim().toLowerCase() : ''))
      .filter(Boolean)
  );
  const botReqSelectSql = `SELECT message_id, ${
    botReqCols.has('taken_by') ? 'taken_by' : 'NULL AS taken_by'
  }, ${
    botReqCols.has('awaiting') ? 'awaiting' : 'NULL AS awaiting'
  } FROM bot_requests`;

  const [
    runsRows,
    dispatchRows,
    workerResRows,
    messageRows,
    dockRows,
    itemLinkRows,
    openTaskRows,
    pendingGateRows,
    openBotReqRows,
    botReqRows,
    botReqOutcomeRows,
    automationActsRows,
  ] = orchDbExists
    ? await Promise.all([
        queryOrchIfExists(
          ['runs'],
          `SELECT id, coordinator_orca_session_id, coordinator_orca_session_id_generation, consumer_generation, coordinator_pane_key, coordinator_handle FROM runs`
        ),
        queryOrchIfExists(
          ['dispatch_contexts'],
          orchTables.has('worker_dispatches')
            ? `SELECT dc.id AS id,
                      dc.run_id AS run_id,
                      dc.task_id AS task_id,
                      dc.assignee_orca_session_id AS assignee_orca_session_id,
                      dc.creator_orca_session_id AS creator_orca_session_id,
                      dc.creator_dispatch_id AS creator_dispatch_id,
                      dc.assignee_handle AS assignee_handle,
                      dc.assignee_pane_key AS assignee_pane_key,
                      dc.status AS status,
                      dc.last_failure AS last_failure,
                      dc.created_at AS created_at,
                      wd.state AS wd_state,
                      wd.worktree_id AS wd_worktree_id,
                      wd.agent_terminal_handle AS wd_terminal_handle
               FROM dispatch_contexts dc
               LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
               ORDER BY dc.created_at ASC, dc.rowid ASC`
            : `SELECT dc.id AS id,
                      dc.run_id AS run_id,
                      dc.task_id AS task_id,
                      dc.assignee_orca_session_id AS assignee_orca_session_id,
                      dc.creator_orca_session_id AS creator_orca_session_id,
                      dc.creator_dispatch_id AS creator_dispatch_id,
                      dc.assignee_handle AS assignee_handle,
                      dc.assignee_pane_key AS assignee_pane_key,
                      dc.status AS status,
                      dc.last_failure AS last_failure,
                      dc.created_at AS created_at,
                      NULL AS wd_state,
                      NULL AS wd_worktree_id,
                      NULL AS wd_terminal_handle
               FROM dispatch_contexts dc
               ORDER BY dc.created_at ASC, dc.rowid ASC`
        ),
        queryOrchIfExists(
          ['worker_terminal_resources'],
          `SELECT owner_dispatch_id, origin_dispatch_id, terminal_handle, pane_key, ownership_state, release_state, retained_reason
           FROM worker_terminal_resources`
        ),
        queryOrchIfExists(
          ['messages'],
          `SELECT * FROM (
             SELECT id, type, from_handle, to_handle, sender_pane_key, read, reply_to,
                    json_extract(payload, '$.requestId') AS request_id,
                    sequence, created_at
             FROM messages
             ORDER BY sequence DESC
             LIMIT 2500
           ) ORDER BY sequence ASC`
        ),
        queryOrchIfExists(
          ['worker_dock_delegations'],
          `SELECT source, target, last_at FROM worker_dock_delegations ORDER BY last_at ASC`
        ),
        queryOrcaSqliteRows(
          'bot-items.sqlite',
          `SELECT il.ref AS dispatch_id, i.chat_id AS chat_id
           FROM item_links il
           JOIN items i ON i.uid = il.item_uid
           WHERE il.kind = 'dispatch'
             AND i.chat_id IS NOT NULL
             AND i.chat_id != ''`,
          dbDir
        ),
        queryOrchIfExists(
          ['tasks'],
          `SELECT id, run_id, status
           FROM tasks
           WHERE LOWER(COALESCE(status, '')) NOT IN ('completed', 'failed', 'cancelled', 'canceled')`
        ),
        queryOrchIfExists(
          ['decision_gates'],
          `SELECT id, run_id, task_id, status
           FROM decision_gates
           WHERE LOWER(COALESCE(status, '')) = 'pending'`
        ),
        queryOrchIfExists(['open_bot_requests'], `SELECT from_handle, message_id FROM open_bot_requests`),
        queryOrchIfExists(['bot_requests'], botReqSelectSql),
        queryOrchIfExists(['bot_request_outcomes'], `SELECT message_id, outcome FROM bot_request_outcomes`),
        queryOrchIfExists(
          ['bot_conversation_acts_for'],
          `SELECT session_id FROM bot_conversation_acts_for WHERE automation_id IS NOT NULL AND TRIM(automation_id) != ''`
        ),
      ])
    : [null, null, null, null, null, null, null, null, null, null, null, null];

  const dbAvailable = Boolean(orchDbExists && (runsRows !== null || dispatchRows !== null || messageRows !== null));

  // Build unified handle resolver
  const runCoordById = new Map<string, string>();
  const handleToSid = new Map<string, string>();
  for (const r of runsRows || []) {
    const runId = typeof r.id === 'string' ? r.id.trim() : '';
    if (!runId) continue;
    const rawCoord = normalizeSessionUuid(typeof r.coordinator_orca_session_id === 'string' ? r.coordinator_orca_session_id : null);
    const coordGen = r.coordinator_orca_session_id_generation;
    const consGen = r.consumer_generation;
    const paneSid = extractSessionUuid(typeof r.coordinator_pane_key === 'string' ? r.coordinator_pane_key : null);
    const genMatches = coordGen === null || coordGen === undefined || Number(coordGen) === Number(consGen);
    const coordSid = (genMatches ? rawCoord : null) || rawCoord || paneSid;
    if (coordSid) {
      runCoordById.set(runId, coordSid);
      handleToSid.set(`run:${runId}`, coordSid);
      if (typeof r.coordinator_handle === 'string' && r.coordinator_handle.trim()) {
        handleToSid.set(r.coordinator_handle.trim(), coordSid);
      }
    }
  }

  const itemDispatchParentById = new Map<string, string>();
  for (const row of itemLinkRows || []) {
    const did = typeof row.dispatch_id === 'string' ? row.dispatch_id.trim() : '';
    const cid = normalizeSessionUuid(typeof row.chat_id === 'string' ? row.chat_id : null);
    if (did && cid && !itemDispatchParentById.has(did)) {
      itemDispatchParentById.set(did, cid);
    }
  }

  // Pass 1 over dispatch_contexts: index dispatch IDs and worker terminal handles -> assignee_orca_session_id
  const dispatchAssigneeSidById = new Map<string, string>();
  for (const dc of dispatchRows || []) {
    const did = typeof dc.id === 'string' ? dc.id.trim() : '';
    const assigneeSid =
      normalizeSessionUuid(typeof dc.assignee_orca_session_id === 'string' ? dc.assignee_orca_session_id : null) ||
      extractSessionUuid(typeof dc.assignee_pane_key === 'string' ? dc.assignee_pane_key : null);
    if (!assigneeSid) continue;
    if (did) {
      dispatchAssigneeSidById.set(did, assigneeSid);
      handleToSid.set(`dispatch:${did}`, assigneeSid);
    }
    if (typeof dc.assignee_handle === 'string' && dc.assignee_handle.trim()) {
      handleToSid.set(dc.assignee_handle.trim(), assigneeSid);
    }
    if (typeof dc.wd_terminal_handle === 'string' && dc.wd_terminal_handle.trim()) {
      handleToSid.set(dc.wd_terminal_handle.trim(), assigneeSid);
    }
  }

  const resolveHandleToSid = (handle: unknown, paneKey?: unknown): string | null => {
    const h = typeof handle === 'string' ? handle.trim() : '';
    if (h) {
      const directUuid = normalizeSessionUuid(h);
      if (directUuid) return directUuid;
      if (h.startsWith('run:')) {
        const hit = runCoordById.get(h.slice(4));
        if (hit) return hit;
      }
      if (h.startsWith('dispatch:')) {
        const hit = dispatchAssigneeSidById.get(h.slice(9));
        if (hit) return hit;
      }
      const mapped = handleToSid.get(h);
      if (mapped) return mapped;
      const extracted = extractSessionUuid(h);
      if (extracted) return extracted;
    }
    if (typeof paneKey === 'string' && paneKey.trim()) {
      return extractSessionUuid(paneKey);
    }
    return null;
  };

  // Pass 2 over dispatch_contexts (chronological ASC): authoritative worker identity, parent, & active status
  const workerInfoBySid = new Map<
    string,
    {
      parentSessionId: string | null;
      dispatchId: string | null;
      dispatchTerminalHandle: string | null;
      activeDispatch: boolean;
    }
  >();
  const activeDispatchRunIds = new Set<string>();
  const dispatchRunById = new Map<string, string>();
  const dispatchesByTaskId = new Map<
    string,
    Array<{ isActive: boolean; isStoppedOrFailed: boolean }>
  >();

  for (const dc of dispatchRows || []) {
    const did = typeof dc.id === 'string' ? dc.id.trim() : '';
    const runId = typeof dc.run_id === 'string' ? dc.run_id.trim() : '';
    const taskId = typeof dc.task_id === 'string' ? dc.task_id.trim() : '';
    const dcStatus = typeof dc.status === 'string' ? dc.status.trim().toLowerCase() : '';
    const wdState = typeof dc.wd_state === 'string' ? dc.wd_state.trim().toLowerCase() : '';
    const isActiveRow =
      Boolean(dcStatus) &&
      !TERMINAL_DISPATCH_STATUSES.has(dcStatus) &&
      (!wdState || !TERMINAL_WD_STATES.has(wdState));
    const isStoppedOrFailed =
      !isActiveRow &&
      (dcStatus === 'failed' ||
        dcStatus === 'stopped' ||
        dcStatus === 'abandoned' ||
        dcStatus === 'cancelled' ||
        dcStatus === 'canceled' ||
        dcStatus === 'circuit_broken' ||
        wdState === 'stopped' ||
        wdState === 'failed' ||
        wdState === 'abandoned' ||
        wdState === 'cancelled' ||
        wdState === 'canceled');

    if (did && runId) dispatchRunById.set(did, runId);
    if (runId && isActiveRow) activeDispatchRunIds.add(runId);
    if (taskId) {
      const list = dispatchesByTaskId.get(taskId) || [];
      list.push({ isActive: isActiveRow, isStoppedOrFailed });
      dispatchesByTaskId.set(taskId, list);
    }

    const assigneeSid =
      normalizeSessionUuid(typeof dc.assignee_orca_session_id === 'string' ? dc.assignee_orca_session_id : null) ||
      extractSessionUuid(typeof dc.assignee_pane_key === 'string' ? dc.assignee_pane_key : null);
    if (!assigneeSid) continue;

    // Resolve parent priority:
    // 1. creator_orca_session_id (skip self-bookkeeping rows where creator === assignee)
    // 2. creator_dispatch_id -> assignee_orca_session_id (nested worker -> worker)
    // 3. runs.coordinator_orca_session_id
    // 4. bot-items.sqlite item_links(kind='dispatch') -> items.chat_id
    const creatorSid = normalizeSessionUuid(typeof dc.creator_orca_session_id === 'string' ? dc.creator_orca_session_id : null);
    const creatorDispatchId = typeof dc.creator_dispatch_id === 'string' ? dc.creator_dispatch_id.trim() : '';
    const creatorDispatchSid = creatorDispatchId ? (dispatchAssigneeSidById.get(creatorDispatchId) || null) : null;
    const runCoordSid = runId ? (runCoordById.get(runId) || null) : null;
    const itemParentSid = did ? (itemDispatchParentById.get(did) || null) : null;

    let resolvedParent: string | null = null;
    for (const cand of [creatorSid, creatorDispatchSid, runCoordSid, itemParentSid]) {
      if (cand && cand !== assigneeSid) {
        resolvedParent = cand;
        break;
      }
    }

    const handle =
      (typeof dc.assignee_handle === 'string' && dc.assignee_handle.trim()) ||
      (typeof dc.wd_terminal_handle === 'string' && dc.wd_terminal_handle.trim()) ||
      null;

    const prev = workerInfoBySid.get(assigneeSid);
    workerInfoBySid.set(assigneeSid, {
      parentSessionId: resolvedParent || prev?.parentSessionId || null,
      dispatchId: did || prev?.dispatchId || null,
      dispatchTerminalHandle: handle || prev?.dispatchTerminalHandle || null,
      activeDispatch: isActiveRow,
    });
  }

  const pendingParentSids = new Set<string>();
  for (const info of workerInfoBySid.values()) {
    if (info.activeDispatch && info.parentSessionId) {
      pendingParentSids.add(info.parentSessionId);
    }
  }

  // Track pending decision gates per run/task and protect coordinator sessions from premature closing
  const pendingGateRunIds = new Set<string>();
  const pendingGateTaskIds = new Set<string>();
  const pendingGateCoordSids = new Set<string>();
  for (const g of pendingGateRows || []) {
    const rid = typeof g.run_id === 'string' ? g.run_id.trim() : '';
    const tid = typeof g.task_id === 'string' ? g.task_id.trim() : '';
    if (rid) {
      pendingGateRunIds.add(rid);
      const coordSid = runCoordById.get(rid);
      if (coordSid) {
        pendingGateCoordSids.add(coordSid);
        pendingParentSids.add(coordSid);
      }
    }
    if (tid) pendingGateTaskIds.add(tid);
  }

  // Process messages strictly using structured DB facts (open_bot_requests, bot_requests, bot_request_outcomes, reply_to, read)
  // — zero natural-language keyword regex matching on subject/body!
  const repliedIds = new Set<string>();
  for (const m of messageRows || []) {
    const replyTo = typeof m.reply_to === 'string' ? m.reply_to.trim() : '';
    const reqId = typeof m.request_id === 'string' ? m.request_id.trim() : '';
    if (replyTo) repliedIds.add(replyTo);
    if (reqId) repliedIds.add(reqId);
  }

  const openBotReqIds = new Set<string>();
  for (const r of openBotReqRows || []) {
    const mid = typeof r.message_id === 'string' ? r.message_id.trim() : '';
    if (mid) openBotReqIds.add(mid);
    const fromSid = resolveHandleToSid(r.from_handle);
    if (fromSid) pendingParentSids.add(fromSid);
  }
  const hasOpenBotReqTable = orchTables.has('open_bot_requests');
  const botReqById = new Map<string, { awaiting: boolean }>();
  const botReqTakenBySidByMsgId = new Map<string, string>();
  for (const r of botReqRows || []) {
    const mid = typeof r.message_id === 'string' ? r.message_id.trim() : '';
    if (!mid) continue;
    botReqById.set(mid, { awaiting: r.awaiting !== null && r.awaiting !== undefined });
    const rawTakenBy = typeof r.taken_by === 'string' ? r.taken_by.trim() : '';
    if (rawTakenBy) {
      const takenBySid = normalizeSessionUuid(rawTakenBy.replace(/^session:/i, ''));
      if (takenBySid) botReqTakenBySidByMsgId.set(mid, takenBySid);
    }
  }
  const settledBotReqOutcomeIds = new Set<string>();
  for (const r of botReqOutcomeRows || []) {
    const mid = typeof r.message_id === 'string' ? r.message_id.trim() : '';
    if (mid) settledBotReqOutcomeIds.add(mid);
  }
  const automationChatSids = new Set<string>();
  for (const r of automationActsRows || []) {
    const sid = normalizeSessionUuid(typeof r.session_id === 'string' ? r.session_id : null);
    if (sid) automationChatSids.add(sid);
  }

  const earliestMailParentByChild = new Map<string, string>();
  const latestMailParentByChild = new Map<string, string>();
  const latestOpenMailParentByChild = new Map<string, string>();
  const activeInboundDelegatorByTarget = new Map<string, string>();
  const activeOpenInboundDelegatorByTarget = new Map<string, string>();

  for (const m of messageRows || []) {
    const typ = typeof m.type === 'string' ? m.type.trim().toLowerCase() : '';
    if (typ !== 'question' && typ !== 'handoff') continue;

    // Exclude worker->coordinator `ask` (from_handle starting with dispatch:/structworker_)
    const rawFromHandle = typeof m.from_handle === 'string' ? m.from_handle : '';
    if (isWorkerOrchestrationHandle(rawFromHandle)) continue;

    const msgId = typeof m.id === 'string' ? m.id.trim() : '';
    const fromSid = resolveHandleToSid(rawFromHandle, m.sender_pane_key);
    const toSid = resolveHandleToSid(m.to_handle) || (msgId ? botReqTakenBySidByMsgId.get(msgId) : null) || null;
    if (!fromSid || !toSid || fromSid === toSid) continue;

    // Also guard against a known dispatched worker messaging its own parent coordinator
    const fromWorker = workerInfoBySid.get(fromSid);
    if (fromWorker && fromWorker.parentSessionId === toSid) continue;

    if (!earliestMailParentByChild.has(toSid)) {
      earliestMailParentByChild.set(toSid, fromSid);
    }
    latestMailParentByChild.set(toSid, fromSid);
    const isFromOpen = liveOpenSids.has(fromSid);
    if (isFromOpen) {
      latestOpenMailParentByChild.set(toSid, fromSid);
    }

    const isUnread = Number(m.read) === 0;
    const isTargetOpen = !normalizedOpenSids || normalizedOpenSids.has(toSid);
    const botReq = msgId ? botReqById.get(msgId) : undefined;
    const isTrackedOpenReq = Boolean(msgId && openBotReqIds.has(msgId));
    const isSettledOutcome = Boolean(msgId && settledBotReqOutcomeIds.has(msgId));
    const isUnrepliedQuestion =
      typ === 'question' &&
      Boolean(msgId) &&
      !repliedIds.has(msgId) &&
      !isSettledOutcome &&
      (isTrackedOpenReq ||
        Boolean(botReq?.awaiting) ||
        (!hasOpenBotReqTable && (isUnread || isTargetOpen)) ||
        (!botReq && isUnread));
    const isPendingHandoff = typ === 'handoff' && isUnread && isTargetOpen;

    if (isUnrepliedQuestion || isPendingHandoff) {
      pendingParentSids.add(fromSid);
      activeInboundDelegatorByTarget.set(toSid, fromSid);
      if (isFromOpen) {
        activeOpenInboundDelegatorByTarget.set(toSid, fromSid);
      }
    }
  }

  // Structured corroboration from worker_dock_delegations
  const dockDelegationParentByChild = new Map<string, string>();
  for (const d of dockRows || []) {
    const src = normalizeSessionUuid(typeof d.source === 'string' ? d.source : null);
    const dst = normalizeSessionUuid(typeof d.target === 'string' ? d.target : null);
    if (src && dst && src !== dst && !dockDelegationParentByChild.has(dst)) {
      dockDelegationParentByChild.set(dst, src);
    }
  }

  // Layer 2: agent-session-domain.db permanent birth record (covers pruned orchestration.db rows)
  const birthBySid = new Map<string, SessionBirthEnvelope>();
  const uncachedIds: string[] = [];
  for (const sid of cleanIds) {
    const cached = birthCache?.get(sid);
    if (cached && cached.envelope.kind !== 'unknown') {
      birthBySid.set(sid, cached.envelope);
    } else {
      uncachedIds.push(sid);
    }
  }

  if (uncachedIds.length > 0) {
    const inList = uncachedIds.map((id) => `'${id}'`).join(',');
    const birthSql = `
      WITH first_user AS (
        SELECT cs.session_id AS session_id, cs.epoch AS epoch, MIN(j.ordinal) AS first_ord
        FROM journal_chat_state cs
        JOIN journal_items j ON j.session_id = cs.session_id AND j.epoch = cs.epoch
        WHERE cs.session_id IN (${inList})
          AND j.hidden = 0
          AND j.kind = 'message'
          AND j.message_role = 'user'
        GROUP BY cs.session_id, cs.epoch
      )
      SELECT f.session_id AS session_id,
             f.first_ord AS first_ord,
             COALESCE(
               NULLIF(substr(json_extract(j.payload_json, '$.body.blocks[0].text'), 1, 600), ''),
               substr(json_extract(j.payload_json, '$.body.blocks[1].text'), 1, 600)
             ) AS txt
      FROM first_user f
      JOIN journal_items j ON j.session_id = f.session_id AND j.epoch = f.epoch AND j.ordinal = f.first_ord
    `;
    const birthRows = await queryOrcaSessionDbRows(birthSql, dbDir);
    if (birthRows !== null) {
      const nowTs = Date.now();
      for (const row of birthRows) {
        const sid = normalizeSessionUuid(typeof row.session_id === 'string' ? row.session_id : null);
        if (!sid || birthBySid.has(sid)) continue;
        const txt = typeof row.txt === 'string' ? row.txt : '';
        // A journal_items user row with empty text (e.g. image-only prompt) is still a human message;
        // missing rows stay 'unknown' and are NEVER cached.
        const env: SessionBirthEnvelope = txt.trim()
          ? parseSessionBirthEnvelope(txt, sid)
          : { kind: 'human', parentSid: null };
        birthBySid.set(sid, env);
        if (birthCache && env.kind !== 'unknown') {
          birthCache.set(sid, { envelope: env, fetchedAt: nowTs });
        }
      }
      // Keep birthCache bounded on long-running workers
      if (birthCache && birthCache.size > 600) {
        const cutoff = nowTs - 7 * 24 * 60 * 60 * 1000;
        for (const [k, v] of birthCache.entries()) {
          if (v.fetchedAt < cutoff) birthCache.delete(k);
        }
      }
    }
  }

  // Index worker_terminal_resources by dispatch_id, terminal_handle, and pane session UUID
  const workerResByDispatchId = new Map<string, { ownerDispatchId: string; canRelease: boolean; releaseState: string }>();
  const workerResByHandle = new Map<string, { ownerDispatchId: string; canRelease: boolean; releaseState: string }>();
  const workerResBySid = new Map<string, { ownerDispatchId: string; canRelease: boolean; releaseState: string }>();
  const unreleasedResourceRunIds = new Set<string>();
  for (const wr of workerResRows || []) {
    const ownerDid = typeof wr.owner_dispatch_id === 'string' ? wr.owner_dispatch_id.trim() : '';
    const originDid = typeof wr.origin_dispatch_id === 'string' ? wr.origin_dispatch_id.trim() : '';
    const termHandle = typeof wr.terminal_handle === 'string' ? wr.terminal_handle.trim() : '';
    const ownership = typeof wr.ownership_state === 'string' ? wr.ownership_state.trim().toLowerCase() : '';
    const relState = typeof wr.release_state === 'string' ? wr.release_state.trim().toLowerCase() : '';
    const canRelease = Boolean(ownerDid) && ownership === 'owned' && relState !== 'released';
    const rec = { ownerDispatchId: ownerDid || originDid, canRelease, releaseState: relState || 'unknown' };
    if (ownerDid) workerResByDispatchId.set(ownerDid, rec);
    if (originDid && !workerResByDispatchId.has(originDid)) workerResByDispatchId.set(originDid, rec);
    if (termHandle) workerResByHandle.set(termHandle, rec);
    const paneSid = extractSessionUuid(typeof wr.pane_key === 'string' ? wr.pane_key : null);
    if (paneSid) workerResBySid.set(paneSid, rec);
    if (canRelease) {
      const runForRes = (ownerDid && dispatchRunById.get(ownerDid)) || (originDid && dispatchRunById.get(originDid));
      if (runForRes) unreleasedResourceRunIds.add(runForRes);
    }
  }

  // Detect orphaned stale `blocked` orchestration tasks whose workers have already stopped/failed & released
  const staleStoppedTasksByCoordSid = new Map<string, StaleOrchestrationTask[]>();
  for (const t of openTaskRows || []) {
    const tid = typeof t.id === 'string' ? t.id.trim() : '';
    const rid = typeof t.run_id === 'string' ? t.run_id.trim() : '';
    const st = typeof t.status === 'string' ? t.status.trim().toLowerCase() : '';
    if (!tid || !rid || st !== 'blocked') continue;
    const coordSid = runCoordById.get(rid);
    if (!coordSid) continue;
    if (pendingGateRunIds.has(rid) || pendingGateTaskIds.has(tid)) continue;
    if (activeDispatchRunIds.has(rid) || unreleasedResourceRunIds.has(rid)) continue;
    const taskDispatches = dispatchesByTaskId.get(tid) || [];
    if (taskDispatches.length === 0) continue;
    if (taskDispatches.some((d) => d.isActive)) continue;
    if (!taskDispatches.some((d) => d.isStoppedOrFailed)) continue;
    const arr = staleStoppedTasksByCoordSid.get(coordSid) || [];
    arr.push({ runId: rid, taskId: tid, status: st });
    staleStoppedTasksByCoordSid.set(coordSid, arr);
  }

  // Merge Layer 1 + Layer 2 into a single authoritative map
  const allSids = new Set<string>(cleanIds);
  for (const sid of workerInfoBySid.keys()) allSids.add(sid);

  const bySession = new Map<string, SessionLineage>();
  for (const sid of allSids) {
    const w1 = workerInfoBySid.get(sid);
    const b2 = birthBySid.get(sid) || { kind: 'unknown' as SessionOriginKind, parentSid: null };
    const pickParent = (...candidates: Array<string | null | undefined>): string | null => {
      for (const cand of candidates) {
        if (cand && cand !== sid) return cand;
      }
      return null;
    };
    const earliestMailParent = earliestMailParentByChild.get(sid) || null;
    const latestMailParent = latestMailParentByChild.get(sid) || null;
    const latestOpenMailParent = latestOpenMailParentByChild.get(sid) || null;
    const dockDelegationParent = dockDelegationParentByChild.get(sid) || null;
    const mailParent = earliestMailParent || dockDelegationParent;
    const activeOpenInbound = activeOpenInboundDelegatorByTarget.get(sid) || null;
    const activeAnyInbound = activeInboundDelegatorByTarget.get(sid) || null;
    const activeInbound = pickParent(activeOpenInbound, activeAnyInbound);
    const hasPendingDecisionGate = pendingGateCoordSids.has(sid);
    const isAutomationChat = automationChatSids.has(sid);
    const staleStoppedTasks = staleStoppedTasksByCoordSid.get(sid);
    const wrInfo =
      (w1?.dispatchId ? workerResByDispatchId.get(w1.dispatchId) : undefined) ||
      (w1?.dispatchTerminalHandle ? workerResByHandle.get(w1.dispatchTerminalHandle) : undefined) ||
      workerResBySid.get(sid);

    if (w1) {
      // Layer 1 dispatch_contexts is authoritative even when worker runs inside a Bot's folder
      const parentSid = pickParent(
        w1.parentSessionId,
        b2.kind === 'dispatched_worker' ? b2.parentSid : null,
        mailParent
      );
      bySession.set(sid, {
        originKind: 'dispatched_worker',
        parentSessionId: parentSid,
        dispatchId: wrInfo?.ownerDispatchId || w1.dispatchId,
        dispatchTerminalHandle: w1.dispatchTerminalHandle,
        activeDispatch: w1.activeDispatch,
        canWorkerRelease: Boolean(wrInfo?.canRelease && !w1.activeDispatch),
        workerReleaseState: wrInfo?.releaseState || null,
        activeHomeDelegatorSid: null,
        hasPendingDecisionGate,
        isAutomationChat,
        staleStoppedTasks,
      });
    } else if (b2.kind === 'dispatched_worker') {
      const parentSid = pickParent(b2.parentSid, mailParent);
      bySession.set(sid, {
        originKind: 'dispatched_worker',
        parentSessionId: parentSid,
        dispatchId: wrInfo?.ownerDispatchId || null,
        dispatchTerminalHandle: null,
        activeDispatch: false,
        canWorkerRelease: Boolean(wrInfo?.canRelease),
        workerReleaseState: wrInfo?.releaseState || null,
        activeHomeDelegatorSid: null,
        hasPendingDecisionGate,
        isAutomationChat,
        staleStoppedTasks,
      });
    } else if (b2.kind === 'bot_mail') {
      const parentSid = pickParent(
        activeOpenInbound,
        activeAnyInbound,
        latestOpenMailParent,
        latestMailParent,
        b2.parentSid,
        earliestMailParent,
        dockDelegationParent
      );
      bySession.set(sid, {
        originKind: 'bot_mail',
        parentSessionId: parentSid,
        dispatchId: null,
        dispatchTerminalHandle: null,
        activeDispatch: false,
        canWorkerRelease: false,
        workerReleaseState: null,
        activeHomeDelegatorSid: activeInbound,
        hasPendingDecisionGate,
        isAutomationChat,
        staleStoppedTasks,
      });
    } else if (b2.kind === 'human') {
      bySession.set(sid, {
        originKind: 'human',
        parentSessionId: null,
        dispatchId: null,
        dispatchTerminalHandle: null,
        activeDispatch: false,
        canWorkerRelease: false,
        workerReleaseState: null,
        activeHomeDelegatorSid: activeInbound,
        hasPendingDecisionGate,
        isAutomationChat,
        staleStoppedTasks,
      });
    } else {
      // 'unknown' (e.g. brand-new chat before journal_items flushes): trust Layer 1 active/latest mail / dock delegations
      const parentSid = pickParent(
        activeOpenInbound,
        activeAnyInbound,
        latestOpenMailParent,
        latestMailParent,
        earliestMailParent,
        dockDelegationParent
      );
      bySession.set(sid, {
        originKind: 'unknown',
        parentSessionId: parentSid,
        dispatchId: null,
        dispatchTerminalHandle: null,
        activeDispatch: false,
        canWorkerRelease: false,
        workerReleaseState: null,
        activeHomeDelegatorSid: activeInbound,
        hasPendingDecisionGate,
        isAutomationChat,
        staleStoppedTasks,
      });
    }
  }

  return {
    dbAvailable,
    bySession,
    pendingParentSids,
  };
}

/**
 * Build the official Orca terminal recovery command for cancelling orphaned `blocked` tasks
 * left behind after `worker-stop` (since Orca's `KVs` access control forbids external plugins
 * from declaring `--from orca_session_id:<chatId>`).
 */
export function buildStaleTaskRecoveryCommand(tasks: readonly StaleOrchestrationTask[]): string | null {
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  const byRun = new Map<string, string[]>();
  for (const t of tasks) {
    const rid = (t?.runId || '').trim();
    const tid = (t?.taskId || '').trim();
    if (!rid || !tid || !/^[a-z0-9_-]+$/i.test(rid) || !/^[a-z0-9_-]+$/i.test(tid)) continue;
    const list = byRun.get(rid) || [];
    if (!list.includes(tid)) list.push(tid);
    byRun.set(rid, list);
  }
  if (byRun.size === 0) return null;
  const segments: string[] = [];
  for (const [runId, taskIds] of byRun.entries()) {
    segments.push(`orca orchestration run-use --id ${runId}`);
    for (const taskId of taskIds) {
      segments.push(
        `orca orchestration task-update --id ${taskId} --run ${runId} --status failed --result cancelled`
      );
    }
  }
  return segments.join(' && ');
}

/**
 * Read-only structured check of Orca's `profile-state.db` to determine whether a session is
 * currently the active tab in its workspace tab group or pinned (`isPinned === true`) —
 * replaces fragile English refusal regexes with authoritative workspace state.
 */
export async function inspectSessionTabStateInProfileDb(
  sessionId: string,
  dbDir?: string
): Promise<{ isActiveTab: boolean; isPinned: boolean; groupTabCount: number }> {
  const cleanSid = normalizeSessionUuid(sessionId);
  if (!cleanSid) return { isActiveTab: false, isPinned: false, groupTabCount: 0 };
  const relPath = join('profiles', 'local-default', 'profile-state.db');
  const fullPath = resolveOrcaDbPath(relPath, dbDir);
  if (!existsSync(fullPath)) return { isActiveTab: false, isPinned: false, groupTabCount: 0 };

  const targetTabId = `structured-agent-session-${cleanSid}`;
  const [groupRows, tabRows] = await Promise.all([
    queryOrcaSqliteRows(
      relPath,
      `SELECT payload FROM profile_state_document_parts
       WHERE domain = 'workspaceSession'
         AND part_key LIKE '["tabGroups",%'
         AND payload LIKE '%${cleanSid}%'`,
      dbDir
    ),
    queryOrcaSqliteRows(
      relPath,
      `SELECT payload FROM profile_state_document_parts
       WHERE domain = 'workspaceSession'
         AND part_key LIKE '["unifiedTabs",%'
         AND payload LIKE '%${cleanSid}%'`,
      dbDir
    ),
  ]);

  let isActiveTab = false;
  let groupTabCount = 0;
  for (const r of groupRows || []) {
    if (typeof r.payload !== 'string') continue;
    try {
      const groups = JSON.parse(r.payload) as Array<{ activeTabId?: string | null; tabOrder?: unknown[] }>;
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        const activeMatches = (g?.activeTabId || '').toLowerCase() === targetTabId;
        if (activeMatches) isActiveTab = true;
        const order = Array.isArray(g?.tabOrder) ? g.tabOrder : null;
        if (
          order &&
          (activeMatches || order.some((id) => typeof id === 'string' && id.toLowerCase() === targetTabId))
        ) {
          groupTabCount = Math.max(groupTabCount, order.length);
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }

  let isPinned = false;
  for (const r of tabRows || []) {
    if (typeof r.payload !== 'string') continue;
    try {
      const tabs = JSON.parse(r.payload) as Array<{ id?: string; entityId?: string; isPinned?: boolean }>;
      if (
        Array.isArray(tabs) &&
        tabs.some(
          (t) =>
            Boolean(t?.isPinned) &&
            ((t?.entityId || '').toLowerCase() === cleanSid || (t?.id || '').toLowerCase() === targetTabId)
        )
      ) {
        isPinned = true;
        break;
      }
    } catch {
      // ignore malformed JSON
    }
  }

  return { isActiveTab, isPinned, groupTabCount };
}

export interface SessionCloseBlockersInspection {
  safeToClose: boolean;
  hasStaleBlockedTasks: boolean;
  staleTasks: StaleOrchestrationTask[];
  recoveryCommand: string | null;
  activeBlockers: string[];
  isPinnedTab: boolean;
  isActiveTab: boolean;
}

/**
 * 100% read-only structured DB inspection aligned with Orca's FIT + WIT + bot-items + tab-state checks.
 * Covers `agent-session-domain.db`, `bot-items.sqlite`, `orchestration.db` (all FIT+WIT tables with
 * missing-table tolerance), and `profile-state.db` (`isPinned` / `activeTabId`).
 */
export async function inspectSessionStaleCloseBlockers(
  sessionId: string,
  dbDir?: string
): Promise<SessionCloseBlockersInspection> {
  const cleanSid = normalizeSessionUuid(sessionId);
  if (!cleanSid) {
    return {
      safeToClose: false,
      hasStaleBlockedTasks: false,
      staleTasks: [],
      recoveryCommand: null,
      activeBlockers: ['invalid_session_id'],
      isPinnedTab: false,
      isActiveTab: false,
    };
  }
  const activeBlockers: string[] = [];

  // 0. Check structured tab state (active / pinned) in profile-state.db (read-only)
  const tabState = await inspectSessionTabStateInProfileDb(cleanSid, dbDir);
  if (tabState.isPinned) {
    activeBlockers.push('pinned_tab');
  }

  // 1. Check live turn state in agent-session-domain.db (read-only)
  if (existsSync(resolveOrcaDbPath('agent-session-domain.db', dbDir))) {
    const recRows = await queryOrcaSessionDbRows(
      `SELECT json_extract(record_json, '$.lastTurn.state') AS last_turn_state
       FROM agent_session_records
       WHERE session_id = '${cleanSid}'`,
      dbDir
    );
    const turnState = typeof recRows?.[0]?.last_turn_state === 'string'
      ? recRows[0].last_turn_state.trim().toLowerCase()
      : '';
    if (turnState === 'open' || turnState === 'running' || turnState === 'working') {
      activeBlockers.push('live_turn_open');
    }
  }

  // 2. Check open blocking bot items in bot-items.sqlite (read-only)
  if (existsSync(resolveOrcaDbPath('bot-items.sqlite', dbDir))) {
    const itemRows = await queryOrcaSqliteRows(
      'bot-items.sqlite',
      `SELECT status FROM items
       WHERE LOWER(COALESCE(chat_id, '')) = '${cleanSid}'
         AND LOWER(REPLACE(COALESCE(status, ''), '-', '_')) IN ('needs_you', 'waiting', 'in_progress', 'working')`,
      dbDir
    );
    if (itemRows && itemRows.length > 0) {
      activeBlockers.push('open_bot_item');
    }
  }

  // 3. Check orchestration.db for FIT + WIT structured blockers and orphaned worker-stop `blocked` tasks
  if (!existsSync(resolveOrcaDbPath('orchestration.db', dbDir))) {
    return {
      safeToClose: activeBlockers.length === 0,
      hasStaleBlockedTasks: false,
      staleTasks: [],
      recoveryCommand: null,
      activeBlockers,
      isPinnedTab: tabState.isPinned,
      isActiveTab: tabState.isActiveTab,
    };
  }

  const tableRows = await queryOrcaSqliteRows(
    'orchestration.db',
    `SELECT name FROM sqlite_master WHERE type = 'table'`,
    dbDir
  );
  const existingTables = new Set(
    (tableRows || [])
      .map((r) => (typeof r.name === 'string' ? r.name.trim().toLowerCase() : ''))
      .filter(Boolean)
  );
  const queryIfTablesExist = (tables: string[], sql: string) =>
    tables.every((t) => existingTables.has(t))
      ? queryOrcaSqliteRows('orchestration.db', sql, dbDir)
      : Promise.resolve(null);

  const runRows = await queryIfTablesExist(
    ['runs'],
    `SELECT id FROM runs WHERE LOWER(COALESCE(coordinator_orca_session_id, '')) = '${cleanSid}'`
  );
  const boundRunIds = Array.from(
    new Set(
      (runRows || [])
        .map((r) => (typeof r.id === 'string' ? r.id.trim() : ''))
        .filter((id) => /^[a-z0-9_-]+$/i.test(id))
    )
  );

  const runHandlesSql = [
    `'orca_session_id:${cleanSid}'`,
    `'${cleanSid}'`,
    ...boundRunIds.map((id) => `'run:${id}'`),
  ].join(',');
  const hasBoundRuns = boundRunIds.length > 0;
  const runInSql = boundRunIds.map((id) => `'${id}'`).join(',');

  const [
    unreadRows,
    awaitingReqRows,
    openBotReqRows,
    automationRows,
    gateRows,
    pendingQThreadRows,
    remoteDispRows,
    remoteLinkRows,
    remoteQRows,
    taskRows,
    dcRows,
    wrRows,
  ] = await Promise.all([
    queryIfTablesExist(
      ['messages'],
      `SELECT id FROM messages
       WHERE read = 0
         AND LOWER(COALESCE(to_handle, '')) IN (${runHandlesSql})
       LIMIT 1`
    ),
    queryIfTablesExist(
      ['bot_requests'],
      `SELECT message_id FROM bot_requests
       WHERE LOWER(COALESCE(taken_by, '')) = 'session:${cleanSid}'
         AND awaiting IS NOT NULL
       LIMIT 1`
    ),
    queryIfTablesExist(
      ['open_bot_requests'],
      `SELECT message_id FROM open_bot_requests
       WHERE LOWER(COALESCE(from_handle, '')) IN (${runHandlesSql})
       LIMIT 1`
    ),
    queryIfTablesExist(
      ['bot_conversation_acts_for'],
      `SELECT automation_id FROM bot_conversation_acts_for
       WHERE LOWER(COALESCE(session_id, '')) = '${cleanSid}'
         AND automation_id IS NOT NULL
         AND TRIM(automation_id) != ''
       LIMIT 1`
    ),
    hasBoundRuns
      ? queryIfTablesExist(
          ['decision_gates'],
          `SELECT id, run_id, task_id FROM decision_gates
           WHERE run_id IN (${runInSql})
             AND LOWER(COALESCE(status, '')) = 'pending'`
        )
      : Promise.resolve(null),
    hasBoundRuns
      ? queryIfTablesExist(
          ['question_threads'],
          `SELECT message_id FROM question_threads
           WHERE run_id IN (${runInSql})
             AND LOWER(COALESCE(status, '')) = 'pending'
           LIMIT 1`
        )
      : Promise.resolve(null),
    hasBoundRuns
      ? queryIfTablesExist(
          ['remote_dispatches'],
          `SELECT dispatch_id FROM remote_dispatches
           WHERE run_id IN (${runInSql})
             AND LOWER(COALESCE(status, '')) IN ('pending', 'dispatched')
             AND COALESCE(task_settled_here, 0) = 0
           LIMIT 1`
        )
      : Promise.resolve(null),
    hasBoundRuns
      ? queryIfTablesExist(
          ['remote_run_links', 'remote_placements'],
          `SELECT l.conversation_id FROM remote_run_links l
           JOIN remote_placements rp ON rp.conversation_id = l.conversation_id
           WHERE l.run_id IN (${runInSql})
             AND LOWER(COALESCE(l.state, '')) = 'open'
             AND LOWER(COALESCE(rp.state, '')) = 'reserved'
           LIMIT 1`
        )
      : Promise.resolve(null),
    hasBoundRuns
      ? queryIfTablesExist(
          ['remote_owned_questions'],
          `SELECT message_id FROM remote_owned_questions
           WHERE run_id IN (${runInSql})
             AND ended IS NULL
           LIMIT 1`
        )
      : Promise.resolve(null),
    hasBoundRuns
      ? queryIfTablesExist(
          ['tasks'],
          `SELECT id, run_id, status FROM tasks
           WHERE run_id IN (${runInSql})
             AND LOWER(COALESCE(status, '')) NOT IN ('completed', 'failed', 'cancelled', 'canceled')`
        )
      : Promise.resolve(null),
    hasBoundRuns
      ? queryIfTablesExist(
          ['dispatch_contexts'],
          existingTables.has('worker_dispatches')
            ? `SELECT dc.id AS id, dc.run_id AS run_id, dc.task_id AS task_id, dc.status AS status, wd.state AS wd_state
               FROM dispatch_contexts dc
               LEFT JOIN worker_dispatches wd ON wd.dispatch_id = dc.id
               WHERE dc.run_id IN (${runInSql})`
            : `SELECT dc.id AS id, dc.run_id AS run_id, dc.task_id AS task_id, dc.status AS status, NULL AS wd_state
               FROM dispatch_contexts dc
               WHERE dc.run_id IN (${runInSql})`
        )
      : Promise.resolve(null),
    hasBoundRuns
      ? queryIfTablesExist(
          ['worker_terminal_resources', 'dispatch_contexts'],
          `SELECT wr.owner_dispatch_id AS owner_dispatch_id, wr.ownership_state AS ownership_state, wr.release_state AS release_state
           FROM worker_terminal_resources wr
           JOIN dispatch_contexts dc ON dc.id = wr.owner_dispatch_id OR dc.id = wr.origin_dispatch_id
           WHERE dc.run_id IN (${runInSql})
             AND LOWER(COALESCE(wr.ownership_state, '')) = 'owned'
             AND LOWER(COALESCE(wr.release_state, '')) != 'released'
           LIMIT 1`
        )
      : Promise.resolve(null),
  ]);

  if (unreadRows && unreadRows.length > 0) activeBlockers.push('unread_mail');
  if (awaitingReqRows && awaitingReqRows.length > 0) activeBlockers.push('awaiting_bot_request');
  if (openBotReqRows && openBotReqRows.length > 0) activeBlockers.push('open_bot_request');
  if (automationRows && automationRows.length > 0) activeBlockers.push('automation_chat');
  if (gateRows && gateRows.length > 0) activeBlockers.push('pending_decision_gate');
  if (pendingQThreadRows && pendingQThreadRows.length > 0) activeBlockers.push('pending_question_thread');
  if (remoteDispRows && remoteDispRows.length > 0) activeBlockers.push('active_remote_dispatch');
  if (remoteLinkRows && remoteLinkRows.length > 0) activeBlockers.push('reserved_remote_placement');
  if (remoteQRows && remoteQRows.length > 0) activeBlockers.push('open_remote_question');
  if (wrRows && wrRows.length > 0) activeBlockers.push('unreleased_worker');

  const dispatchesByTask = new Map<string, Array<{ isActive: boolean; isStoppedOrFailed: boolean }>>();
  let hasActiveDispatch = false;
  for (const dc of dcRows || []) {
    const taskId = typeof dc.task_id === 'string' ? dc.task_id.trim() : '';
    const dcStatus = typeof dc.status === 'string' ? dc.status.trim().toLowerCase() : '';
    const wdState = typeof dc.wd_state === 'string' ? dc.wd_state.trim().toLowerCase() : '';
    const isActive =
      Boolean(dcStatus) &&
      !TERMINAL_DISPATCH_STATUSES.has(dcStatus) &&
      (!wdState || !TERMINAL_WD_STATES.has(wdState));
    if (isActive) hasActiveDispatch = true;
    const isStoppedOrFailed =
      !isActive &&
      (dcStatus === 'failed' ||
        dcStatus === 'stopped' ||
        dcStatus === 'abandoned' ||
        dcStatus === 'cancelled' ||
        dcStatus === 'canceled' ||
        dcStatus === 'circuit_broken' ||
        wdState === 'stopped' ||
        wdState === 'failed' ||
        wdState === 'abandoned' ||
        wdState === 'cancelled' ||
        wdState === 'canceled');
    if (taskId) {
      const list = dispatchesByTask.get(taskId) || [];
      list.push({ isActive, isStoppedOrFailed });
      dispatchesByTask.set(taskId, list);
    }
  }
  if (hasActiveDispatch) activeBlockers.push('active_dispatch');

  const staleTasks: StaleOrchestrationTask[] = [];
  for (const t of taskRows || []) {
    const tid = typeof t.id === 'string' ? t.id.trim() : '';
    const rid = typeof t.run_id === 'string' ? t.run_id.trim() : '';
    const st = typeof t.status === 'string' ? t.status.trim().toLowerCase() : '';
    if (!tid || !rid) continue;
    if (st === 'dispatched') {
      activeBlockers.push(`task_dispatched:${tid}`);
      continue;
    }
    const list = dispatchesByTask.get(tid) || [];
    if (st === 'blocked' && list.length > 0 && !list.some((d) => d.isActive) && list.some((d) => d.isStoppedOrFailed)) {
      staleTasks.push({ runId: rid, taskId: tid, status: st });
    } else {
      activeBlockers.push(`open_task:${tid}:${st}`);
    }
  }

  const hasStaleBlockedTasks = activeBlockers.length === 0 && staleTasks.length > 0;
  return {
    safeToClose: activeBlockers.length === 0 && staleTasks.length === 0,
    hasStaleBlockedTasks,
    staleTasks,
    recoveryCommand: hasStaleBlockedTasks ? buildStaleTaskRecoveryCommand(staleTasks) : null,
    activeBlockers,
    isPinnedTab: tabState.isPinned,
    isActiveTab: tabState.isActiveTab,
  };
}

function normalizeWorkspaceIdKey(wsId: string | null | undefined): string {
  if (!wsId || typeof wsId !== 'string') return '';
  const trimmed = wsId.trim();
  const idx = trimmed.indexOf('::');
  if (idx === -1) return trimmed;
  return `${trimmed.slice(0, idx + 2)}${normalizeFsPath(trimmed.slice(idx + 2))}`;
}

export async function fetchAuthoritativeOpenTabs(dbDir?: string): Promise<AuthoritativeOpenTabsResult> {
  const empty: AuthoritativeOpenTabsResult = {
    dbAvailable: false,
    tabsBySid: new Map(),
    liveBgBySid: new Map(),
    tabCountByWorkspace: new Map(),
  };
  if (!existsSync(resolveOrcaDbPath('agent-session-domain.db', dbDir))) {
    return empty;
  }

  const tabsSql = `
    SELECT t.tab_id AS tab_id,
           t.session_id AS session_id,
           t.position AS position,
           json_extract(r.record_json, '$.location.workspaceId') AS workspace_id,
           json_extract(r.record_json, '$.location.workspaceKind') AS workspace_kind,
           json_extract(r.record_json, '$.provider') AS provider,
           json_extract(r.record_json, '$.conversationName') AS conversation_name,
           CAST(json_extract(r.record_json, '$.updatedAt') AS INTEGER) AS updated_at,
           json_extract(r.record_json, '$.lastTurn.state') AS last_turn_state,
           json_extract(r.record_json, '$.lastTurn.outcome') AS last_turn_outcome,
           CAST(json_extract(r.record_json, '$.lastTurn.at') AS INTEGER) AS last_turn_at,
           substr(json_extract(r.record_json, '$.lastTurn.prompt'), 1, 400) AS last_prompt,
           substr(json_extract(r.record_json, '$.lastTurn.reply'), 1, 400) AS last_reply,
           json_extract(r.record_json, '$.lease.claimStatus') AS claim_status
    FROM agent_session_tabs t
    LEFT JOIN agent_session_records r ON r.session_id = t.session_id
    ORDER BY t.position ASC
  `;
  const bgSql = `
    SELECT b.session_id AS session_id,
           json_extract(r.record_json, '$.location.workspaceId') AS workspace_id,
           json_extract(r.record_json, '$.location.workspaceKind') AS workspace_kind,
           json_extract(r.record_json, '$.provider') AS provider,
           json_extract(r.record_json, '$.conversationName') AS conversation_name,
           CAST(json_extract(r.record_json, '$.updatedAt') AS INTEGER) AS updated_at,
           json_extract(r.record_json, '$.lastTurn.state') AS last_turn_state,
           json_extract(r.record_json, '$.lastTurn.outcome') AS last_turn_outcome,
           CAST(json_extract(r.record_json, '$.lastTurn.at') AS INTEGER) AS last_turn_at,
           substr(json_extract(r.record_json, '$.lastTurn.prompt'), 1, 400) AS last_prompt,
           substr(json_extract(r.record_json, '$.lastTurn.reply'), 1, 400) AS last_reply,
           json_extract(r.record_json, '$.lease.claimStatus') AS claim_status
    FROM agent_session_background b
    JOIN agent_session_records r ON r.session_id = b.session_id
    WHERE json_extract(r.record_json, '$.lease.claimStatus') = 'live'
       OR json_extract(r.record_json, '$.lastTurn.state') = 'open'
  `;

  const [tabRows, bgRows] = await Promise.all([
    queryOrcaSessionDbRows(tabsSql, dbDir),
    queryOrcaSessionDbRows(bgSql, dbDir),
  ]);
  if (tabRows === null && bgRows === null) return empty;

  const tabsBySid = new Map<string, AuthoritativeOpenTabRecord>();
  const liveBgBySid = new Map<string, AuthoritativeOpenTabRecord>();
  const tabCountByWorkspace = new Map<string, number>();

  const toRecord = (row: Record<string, unknown>, inTabBar: boolean): AuthoritativeOpenTabRecord | null => {
    const sid = normalizeSessionUuid(typeof row.session_id === 'string' ? row.session_id : null);
    if (!sid) return null;
    const wsId = normalizeWorkspaceIdKey(typeof row.workspace_id === 'string' ? row.workspace_id : '');
    const updatedRaw = Number(row.updated_at);
    const turnAtRaw = Number(row.last_turn_at);
    return {
      sessionId: sid,
      tabId: typeof row.tab_id === 'string' ? row.tab_id : null,
      position: Number(row.position) || 0,
      workspaceId: wsId,
      workspaceKind: typeof row.workspace_kind === 'string' ? row.workspace_kind : '',
      provider: typeof row.provider === 'string' ? row.provider : null,
      conversationName: typeof row.conversation_name === 'string' ? row.conversation_name : null,
      updatedAt: Number.isFinite(updatedRaw) && updatedRaw > 0 ? updatedRaw : 0,
      lastTurnState: typeof row.last_turn_state === 'string' ? row.last_turn_state : null,
      lastTurnOutcome: typeof row.last_turn_outcome === 'string' ? row.last_turn_outcome : null,
      lastTurnAt: Number.isFinite(turnAtRaw) && turnAtRaw > 0 ? turnAtRaw : null,
      lastPrompt: typeof row.last_prompt === 'string' ? row.last_prompt : null,
      lastReply: typeof row.last_reply === 'string' ? row.last_reply : null,
      claimStatus: typeof row.claim_status === 'string' ? row.claim_status : null,
      inTabBar,
    };
  };

  for (const row of tabRows || []) {
    const rec = toRecord(row, true);
    if (!rec) continue;
    tabsBySid.set(rec.sessionId, rec);
    if (rec.workspaceId) {
      tabCountByWorkspace.set(rec.workspaceId, (tabCountByWorkspace.get(rec.workspaceId) || 0) + 1);
    }
  }
  for (const row of bgRows || []) {
    const rec = toRecord(row, false);
    if (!rec || tabsBySid.has(rec.sessionId)) continue;
    liveBgBySid.set(rec.sessionId, rec);
  }

  return {
    dbAvailable: true,
    tabsBySid,
    liveBgBySid,
    tabCountByWorkspace,
  };
}

export function isLivePtyTerminalHandle(handle: string | null | undefined): boolean {
  if (!handle || typeof handle !== 'string') return false;
  const h = handle.trim();
  if (!h) return false;
  // Orchestration structured worker handles (`structworker_...`, `dispatch:...`) and chat session IDs are NOT PTY terminals
  if (isWorkerOrchestrationHandle(h)) return false;
  const lower = h.toLowerCase();
  if (lower.startsWith('orca_session_id:') || lower.startsWith('chat:')) return false;
  return true;
}

export type FocusStep =
  | { kind: 'terminal'; terminalId: string }
  | { kind: 'bot_chat'; botName: string; sessionId: string }
  | { kind: 'workspace'; workspaceId: string };

export type FocusMode = 'exact' | 'workspace_only';

export interface FocusResult {
  ok: boolean;
  focusMode?: FocusMode;
  targetTitle?: string;
  workspaceLabel?: string;
  error?: string;
}

export interface BotJsonMeta {
  id: string | null;
  name: string | null;
}

export function readBotJsonMeta(workspacePath?: string | null): BotJsonMeta | null {
  const dir = typeof workspacePath === 'string' ? workspacePath.trim() : '';
  if (!dir) return null;
  const botJsonPath = join(dir, 'bot.json');
  if (!existsSync(botJsonPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(botJsonPath, 'utf8')) as { id?: unknown; name?: unknown };
    const id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
    const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : null;
    if (!id && !name) return null;
    return { id, name };
  } catch {
    return null;
  }
}

export function resolveCanonicalBotName(params: {
  psBot?: string | null;
  displayName?: string | null;
  botJsonMeta?: BotJsonMeta | null;
  botListById?: ReadonlyMap<string, string>;
  botListNames?: ReadonlySet<string>;
}): string | null {
  const jsonId = params.botJsonMeta?.id?.trim() || '';
  const jsonName = params.botJsonMeta?.name?.trim() || '';
  const psBot = (params.psBot || '').trim();
  const displayName = (params.displayName || '').trim();
  const byId = params.botListById;
  const knownNames = params.botListNames;
  const hasKnownNames = Boolean(knownNames && knownNames.size > 0);

  if (jsonId && byId) {
    const liveName = byId.get(jsonId)?.trim();
    if (liveName) return liveName;
  }
  if (jsonName && (!hasKnownNames || knownNames?.has(jsonName))) {
    return jsonName;
  }
  if (psBot && (!hasKnownNames || knownNames?.has(psBot))) {
    return psBot;
  }
  if (displayName && knownNames?.has(displayName)) {
    return displayName;
  }
  return jsonName || psBot || displayName || null;
}

export function formatEntryWorkspaceLabel(entry?: {
  isBot?: boolean;
  isBotFolder?: boolean;
  botName?: string | null;
  name?: string | null;
  project?: string | null;
} | null): string | null {
  if (!entry) return null;
  if (entry.isBot || entry.isBotFolder) {
    return (entry.botName || entry.name || '').trim() || null;
  }
  const proj = (entry.project || '').trim();
  const name = (entry.name || '').trim();
  if (proj && name && proj !== name && proj !== '工作区' && proj !== 'Workspace' && proj !== 'Bots') {
    return `${proj} · ${name}`;
  }
  return name || proj || null;
}

export function resolveFocusOutcome(params: {
  focusedStepKind: FocusStep['kind'];
  hasTargetSessionId: boolean;
  worktreeTabCount: number;
  isActiveTab: boolean;
  targetTitle?: string | null;
  workspaceLabel?: string | null;
}): FocusResult {
  if (params.focusedStepKind === 'terminal' || params.focusedStepKind === 'bot_chat') {
    return { ok: true, focusMode: 'exact' };
  }
  if (params.hasTargetSessionId && params.worktreeTabCount > 1 && !params.isActiveTab) {
    const title = (params.targetTitle || '').trim();
    const wsLabel = (params.workspaceLabel || '').trim();
    return {
      ok: true,
      focusMode: 'workspace_only',
      ...(title ? { targetTitle: title } : {}),
      ...(wsLabel ? { workspaceLabel: wsLabel } : {}),
    };
  }
  return { ok: true, focusMode: 'exact' };
}

export function resolveFocusPlan(params: {
  workspaceId: string;
  terminalId?: string | null;
  sessionId?: string | null;
  botName?: string | null;
  isBot: boolean;
  isDispatchedWorker: boolean;
}): FocusStep[] {
  const steps: FocusStep[] = [];
  const wsId = (params.workspaceId || '').trim();
  const termId = (params.terminalId || '').trim();
  const hasLivePty = isLivePtyTerminalHandle(termId);
  const trimmedBot = (params.botName || '').trim();
  const cleanSid = (params.sessionId || '')
    .trim()
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim();
  const isBotFolderWs = !wsId || wsId.startsWith('folder:');

  if (params.isDispatchedWorker) {
    // 1. Only real PTY terminal handles (`term_...`) can be focused via `terminal.focus` / `orca terminal switch`.
    //    Structured chat workers (`structworker_...`) are rejected by Orca with `terminal_unsupported_for_agent_session`.
    if (hasLivePty) {
      steps.push({ kind: 'terminal', terminalId: termId });
    }
    // 2. `orca bot chats open` only accepts chats residing in that Bot's folder (`folder:...`), never Git worktrees.
    if (trimmedBot && cleanSid && isBotFolderWs) {
      steps.push({ kind: 'bot_chat', botName: trimmedBot, sessionId: cleanSid });
    }
  } else if (params.isBot) {
    // Normal Bot side/home chat: exact `orca bot chats open chat:<id> --bot <name> --focus --json` FIRST, ZERO terminal hijack
    if (trimmedBot && cleanSid) {
      steps.push({ kind: 'bot_chat', botName: trimmedBot, sessionId: cleanSid });
    }
  } else if (hasLivePty) {
    // Non-Bot standalone workspace session with a live PTY terminal handle
    steps.push({ kind: 'terminal', terminalId: termId });
  }

  // Fallback for regular Git worktrees / folder workspaces (or Bot workspace only when no sessionId exists)
  if (wsId && (!params.isBot || params.isDispatchedWorker || !cleanSid)) {
    steps.push({ kind: 'workspace', workspaceId: wsId });
  }

  return steps;
}

const LIVE_RAW_STATES = new Set(['working', 'running', 'blocked', 'waiting', 'permission']);

/**
 * Parse `orca automations list --json` items strictly using structured JSON fields,
 * 100% aligned with Orca's `ZEo(listAutomations, botId, sessionIds)`:
 * - `enabled === true`
 * - `bot?.runsIn === 'chat'`
 * - valid `bot?.chat?.sessionId`
 * Separates one-shot active Waits (`once != null`) from recurring chat-bound automations (`once == null`).
 */
export function parseSessionAutomationsMap(
  automations: readonly unknown[] | null | undefined,
  lang: UiLang = 'zh'
): Map<string, SessionAutomationBinding> {
  const bySid = new Map<string, SessionAutomationBinding>();
  if (!Array.isArray(automations) || automations.length === 0) return bySid;

  for (const raw of automations) {
    if (!raw || typeof raw !== 'object') continue;
    const a = raw as {
      id?: unknown;
      name?: unknown;
      enabled?: unknown;
      once?: { by?: unknown; at?: unknown } | null;
      nextRunAt?: unknown;
      rrule?: unknown;
      bot?: {
        botId?: unknown;
        runsIn?: unknown;
        chat?: { sessionId?: unknown; title?: unknown } | null;
      } | null;
    };
    if (a.enabled !== true) continue;
    if (typeof a.bot?.runsIn !== 'string' || a.bot.runsIn.trim().toLowerCase() !== 'chat') continue;
    const sid = normalizeSessionUuid(typeof a.bot?.chat?.sessionId === 'string' ? a.bot.chat.sessionId : null);
    if (!sid) continue;

    const id = typeof a.id === 'string' ? a.id.trim() : '';
    const name = typeof a.name === 'string' ? a.name.trim() : '';
    const isOnceWait = Boolean(a.once && typeof a.once === 'object');
    const rawTrigger = isOnceWait
      ? (a.once?.by ?? a.once?.at ?? a.nextRunAt)
      : a.nextRunAt;
    const numTrigger = typeof rawTrigger === 'number' ? rawTrigger : Number(rawTrigger);
    const triggerAt = Number.isFinite(numTrigger) && numTrigger > 0 ? numTrigger : null;
    const rrule = typeof a.rrule === 'string' && a.rrule.trim() ? a.rrule.trim() : null;

    const item: ScheduledWaitItem = {
      id,
      name:
        name ||
        (isOnceWait
          ? (lang === 'en' ? 'Scheduled Wait' : '定时等待任务')
          : (lang === 'en' ? 'Automation' : '自动化任务')),
      kind: isOnceWait ? 'once_wait' : 'recurring',
      triggerAt,
      rrule,
    };

    let binding = bySid.get(sid);
    if (!binding) {
      binding = {
        enabledAutomations: [],
        activeWaits: [],
        nextWaitAt: null,
        primaryWaitName: null,
      };
      bySid.set(sid, binding);
    }
    binding.enabledAutomations.push(item);
    if (isOnceWait) {
      binding.activeWaits.push(item);
    }
  }

  for (const binding of bySid.values()) {
    binding.activeWaits.sort((x, y) => {
      const tx = x.triggerAt ?? Number.MAX_SAFE_INTEGER;
      const ty = y.triggerAt ?? Number.MAX_SAFE_INTEGER;
      return tx - ty || x.name.localeCompare(y.name);
    });
    binding.enabledAutomations.sort((x, y) => {
      if (x.kind !== y.kind) return x.kind === 'once_wait' ? -1 : 1;
      const tx = x.triggerAt ?? Number.MAX_SAFE_INTEGER;
      const ty = y.triggerAt ?? Number.MAX_SAFE_INTEGER;
      return tx - ty || x.name.localeCompare(y.name);
    });
    if (binding.activeWaits.length > 0) {
      binding.nextWaitAt = binding.activeWaits[0].triggerAt;
      binding.primaryWaitName = binding.activeWaits[0].name;
    }
  }

  return bySid;
}

export function isLiveTurnRawState(rawState?: string | null): boolean {
  const norm = (rawState || '').trim().toLowerCase();
  return norm === 'working' || norm === 'running';
}

/**
 * Pure guard deciding whether a session with active one-shot Wait(s) (`binding.activeWaits.length > 0`)
 * should be promoted to `scheduled_wait`.
 * - Idle/done/home_idle entries always promote.
 * - Passive Bot Item waiting (`bucket === 'working' && itemStatus === 'waiting'`) promotes ONLY when
 *   there are no active children (`!waitingOnChildren`) and the session is not actively running a turn.
 * - Sessions actively running a turn (`rawState === 'working' | 'running'`) or genuinely waiting on
 *   active children (`waitingOnChildren === true`) are NEVER overwritten.
 */
export function shouldPromoteToScheduledWait(entry: {
  bucket: BucketKind;
  rawState?: string | null;
  waitingOnChildren?: boolean;
  itemStatus?: 'needs_you' | 'waiting' | 'in_progress' | null;
}): boolean {
  if (entry.bucket === 'closable' || entry.bucket === 'just_done' || entry.bucket === 'home_idle') {
    return true;
  }
  const isPassiveItemWaiting =
    entry.bucket === 'working' &&
    entry.itemStatus === 'waiting' &&
    !entry.waitingOnChildren &&
    !isLiveTurnRawState(entry.rawState);
  return isPassiveItemWaiting;
}

/**
 * Single source of truth for non-Home session closability across list classification,
 * close strategy routing, single close (`closeOne`), and batch close (`closeAllClosable` / `clearRead`).
 */
export function evaluateEntryCloseGuard(
  entry: {
    isHome: boolean;
    waitingOnChildren: boolean;
    itemStatus?: 'needs_you' | 'waiting' | 'in_progress' | null;
    bucket: BucketKind;
    rawState?: string | null;
    hasPendingDecisionGate?: boolean;
    hasActiveWait?: boolean;
    hasEnabledAutomation?: boolean;
    waitName?: string | null;
    staleBlockedTasks?: readonly StaleOrchestrationTask[] | null;
  },
  options?: { allowInterrupted?: boolean; lang?: UiLang }
): EntryCloseGuardResult {
  const lang: UiLang = options?.lang === 'en' ? 'en' : 'zh';
  if (entry.isHome) {
    return {
      allowed: false,
      reason:
        lang === 'en'
          ? 'This is a Bot Home Chat; use Reset to clear context instead'
          : '这是 Bot 主入口（Home Chat），请使用「清空」重置主会话',
    };
  }
  if (entry.waitingOnChildren || entry.hasPendingDecisionGate) {
    return {
      allowed: false,
      reason:
        lang === 'en'
          ? 'This chat is waiting on child tasks or a pending decision gate'
          : '该对话仍在等待子任务回流或决策审批，已禁止关闭',
    };
  }
  if (entry.hasActiveWait || entry.bucket === 'scheduled_wait') {
    const label = entry.waitName ? (lang === 'en' ? ` (${entry.waitName})` : `（${entry.waitName}）`) : '';
    return {
      allowed: false,
      reason:
        lang === 'en'
          ? `This chat has an active scheduled wait${label} and cannot be closed`
          : `该对话存在启用中的定时等待任务${label}，已禁止关闭`,
    };
  }
  if (entry.hasEnabledAutomation || entry.bucket === 'automation_bound') {
    return {
      allowed: false,
      reason:
        lang === 'en'
          ? 'This chat is bound to an enabled Orca automation and cannot be closed'
          : '该对话绑定了启用中的 Orca 自动化任务，已禁止关闭',
    };
  }
  if (entry.itemStatus === 'needs_you' || entry.itemStatus === 'waiting') {
    return {
      allowed: false,
      reason:
        lang === 'en'
          ? 'This chat is linked to an open Item; resolve it before closing'
          : '该对话关联未完成的待办/Item，请先处理后再关闭',
    };
  }
  const normRaw = (entry.rawState || '').trim().toLowerCase();
  if (normRaw && LIVE_RAW_STATES.has(normRaw)) {
    return {
      allowed: false,
      reason:
        lang === 'en'
          ? 'This chat is currently active or awaiting confirmation'
          : '该对话当前正在运行或等待确认，已禁止关闭',
    };
  }
  if (entry.bucket === 'stale_task_blocked' || (Array.isArray(entry.staleBlockedTasks) && entry.staleBlockedTasks.length > 0)) {
    const count = entry.staleBlockedTasks?.length || 0;
    if (lang === 'en') {
      const prefix =
        count > 0
          ? `${count} stale stopped-worker task${count === 1 ? '' : 's'} blocking close`
          : 'Stale stopped-worker tasks blocking close';
      return {
        allowed: false,
        reason: `${prefix}; cancel inside the chat or click Remove to hide from Bot Deck`,
      };
    }
    const prefix = count > 0 ? `该对话存在 ${count} 条已停 Worker 残留任务阻断关闭` : '该对话存在已停 Worker 残留任务阻断关闭';
    return {
      allowed: false,
      reason: `${prefix}；可在对话内让 Bot 取消，或点击「删除」直接移出任务台`,
    };
  }
  const allowInterrupted = options?.allowInterrupted ?? true;
  const allowedBucket =
    entry.bucket === 'closable' || (allowInterrupted && entry.bucket === 'interrupted');
  if (!allowedBucket) {
    return {
      allowed: false,
      reason:
        lang === 'en'
          ? 'This chat cannot be closed right now (active, waiting, needs confirmation, or Home Chat)'
          : '该对话当前不可关闭（待确认、等待回流、正在运行或为主入口）',
    };
  }
  return { allowed: true };
}

export function resolveEntryCloseStrategy(params: {
  isHome: boolean;
  hasHomeContext?: boolean;
  isBotFolder: boolean;
  isBot: boolean;
  isDispatchedWorker: boolean;
  bucket: BucketKind;
  rawState?: string | null;
  waitingOnChildren: boolean;
  hasPendingDecisionGate?: boolean;
  hasActiveWait?: boolean;
  hasEnabledAutomation?: boolean;
  waitName?: string | null;
  staleBlockedTasks?: readonly StaleOrchestrationTask[] | null;
  itemStatus?: 'needs_you' | 'waiting' | 'in_progress' | null;
  sessionId: string | null;
  botName: string | null;
  inBotChats: boolean;
  dispatchId: string | null;
  canWorkerRelease: boolean;
  livePtyTerminalId: string | null;
  inTabBar: boolean;
  worktreeTabCount: number;
  worktreePtyCount: number;
}): CloseStrategy {
  if (params.isHome) {
    const normRaw = (params.rawState || '').trim().toLowerCase();
    if (
      params.waitingOnChildren ||
      params.hasPendingDecisionGate ||
      params.hasActiveWait ||
      params.bucket === 'scheduled_wait' ||
      params.itemStatus === 'needs_you' ||
      params.itemStatus === 'waiting' ||
      (normRaw && LIVE_RAW_STATES.has(normRaw))
    ) {
      return 'none';
    }
    if (
      params.isBot &&
      params.botName &&
      params.hasHomeContext &&
      (params.bucket === 'closable' || params.bucket === 'home_idle' || params.bucket === 'interrupted')
    ) {
      return 'home_reset_native';
    }
    return 'none';
  }
  if (
    params.bucket === 'stale_task_blocked' ||
    (Array.isArray(params.staleBlockedTasks) && params.staleBlockedTasks.length > 0 && params.bucket === 'closable')
  ) {
    return 'stale_task_blocked';
  }
  if (!evaluateEntryCloseGuard(params, { allowInterrupted: true }).allowed) {
    return 'none';
  }
  // 1. Supervised worker with coordinator-owned releasable resource -> native `orca orchestration worker-release`
  if (params.canWorkerRelease && params.dispatchId) {
    return 'worker_release_native';
  }
  // 2. Live PTY terminal session -> native `orca terminal close --terminal <id> --tab`
  if (isLivePtyTerminalHandle(params.livePtyTerminalId)) {
    return 'terminal_native';
  }
  // 3. Bot-folder chat (Bot side chat, OR Bot-folder worker registered in `orca bot chats`) -> native `orca bot chats close`
  if (
    params.isBotFolder &&
    params.sessionId &&
    params.botName &&
    (!params.isDispatchedWorker || params.inBotChats)
  ) {
    return 'bot_chat_native';
  }
  // 4. Git-worktree / non-Bot standalone Chat tab (NEVER call `orca bot chats open/close`!)
  if (!params.isBotFolder && params.sessionId && params.inTabBar) {
    if (params.worktreeTabCount === 1 && params.worktreePtyCount === 0) {
      return 'worktree_chat_gui';
    }
    return 'manual_only';
  }
  if (params.isBotFolder && params.sessionId && params.botName) {
    return 'bot_chat_native';
  }
  return 'manual_only';
}

export const ORCA_CALLER_IDENTITY_ENV_KEYS: readonly string[] = [
  'ORCA_TERMINAL_HANDLE',
  'ORCA_SESSION_ID',
  'ORCA_AGENT_SESSION_ID',
  'ORCA_PANE_KEY',
  'ORCA_AGENT_PANE',
  'ORCA_TAB_ID',
  'ORCA_AGENT_LAUNCH_TOKEN',
  'ORCA_AGENT_LAUNCH',
  'ORCA_AGENT_SESSION_SPAWN_TOKEN',
  'ORCA_AGENT_SESSION_TOOL_TOKEN',
  'ORCA_BOT_TOOLS_TOKEN',
  'ORCA_MCP_TOKEN',
  'ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND',
  'ORCA_ORCHESTRATION_COMPATIBILITY_HOST_ID',
  'ORCA_ORCHESTRATION_COMPATIBILITY_HOST_INCARNATION',
  'ORCA_ORCHESTRATION_COMPATIBILITY_ATTACHMENT',
];

const ORCA_CALLER_IDENTITY_ENV_SET = new Set(ORCA_CALLER_IDENTITY_ENV_KEYS.map((k) => k.toUpperCase()));

/**
 * Strip Orca terminal/session caller attestation env vars from child CLI processes
 * so plugin subprocess calls never inherit ambient caller identity bindings.
 */
export function sanitizeOrcaCallerIdentityEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(env)) {
    if (ORCA_CALLER_IDENTITY_ENV_SET.has(key.toUpperCase())) continue;
    clean[key] = val;
  }
  return clean;
}

/**
 * Map structured DB blocker codes (from `inspectSessionStaleCloseBlockers`, aligned with Orca FIT+WIT + profile-state)
 * to precise Chinese explanations — zero regex guessing on Orca's English refusal text.
 */
export function formatStructuredCloseBlockersReason(
  activeBlockers: readonly string[],
  staleTasks?: readonly StaleOrchestrationTask[] | null,
  lang: UiLang = 'zh'
): string {
  const isEn = lang === 'en';
  const labels: string[] = [];
  const pushUnique = (label: string) => {
    if (!labels.includes(label)) labels.push(label);
  };

  for (const raw of activeBlockers) {
    const code = (raw || '').trim();
    if (!code) continue;
    if (code === 'pinned_tab') {
      pushUnique(isEn ? 'tab is pinned (unpin first)' : '标签已固定（Pinned），请先取消固定');
    } else if (code === 'live_turn_open') {
      pushUnique(isEn ? 'an active turn is still running' : '仍有进行中的回复轮次');
    } else if (code === 'open_bot_item') {
      pushUnique(isEn ? 'linked to an open Item' : '关联未完成的待办/Item');
    } else if (code === 'unread_mail') {
      pushUnique(isEn ? 'has unread cross-Bot mail' : '存在未读的跨 Bot 消息');
    } else if (code === 'awaiting_bot_request') {
      pushUnique(isEn ? 'has an awaiting Bot request' : '存在等待答复的跨 Bot 请求');
    } else if (code === 'open_bot_request') {
      pushUnique(isEn ? 'has an open outbound Bot request' : '存在尚未收回的对外 Bot 请求');
    } else if (code === 'active_scheduled_wait') {
      pushUnique(isEn ? 'has an active scheduled wait' : '存在启用中的定时等待任务');
    } else if (code === 'automation_chat') {
      pushUnique(isEn ? 'bound to an enabled Orca automation' : '绑定了启用中的 Orca 自动化任务');
    } else if (code === 'pending_question_thread') {
      pushUnique(isEn ? 'has an unanswered question thread' : '存在待回复的提问线程');
    } else if (code === 'pending_decision_gate') {
      pushUnique(isEn ? 'has a pending Decision Gate' : '存在待决决策门（Decision Gate）');
    } else if (code === 'active_dispatch') {
      pushUnique(isEn ? 'has a running worker dispatch' : '存在运行中的 Worker 调度');
    } else if (code === 'unreleased_worker') {
      pushUnique(isEn ? 'has an unreleased worker terminal' : '存在尚未释放的 Worker 终端');
    } else if (code === 'active_remote_dispatch') {
      pushUnique(isEn ? 'has a running remote worker dispatch' : '存在运行中的远端 Worker 调度');
    } else if (code === 'reserved_remote_placement') {
      pushUnique(isEn ? 'has reserved remote dispatch resources' : '存在远端预留中的调度资源');
    } else if (code === 'open_remote_question') {
      pushUnique(isEn ? 'has an open remote question' : '存在未结束的远端提问');
    } else if (code.startsWith('task_dispatched:')) {
      pushUnique(isEn ? 'has an unsettled dispatched task' : '存在已派发未结束的编排任务');
    } else if (code.startsWith('open_task:')) {
      pushUnique(isEn ? 'has an open orchestration task' : '存在未结束的编排任务');
    }
  }

  if (labels.length > 0) {
    return isEn
      ? `Cannot close chat: ${labels.join('; ')}`
      : `该对话${labels.join('、')}，暂不可关闭`;
  }
  if (Array.isArray(staleTasks) && staleTasks.length > 0) {
    return isEn
      ? `${staleTasks.length} stale stopped-worker task${staleTasks.length === 1 ? '' : 's'} blocking close; cancel inside the chat or click Remove to hide from Bot Deck`
      : `该对话存在 ${staleTasks.length} 条已停 Worker 残留任务阻断关闭；可在对话内让 Bot 取消，或点击「删除」直接移出任务台`;
  }
  return isEn ? 'Orca protection policy blocked closing this chat' : 'Orca 保护策略阻止关闭该对话';
}

/**
 * Pure display-only fallback translation for UI/identity/policy refusal strings returned by
 * Orca's `bots.chats.close` (which returns `{ status: "refused", reason: string }` without a
 * structured error code) ONLY AFTER structured DB inspection reports zero blockers and zero
 * stale tasks. NEVER used for flow control, retries, remediation, or state classification.
 */
export function translateBotChatCloseReason(reason: string | null | undefined, lang: UiLang = 'zh'): string {
  const isEn = lang === 'en';
  const r = (reason || '').trim();
  if (!r) return isEn ? 'Orca protection policy blocked closing this chat' : 'Orca 保护策略阻止关闭该对话';
  if (/home chat/i.test(r)) {
    return isEn ? 'This is a Bot Home Chat and cannot be closed' : '这是 Bot 主入口（Home Chat），不可关闭';
  }
  if (/asking from/i.test(r)) {
    return isEn ? 'Cannot close while initiating a request from this chat' : '当前正从该对话发起请求，不可关闭';
  }
  if (/looking at|someone is viewing|currently viewing/i.test(r)) {
    return isEn
      ? 'This tab is currently active; switch to another tab first'
      : '当前正停留在该对话标签中，请先切到其他标签再关闭';
  }
  if (/slack|linear|github|another app|external/i.test(r)) {
    return isEn ? 'This chat is bound to an external integration and cannot be closed' : '该对话绑定了外部应用会话，不可关闭';
  }
  if (/group/i.test(r)) {
    return isEn ? 'Group chats cannot be closed here' : '群聊会话不可通过此处关闭';
  }
  if (/teammate/i.test(r)) {
    return isEn ? 'Another member’s chat cannot be closed' : '其他成员的会话不可关闭';
  }
  if (/has no chat|not found/i.test(r)) {
    return isEn
      ? 'Chat not found in this Bot’s list (may be archived or in a standalone workspace)'
      : '该对话不属于该 Bot 的聊天列表（可能已归档或属于独立工作区）';
  }
  if (/work to continue after a restart/i.test(r)) {
    return isEn ? 'This chat has pending work to resume after restart' : '该对话含重启待续任务，暂不可关闭';
  }
  if (/changed while it was being closed|cannot tell yet|could not close/i.test(r)) {
    return isEn ? 'Chat state changed while closing; please retry' : '对话状态正在变化，请稍后重试关闭';
  }
  return isEn
    ? 'Orca protection policy blocked closing this chat (check chat state or close manually)'
    : 'Orca 保护策略阻止关闭该对话（请检查会话状态或进入标签手动关闭）';
}

/**
 * Native Bot Chat Closer (Orca 1.4+):
 * Uses official `orca bot chats close <chat-id>... --bot <botName> --json` (up to 100 IDs per call).
 * 100% structured DB fact-driven refusal diagnosis — ZERO regex matching on Orca's English refusal text for flow control:
 * 1. On ANY refusal, runs read-only `inspectSessionStaleCloseBlockers` (covering `profile-state.db`,
 *    `agent-session-domain.db`, `bot-items.sqlite`, and all `orchestration.db` FIT+WIT tables).
 * 2. If `profile-state.db` proves the session is currently the active tab AND has zero DB blockers / zero stale tasks,
 *    shifts focus to the Bot's Home Chat and retries `orca bot chats close` once natively.
 * 3. Otherwise maps exact Chinese explanation from structured `activeBlockers` or `staleTasks` (Plan A recovery hint),
 *    falling back to pure display-only `translateBotChatCloseReason` only when DB reports zero blockers.
 */
export async function closeBotChatsNative(
  bin: string,
  botName: string,
  sessionIds: string[],
  homeChatId?: string | null,
  options?: {
    dbDir?: string;
    env?: NodeJS.ProcessEnv;
    lang?: UiLang;
    automationsBySid?: ReadonlyMap<string, SessionAutomationBinding> | null;
    runCli?: (args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv) => Promise<{ stdout: string }>;
    sleepMs?: (ms: number) => Promise<void>;
  }
): Promise<{
  closedIds: Set<string>;
  refused: Map<string, string>;
  unsupportedCommand: boolean;
  focusShifted: boolean;
  initialRefusals: Map<string, string>;
  staleBlockedTasksBySid: Map<string, StaleOrchestrationTask[]>;
  error?: string;
}> {
  const lang: UiLang = options?.lang === 'en' ? 'en' : 'zh';
  const isEn = lang === 'en';
  const cleanSids = Array.from(
    new Set(sessionIds.map((s) => normalizeSessionUuid(s)).filter((s): s is string => Boolean(s)))
  );
  const closedIds = new Set<string>();
  const refused = new Map<string, string>();
  const initialRefusals = new Map<string, string>();
  const staleBlockedTasksBySid = new Map<string, StaleOrchestrationTask[]>();
  if (!bin || !botName || cleanSids.length === 0) {
    return {
      closedIds,
      refused,
      unsupportedCommand: false,
      focusShifted: false,
      initialRefusals,
      staleBlockedTasksBySid,
      error: isEn ? 'Missing Bot name or session ID' : '缺少 Bot 名称或会话 ID',
    };
  }

  const cleanEnv = sanitizeOrcaCallerIdentityEnv(options?.env ?? process.env);
  const execCli =
    options?.runCli ||
    (async (args: string[], timeoutMs = 10000, env = cleanEnv) => {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env,
      });
      return { stdout };
    });
  const wait = options?.sleepMs || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const UNSUPPORTED_CMD_CODES = new Set(['unknown_command', 'command_not_found']);

  const runChunk = async (chunk: string[]): Promise<{
    parsed: ReturnType<typeof parseBotChatsCloseOutput> | null;
    unsupported: boolean;
    rawError?: string;
  }> => {
    const chatArgs = chunk.map((sid) => `chat:${sid}`);
    try {
      const { stdout } = await execCli(
        ['bot', 'chats', 'close', ...chatArgs, '--bot', botName, '--json'],
        10000,
        cleanEnv
      );
      const parsed = parseBotChatsCloseOutput(stdout, chunk, lang);
      const unsupported = !parsed.ok && Boolean(parsed.errorCode && UNSUPPORTED_CMD_CODES.has(parsed.errorCode));
      return { parsed, unsupported, rawError: parsed.errorMessage };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const stdout = (e.stdout || '').trim();
      if (stdout.startsWith('{')) {
        const parsed = parseBotChatsCloseOutput(stdout, chunk, lang);
        const unsupported = !parsed.ok && Boolean(parsed.errorCode && UNSUPPORTED_CMD_CODES.has(parsed.errorCode));
        return { parsed, unsupported, rawError: parsed.errorMessage };
      }
      return { parsed: null, unsupported: false, rawError: e.stderr?.trim() || e.message || String(err) };
    }
  };

  const refusedRawReasons = new Map<string, string>();
  let focusShifted = false;
  for (let i = 0; i < cleanSids.length; i += 100) {
    const chunk = cleanSids.slice(i, i + 100);
    const res = await runChunk(chunk);
    if (res.unsupported) {
      return {
        closedIds,
        refused,
        unsupportedCommand: true,
        focusShifted,
        initialRefusals,
        staleBlockedTasksBySid,
        error: res.rawError,
      };
    }
    if (!res.parsed) {
      for (const sid of chunk) refused.set(sid, res.rawError || (isEn ? 'Failed to run orca bot chats close' : '执行 orca bot chats close 失败'));
      continue;
    }
    if (!res.parsed.ok && res.parsed.closedIds.size === 0 && res.parsed.refused.size === 0) {
      for (const sid of chunk) refused.set(sid, res.parsed.errorMessage || (isEn ? 'Close failed' : '关闭失败'));
      continue;
    }
    for (const id of res.parsed.closedIds) closedIds.add(id);
    for (const [id, reason] of res.parsed.refused.entries()) {
      initialRefusals.set(id, reason);
      refusedRawReasons.set(id, reason);
    }
  }

  // Classify every refusal strictly via structured DB + automations inspection (ZERO regex gating on refusal text)
  const activeTabRetryIds: string[] = [];
  for (const [sid, rawReason] of refusedRawReasons.entries()) {
    if (closedIds.has(sid)) continue;
    const check = await inspectSessionStaleCloseBlockers(sid, options?.dbDir);
    const autoBinding = options?.automationsBySid?.get(sid);
    const mergedBlockers = [...check.activeBlockers];
    if (autoBinding && autoBinding.activeWaits.length > 0 && !mergedBlockers.includes('active_scheduled_wait')) {
      mergedBlockers.push('active_scheduled_wait');
    } else if (autoBinding && autoBinding.enabledAutomations.length > 0 && !mergedBlockers.includes('automation_chat')) {
      mergedBlockers.push('automation_chat');
    }
    if (mergedBlockers.length > 0) {
      refused.set(sid, formatStructuredCloseBlockersReason(mergedBlockers, undefined, lang));
    } else if (check.hasStaleBlockedTasks) {
      staleBlockedTasksBySid.set(sid, check.staleTasks);
      refused.set(sid, formatStructuredCloseBlockersReason([], check.staleTasks, lang));
    } else if (check.isActiveTab) {
      activeTabRetryIds.push(sid);
    } else {
      refused.set(sid, translateBotChatCloseReason(rawReason, lang));
    }
  }

  // If `profile-state.db` proves a refused chat is currently the active tab (and has zero DB blockers / stale tasks),
  // shift focus to the Bot's Home Chat and retry `orca bot chats close` once natively.
  if (activeTabRetryIds.length > 0) {
    const cleanHome = normalizeSessionUuid(homeChatId || null);
    let shifted = false;
    if (cleanHome) {
      try {
        await execCli(
          ['bot', 'chats', 'open', `chat:${cleanHome}`, '--bot', botName, '--focus', '--json'],
          5000,
          cleanEnv
        );
        await wait(180);
        shifted = true;
        focusShifted = true;
      } catch {
        shifted = false;
      }
    }
    if (shifted) {
      const retryRes = await runChunk(activeTabRetryIds);
      if (retryRes.parsed) {
        for (const id of retryRes.parsed.closedIds) {
          closedIds.add(id);
          refused.delete(id);
        }
        for (const [id, reason] of retryRes.parsed.refused.entries()) {
          initialRefusals.set(id, reason);
          const postCheck = await inspectSessionStaleCloseBlockers(id, options?.dbDir);
          if (postCheck.activeBlockers.length > 0) {
            refused.set(id, formatStructuredCloseBlockersReason(postCheck.activeBlockers, undefined, lang));
          } else if (postCheck.hasStaleBlockedTasks) {
            staleBlockedTasksBySid.set(id, postCheck.staleTasks);
            refused.set(id, formatStructuredCloseBlockersReason([], postCheck.staleTasks, lang));
          } else if (postCheck.isActiveTab) {
            refused.set(
              id,
              isEn
                ? 'This tab is currently active; switch to another tab first'
                : '当前正停留在该对话标签中，请先切到其他标签再关闭'
            );
          } else {
            refused.set(id, translateBotChatCloseReason(reason, lang));
          }
        }
      } else {
        for (const id of activeTabRetryIds) {
          refused.set(
            id,
            isEn
              ? 'This tab is currently active; switch away and retry'
              : '当前正停留在该对话标签中，切走后再试'
          );
        }
      }
    } else {
      for (const id of activeTabRetryIds) {
        refused.set(
          id,
          isEn
            ? 'This tab is currently active; switch to another tab first'
            : '当前正停留在该对话标签中，请先切到其他标签再关闭'
        );
      }
    }
  }

  return {
    closedIds,
    refused,
    unsupportedCommand: false,
    focusShifted,
    initialRefusals,
    staleBlockedTasksBySid,
  };
}

export function parseBotChatsCloseOutput(
  stdout: string,
  requestedSids: string[],
  lang: UiLang = 'zh'
): {
  ok: boolean;
  closedIds: Set<string>;
  refused: Map<string, string>;
  errorCode?: string;
  errorMessage?: string;
} {
  const isEn = lang === 'en';
  const closedIds = new Set<string>();
  const refused = new Map<string, string>();
  try {
    const parsed = JSON.parse(stdout) as {
      ok?: boolean;
      result?: {
        chats?: Array<{
          chatId?: string;
          id?: string;
          status?: string;
          reason?: string | null;
        }>;
      };
      error?: { code?: string; message?: string };
    };
    if (!parsed?.ok) {
      return {
        ok: false,
        closedIds,
        refused,
        errorCode: typeof parsed?.error?.code === 'string' ? parsed.error.code.trim().toLowerCase() : undefined,
        errorMessage: parsed?.error?.message || (isEn ? 'orca bot chats close failed' : 'orca bot chats close 返回失败'),
      };
    }
    const rows = Array.isArray(parsed.result?.chats) ? parsed.result.chats : [];
    for (const row of rows) {
      const sid = normalizeSessionUuid(row.chatId || row.id || null);
      if (!sid) continue;
      const st = (row.status || '').trim().toLowerCase();
      if (st === 'closed' || st === 'already_closed' || st === 'already-closed' || st === 'ok') {
        closedIds.add(sid);
      } else {
        const reason = typeof row.reason === 'string' ? row.reason : '';
        refused.set(sid, reason);
      }
    }
    // If Orca returned ok: true with an empty rows array, treat none as closed unless confirmed
    if (rows.length === 0 && requestedSids.length > 0) {
      for (const sid of requestedSids) {
        const norm = normalizeSessionUuid(sid);
        if (norm) refused.set(norm, isEn ? 'Orca did not return close confirmation' : 'Orca 未返回关闭确认');
      }
    }
    return { ok: true, closedIds, refused };
  } catch (err) {
    return {
      ok: false,
      closedIds,
      refused,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export function formatNotificationPayload(
  kind: 'interrupted' | 'needs_you' | 'just_done',
  entry: Pick<RadarEntry, 'name' | 'title' | 'lastMessage' | 'interruptReason'>,
  lang: UiLang = 'zh'
): { title: string; body: string } {
  const isEn = lang === 'en';
  if (kind === 'interrupted') {
    return isEn
      ? {
          title: `⚠️ ${entry.name} interrupted`,
          body: `${entry.interruptReason || 'Model/session error'}: ${entry.lastMessage || entry.title}`,
        }
      : {
          title: `⚠️ ${entry.name} 异常中断`,
          body: `${entry.interruptReason || '模型/会话异常'}：${entry.lastMessage || entry.title}`,
        };
  }
  if (kind === 'needs_you') {
    return isEn
      ? {
          title: `🤖 ${entry.name} needs your attention`,
          body: entry.lastMessage || entry.title || 'Waiting for your confirmation or approval',
        }
      : {
          title: `🤖 ${entry.name} 需要你确认`,
          body: entry.lastMessage || entry.title || '等待你的确认或授权',
        };
  }
  return isEn
    ? {
        title: `✅ ${entry.name} finished a task`,
        body: entry.lastMessage || entry.title || 'Your active task just finished; open to inspect',
      }
    : {
        title: `✅ ${entry.name} 任务刚完成`,
        body: entry.lastMessage || entry.title || '上次进行中的任务已转为完成，点击查看结果',
      };
}

export function formatStatusBarPayload(
  snapshot: Pick<RadarSnapshot, 'counts' | 'entries'>,
  lang: UiLang = 'zh',
  now = Date.now()
): { text: string; tooltip: string } {
  const isEn = lang === 'en';
  const {
    interrupted,
    needsYou,
    working,
    waiting,
    scheduledWait = 0,
    closable,
    justCompleted,
    heavyContext,
    maxContextTokens,
  } = snapshot.counts;
  const freshJustDone = snapshot.entries.filter((e) => {
    if (e.bucket !== 'just_done') return false;
    const doneAt = e.lastTurnCompletedAt || e.justCompletedAt || e.updatedAt || 0;
    return doneAt > 0 && now - doneAt < JUST_DONE_FRESH_MS;
  }).length;

  if (isEn) {
    const doneLabel = freshJustDone > 0 ? 'just done' : 'done';
    let text = 'All Idle';
    if (interrupted > 0) {
      text = justCompleted > 0 ? `${interrupted} alerts · ${justCompleted} ${doneLabel}` : `${interrupted} alert${interrupted === 1 ? '' : 's'}`;
    } else if (needsYou > 0) {
      text = working > 0 ? `${needsYou} review · ${working} working` : `${needsYou} needs you`;
    } else if (justCompleted > 0) {
      text = working > 0 ? `${justCompleted} ${doneLabel} · ${working} working` : `${justCompleted} ${doneLabel}`;
    } else if (working > 0) {
      text = closable > 0 ? `${working} working · ${closable} closable` : `${working} working`;
    } else if (waiting > 0) {
      text = `${waiting} waiting`;
    } else if (scheduledWait > 0) {
      text = `${scheduledWait} scheduled`;
    } else if (closable > 0) {
      text = `${closable} closable`;
    }
    const ctxTip =
      heavyContext > 0
        ? ` | Heavy ctx: ${heavyContext} (max ${formatContextTokensShort(maxContextTokens)})`
        : '';
    const waitTip = waiting > 0 ? ` | Waiting: ${waiting}` : '';
    const schedTip = scheduledWait > 0 ? ` | Scheduled: ${scheduledWait}` : '';
    const tooltip = `Bot Deck — Alerts: ${interrupted} | Needs You: ${needsYou} | Working: ${working}${waitTip}${schedTip} | Unread Done: ${justCompleted} | Closable: ${closable}${ctxTip} (Click to refresh)`;
    return { text, tooltip };
  }

  const doneLabel = freshJustDone > 0 ? '刚完成' : '待看完成';
  let text = '全员空闲';
  if (interrupted > 0) {
    text = justCompleted > 0 ? `${interrupted} 异常 · ${justCompleted} ${doneLabel}` : `${interrupted} 异常中断`;
  } else if (needsYou > 0) {
    text = working > 0 ? `${needsYou} 待确认 · ${working} 工作中` : `${needsYou} 待确认`;
  } else if (justCompleted > 0) {
    text = working > 0 ? `${justCompleted} ${doneLabel} · ${working} 工作中` : `${justCompleted} ${doneLabel}`;
  } else if (working > 0) {
    text = closable > 0 ? `${working} 工作中 · ${closable} 可清理` : `${working} 工作中`;
  } else if (waiting > 0) {
    text = `${waiting} 等待回流`;
  } else if (scheduledWait > 0) {
    text = `${scheduledWait} 定时等待`;
  } else if (closable > 0) {
    text = `${closable} 可清理`;
  }

  const ctxTip =
    heavyContext > 0
      ? ` | 重上下文: ${heavyContext}（最高 ${formatContextTokensShort(maxContextTokens)}）`
      : '';
  const waitTip = waiting > 0 ? ` | 等待回流: ${waiting}` : '';
  const schedTip = scheduledWait > 0 ? ` | 定时等待: ${scheduledWait}` : '';
  const tooltip = `Bot 任务台 — 异常: ${interrupted} | 待确认: ${needsYou} | 工作中: ${working}${waitTip}${schedTip} | 未读完成: ${justCompleted} | 可清理: ${closable}${ctxTip}（点击刷新）`;
  return { text, tooltip };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const i = nextIdx++;
        if (i >= items.length) break;
        results[i] = await fn(items[i]);
      }
    })
  );
  return results;
}

function extractPromptSubject(prompt: string | null | undefined): string {
  if (!prompt) return '';
  const m = prompt.match(/Subject:\s*([^\n─#]{2,64})/i);
  if (m) return cleanSnippet(m[1], 36);
  if (prompt.startsWith('──── From:') || prompt.startsWith('You are working inside Orca') || prompt.startsWith('[Orca:')) return '';
  return cleanSnippet(prompt, 36);
}

export default function activate(orca: OrcaWorkerApi) {
  let disposed = false;
  let initialized = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshInFlight: Promise<RadarSnapshot> | null = null;
  let batchRunning = false;
  let batchCancelRequested = false;

  const liveEvents = new Map<string, LiveEventRecord>();
  const lastKnownBucket = new Map<string, string>();
  const lastNotifyAt = new Map<string, number>();
  const DISMISSED_STORAGE_KEY = 'botRadar.dismissed.v1';
  const IGNORED_ALERTS_STORAGE_KEY = 'botRadar.ignoredAlerts.v1';
  const IGNORED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  const RECENT_CLOSE_GUARD_MS = 8 * 1000;
  let justCompletedMap: Record<string, number> = {};
  const recentClosedAt = new Map<string, number>();
  let ignoredAlertsMap: Record<string, number> = {};
  let hiddenStaleMap: HiddenStaleMap = {};
  const latestBotHomeChatIds = new Map<string, string>();
  const canonicalBotNameByWorkspaceId = new Map<string, string>();
  const originBirthCache = new Map<string, { envelope: SessionBirthEnvelope; fetchedAt: number }>();
  const proseFallbackCache = new Map<string, { fetchedAt: number; text: string }>();
  let botListCache: { fetchedAt: number; byId: Map<string, string>; names: Set<string> } | null = null;
  const BOT_LIST_CACHE_TTL_MS = 30 * 1000;
  let botItemsCache: { fetchedAt: number; byBot: Map<string, BotItemMeta[]> } | null = null;
  let automationsCache: { fetchedAt: number; bySid: Map<string, SessionAutomationBinding> } | null = null;
  let contextMetricsCache: { fetchedAt: number; key: string; bySession: Map<string, SessionContextMetric> } | null = null;
  const transcriptTokenCache = new TranscriptTokenCache(256);
  let lastOpenAgentsMap: Map<string, OpenAgentItem> | null = null;
  let lastWorktreePsItems: PsWorktree[] | null = null;
  const lastBotChatsByBot = new Map<string, BotChatMeta[]>();
  let lastPostedSnapshotSig = '';
  let lastStatusBarKey = '';
  let resolvedPluginKey: string | null = null;
  let keepPanelTimer: ReturnType<typeof setTimeout> | null = null;
  let keepPanelInFlight: Promise<boolean> | null = null;
  let focusInFlightCount = 0;
  let guiCloseInFlightCount = 0;
  let reopenRequestedDuringFocus = false;
  let focusVerifySeq = 0;
  let focusVerifyDone = true;
  let focusVerifyProbeTimer1: ReturnType<typeof setTimeout> | null = null;
  let focusVerifyProbeTimer2: ReturnType<typeof setTimeout> | null = null;
  let focusVerifyProbeTimer3: ReturnType<typeof setTimeout> | null = null;
  let focusVerifyTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let activeFocusVerifyProbe: { seq: number; probe: number } | null = null;
  const PLUGIN_VERSION = '2.18.0';
  let cachedHostLocale = '';

  function getWorkerHostLocale(): string {
    const runtimeLocale = (orca as unknown as { locale?: unknown }).locale;
    if (typeof runtimeLocale === 'string' && runtimeLocale.trim()) {
      return runtimeLocale.trim();
    }
    if (cachedHostLocale) return cachedHostLocale;
    try {
      const intlLoc = Intl.DateTimeFormat().resolvedOptions().locale;
      if (intlLoc) return intlLoc;
    } catch {}
    return process.env.LC_ALL || process.env.LANG || '';
  }

  function resolveWorkerLang(settings?: Pick<RadarSettings, 'language'> | null): UiLang {
    return resolveEffectiveLanguage(settings?.language ?? latestSnapshot.settings.language, getWorkerHostLocale());
  }

  async function loadHostLocale(): Promise<void> {
    try {
      const saved = await orca.storage.get(HOST_LOCALE_STORAGE_KEY);
      if (typeof saved === 'string' && saved.trim()) {
        cachedHostLocale = saved.trim();
      }
    } catch {}
  }

  async function syncHostLocale(locale: unknown): Promise<boolean> {
    const norm = typeof locale === 'string' ? locale.trim() : '';
    if (!norm || norm === cachedHostLocale) return false;
    cachedHostLocale = norm;
    try {
      await orca.storage.set(HOST_LOCALE_STORAGE_KEY, norm);
    } catch {}
    lastStatusBarKey = '';
    lastPostedSnapshotSig = '';
    return true;
  }

  let latestSnapshot: RadarSnapshot = {
    version: PLUGIN_VERSION,
    updatedAt: Date.now(),
    hostLocale: '',
    counts: {
      interrupted: 0,
      needsYou: 0,
      working: 0,
      waiting: 0,
      scheduledWait: 0,
      closable: 0,
      closableDirect: 0,
      closableHomes: 0,
      staleTaskBlocked: 0,
      justCompleted: 0,
      homeIdle: 0,
      totalBots: 0,
      heavyContext: 0,
      maxContextTokens: 0,
    },
    platform: process.platform,
    entries: [],
    settings: {
      language: 'auto',
      notifyOnNeedsYou: false,
      notifyOnDone: false,
      onlyBotsDefault: false,
      pollIntervalSeconds: 8,
      orcaCliPath: '',
      contextWarnTokens: 90_000,
      contextHighTokens: 160_000,
    },
    cliAvailable: true,
  };

  async function readSettings(): Promise<RadarSettings> {
    try {
      const all = await orca.settings.get();
      const rawWarn = Number(all.contextWarnTokens);
      const rawHigh = Number(all.contextHighTokens);
      const warnTokens = Number.isFinite(rawWarn) ? Math.min(500_000, Math.max(20_000, Math.round(rawWarn))) : 90_000;
      const highTokens = Number.isFinite(rawHigh) ? Math.min(800_000, Math.max(warnTokens + 20_000, Math.round(rawHigh))) : Math.max(160_000, warnTokens + 20_000);
      return {
        language: normalizeLanguagePreference(all.language),
        notifyOnNeedsYou: Boolean(all.notifyOnNeedsYou),
        notifyOnDone: Boolean(all.notifyOnDone),
        onlyBotsDefault: Boolean(all.onlyBotsDefault),
        pollIntervalSeconds: Math.min(60, Math.max(2, Number(all.pollIntervalSeconds) || 3)),
        orcaCliPath: typeof all.orcaCliPath === 'string' ? all.orcaCliPath : '',
        contextWarnTokens: warnTokens,
        contextHighTokens: highTokens,
      };
    } catch {
      return latestSnapshot.settings;
    }
  }

  async function fetchSessionsContextMetrics(
    sessionIds: string[],
    force = false,
    dispatchedWorkerSids?: ReadonlySet<string>
  ): Promise<Map<string, SessionContextMetric>> {
    const validIds = Array.from(
      new Set(
        sessionIds
          .map((s) => s.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase())
          .filter((s) => SESSION_UUID_RE.test(s))
      )
    ).sort();
    if (validIds.length === 0) return new Map();

    const workerKey = dispatchedWorkerSids
      ? validIds.filter((id) => dispatchedWorkerSids.has(id)).join(',')
      : '';
    const cacheKey = `${validIds.join(',')}|w:${workerKey}`;
    const now = Date.now();
    if (
      !force &&
      contextMetricsCache &&
      contextMetricsCache.key === cacheKey &&
      now - contextMetricsCache.fetchedAt < CONTEXT_METRICS_CACHE_TTL_MS
    ) {
      return contextMetricsCache.bySession;
    }

    const inList = validIds.map((id) => `'${id}'`).join(',');
    const turnSql = `
      SELECT cs.session_id AS session_id,
             j.ordinal AS ordinal,
             json_extract(j.payload_json, '$.body.contextUsage') AS cu,
             json_extract(j.payload_json, '$.body.state') AS turn_state,
             CAST(json_extract(j.payload_json, '$.body.startedAt') AS INTEGER) AS started_at,
             CAST(json_extract(j.payload_json, '$.body.completedAt') AS INTEGER) AS completed_at
      FROM journal_chat_state cs
      JOIN journal_items j ON j.session_id = cs.session_id AND j.epoch = cs.epoch
      WHERE cs.session_id IN (${inList})
        AND j.hidden = 0
        AND j.kind = 'turn'
      ORDER BY cs.session_id, j.ordinal DESC
    `;
    const createdSql = `
      SELECT session_id,
             CAST(json_extract(record_json, '$.createdAt') AS INTEGER) AS created_at,
             COALESCE(
               json_extract(record_json, '$.providerHandleChain[#-1].handle.nativeId'),
               json_extract(record_json, '$.providerHandleChain[#-1].handle.sessionId'),
               json_extract(record_json, '$.providerHandleChain[#-1].handle.threadId')
             ) AS native_id,
             json_extract(record_json, '$.provider') AS provider
      FROM agent_session_records
      WHERE session_id IN (${inList})
    `;
    const compactSql = `
      SELECT cs.session_id AS session_id,
             MAX(j.ordinal) AS max_ord,
             MAX(CAST(json_extract(j.payload_json, '$.observedAt') AS INTEGER)) AS compacted_at
      FROM journal_chat_state cs
      JOIN journal_items j ON j.session_id = cs.session_id AND j.epoch = cs.epoch
      WHERE cs.session_id IN (${inList})
        AND j.hidden = 0
        AND j.kind = 'status'
        AND json_extract(j.payload_json, '$.body.presentation') = 'compaction'
      GROUP BY cs.session_id
    `;
    const humanPromptSql = `
      SELECT cs.session_id AS session_id,
             j.ordinal AS ordinal,
             j.item_id AS item_id,
             CAST(json_extract(j.payload_json, '$.observedAt') AS INTEGER) AS observed_at,
             COALESCE(
               NULLIF(substr(json_extract(j.payload_json, '$.body.blocks[0].text'), 1, 300), ''),
               substr(json_extract(j.payload_json, '$.body.blocks[1].text'), 1, 300)
             ) AS txt
      FROM journal_chat_state cs
      JOIN journal_items j ON j.session_id = cs.session_id AND j.epoch = cs.epoch
      WHERE cs.session_id IN (${inList})
        AND j.hidden = 0
        AND j.kind = 'message'
        AND j.message_role = 'user'
        AND json_extract(j.payload_json, '$.body.from') IS NULL
      ORDER BY cs.session_id, j.ordinal DESC
    `;

    const [turnRows, createdRows, compactRows, humanPromptRows] = await Promise.all([
      queryOrcaSessionDbRows(turnSql),
      queryOrcaSessionDbRows(createdSql),
      queryOrcaSessionDbRows(compactSql),
      queryOrcaSessionDbRows(humanPromptSql),
    ]);

    if (!turnRows && !createdRows && !compactRows && !humanPromptRows) {
      return contextMetricsCache?.bySession || new Map();
    }

    const lastHumanPromptBySid = new Map<string, string>();
    const lastHumanPromptAtBySid = new Map<string, number>();
    for (const row of humanPromptRows || []) {
      const sid = String(row.session_id || '').toLowerCase();
      if (!sid || lastHumanPromptBySid.has(sid)) continue;
      const cleaned = cleanHumanPrompt(typeof row.txt === 'string' ? row.txt : '', 140, resolveWorkerLang());
      if (cleaned) {
        lastHumanPromptBySid.set(sid, cleaned);
        const tsMs = extractHumanPromptTimestampMs(row.observed_at, row.item_id);
        if (tsMs !== null) lastHumanPromptAtBySid.set(sid, tsMs);
      }
    }

    const sessionCreatedBySid = new Map<string, number>();
    const sessionNativeBySid = new Map<string, string>();
    const sessionProviderBySid = new Map<string, string>();
    for (const row of createdRows || []) {
      const sid = String(row.session_id || '').toLowerCase();
      if (!sid) continue;
      const ts = Number(row.created_at);
      if (Number.isFinite(ts) && ts > 0) {
        sessionCreatedBySid.set(sid, ts);
      }
      if (typeof row.native_id === 'string' && row.native_id.trim()) {
        sessionNativeBySid.set(sid, row.native_id.trim());
      }
      if (typeof row.provider === 'string' && row.provider.trim()) {
        sessionProviderBySid.set(sid, row.provider.trim().toLowerCase());
      }
    }

    const latestTurnBySid = new Map<string, { ordinal: number; tokens: number; windowTokens: number | null }>();
    const dbFallbackStepsBySid = new Map<string, TranscriptTokenStep[]>();
    const timingBySid = new Map<
      string,
      {
        turnCount: number;
        firstTurnStartedAt: number | null;
        lastTurnStartedAt: number | null;
        lastTurnCompletedAt: number | null;
        lastTurnDurationMs: number | null;
        totalActiveDurationMs: number;
      }
    >();

    for (const row of turnRows || []) {
      const sid = String(row.session_id || '').toLowerCase();
      if (!sid) continue;

      const startedRaw = Number(row.started_at);
      const completedRaw = Number(row.completed_at);
      const startedAt = Number.isFinite(startedRaw) && startedRaw > 0 ? startedRaw : null;
      const completedAt = Number.isFinite(completedRaw) && completedRaw > 0 ? completedRaw : null;
      const turnState = typeof row.turn_state === 'string' ? row.turn_state.toLowerCase() : '';

      let tAcc = timingBySid.get(sid);
      if (!tAcc) {
        // First row per session has highest ordinal (latest turn)
        const isRunningTurn = turnState === 'running' || turnState === 'pending';
        const latestCompleted = !isRunningTurn && completedAt ? completedAt : null;
        const latestDuration =
          startedAt && latestCompleted && latestCompleted >= startedAt
            ? latestCompleted - startedAt
            : null;
        tAcc = {
          turnCount: 0,
          firstTurnStartedAt: startedAt,
          lastTurnStartedAt: startedAt,
          lastTurnCompletedAt: latestCompleted,
          lastTurnDurationMs: latestDuration,
          totalActiveDurationMs: 0,
        };
        timingBySid.set(sid, tAcc);
      }

      tAcc.turnCount += 1;
      if (startedAt && (tAcc.firstTurnStartedAt === null || startedAt < tAcc.firstTurnStartedAt)) {
        tAcc.firstTurnStartedAt = startedAt;
      }
      if (startedAt && completedAt && completedAt >= startedAt) {
        tAcc.totalActiveDurationMs += completedAt - startedAt;
      }

      const cuRaw = typeof row.cu === 'string' ? row.cu : null;
      if (!latestTurnBySid.has(sid)) {
        const parsed = parseContextUsageJson(cuRaw);
        if (parsed) {
          latestTurnBySid.set(sid, {
            ordinal: Number(row.ordinal) || 0,
            tokens: parsed.tokens,
            windowTokens: parsed.windowTokens,
          });
        }
      }
      const dbStep = parseDbTurnTokenStep(cuRaw, completedAt || startedAt || 0);
      if (dbStep) {
        let arr = dbFallbackStepsBySid.get(sid);
        if (!arr) {
          arr = [];
          dbFallbackStepsBySid.set(sid, arr);
        }
        arr.push(dbStep);
      }
    }

    const latestCompactBySid = new Map<string, { ordinal: number; compactedAt: number | null }>();
    for (const row of compactRows || []) {
      const sid = String(row.session_id || '').toLowerCase();
      if (!sid) continue;
      const ord = Number(row.max_ord) || 0;
      const ts = Number(row.compacted_at);
      latestCompactBySid.set(sid, {
        ordinal: ord,
        compactedAt: Number.isFinite(ts) && ts > 0 ? ts : null,
      });
    }

    // On-demand AGY transcript.jsonl & non-AGY DB token metrics (bounded in-memory cache; zero full scans)
    const agySessionsDir = join(resolveOrcaDataDir(), 'agy-sessions');
    const tokenMetricsBySid = new Map<string, SessionTokenMetrics>();
    await Promise.all(
      validIds.map(async (sid) => {
        try {
          const m = await transcriptTokenCache.loadForSession(
            {
              sessionId: sid,
              nativeId: sessionNativeBySid.get(sid) ?? null,
              provider: sessionProviderBySid.get(sid) ?? null,
              lastHumanPromptAt: lastHumanPromptAtBySid.get(sid) ?? null,
              isDispatchedWorker: Boolean(dispatchedWorkerSids?.has(sid)),
              dbFallbackSteps: dbFallbackStepsBySid.get(sid),
            },
            agySessionsDir
          );
          tokenMetricsBySid.set(sid, m);
        } catch {
          tokenMetricsBySid.set(sid, { ...EMPTY_SESSION_TOKEN_METRICS });
        }
      })
    );

    const bySession = new Map<string, SessionContextMetric>();
    for (const sid of validIds) {
      const turn = latestTurnBySid.get(sid);
      const cmp = latestCompactBySid.get(sid);
      const timing = timingBySid.get(sid);
      const createdAt = sessionCreatedBySid.get(sid) ?? null;
      const lastHumanPrompt = lastHumanPromptBySid.get(sid) ?? null;
      const lastHumanPromptAt = lastHumanPromptAtBySid.get(sid) ?? null;
      const tok = tokenMetricsBySid.get(sid) ?? EMPTY_SESSION_TOKEN_METRICS;
      const hasTok = tok.turnTotalTokens !== null || tok.sessionTotalTokens !== null;
      if (!turn && !cmp && !timing && createdAt === null && !lastHumanPrompt && !hasTok) continue;

      const baseTiming = {
        sessionCreatedAt: createdAt,
        firstTurnStartedAt: timing?.firstTurnStartedAt ?? null,
        lastTurnStartedAt: timing?.lastTurnStartedAt ?? null,
        lastTurnCompletedAt: timing?.lastTurnCompletedAt ?? null,
        lastTurnDurationMs: timing?.lastTurnDurationMs ?? null,
        totalActiveDurationMs: timing && timing.totalActiveDurationMs > 0 ? timing.totalActiveDurationMs : null,
        turnCount: timing?.turnCount ?? 0,
        lastHumanPrompt,
        lastHumanPromptAt,
        ...tok,
      };

      if (cmp && (!turn || cmp.ordinal > turn.ordinal)) {
        bySession.set(sid, {
          sessionId: sid,
          tokens: null,
          windowTokens: turn?.windowTokens ?? null,
          lastCompactedAt: cmp.compactedAt,
          justCompacted: true,
          ...baseTiming,
        });
      } else if (turn) {
        bySession.set(sid, {
          sessionId: sid,
          tokens: turn.tokens,
          windowTokens: turn.windowTokens,
          lastCompactedAt: cmp?.compactedAt ?? null,
          justCompacted: false,
          ...baseTiming,
        });
      } else {
        bySession.set(sid, {
          sessionId: sid,
          tokens: null,
          windowTokens: null,
          lastCompactedAt: null,
          justCompacted: false,
          ...baseTiming,
        });
      }
    }

    contextMetricsCache = { fetchedAt: Date.now(), key: cacheKey, bySession };
    return bySession;
  }

  // Layer 3 fallback ONLY when orchestration.db is unavailable
  let orchInboxCache: {
    fetchedAt: number;
    pendingParentSids: Set<string>;
    originByChildSid: Map<string, string>;
    pendingChildByParentSid: Map<string, Set<string>>;
  } | null = null;

  async function fetchOrchestrationInboxState(
    cliPath: string,
    openSids: Set<string> | null,
    force = false
  ): Promise<{
    pendingParentSids: Set<string>;
    originByChildSid: Map<string, string>;
    pendingChildByParentSid: Map<string, Set<string>>;
  }> {
    const empty = {
      pendingParentSids: new Set<string>(),
      originByChildSid: new Map<string, string>(),
      pendingChildByParentSid: new Map<string, Set<string>>(),
    };
    const now = Date.now();
    if (!force && orchInboxCache && now - orchInboxCache.fetchedAt < 2500) {
      return {
        pendingParentSids: new Set(orchInboxCache.pendingParentSids),
        originByChildSid: new Map(orchInboxCache.originByChildSid),
        pendingChildByParentSid: new Map(orchInboxCache.pendingChildByParentSid),
      };
    }
    const bin = resolveOrcaCli(cliPath);
    if (!bin) return empty;
    try {
      const { stdout } = await execFileAsync(bin, ['orchestration', 'inbox', '--json'], { timeout: 4000 });
      const parsed = JSON.parse(stdout) as {
        ok?: boolean;
        result?: {
          messages?: {
            id?: string;
            type?: string;
            from?: string;
            to?: string;
            subject?: string;
            handled?: boolean;
            body?: string;
            payload?: { requestId?: string };
          }[];
        };
      };
      const msgs = parsed?.result?.messages || [];
      const repliedIds = new Set<string>();
      const originByChildSid = new Map<string, string>();

      // Inbox returns newest-first; scan oldest-first strictly using structured requestId / handled fields
      const chronological = [...msgs].reverse();
      for (const m of chronological) {
        const reqId = m?.payload?.requestId;
        if (reqId) repliedIds.add(reqId);
        const fromSid = extractSessionUuid(m?.from);
        const toSid = extractSessionUuid(m?.to);
        if (fromSid && toSid && fromSid !== toSid) {
          const typ = (m?.type || '').toLowerCase();
          if ((typ === 'question' || typ === 'handoff') && !originByChildSid.has(toSid)) {
            originByChildSid.set(toSid, fromSid);
          }
        }
      }

      const pendingParentSids = new Set<string>();
      const pendingChildByParentSid = new Map<string, Set<string>>();
      for (const m of msgs) {
        const typ = (m?.type || '').toLowerCase();
        if (typ !== 'question' && typ !== 'handoff') continue;
        const fromSid = extractSessionUuid(m?.from);
        if (!fromSid) continue;
        const toSid = extractSessionUuid(m?.to);
        if (toSid && toSid === fromSid) continue;

        const isUnhandled = m?.handled === false;
        const isUnrepliedQuestion =
          typ === 'question' &&
          Boolean(m?.id) &&
          !repliedIds.has(m.id as string) &&
          (!openSids || !toSid || openSids.has(toSid));

        if (isUnhandled || isUnrepliedQuestion) {
          pendingParentSids.add(fromSid);
          if (toSid) {
            const set = pendingChildByParentSid.get(fromSid) || new Set<string>();
            set.add(toSid);
            pendingChildByParentSid.set(fromSid, set);
          }
        }
      }

      orchInboxCache = { fetchedAt: now, pendingParentSids, originByChildSid, pendingChildByParentSid };
      return {
        pendingParentSids: new Set(pendingParentSids),
        originByChildSid: new Map(originByChildSid),
        pendingChildByParentSid: new Map(pendingChildByParentSid),
      };
    } catch {
      return orchInboxCache
        ? {
            pendingParentSids: new Set(orchInboxCache.pendingParentSids),
            originByChildSid: new Map(orchInboxCache.originByChildSid),
            pendingChildByParentSid: new Map(orchInboxCache.pendingChildByParentSid),
          }
        : empty;
    }
  }

  async function fetchActiveHomeDelegators(sessionIds: string[]): Promise<Map<string, string | null>> {
    const cleanIds = Array.from(
      new Set(
        sessionIds
          .map((s) => s.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase())
          .filter((s) => SESSION_UUID_RE.test(s))
      )
    );
    const out = new Map<string, string | null>();
    if (cleanIds.length === 0) return out;
    const inList = cleanIds.map((id) => `'${id}'`).join(',');
    const sql = `
      SELECT cs.session_id AS session_id,
             j.ordinal AS ordinal,
             substr(json_extract(j.payload_json, '$.body.blocks[0].text'), 1, 320) AS txt
      FROM journal_chat_state cs
      JOIN journal_items j ON j.session_id = cs.session_id AND j.epoch = cs.epoch
      WHERE cs.session_id IN (${inList})
        AND j.hidden = 0
        AND j.kind = 'message'
        AND j.message_role = 'user'
      ORDER BY cs.session_id, j.ordinal DESC
    `;
    const rows = await queryOrcaSessionDbRows(sql);
    if (rows !== null) {
      for (const row of rows) {
        const sid = String(row.session_id || '').toLowerCase();
        if (!sid || out.has(sid)) continue;
        // Only inspect the very latest user message for a Home Chat: if the owner wrote directly, it's NOT delegated
        const txt = typeof row.txt === 'string' ? row.txt : '';
        if (!txt || isReplyOrStatusPrompt(txt)) {
          out.set(sid, null);
          continue;
        }
        const parentUid = extractSessionUuid(txt);
        out.set(sid, parentUid && parentUid !== sid ? parentUid : null);
      }
    }
    return out;
  }

  async function fetchLastMeaningfulProse(sessionIds: string[], force = false): Promise<Map<string, string>> {
    const cleanIds = Array.from(
      new Set(
        sessionIds
          .map((s) => s.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase())
          .filter((s) => SESSION_UUID_RE.test(s))
      )
    );
    const now = Date.now();
    const toQuery = cleanIds.filter((id) => {
      if (force) return true;
      const c = proseFallbackCache.get(id);
      return !c || now - c.fetchedAt >= 10_000;
    });
    if (toQuery.length > 0) {
      const inList = toQuery.map((id) => `'${id}'`).join(',');
      const sql = `
        SELECT cs.session_id AS session_id,
               j.ordinal AS ordinal,
               substr(json_extract(j.payload_json, '$.body.blocks[0].text'), 1, 240) AS txt
        FROM journal_chat_state cs
        JOIN journal_items j ON j.session_id = cs.session_id AND j.epoch = cs.epoch
        WHERE cs.session_id IN (${inList})
          AND j.hidden = 0
          AND j.assistant_prose = 1
        ORDER BY cs.session_id, j.ordinal DESC
      `;
      const rows = await queryOrcaSessionDbRows(sql);
      if (rows !== null) {
        const best = new Map<string, string>();
        for (const row of rows) {
          const sid = String(row.session_id || '').toLowerCase();
          if (!sid || best.has(sid)) continue;
          const txt = typeof row.txt === 'string' ? row.txt : '';
          const cleaned = cleanSnippet(txt);
          if (cleaned) best.set(sid, cleaned);
        }
        for (const id of toQuery) {
          proseFallbackCache.set(id, { fetchedAt: now, text: best.get(id) || '' });
        }
      }
    }
    const out = new Map<string, string>();
    for (const id of cleanIds) {
      const c = proseFallbackCache.get(id);
      if (c && c.text) out.set(id, c.text);
    }
    return out;
  }

  async function fetchOpenAgents(cliPath: string): Promise<Map<string, OpenAgentItem> | null> {
    const bin = resolveOrcaCli(cliPath);
    if (!bin) return null;
    try {
      const { stdout } = await execFileAsync(bin, ['agent', 'list', '--json'], {
        timeout: 4500,
        maxBuffer: 4 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { agents?: OpenAgentItem[] } };
      const agents = parsed?.result?.agents;
      if (!Array.isArray(agents)) return null;
      const map = new Map<string, OpenAgentItem>();
      for (const a of agents) {
        if (a.orcaSessionId) map.set(a.orcaSessionId.toLowerCase(), a);
      }
      lastOpenAgentsMap = map;
      return map;
    } catch {
      return lastOpenAgentsMap;
    }
  }

  async function fetchWorktreePs(cliPath: string): Promise<{ items: PsWorktree[]; ok: boolean }> {
    const bin = resolveOrcaCli(cliPath);
    if (!bin) return { items: lastWorktreePsItems || [], ok: false };
    try {
      const { stdout } = await execFileAsync(bin, ['worktree', 'ps', '--since', '7d', '--limit', '80', '--json'], {
        timeout: 6000,
        maxBuffer: 8 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { worktrees?: PsWorktree[] } };
      const worktrees = parsed?.result?.worktrees;
      const items = Array.isArray(worktrees) ? worktrees : [];
      lastWorktreePsItems = items;
      return { items, ok: true };
    } catch {
      return { items: lastWorktreePsItems || [], ok: false };
    }
  }

  async function fetchCanonicalBotList(
    cliPath: string,
    force = false
  ): Promise<{ byId: Map<string, string>; names: Set<string> }> {
    const now = Date.now();
    if (!force && botListCache && now - botListCache.fetchedAt < BOT_LIST_CACHE_TTL_MS) {
      return { byId: botListCache.byId, names: botListCache.names };
    }
    const bin = resolveOrcaCli(cliPath);
    if (!bin) {
      return botListCache
        ? { byId: botListCache.byId, names: botListCache.names }
        : { byId: new Map(), names: new Set() };
    }
    try {
      const { stdout } = await execFileAsync(bin, ['bot', 'list', '--json'], {
        timeout: 4500,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout) as {
        ok?: boolean;
        result?: { bots?: Array<{ id?: unknown; name?: unknown }> };
      };
      if (parsed?.ok && Array.isArray(parsed.result?.bots)) {
        const byId = new Map<string, string>();
        const names = new Set<string>();
        for (const b of parsed.result.bots) {
          const id = typeof b?.id === 'string' ? b.id.trim() : '';
          const name = typeof b?.name === 'string' ? b.name.trim() : '';
          if (id && name) byId.set(id, name);
          if (name) names.add(name);
        }
        botListCache = { fetchedAt: now, byId, names };
        return { byId, names };
      }
    } catch {
      // Preserve cached canonical Bot list on transient CLI failure
    }
    return botListCache
      ? { byId: botListCache.byId, names: botListCache.names }
      : { byId: new Map(), names: new Set() };
  }

  async function fetchBotChatsMeta(cliPath: string, botNames: string[]): Promise<Map<string, BotChatMeta>> {
    const map = new Map<string, BotChatMeta>();
    const bin = resolveOrcaCli(cliPath);
    if (!bin || botNames.length === 0) {
      for (const chats of lastBotChatsByBot.values()) {
        for (const c of chats) {
          if (c.id) map.set(c.id.toLowerCase(), c);
        }
      }
      return map;
    }

    await Promise.all(
      botNames.map(async (botName) => {
        try {
          const { stdout } = await execFileAsync(bin, ['bot', 'chats', '--bot', botName, '--json'], {
            timeout: 4500,
            maxBuffer: 2 * 1024 * 1024,
          });
          const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { chats?: BotChatMeta[] } };
          if (parsed?.ok && Array.isArray(parsed.result?.chats)) {
            const chats = parsed.result.chats;
            lastBotChatsByBot.set(botName, chats);
            for (const c of chats) {
              if (c.id) {
                map.set(c.id.toLowerCase(), c);
                if (c.home && !c.closed) {
                  latestBotHomeChatIds.set(botName, c.id);
                }
              }
            }
            return;
          }
        } catch {
          // Preserve previous cached chats for this Bot on transient CLI failure
        }
        const cached = lastBotChatsByBot.get(botName);
        if (cached) {
          for (const c of cached) {
            if (c.id) {
              map.set(c.id.toLowerCase(), c);
              if (c.home && !c.closed) {
                latestBotHomeChatIds.set(botName, c.id);
              }
            }
          }
        }
      })
    );
    return map;
  }

  async function fetchBotItems(
    cliPath: string,
    botNames: string[],
    force = false
  ): Promise<Map<string, BotItemMeta[]>> {
    const now = Date.now();
    if (!force && botItemsCache && now - botItemsCache.fetchedAt < BOT_ITEMS_CACHE_TTL_MS) {
      return botItemsCache.byBot;
    }
    const bin = resolveOrcaCli(cliPath);
    if (!bin || botNames.length === 0) return botItemsCache?.byBot || new Map();

    const prevByBot = botItemsCache?.byBot || new Map<string, BotItemMeta[]>();
    const nextByBot = new Map<string, BotItemMeta[]>(prevByBot);

    await Promise.all(
      botNames.map(async (botName) => {
        try {
          const { stdout } = await execFileAsync(bin, ['bot', 'item', 'list', '--bot', botName, '--json'], {
            timeout: 4500,
            maxBuffer: 2 * 1024 * 1024,
          });
          const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { items?: BotItemMeta[] } };
          if (parsed?.ok && Array.isArray(parsed.result?.items)) {
            nextByBot.set(botName, parsed.result.items);
          }
        } catch {
          // Preserve previous cached items on transient CLI error so close guards stay safe
        }
      })
    );

    const isPartialRefresh = prevByBot.size > 0 && botNames.length < prevByBot.size;
    botItemsCache = {
      fetchedAt: isPartialRefresh && botItemsCache ? botItemsCache.fetchedAt : Date.now(),
      byBot: nextByBot,
    };
    return nextByBot;
  }

  async function fetchSessionAutomations(
    cliPath: string,
    force = false,
    lang: UiLang = 'zh'
  ): Promise<Map<string, SessionAutomationBinding>> {
    const now = Date.now();
    if (!force && automationsCache && now - automationsCache.fetchedAt < AUTOMATIONS_CACHE_TTL_MS) {
      return automationsCache.bySid;
    }
    const bin = resolveOrcaCli(cliPath);
    if (!bin) return automationsCache?.bySid || new Map();
    try {
      const { stdout } = await execFileAsync(bin, ['automations', 'list', '--json'], {
        timeout: 4500,
        maxBuffer: 4 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: { automations?: unknown[] } };
      if (parsed?.ok && Array.isArray(parsed.result?.automations)) {
        const bySid = parseSessionAutomationsMap(parsed.result.automations, lang);
        automationsCache = { fetchedAt: Date.now(), bySid };
        return bySid;
      }
    } catch {
      // Preserve previous cached automations on transient CLI error so close guards stay safe
    }
    return automationsCache?.bySid || new Map();
  }

  async function loadJustCompleted(): Promise<void> {
    try {
      const saved = await orca.storage.get(JUST_COMPLETED_STORAGE_KEY);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        justCompletedMap = saved as Record<string, number>;
      }
    } catch {
      justCompletedMap = {};
    }
  }

  async function saveJustCompleted(): Promise<void> {
    const cutoff = Date.now() - JUST_COMPLETED_TTL_MS;
    const pruned: Record<string, number> = {};
    for (const [k, ts] of Object.entries(justCompletedMap)) {
      if (typeof ts === 'number' && ts >= cutoff) pruned[k] = ts;
    }
    justCompletedMap = pruned;
    try {
      await orca.storage.set(JUST_COMPLETED_STORAGE_KEY, pruned);
    } catch {
      // ignore
    }
  }

  async function purgeLegacyDismissed(): Promise<void> {
    try {
      await orca.storage.delete(DISMISSED_STORAGE_KEY);
    } catch {
      try {
        await orca.storage.set(DISMISSED_STORAGE_KEY, {});
      } catch {
        // ignore
      }
    }
  }

  function markRecentlyClosed(key: string | null | undefined, sid?: string | null): void {
    const nowTs = Date.now();
    if (key) recentClosedAt.set(key, nowTs);
    const normSid = normalizeSessionUuid(sid);
    if (normSid) recentClosedAt.set(`sid:${normSid}`, nowTs);
  }

  function isRecentlyClosed(key: string, sid: string | null | undefined, updatedAt: number, nowTs: number): boolean {
    const normSid = normalizeSessionUuid(sid);
    const tsKey = recentClosedAt.get(key) || 0;
    const tsSid = normSid ? (recentClosedAt.get(`sid:${normSid}`) || 0) : 0;
    const closedAt = Math.max(tsKey, tsSid);
    if (!closedAt) return false;
    if (nowTs - closedAt > RECENT_CLOSE_GUARD_MS || updatedAt > closedAt + 1000) {
      if (tsKey) recentClosedAt.delete(key);
      if (normSid && tsSid) recentClosedAt.delete(`sid:${normSid}`);
      return false;
    }
    return true;
  }

  async function loadIgnoredAlerts(): Promise<void> {
    try {
      const saved = await orca.storage.get(IGNORED_ALERTS_STORAGE_KEY);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        ignoredAlertsMap = saved as Record<string, number>;
      }
    } catch {
      ignoredAlertsMap = {};
    }
  }

  async function saveIgnoredAlerts(): Promise<void> {
    const cutoff = Date.now() - IGNORED_TTL_MS;
    const pruned: Record<string, number> = {};
    for (const [k, ts] of Object.entries(ignoredAlertsMap)) {
      if (typeof ts === 'number' && ts >= cutoff) pruned[k] = ts;
    }
    ignoredAlertsMap = pruned;
    try {
      await orca.storage.set(IGNORED_ALERTS_STORAGE_KEY, pruned);
    } catch {
      // ignore
    }
  }

  async function loadHiddenStale(): Promise<void> {
    try {
      const saved = await orca.storage.get(HIDDEN_STALE_STORAGE_KEY);
      hiddenStaleMap = deserializeHiddenStaleMap(saved);
    } catch {
      hiddenStaleMap = {};
    }
  }

  async function saveHiddenStale(): Promise<void> {
    try {
      await orca.storage.set(HIDDEN_STALE_STORAGE_KEY, hiddenStaleMap);
    } catch {
      // ignore
    }
  }

  function isActivelyWorkingEntry(e: RadarEntry): boolean {
    if (e.bucket !== 'working') return false;
    if (e.waitingOnChildren) return false;
    if (e.itemStatus === 'waiting' && !isLiveTurnRawState(e.rawState)) return false;
    return true;
  }

  function isSystemMaintenanceChat(e: RadarEntry): boolean {
    return Boolean(e.isAutomationChat) || e.title === 'Tidy-up';
  }

  async function maybeNotify(entries: RadarEntry[], settings: RadarSettings): Promise<boolean> {
    if (!initialized) {
      for (const e of entries) {
        const trackState = e.bucket === 'working' && !isActivelyWorkingEntry(e) ? 'waiting_parent' : e.bucket;
        lastKnownBucket.set(e.key, trackState);
      }
      initialized = true;
      return false;
    }

    const now = Date.now();
    let changedJustCompleted = false;

    for (const e of entries) {
      const prev = lastKnownBucket.get(e.key);
      const effectiveStateForTrack =
        e.bucket === 'working' && !isActivelyWorkingEntry(e) ? 'waiting_parent' : e.bucket;
      lastKnownBucket.set(e.key, effectiveStateForTrack);

      // If a task is working, scheduled_wait, waiting on children, needs attention, interrupted, or is a delegated/system chat, clear any stale just-completed badge
      if (
        (e.bucket === 'working' ||
          e.bucket === 'scheduled_wait' ||
          e.bucket === 'needs_you' ||
          e.bucket === 'interrupted' ||
          e.waitingOnChildren ||
          Boolean(e.delegatedFrom || e.delegatedFromSessionId) ||
          isSystemMaintenanceChat(e)) &&
        e.key in justCompletedMap
      ) {
        delete justCompletedMap[e.key];
        e.justCompletedAt = null;
        changedJustCompleted = true;
      }

      if (prev === effectiveStateForTrack) continue;

      // Track actively working -> completed ONLY for top-level user Bot conversations (exclude delegated sub-bots, waiting parents, workers & Tidy-up runs)
      const isTopLevelBotChat =
        e.isBot && !e.delegatedFrom && !e.delegatedFromSessionId && !e.waitingOnChildren && !isSystemMaintenanceChat(e);
      if (isTopLevelBotChat && prev === 'working' && (e.bucket === 'closable' || e.bucket === 'home_idle' || e.bucket === 'just_done')) {
        justCompletedMap[e.key] = now;
        e.justCompletedAt = now;
        e.bucket = 'just_done';
        changedJustCompleted = true;
      }

      const lastSent = lastNotifyAt.get(e.key) || 0;
      if (now - lastSent < NOTIFY_COOLDOWN_MS) continue;

      const notifyLang = resolveWorkerLang(settings);
      if (e.bucket === 'interrupted' && settings.notifyOnNeedsYou) {
        lastNotifyAt.set(e.key, now);
        await orca.host.call('notifications.show', formatNotificationPayload('interrupted', e, notifyLang)).catch(() => {});
      } else if (e.bucket === 'needs_you' && settings.notifyOnNeedsYou) {
        lastNotifyAt.set(e.key, now);
        await orca.host.call('notifications.show', formatNotificationPayload('needs_you', e, notifyLang)).catch(() => {});
      } else if (isTopLevelBotChat && prev === 'working' && e.bucket === 'just_done' && settings.notifyOnDone) {
        lastNotifyAt.set(e.key, now);
        await orca.host.call('notifications.show', formatNotificationPayload('just_done', e, notifyLang)).catch(() => {});
      }
    }

    if (changedJustCompleted) {
      await saveJustCompleted();
    }
    return changedJustCompleted;
  }

  async function updateStatusBar(snapshot: RadarSnapshot): Promise<void> {
    const lang = resolveWorkerLang(snapshot.settings);
    const { text, tooltip } = formatStatusBarPayload(snapshot, lang, Date.now());
    const sbKey = `${lang}|${text}|${tooltip}`;
    if (sbKey === lastStatusBarKey) return;
    lastStatusBarKey = sbKey;
    await orca.host.call('statusBar.update', {
      id: 'bot-radar-status',
      icon: 'activity',
      text,
      tone: 'neutral',
      tooltip,
      visible: true,
    }).catch(() => {});
  }

  async function doRefresh(forceItems = false): Promise<RadarSnapshot> {
    const settings = await readSettings();
    const lang = resolveWorkerLang(settings);
    const isEn = lang === 'en';
    const [wsResult, psResult, openAgentsMap, openTabsResult, sessionAutomationsMap, botListMeta] = await Promise.all([
      orca.host.call('workspace.list', { includeStatus: true }).catch(() => ({
        workspaces: [],
        truncated: false,
      })),
      fetchWorktreePs(settings.orcaCliPath),
      fetchOpenAgents(settings.orcaCliPath),
      fetchAuthoritativeOpenTabs(),
      fetchSessionAutomations(settings.orcaCliPath, forceItems, lang),
      fetchCanonicalBotList(settings.orcaCliPath, forceItems),
    ]);

    const psByPath = new Map<string, PsWorktree>();
    const psById = new Map<string, PsWorktree>();
    const sessionToBotName = new Map<string, string>();
    const botNamesSet = new Set<string>();
    const botJsonMetaByPath = new Map<string, BotJsonMeta | null>();
    const getBotJsonMetaCached = (wsPath?: string | null): BotJsonMeta | null => {
      const norm = normalizeFsPath(wsPath);
      if (!norm) return null;
      if (botJsonMetaByPath.has(norm)) return botJsonMetaByPath.get(norm) || null;
      const meta = readBotJsonMeta(wsPath);
      botJsonMetaByPath.set(norm, meta);
      return meta;
    };

    for (const wt of psResult.items) {
      const normWtPath = normalizeFsPath(wt.path);
      if (normWtPath) psByPath.set(normWtPath, wt);
      if (wt.worktreeId) psById.set(wt.worktreeId, wt);
      const isWtBot = looksLikeBotHome(wt.path, wt.repo, wt.botHome);
      const wtCanonicalBot = isWtBot
        ? resolveCanonicalBotName({
            psBot: wt.bot,
            displayName: wt.displayName,
            botJsonMeta: getBotJsonMetaCached(wt.path),
            botListById: botListMeta.byId,
            botListNames: botListMeta.names,
          })
        : null;
      if (wtCanonicalBot) botNamesSet.add(wtCanonicalBot);
      else if (wt.botHome && wt.bot) botNamesSet.add(wt.bot);
      const ownerName = wtCanonicalBot || wt.bot || wt.displayName || '';
      if (ownerName) {
        for (const ag of wt.agents || []) {
          if (ag.orcaSessionId) sessionToBotName.set(ag.orcaSessionId.toLowerCase(), ownerName);
          const u = extractSessionUuid(ag.paneKey);
          if (u) sessionToBotName.set(u, ownerName);
        }
      }
    }

    const wsList = wsResult.workspaces || [];
    const wsById = new Map<string, (typeof wsList)[number]>();
    const wsByPath = new Map<string, (typeof wsList)[number]>();
    const wsByPsWorktreeId = new Map<string, (typeof wsList)[number]>();
    canonicalBotNameByWorkspaceId.clear();
    for (const w of wsList) {
      wsById.set(w.id, w);
      const normWPath = normalizeFsPath(w.path);
      if (normWPath) wsByPath.set(normWPath, w);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      if (ps?.worktreeId) wsByPsWorktreeId.set(ps.worktreeId, w);
      if (looksLikeBotHome(w.path, w.project, ps?.botHome)) {
        const canonicalBot = resolveCanonicalBotName({
          psBot: ps?.bot,
          displayName: ps?.displayName || w.name,
          botJsonMeta: getBotJsonMetaCached(w.path || ps?.path),
          botListById: botListMeta.byId,
          botListNames: botListMeta.names,
        });
        if (canonicalBot) {
          canonicalBotNameByWorkspaceId.set(w.id, canonicalBot);
          botNamesSet.add(canonicalBot);
        } else if (ps?.bot || w.name) {
          botNamesSet.add(ps?.bot || w.name);
        }
      }
    }

    // Fetch exact Bot chat metadata & open Bot Items in parallel
    const botNamesArr = Array.from(botNamesSet);
    const openSidsSet =
      openAgentsMap || openTabsResult.dbAvailable
        ? new Set<string>([
            ...(openAgentsMap ? openAgentsMap.keys() : []),
            ...openTabsResult.tabsBySid.keys(),
            ...openTabsResult.liveBgBySid.keys(),
          ])
        : null;
    const [chatMetaMap, botItemsByBot] = await Promise.all([
      fetchBotChatsMeta(settings.orcaCliPath, botNamesArr),
      fetchBotItems(settings.orcaCliPath, botNamesArr, forceItems),
    ]);

    const activeWorkspaces = wsList.filter((w) => {
      const normWPath = normalizeFsPath(w.path);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      const isBot = looksLikeBotHome(w.path, w.project, ps?.botHome);
      const st = w.status?.state;
      const normWId = normalizeWorkspaceIdKey(w.id);
      const normPsId = normalizeWorkspaceIdKey(ps?.worktreeId);
      const hasOpenTab =
        (normWId && (openTabsResult.tabCountByWorkspace.get(normWId) || 0) > 0) ||
        (normPsId && (openTabsResult.tabCountByWorkspace.get(normPsId) || 0) > 0);
      return (
        isBot ||
        hasOpenTab ||
        Boolean(ps?.agents?.length) ||
        Boolean(w.status?.terminalCount && w.status.terminalCount > 0) ||
        st === 'working' ||
        st === 'permission' ||
        st === 'done' ||
        st === 'active' ||
        w.status?.unread
      );
    });

    const agentsByWorkspace = new Map<
      string,
      {
        terminalId: string | null;
        title: string | null;
        agent: string | null;
        state: 'working' | 'blocked' | 'waiting' | 'done';
        stateStartedAt: number;
        sessionId?: string | null;
        task?: { title: string } | null;
      }[]
    >();

    // Query ALL active workspaces with bounded concurrency (zero arbitrary 25-workspace truncation)
    await mapWithConcurrency(activeWorkspaces, 8, async (w) => {
      try {
        const res = await orca.host.call('agents.list', { workspaceId: w.id });
        if (res?.agents?.length) agentsByWorkspace.set(w.id, res.agents);
      } catch {
        // ignore
      }
    });

    const entries: RadarEntry[] = [];
    const globalSeenSessions = new Set<string>();
    const rawHostTerminalByKey = new Map<string, string>();
    const fallbackParentBySid = new Map<string, string>();
    const ptyCountByWorkspace = new Map<string, number>();
    const botFolderWorkspaceIds = new Set<string>();
    const now = Date.now();

    for (const w of wsList) {
      const normWPath = normalizeFsPath(w.path);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      const wPath = normWPath || normalizeFsPath(ps?.path);
      const isBot = looksLikeBotHome(w.path, w.project, ps?.botHome);
      if (isBot) botFolderWorkspaceIds.add(w.id);
      const canonicalBot = isBot ? (canonicalBotNameByWorkspaceId.get(w.id) || null) : null;
      const displayName = isBot
        ? (canonicalBot || ps?.bot || ps?.displayName || w.name || 'Bot')
        : (w.name || w.branch || ps?.displayName || (isEn ? 'Workspace' : '工作区'));
      const botName = isBot ? (canonicalBot || displayName) : (ps?.bot || null);
      const projectName = w.project || ps?.repo || (isBot ? 'Bots' : (isEn ? 'Workspace' : '工作区'));

      const hostAgents = agentsByWorkspace.get(w.id) || [];
      const livePtyCount = hostAgents.filter((ag) => isLivePtyTerminalHandle(ag.terminalId)).length;
      ptyCountByWorkspace.set(w.id, livePtyCount);
      const psAgents = ps?.agents || [];
      const wsLiveEvents = Array.from(liveEvents.values()).filter(
        (ev) => ev.workspaceListId === w.id || ev.workspaceId === w.id
      );
      const normWId = normalizeWorkspaceIdKey(w.id);
      const normPsId = normalizeWorkspaceIdKey(ps?.worktreeId);
      const wsMatchesTabRec = (rec: AuthoritativeOpenTabRecord): boolean => {
        if (!rec.workspaceId) return false;
        return rec.workspaceId === normWId || (Boolean(normPsId) && rec.workspaceId === normPsId);
      };

      const seenSessions = new Set<string>();
      const seenKeys = new Set<string>();
      const seenTerminals = new Set<string>();

      for (const pa of psAgents) {
        const sid = pa.orcaSessionId ? pa.orcaSessionId.toLowerCase() : null;
        if (sid && (seenSessions.has(sid) || globalSeenSessions.has(sid))) continue;

        const chatMeta = sid ? chatMetaMap.get(sid) : undefined;
        const tabRec = sid ? (openTabsResult.tabsBySid.get(sid) || openTabsResult.liveBgBySid.get(sid)) : undefined;
        const isLiveInTabDb = Boolean(tabRec && wsMatchesTabRec(tabRec));
        // Never hide a genuinely open tab due to stale cached `chatMeta.closed`
        if (chatMeta?.closed && !isLiveInTabDb) continue;
        if (sid && openAgentsMap && !openAgentsMap.has(sid) && !isLiveInTabDb) continue;

        // Strict sessionId match when sid is known (never hijack a sibling/child terminal by shared taskTitle!)
        const matchHost = hostAgents.find((ag) =>
          sid
            ? Boolean(ag.sessionId && ag.sessionId.toLowerCase() === sid)
            : Boolean(pa.taskTitle && ag.task?.title === pa.taskTitle)
        );
        const matchEv = wsLiveEvents.find((ev) =>
          sid
            ? Boolean(ev.sessionId && ev.sessionId.toLowerCase() === sid)
            : Boolean(pa.paneKey && ev.paneKey === pa.paneKey)
        );

        const key = `${w.id}::${sid || pa.paneKey || 'ps'}`;
        if (seenKeys.has(key)) continue;
        if (sid) {
          seenSessions.add(sid);
          globalSeenSessions.add(sid);
        }
        seenKeys.add(key);

        const openAg = sid ? openAgentsMap?.get(sid) : undefined;
        const tabState = tabRec?.lastTurnState === 'open' ? 'working' : 'done';
        const psState = (openAg?.state || pa.state || tabState || 'done').toLowerCase();
        // Use strictly per-session timestamps to prevent one active chat from polluting sibling chats' updatedAt
        const sessionUpdated = Math.max(
          openAg?.updatedAt || 0,
          pa.updatedAt || 0,
          pa.lastActivityAt || 0,
          chatMeta?.lastActivityAt || 0,
          tabRec?.lastTurnAt || 0,
          tabRec?.updatedAt || 0
        );
        const psUpdated = sessionUpdated || ps?.lastActivityAt || w.status?.lastActivityAt || 0;
        // Trust live `orca agent list` state as ground truth; only let a brand-new push event (<2.5s) override it
        let rawState = psState;
        const freshEv = matchEv && (now - matchEv.receivedAt) < 2500 ? matchEv : null;
        const useFreshEv = Boolean(freshEv && (!openAg || freshEv.receivedAt >= (openAg.updatedAt || 0)));
        if (useFreshEv && freshEv) {
          rawState = freshEv.state;
        } else if (!openAg && matchHost && (matchHost.stateStartedAt || 0) >= psUpdated) {
          rawState = matchHost.state;
        }

        // Do not let transient 2.5s push event receivedAt inflate updatedAt (which causes items to jump and snap back)
        const updatedAt = Math.max(psUpdated, matchHost?.stateStartedAt || 0);
        const isHome = Boolean(chatMeta?.home || (isBot && tabRec?.conversationName === 'Home'));
        const fallbackHintUuid = !isHome ? extractDelegatorSessionUuid(pa.prompt || tabRec?.lastPrompt, pa.parentPaneKey) : null;
        if (sid && fallbackHintUuid && fallbackHintUuid !== sid && !fallbackParentBySid.has(sid)) {
          fallbackParentBySid.set(sid, fallbackHintUuid);
        }
        const delegationLabel = extractPromptSubject(pa.prompt || tabRec?.lastPrompt);

        const openTitle = openAg?.title && openAg.title !== displayName ? openAg.title : '';
        const tabTitle = tabRec?.conversationName && tabRec.conversationName !== 'Home' ? tabRec.conversationName : '';
        const rawTitle =
          (chatMeta?.title && chatMeta.title !== 'Home' ? chatMeta.title : '') ||
          openTitle ||
          tabTitle ||
          pa.taskTitle ||
          delegationLabel ||
          (isHome ? (isEn ? 'Home Chat' : 'Home 主入口') : displayName);

        const outcome = (useFreshEv ? freshEv?.outcome : null) || pa.mainAgent?.outcome || tabRec?.lastTurnOutcome || null;
        const rawLastMsg = pa.lastAssistantMessage || chatMeta?.lastSaid || tabRec?.lastReply || null;
        const lastMsg = cleanSnippet(rawLastMsg);
        const interruptReason = detectInterruptReason({
          rawState,
          outcome,
          interrupted: Boolean(pa.interrupted),
          lastMessage: lastMsg,
          rawLastMessage: rawLastMsg,
          prompt: pa.prompt || chatMeta?.lastAsked || tabRec?.lastPrompt,
          isHome,
          lang,
        });

        let bucket: BucketKind;
        if (rawState === 'blocked' || rawState === 'waiting' || rawState === 'permission') {
          bucket = 'needs_you';
        } else if (rawState === 'working' || rawState === 'running') {
          bucket = 'working';
        } else if (interruptReason) {
          bucket = 'interrupted';
        } else if (isHome) {
          bucket = 'home_idle';
        } else {
          bucket = 'closable';
        }

        const rawHostTerm = matchHost?.terminalId || matchEv?.terminalId || null;
        if (rawHostTerm && isLivePtyTerminalHandle(rawHostTerm)) {
          rawHostTerminalByKey.set(key, rawHostTerm);
          seenTerminals.add(rawHostTerm);
        }
        // Bot chats always focus via exact `orca bot chats open chat:<sid> --bot <name> --focus`; dispatched workers are resolved in the authoritative lineage pass
        const terminalId = isBot ? null : (rawHostTerm && isLivePtyTerminalHandle(rawHostTerm) ? rawHostTerm : null);
        entries.push({
          key,
          workspaceId: w.id,
          terminalId,
          sessionId: pa.orcaSessionId || matchHost?.sessionId || null,
          name: displayName,
          botName,
          project: projectName,
          isBot,
          isBotFolder: isBot,
          isHome,
          inTabBar: Boolean(sid && openTabsResult.tabsBySid.has(sid)),
          canDirectClose: Boolean(!isBot && terminalId),
          agentType: matchHost?.agent || pa.agentType || tabRec?.provider || null,
          title: rawTitle,
          bucket,
          rawState,
          outcome,
          interruptReason,
          justCompletedAt: justCompletedMap[key] || null,
          waitingOnChildren: false,
          toolName: pa.toolName || null,
          lastMessage: lastMsg,
          delegatedFrom: null,
          delegatedFromSessionId: null,
          delegationLabel,
          updatedAt: updatedAt || now,
          stateStartedAt: matchHost?.stateStartedAt || matchEv?.stateStartedAt || updatedAt || now,
        });
      }

      // Catch any still-open sessions from `orca agent list` that weren't in `worktree ps` (e.g. >7d old or other worktrees)
      if (openAgentsMap) {
        for (const [sid, oa] of openAgentsMap.entries()) {
          if (seenSessions.has(sid) || globalSeenSessions.has(sid)) continue;
          const oaPath = extractWorktreePath(oa.worktreeId);
          // Strict workspace matching: NEVER match non-Bot Git worktrees by non-unique branch/display name (e.g. "main")!
          const matchesWorkspace =
            (Boolean(oa.worktreeId) && oa.worktreeId === w.id) ||
            (Boolean(oa.worktreeId) && Boolean(ps?.worktreeId) && oa.worktreeId === ps?.worktreeId) ||
            (Boolean(oaPath) && Boolean(wPath) && oaPath === wPath) ||
            (isBot && !oa.worktreeId && oa.workspace === displayName);
          if (!matchesWorkspace) continue;
          const chatMeta = chatMetaMap.get(sid);
          const tabRec = openTabsResult.tabsBySid.get(sid) || openTabsResult.liveBgBySid.get(sid);
          if (chatMeta?.closed && !tabRec?.inTabBar) continue;

          const key = `${w.id}::${sid}`;
          if (seenKeys.has(key)) continue;
          seenSessions.add(sid);
          globalSeenSessions.add(sid);
          seenKeys.add(key);

          const matchHost = hostAgents.find((ag) => Boolean(ag.sessionId && ag.sessionId.toLowerCase() === sid));
          const matchEv = wsLiveEvents.find((ev) => Boolean(ev.sessionId && ev.sessionId.toLowerCase() === sid));
          const rawHostTerm = matchHost?.terminalId || matchEv?.terminalId || null;
          if (rawHostTerm && isLivePtyTerminalHandle(rawHostTerm)) {
            rawHostTerminalByKey.set(key, rawHostTerm);
            seenTerminals.add(rawHostTerm);
          }
          const terminalId = isBot ? null : (rawHostTerm && isLivePtyTerminalHandle(rawHostTerm) ? rawHostTerm : null);

          const rawState = (oa.state || 'done').toLowerCase();
          const isHome = Boolean(chatMeta?.home || (isBot && tabRec?.conversationName === 'Home'));
          const rawLastMsg = oa.lastAssistantMessage || chatMeta?.lastSaid || tabRec?.lastReply || null;
          const lastMsg = cleanSnippet(rawLastMsg);
          const interruptReason = detectInterruptReason({
            rawState,
            outcome: tabRec?.lastTurnOutcome || null,
            interrupted: false,
            lastMessage: lastMsg,
            rawLastMessage: rawLastMsg,
            prompt: chatMeta?.lastAsked || tabRec?.lastPrompt,
            isHome,
            lang,
          });
          const rawTitle =
            (chatMeta?.title && chatMeta.title !== 'Home' ? chatMeta.title : '') ||
            (oa.title && oa.title !== displayName ? oa.title : '') ||
            (tabRec?.conversationName && tabRec.conversationName !== 'Home' ? tabRec.conversationName : '') ||
            (isHome ? (isEn ? 'Home Chat' : 'Home 主入口') : displayName);
          const fallbackHintUuid = !isHome ? extractDelegatorSessionUuid(chatMeta?.lastAsked || tabRec?.lastPrompt) : null;
          if (fallbackHintUuid && fallbackHintUuid !== sid && !fallbackParentBySid.has(sid)) {
            fallbackParentBySid.set(sid, fallbackHintUuid);
          }

          const bucket: BucketKind =
            rawState === 'blocked' || rawState === 'waiting' || rawState === 'permission'
              ? 'needs_you'
              : rawState === 'working' || rawState === 'running'
                ? 'working'
                : interruptReason
                  ? 'interrupted'
                  : isHome
                    ? 'home_idle'
                    : 'closable';

          entries.push({
            key,
            workspaceId: w.id,
            terminalId,
            sessionId: oa.orcaSessionId || sid,
            name: displayName,
            botName,
            project: projectName,
            isBot,
            isBotFolder: isBot,
            isHome,
            inTabBar: Boolean(openTabsResult.tabsBySid.has(sid)),
            canDirectClose: Boolean(!isBot && terminalId),
            agentType: matchHost?.agent || oa.agent || tabRec?.provider || null,
            title: rawTitle,
            bucket,
            rawState,
            outcome: tabRec?.lastTurnOutcome || null,
            interruptReason,
            justCompletedAt: justCompletedMap[key] || null,
            waitingOnChildren: false,
            toolName: null,
            lastMessage: lastMsg,
            delegatedFrom: null,
            delegatedFromSessionId: null,
            delegationLabel: extractPromptSubject(chatMeta?.lastAsked || tabRec?.lastPrompt),
            updatedAt: oa.updatedAt || chatMeta?.lastActivityAt || tabRec?.lastTurnAt || tabRec?.updatedAt || w.status?.lastActivityAt || 0,
            stateStartedAt: matchHost?.stateStartedAt || matchEv?.stateStartedAt || oa.updatedAt || chatMeta?.lastActivityAt || 0,
          });
        }
      }

      // Authoritative open-tab & live-background reconciliation from agent-session-domain.db:
      // catches sleeping worktree open tabs & live background chats even when `orca agent list` omits them!
      if (openTabsResult.dbAvailable) {
        const candidateRecs = [
          ...openTabsResult.tabsBySid.values(),
          ...openTabsResult.liveBgBySid.values(),
        ];
        for (const rec of candidateRecs) {
          if (!wsMatchesTabRec(rec)) continue;
          const sid = rec.sessionId;
          if (seenSessions.has(sid) || globalSeenSessions.has(sid)) continue;
          const chatMeta = chatMetaMap.get(sid);
          if (chatMeta?.closed && !rec.inTabBar) continue;

          const key = `${w.id}::${sid}`;
          if (seenKeys.has(key)) continue;
          seenSessions.add(sid);
          globalSeenSessions.add(sid);
          seenKeys.add(key);

          const matchHost = hostAgents.find((ag) => Boolean(ag.sessionId && ag.sessionId.toLowerCase() === sid));
          const matchEv = wsLiveEvents.find((ev) => Boolean(ev.sessionId && ev.sessionId.toLowerCase() === sid));
          const rawHostTerm = matchHost?.terminalId || matchEv?.terminalId || null;
          if (rawHostTerm && isLivePtyTerminalHandle(rawHostTerm)) {
            rawHostTerminalByKey.set(key, rawHostTerm);
            seenTerminals.add(rawHostTerm);
          }
          const terminalId = isBot ? null : (rawHostTerm && isLivePtyTerminalHandle(rawHostTerm) ? rawHostTerm : null);

          const isHome = Boolean(chatMeta?.home || (isBot && rec.conversationName === 'Home'));
          const freshEv = matchEv && (now - matchEv.receivedAt) < 2500 ? matchEv : null;
          let rawState = rec.lastTurnState === 'open' ? 'working' : 'done';
          if (freshEv) rawState = freshEv.state;
          else if (matchHost) rawState = matchHost.state;

          const rawLastMsg = chatMeta?.lastSaid || rec.lastReply || null;
          const lastMsg = cleanSnippet(rawLastMsg);
          const outcome = (freshEv ? freshEv.outcome : null) || rec.lastTurnOutcome || null;
          const interruptReason = detectInterruptReason({
            rawState,
            outcome,
            interrupted: false,
            lastMessage: lastMsg,
            rawLastMessage: rawLastMsg,
            prompt: chatMeta?.lastAsked || rec.lastPrompt,
            isHome,
            lang,
          });
          const rawTitle =
            (chatMeta?.title && chatMeta.title !== 'Home' ? chatMeta.title : '') ||
            (rec.conversationName && rec.conversationName !== 'Home' ? rec.conversationName : '') ||
            extractPromptSubject(chatMeta?.lastAsked || rec.lastPrompt) ||
            (isHome ? (isEn ? 'Home Chat' : 'Home 主入口') : displayName);
          const fallbackHintUuid = !isHome ? extractDelegatorSessionUuid(chatMeta?.lastAsked || rec.lastPrompt) : null;
          if (fallbackHintUuid && fallbackHintUuid !== sid && !fallbackParentBySid.has(sid)) {
            fallbackParentBySid.set(sid, fallbackHintUuid);
          }

          const bucket: BucketKind =
            rawState === 'blocked' || rawState === 'waiting' || rawState === 'permission'
              ? 'needs_you'
              : rawState === 'working' || rawState === 'running'
                ? 'working'
                : interruptReason
                  ? 'interrupted'
                  : isHome
                    ? 'home_idle'
                    : 'closable';

          const updatedAt = Math.max(
            chatMeta?.lastActivityAt || 0,
            rec.lastTurnAt || 0,
            rec.updatedAt || 0,
            matchHost?.stateStartedAt || 0,
            w.status?.lastActivityAt || 0
          );

          entries.push({
            key,
            workspaceId: w.id,
            terminalId,
            sessionId: sid,
            name: displayName,
            botName,
            project: projectName,
            isBot,
            isBotFolder: isBot,
            isHome,
            inTabBar: rec.inTabBar,
            canDirectClose: Boolean(!isBot && terminalId),
            agentType: matchHost?.agent || rec.provider || null,
            title: rawTitle,
            bucket,
            rawState,
            outcome,
            interruptReason,
            justCompletedAt: justCompletedMap[key] || null,
            waitingOnChildren: false,
            toolName: null,
            lastMessage: lastMsg,
            delegatedFrom: null,
            delegatedFromSessionId: null,
            delegationLabel: extractPromptSubject(chatMeta?.lastAsked || rec.lastPrompt),
            updatedAt: updatedAt || now,
            stateStartedAt: matchHost?.stateStartedAt || matchEv?.stateStartedAt || updatedAt || now,
          });
        }
      }

      // Always reconcile live PTY terminal agents from `agents.list` (catches reopened sleeping CLI terminals before their next turn),
      // and fall back to all hostAgents when both `orca agent list` and `agent-session-domain.db` are unavailable.
      for (const ag of hostAgents) {
        const sid = ag.sessionId ? ag.sessionId.toLowerCase() : null;
        if (sid && (seenSessions.has(sid) || globalSeenSessions.has(sid))) continue;
        const hasLivePty = isLivePtyTerminalHandle(ag.terminalId);
        if (hasLivePty && ag.terminalId && seenTerminals.has(ag.terminalId)) continue;
        // When openAgentsMap / tab DB are available, only pull in genuine live PTY terminals (never resurrect closed chat tabs!)
        if ((openAgentsMap || openTabsResult.dbAvailable) && !hasLivePty) continue;

        const title = ag.task?.title || (ag.title && ag.title !== displayName ? ag.title : (isEn ? 'Terminal' : '终端会话'));
        const key = `${w.id}::${sid || ag.terminalId || title}`;
        if (seenKeys.has(key)) continue;
        if (sid) {
          seenSessions.add(sid);
          globalSeenSessions.add(sid);
        }
        if (hasLivePty && ag.terminalId) {
          rawHostTerminalByKey.set(key, ag.terminalId);
          seenTerminals.add(ag.terminalId);
        }
        seenKeys.add(key);

        const updatedAt = Math.max(ag.stateStartedAt || 0, w.status?.lastActivityAt || 0);
        const bucket: BucketKind =
          ag.state === 'blocked' || ag.state === 'waiting'
            ? 'needs_you'
            : ag.state === 'working'
              ? 'working'
              : isBot && !hasLivePty
                ? 'home_idle'
                : 'closable';

        entries.push({
          key,
          workspaceId: w.id,
          terminalId: hasLivePty ? (ag.terminalId || null) : null,
          sessionId: ag.sessionId || null,
          name: displayName,
          botName,
          project: projectName,
          isBot: hasLivePty ? false : isBot,
          isBotFolder: isBot,
          isHome: isBot && !hasLivePty,
          inTabBar: hasLivePty,
          canDirectClose: Boolean(hasLivePty),
          agentType: ag.agent || null,
          title,
          bucket,
          rawState: ag.state,
          outcome: null,
          interruptReason: null,
          justCompletedAt: justCompletedMap[key] || null,
          waitingOnChildren: false,
          toolName: null,
          lastMessage: '',
          delegatedFrom: !isBot && botName && botName !== displayName ? botName : null,
          delegatedFromSessionId: null,
          delegationLabel: '',
          updatedAt: updatedAt || now,
          stateStartedAt: ag.stateStartedAt || updatedAt || now,
        });
      }

      // Guarantee every permanent Bot has a home_idle anchor so all Bots stay visible
      if (isBot && !entries.some((e) => e.workspaceId === w.id)) {
        entries.push({
          key: `${w.id}::home`,
          workspaceId: w.id,
          terminalId: null,
          sessionId: latestBotHomeChatIds.get(displayName) || null,
          name: displayName,
          botName,
          project: projectName,
          isBot: true,
          isBotFolder: true,
          isHome: true,
          inTabBar: false,
          canDirectClose: false,
          agentType: null,
          title: isEn ? 'Home Chat' : 'Home 主入口',
          bucket: 'home_idle',
          rawState: 'idle',
          outcome: null,
          interruptReason: null,
          justCompletedAt: justCompletedMap[`${w.id}::home`] || null,
          waitingOnChildren: false,
          toolName: null,
          lastMessage: '',
          delegatedFrom: null,
          delegatedFromSessionId: null,
          delegationLabel: '',
          updatedAt: w.status?.lastActivityAt || 0,
          stateStartedAt: 0,
        });
      }
    }

    // Reconcile against `orca agent list`: ensure ZERO open sessions are missed even if workspace.list truncated them
    if (openAgentsMap) {
      const coveredSids = new Set<string>(globalSeenSessions);
      for (const e of entries) {
        if (e.sessionId) coveredSids.add(e.sessionId.toLowerCase());
      }
      for (const [sid, oa] of openAgentsMap.entries()) {
        if (coveredSids.has(sid)) continue;
        const chatMeta = chatMetaMap.get(sid);
        if (chatMeta?.closed) continue;
        const oaPath = extractWorktreePath(oa.worktreeId);
        const matchedWs =
          (oa.worktreeId ? wsById.get(oa.worktreeId) : undefined) ||
          (oa.worktreeId ? wsByPsWorktreeId.get(oa.worktreeId) : undefined) ||
          (oaPath ? wsByPath.get(oaPath) : undefined);
        const matchedPs =
          (oaPath ? psByPath.get(oaPath) : undefined) ||
          (oa.worktreeId ? psById.get(oa.worktreeId) : undefined);
        const wsId = matchedWs?.id || oa.worktreeId || '';
        const isBot = matchedWs
          ? looksLikeBotHome(matchedWs.path, matchedWs.project, matchedPs?.botHome)
          : Boolean(matchedPs?.botHome || (oa.workspace && botNamesSet.has(oa.workspace)));
        const canonicalBot = isBot && wsId ? (canonicalBotNameByWorkspaceId.get(wsId) || null) : null;
        const name = isBot
          ? (canonicalBot || matchedPs?.bot || matchedPs?.displayName || matchedWs?.name || oa.workspace || 'Bot')
          : (matchedWs?.name || matchedWs?.branch || matchedPs?.displayName || oa.workspace || (isEn ? 'Workspace' : '工作区'));
        const projectName = matchedWs?.project || matchedPs?.repo || oa.repo || (isBot ? 'Bots' : (isEn ? 'Workspace' : '工作区'));
        const matchedHostAgents = matchedWs ? (agentsByWorkspace.get(matchedWs.id) || []) : [];
        const matchHost = matchedHostAgents.find((ag) => Boolean(ag.sessionId && ag.sessionId.toLowerCase() === sid));
        const key = `${wsId || 'open'}::${sid}`;
        const rawHostTerm = matchHost?.terminalId || null;
        const livePtyTerm = rawHostTerm && isLivePtyTerminalHandle(rawHostTerm) ? rawHostTerm : null;
        if (livePtyTerm) rawHostTerminalByKey.set(key, livePtyTerm);
        const terminalId = isBot ? null : livePtyTerm;

        coveredSids.add(sid);
        globalSeenSessions.add(sid);

        const isHome = Boolean(chatMeta?.home);
        const tabRec = openTabsResult.tabsBySid.get(sid) || openTabsResult.liveBgBySid.get(sid);
        const rawState = (oa.state || 'done').toLowerCase();
        const rawLastMsg = oa.lastAssistantMessage || chatMeta?.lastSaid || null;
        const lastMsg = cleanSnippet(rawLastMsg);
        const turnOutcome = chatMeta?.lastTurn?.outcome || tabRec?.lastTurnOutcome || null;
        const interruptReason = detectInterruptReason({
          rawState,
          outcome: turnOutcome,
          interrupted: false,
          lastMessage: lastMsg,
          rawLastMessage: rawLastMsg,
          prompt: chatMeta?.lastAsked,
          isHome,
          lang,
        });
        const bucket: BucketKind =
          rawState === 'blocked' || rawState === 'waiting' || rawState === 'permission'
            ? 'needs_you'
            : rawState === 'working' || rawState === 'running'
              ? 'working'
              : interruptReason
                ? 'interrupted'
                : isHome
                  ? 'home_idle'
                  : 'closable';
        const rawTitle =
          (chatMeta?.title && chatMeta.title !== 'Home' ? chatMeta.title : '') ||
          (oa.title && oa.title !== name ? oa.title : '') ||
          (isHome ? (isEn ? 'Home Chat' : 'Home 主入口') : name);
        const fallbackHintUuid = !isHome ? extractDelegatorSessionUuid(chatMeta?.lastAsked) : null;
        if (fallbackHintUuid && fallbackHintUuid !== sid && !fallbackParentBySid.has(sid)) {
          fallbackParentBySid.set(sid, fallbackHintUuid);
        }
        entries.push({
          key,
          workspaceId: wsId,
          terminalId,
          sessionId: oa.orcaSessionId || sid,
          name,
          botName: isBot ? name : (matchedPs?.bot || null),
          project: projectName,
          isBot,
          isBotFolder: isBot || botFolderWorkspaceIds.has(wsId),
          isHome,
          inTabBar: Boolean(openTabsResult.tabsBySid.has(sid)),
          canDirectClose: Boolean(!isBot && livePtyTerm),
          agentType: matchHost?.agent || oa.agent || null,
          title: rawTitle,
          bucket,
          rawState,
          outcome: turnOutcome,
          interruptReason,
          justCompletedAt: justCompletedMap[key] || null,
          waitingOnChildren: false,
          toolName: null,
          lastMessage: lastMsg,
          delegatedFrom: null,
          delegatedFromSessionId: null,
          delegationLabel: extractPromptSubject(chatMeta?.lastAsked),
          updatedAt: oa.updatedAt || chatMeta?.lastActivityAt || now,
          stateStartedAt: matchHost?.stateStartedAt || oa.updatedAt || now,
        });
      }
    }

    // Merge official Orca Bot Items (`needs_you`, `waiting`, `in_progress`) BEFORE dismissed/waitingOnChildren filtering
    const botWorkspaceInfo = new Map<string, { wsId: string; project: string }>();
    for (const w of wsList) {
      const normWPath = normalizeFsPath(w.path);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      if (looksLikeBotHome(w.path, w.project, ps?.botHome)) {
        const bName = canonicalBotNameByWorkspaceId.get(w.id) || ps?.bot || ps?.displayName || w.name || 'Bot';
        botWorkspaceInfo.set(bName, { wsId: w.id, project: w.project || ps?.repo || 'Bots' });
      }
    }

    const bestItemBySession = new Map<
      string,
      { botName: string; item: BotItemMeta; cls: ReturnType<typeof classifyBotItemForRadar> }
    >();
    const allNeedsYouItems: { botName: string; item: BotItemMeta; cls: ReturnType<typeof classifyBotItemForRadar> }[] = [];

    for (const [bName, items] of botItemsByBot.entries()) {
      for (const item of items) {
        const cls = classifyBotItemForRadar(item);
        if (cls.kind === 'ignore') continue;
        if (cls.kind === 'needs_you') {
          allNeedsYouItems.push({ botName: bName, item, cls });
        }
        const chatId = item.chat?.id ? item.chat.id.toLowerCase() : null;
        if (chatId) {
          const prev = bestItemBySession.get(chatId);
          if (!prev || CLASSIFIED_ITEM_PRIORITY[cls.kind] < CLASSIFIED_ITEM_PRIORITY[prev.cls.kind]) {
            bestItemBySession.set(chatId, { botName: bName, item, cls });
          }
        }
      }
    }

    const matchedNeedsYouItemNumbers = new Set<number>();
    for (const e of entries) {
      const sidLower = e.sessionId ? e.sessionId.toLowerCase() : null;
      const hit = sidLower ? bestItemBySession.get(sidLower) : undefined;
      if (!hit) continue;
      const { item, cls } = hit;
      e.itemNumber = item.number;
      e.itemTitle = cleanSnippet(item.title, 140) || null;
      const itemTs = Math.max(item.updatedAt || 0, item.lastActivityAt || 0);
      if (itemTs > e.updatedAt) e.updatedAt = itemTs;

      if (cls.kind === 'needs_you') {
        matchedNeedsYouItemNumbers.add(item.number);
        e.itemStatus = 'needs_you';
        // If the chat itself is actively working right now (e.g. user replied directly in chat and agent resumed),
        // NEVER overwrite `working` with stale item `needs_you` — keep it in `working`!
        if (e.bucket !== 'working') {
          e.bucket = 'needs_you';
          e.rawState = 'item_needs_you';
          e.interruptReason = null;
          e.waitingOnChildren = false;
          if (cls.summary) e.lastMessage = cls.summary;
        }
      } else if (cls.kind === 'waiting') {
        e.itemStatus = 'waiting';
        if (e.bucket === 'closable' || e.bucket === 'just_done' || e.bucket === 'home_idle') {
          e.bucket = 'working';
          // Keep `waitingOnChildren` strictly for real active child/dispatch waits so
          // a passive waiting Item bound to an active one-shot Wait can promote to `scheduled_wait`.
          if (!e.lastMessage && cls.summary) e.lastMessage = cls.summary;
        }
      } else if (cls.kind === 'in_progress_active') {
        e.itemStatus = 'in_progress';
        if (e.bucket === 'closable' || e.bucket === 'just_done' || e.bucket === 'home_idle') {
          e.bucket = 'working';
          e.waitingOnChildren = true;
        }
      } else if (cls.kind === 'in_progress_passive') {
        e.itemStatus = 'in_progress';
      }
    }

    // Synthesize a needs_you RadarEntry for any open needs_you item whose chat tab is closed or not in `entries`
    for (const { botName: bName, item, cls } of allNeedsYouItems) {
      if (matchedNeedsYouItemNumbers.has(item.number)) continue;
      const wsInfo = botWorkspaceInfo.get(bName);
      const wsId = wsInfo?.wsId || `bot-item:${bName}`;
      const chatId = item.chat?.id || latestBotHomeChatIds.get(bName) || null;
      const itemTs = Math.max(item.updatedAt || 0, item.lastActivityAt || 0) || now;
      entries.push({
        key: `${wsId}::item:${item.number}`,
        workspaceId: wsId,
        terminalId: null,
        sessionId: chatId,
        name: bName,
        botName: bName,
        project: wsInfo?.project || 'Bots',
        isBot: true,
        isHome: false,
        canDirectClose: false,
        agentType: null,
        title: cleanSnippet(item.title, 140) || (isEn ? `Needs You #${item.number}` : `待确认任务 #${item.number}`),
        bucket: 'needs_you',
        rawState: 'item_needs_you',
        outcome: null,
        interruptReason: null,
        justCompletedAt: null,
        waitingOnChildren: false,
        itemNumber: item.number,
        itemStatus: 'needs_you',
        itemTitle: cleanSnippet(item.title, 140) || null,
        toolName: null,
        lastMessage: cls.summary || cleanSnippet(item.title),
        delegatedFrom: null,
        delegatedFromSessionId: null,
        delegationLabel: '',
        updatedAt: itemTs,
        stateStartedAt: itemTs,
      });
    }

    // Clear interrupted state for entries whose current turn's alert was explicitly ignored by the user
    let ignoredChanged = false;
    for (const e of entries) {
      const ignoredAt = ignoredAlertsMap[e.key];
      if (typeof ignoredAt === 'number') {
        if (e.updatedAt > ignoredAt + 1000 || e.bucket === 'working') {
          delete ignoredAlertsMap[e.key];
          ignoredChanged = true;
        } else if (e.bucket === 'interrupted') {
          e.interruptReason = null;
          e.bucket = e.isHome ? 'home_idle' : 'closable';
        }
      }
    }
    if (ignoredChanged) {
      await saveIgnoredAlerts();
    }

    // Short in-memory anti-flicker guard (8s) ONLY right after a verified native/GUI close while Orca flushes SQLite WAL.
    // Never maintain a persistent multi-day blacklist that hides genuinely open Orca tabs!
    const activeEntries: RadarEntry[] = [];
    for (const e of entries) {
      if (
        !e.isHome &&
        e.bucket !== 'working' &&
        e.bucket !== 'needs_you' &&
        isRecentlyClosed(e.key, e.sessionId, e.updatedAt, now)
      ) {
        continue;
      }
      activeEntries.push(e);
    }
    entries.length = 0;
    entries.push(...activeEntries);

    // Single Authoritative Lineage Resolver (Layer 1: orchestration.db + bot-items.sqlite; Layer 2: agent-session-domain.db; Layer 3: CLI fallback)
    const allLineageSids = entries
      .map((e) => e.sessionId)
      .filter((sid): sid is string => Boolean(sid));
    const needProseSids = entries
      .filter((e) => !e.lastMessage && e.sessionId)
      .map((e) => e.sessionId as string);
    const [lineageResult, proseFallbackMap] = await Promise.all([
      resolveAuthoritativeLineage({
        sessionIds: allLineageSids,
        openSids: openSidsSet,
        birthCache: originBirthCache,
      }),
      needProseSids.length > 0 ? fetchLastMeaningfulProse(needProseSids, forceItems) : Promise.resolve(new Map<string, string>()),
    ]);

    // Layer 3 fallback ONLY when orchestration.db does not exist
    const fallbackOrchInbox = !lineageResult.dbAvailable
      ? await fetchOrchestrationInboxState(settings.orcaCliPath, openSidsSet, forceItems)
      : null;

    // Step A: Apply authoritative worker identity BEFORE computing sessionToBotName & parent links
    for (const e of entries) {
      const cleanSid = normalizeSessionUuid(e.sessionId);
      const lin = cleanSid ? lineageResult.bySession.get(cleanSid) : undefined;
      const rawHostTerm = rawHostTerminalByKey.get(e.key) || null;
      const livePtyTerm = rawHostTerm && isLivePtyTerminalHandle(rawHostTerm) ? rawHostTerm : null;
      const isBotFolder = Boolean(e.isBotFolder ?? (e.isBot || botFolderWorkspaceIds.has(e.workspaceId)));
      e.isBotFolder = isBotFolder;
      e.hasPendingDecisionGate = Boolean(lin?.hasPendingDecisionGate);
      e.isAutomationChat = Boolean(lin?.isAutomationChat);
      const staleTasks = lin?.staleStoppedTasks && lin.staleStoppedTasks.length > 0 ? lin.staleStoppedTasks : null;
      e.staleBlockedTasks = staleTasks;
      e.staleTaskRecoveryCommand = staleTasks ? buildStaleTaskRecoveryCommand(staleTasks) : null;
      e.inTabBar = Boolean(cleanSid && openTabsResult.tabsBySid.has(cleanSid)) || Boolean(e.inTabBar);
      if (lin?.originKind === 'dispatched_worker') {
        e.originKind = 'dispatched_worker';
        e.isDispatchedWorker = true;
        e.isBot = false;
        e.isHome = false;
        e.dispatchId = lin.dispatchId || null;
        e.canWorkerRelease = Boolean(lin.canWorkerRelease && lin.dispatchId);
        // Keep `terminalId` for focus (`structworker_...` or `term_...`), while close strategy strictly checks `livePtyTerm` vs `canWorkerRelease`
        e.terminalId = livePtyTerm || lin.dispatchTerminalHandle || null;
        e.canDirectClose = Boolean(livePtyTerm || e.canWorkerRelease);
        if (e.bucket === 'home_idle') e.bucket = 'closable';
      } else {
        e.originKind = lin?.originKind || 'unknown';
        e.isDispatchedWorker = false;
        e.dispatchId = null;
        e.canWorkerRelease = false;
        if (e.isBot) {
          e.terminalId = null;
          e.canDirectClose = false;
        } else {
          e.terminalId = livePtyTerm;
          e.canDirectClose = Boolean(livePtyTerm);
        }
      }
    }

    // Ensure every permanent Bot still has a home_idle anchor even if its only open tab is a Bot-folder dispatched worker
    for (const w of wsList) {
      const normWPath = normalizeFsPath(w.path);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      const isBotWs = looksLikeBotHome(w.path, w.project, ps?.botHome);
      if (isBotWs && !entries.some((e) => e.workspaceId === w.id && e.isBot)) {
        const displayName = canonicalBotNameByWorkspaceId.get(w.id) || ps?.bot || ps?.displayName || w.name || 'Bot';
        entries.push({
          key: `${w.id}::home`,
          workspaceId: w.id,
          terminalId: null,
          sessionId: latestBotHomeChatIds.get(displayName) || null,
          name: displayName,
          botName: displayName,
          project: w.project || ps?.repo || 'Bots',
          isBot: true,
          isDispatchedWorker: false,
          originKind: 'human',
          isHome: true,
          canDirectClose: false,
          agentType: null,
          title: isEn ? 'Home Chat' : 'Home 主入口',
          bucket: 'home_idle',
          rawState: 'idle',
          outcome: null,
          interruptReason: null,
          justCompletedAt: null,
          waitingOnChildren: false,
          toolName: null,
          lastMessage: '',
          delegatedFrom: null,
          delegatedFromSessionId: null,
          delegationLabel: '',
          updatedAt: w.status?.lastActivityAt || 0,
          stateStartedAt: 0,
        });
      }
    }

    // Rebuild sessionToBotName strictly from real Bot sessions (never let a dispatched worker spoof a Bot identity)
    sessionToBotName.clear();
    for (const e of entries) {
      const cleanSid = normalizeSessionUuid(e.sessionId);
      if (cleanSid && e.isBot && !e.isDispatchedWorker && e.name) {
        sessionToBotName.set(cleanSid, e.name);
      }
    }

    // Fallback latest-turn check ONLY for active Home Chats whose Layer 1 activeHomeDelegatorSid is null
    // (covers delivered handoffs already marked read=1 in orchestration.db while Home Chat is still working)
    const needActiveHomeFallbackSids = entries
      .filter((e) => {
        if (!e.isHome) return false;
        if (e.bucket !== 'working' && e.bucket !== 'needs_you' && e.bucket !== 'interrupted') return false;
        const cleanSid = normalizeSessionUuid(e.sessionId);
        if (!cleanSid) return false;
        return !lineageResult.bySession.get(cleanSid)?.activeHomeDelegatorSid;
      })
      .map((e) => e.sessionId as string);
    const activeHomeFallbackMap =
      needActiveHomeFallbackSids.length > 0
        ? await fetchActiveHomeDelegators(needActiveHomeFallbackSids)
        : new Map<string, string | null>();

    // Step B: Apply authoritative parent links, title cleanup & prose fallback
    for (const e of entries) {
      const cleanSid = normalizeSessionUuid(e.sessionId);
      if (!cleanSid) continue;
      const lin = lineageResult.bySession.get(cleanSid);
      const fallbackInboxOrigin = fallbackOrchInbox?.originByChildSid.get(cleanSid) || null;
      const fallbackPromptParent = fallbackParentBySid.get(cleanSid) || null;

      if (!e.isHome) {
        let parentSid: string | null = null;
        if (lin?.originKind === 'dispatched_worker') {
          parentSid = lin.parentSessionId || fallbackPromptParent || null;
        } else if (lin?.originKind === 'bot_mail') {
          parentSid = lin.parentSessionId || null;
        } else if (lin?.originKind === 'human') {
          parentSid = null;
        } else {
          // 'unknown' (unflushed brand-new chat or DB absent): trust Layer 1 mail / Layer 3 fallback
          parentSid = lin?.parentSessionId || fallbackInboxOrigin || fallbackPromptParent || null;
        }
        if (parentSid === cleanSid) parentSid = null;
        e.delegatedFromSessionId = parentSid;

        const parentBot = parentSid ? (sessionToBotName.get(parentSid) || null) : null;
        if (parentBot && parentBot !== e.name) {
          e.delegatedFrom = parentBot;
        } else if (!parentSid && !e.isBot && e.botName && e.botName !== e.name) {
          e.delegatedFrom = e.botName;
        } else {
          e.delegatedFrom = null;
        }

        if (e.delegatedFrom && e.title.startsWith(`${e.delegatedFrom}:`)) {
          e.title = e.title.slice(e.delegatedFrom.length + 1).trim() || e.title;
        } else if (parentSid && !e.delegatedFrom && e.title.startsWith(`${e.name}:`)) {
          e.title = e.title.slice(e.name.length + 1).trim() || e.title;
        }
      } else {
        const isActiveHome = e.bucket === 'working' || e.bucket === 'needs_you' || e.bucket === 'interrupted';
        const homeParent = isActiveHome
          ? (lin?.activeHomeDelegatorSid || activeHomeFallbackMap.get(cleanSid) || null)
          : null;
        const safeHomeParent = homeParent && homeParent !== cleanSid ? homeParent : null;
        e.delegatedFromSessionId = safeHomeParent;
        const parentBot = safeHomeParent ? (sessionToBotName.get(safeHomeParent) || null) : null;
        e.delegatedFrom = parentBot && parentBot !== e.name ? parentBot : null;
      }

      if (!e.lastMessage) {
        const prose = proseFallbackMap.get(cleanSid);
        if (prose) e.lastMessage = prose;
      }
    }

    // Safety protection & unified hierarchy status:
    // Promote any session with active dispatches, pending unanswered orchestration questions/handoffs,
    // OR active children (including multi-hop ancestors) to `等待回流`, so a parent waiting on a sub-bot/worker is NEVER falsely marked `已完成`!
    const seedPendingParents = lineageResult.dbAvailable
      ? lineageResult.pendingParentSids
      : (fallbackOrchInbox?.pendingParentSids || new Set<string>());
    for (let pass = 0; pass < 6; pass++) {
      const activeParentSessionIds = new Set<string>(seedPendingParents);
      for (const e of entries) {
        if ((e.bucket === 'working' || e.bucket === 'needs_you' || e.bucket === 'interrupted') && e.delegatedFromSessionId) {
          activeParentSessionIds.add(e.delegatedFromSessionId.toLowerCase());
        }
      }
      let promoted = false;
      for (const e of entries) {
        if (
          !e.waitingOnChildren &&
          e.sessionId &&
          activeParentSessionIds.has(e.sessionId.toLowerCase()) &&
          (
            e.bucket === 'closable' ||
            e.bucket === 'just_done' ||
            e.bucket === 'home_idle' ||
            (e.bucket === 'working' && e.itemStatus === 'waiting' && !isLiveTurnRawState(e.rawState))
          )
        ) {
          e.bucket = 'working';
          e.waitingOnChildren = true;
          promoted = true;
        }
      }
      if (!promoted) break;
    }

    // Respect `onlyBotsDefault`: hide standalone non-Bot workspaces while keeping Bot-owned workers intact
    if (settings.onlyBotsDefault) {
      const botOnlyEntries = entries.filter(
        (e) => e.isBot || Boolean(e.botName || e.delegatedFrom || e.delegatedFromSessionId)
      );
      entries.length = 0;
      entries.push(...botOnlyEntries);
    }

    // Attach structured `orca automations list --json` bindings (ZEo-aligned):
    // - Active one-shot Wait (`enabled: true && once != null`) -> `scheduled_wait` (distinct from `waitingOnChildren`!)
    // - Recurring enabled chat-bound automation (`enabled: true && once == null`) -> blocks `closable` (`automation_bound`)
    for (const e of entries) {
      const cleanSid = normalizeSessionUuid(e.sessionId);
      const binding = cleanSid ? sessionAutomationsMap.get(cleanSid) : undefined;
      if (binding && binding.enabledAutomations.length > 0) {
        e.hasEnabledAutomation = true;
        e.enabledAutomations = binding.enabledAutomations;
        if (binding.activeWaits.length > 0) {
          e.hasActiveWait = true;
          e.scheduledWaits = binding.activeWaits;
          e.waitUntilAt = binding.nextWaitAt;
          e.waitName = binding.primaryWaitName;
          if (shouldPromoteToScheduledWait(e)) {
            e.bucket = 'scheduled_wait';
            e.justCompletedAt = null;
          }
        } else {
          e.hasActiveWait = false;
          e.scheduledWaits = null;
          e.waitUntilAt = null;
          e.waitName = null;
        }
      } else {
        e.hasEnabledAutomation = false;
        e.hasActiveWait = false;
        e.scheduledWaits = null;
        e.enabledAutomations = null;
        e.waitUntilAt = null;
        e.waitName = null;
      }
    }

    // Ensure delegated sub-bot chats, code workers, waiting parents, scheduled waits, system Tidy-up chats & active/error entries never carry a stale justCompletedAt badge,
    // and any unread just-completed top-level chat stays in `just_done` (NEVER `closable` until marked read!)
    for (const e of entries) {
      if (
        !e.isBot ||
        e.delegatedFrom ||
        e.delegatedFromSessionId ||
        e.waitingOnChildren ||
        e.hasActiveWait ||
        isSystemMaintenanceChat(e) ||
        e.bucket === 'working' ||
        e.bucket === 'scheduled_wait' ||
        e.bucket === 'needs_you' ||
        e.bucket === 'interrupted'
      ) {
        e.justCompletedAt = null;
      } else if (e.justCompletedAt && (e.bucket === 'closable' || e.bucket === 'home_idle')) {
        e.bucket = 'just_done';
      }
    }

    await maybeNotify(entries, settings);

    // Attach live context usage, end-to-end prompt timestamp & token/cache metrics from Orca's local read-only DB + AGY transcripts
    const sessionIdsForContext: string[] = [];
    const dispatchedWorkerSids = new Set<string>();
    for (const e of entries) {
      if (!e.sessionId) continue;
      sessionIdsForContext.push(e.sessionId);
      if (e.isDispatchedWorker) {
        const clean = e.sessionId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase();
        if (clean) dispatchedWorkerSids.add(clean);
      }
    }
    const ctxMetricsMap = await fetchSessionsContextMetrics(sessionIdsForContext, forceItems, dispatchedWorkerSids);

    for (const e of entries) {
      const cleanSid = e.sessionId
        ? e.sessionId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase()
        : '';
      const metric = cleanSid ? ctxMetricsMap.get(cleanSid) : undefined;
      if (metric) {
        e.sessionCreatedAt = metric.sessionCreatedAt;
        e.firstTurnStartedAt = metric.firstTurnStartedAt;
        e.lastTurnStartedAt = metric.lastTurnStartedAt;
        e.lastTurnCompletedAt = metric.lastTurnCompletedAt;
        e.lastTurnDurationMs = metric.lastTurnDurationMs;
        e.totalActiveDurationMs = metric.totalActiveDurationMs;
        e.turnCount = metric.turnCount > 0 ? metric.turnCount : null;
        e.lastHumanPrompt = metric.lastHumanPrompt;
        e.lastHumanPromptAt = metric.lastHumanPromptAt;
        e.turnInputTokens = metric.turnInputTokens;
        e.turnCacheReadTokens = metric.turnCacheReadTokens;
        e.turnOutputTokens = metric.turnOutputTokens;
        e.turnTotalTokens = metric.turnTotalTokens;
        e.turnCacheHitRate = metric.turnCacheHitRate;
        e.turnTokenScope = metric.turnTokenScope;
        e.sessionInputTokens = metric.sessionInputTokens;
        e.sessionCacheReadTokens = metric.sessionCacheReadTokens;
        e.sessionOutputTokens = metric.sessionOutputTokens;
        e.sessionTotalTokens = metric.sessionTotalTokens;
        e.sessionCacheHitRate = metric.sessionCacheHitRate;
        // Anchor non-working sessions' updatedAt to exact DB turn timestamp so sibling activity never shifts them
        if (!isActivelyWorkingEntry(e)) {
          const exactDbTs = metric.lastTurnCompletedAt || metric.lastTurnStartedAt || metric.sessionCreatedAt;
          if (exactDbTs && exactDbTs > 0) {
            e.updatedAt = exactDbTs;
          }
        }
        e.contextTokens = metric.tokens;
        e.contextWindow = metric.windowTokens;
        e.lastCompactedAt = metric.lastCompactedAt;
        e.justCompacted = metric.justCompacted;
        if (metric.justCompacted) {
          e.contextLevel = 'ok';
          e.contextPercent = null;
        } else if (typeof metric.tokens === 'number' && metric.tokens > 0) {
          const cls = classifyContextLevel(
            metric.tokens,
            metric.windowTokens,
            settings.contextWarnTokens,
            settings.contextHighTokens
          );
          e.contextLevel = cls.level;
          e.contextPercent = cls.percent;
        } else {
          e.contextLevel = null;
          e.contextPercent = null;
        }
      } else {
        e.sessionCreatedAt = null;
        e.firstTurnStartedAt = null;
        e.lastTurnStartedAt = null;
        e.lastTurnCompletedAt = null;
        e.lastTurnDurationMs = null;
        e.totalActiveDurationMs = null;
        e.turnCount = null;
        e.lastHumanPrompt = null;
        e.lastHumanPromptAt = null;
        e.turnInputTokens = null;
        e.turnCacheReadTokens = null;
        e.turnOutputTokens = null;
        e.turnTotalTokens = null;
        e.turnCacheHitRate = null;
        e.turnTokenScope = null;
        e.sessionInputTokens = null;
        e.sessionCacheReadTokens = null;
        e.sessionOutputTokens = null;
        e.sessionTotalTokens = null;
        e.sessionCacheHitRate = null;
        e.contextTokens = null;
        e.contextWindow = null;
        e.contextPercent = null;
        e.contextLevel = null;
        e.lastCompactedAt = null;
        e.justCompacted = false;
      }

      // Promote non-empty idle Home Chats into `closable` (`可清空`) so marking a Home Chat read enters the cleanup queue,
      // while 0-turn / 0-token fresh Home Chats stay cleanly in `home_idle` (bottom collapsed drawer).
      if (e.isBot && e.isHome) {
        const hasHomeCtx = Boolean(
          (typeof e.turnCount === 'number' && e.turnCount > 0) ||
          (typeof e.contextTokens === 'number' && e.contextTokens > 0) ||
          (e.lastMessage && e.lastMessage.trim().length > 0)
        );
        e.hasHomeContext = hasHomeCtx;
        if (
          e.bucket === 'home_idle' &&
          hasHomeCtx &&
          !e.waitingOnChildren &&
          e.itemStatus !== 'needs_you' &&
          e.itemStatus !== 'waiting'
        ) {
          e.bucket = 'closable';
        }
      } else {
        e.hasHomeContext = false;
      }

      // Plan A & ZEo alignment:
      // 1. Chats bound to enabled recurring automations (`ZEo`) must never enter `closable`.
      // 2. Chats with orphaned worker-stop `blocked` tasks enter `stale_task_blocked` (`残留任务阻断`).
      if (
        !e.isHome &&
        e.bucket === 'closable' &&
        !e.waitingOnChildren &&
        !e.hasPendingDecisionGate &&
        e.itemStatus !== 'needs_you' &&
        e.itemStatus !== 'waiting'
      ) {
        if (e.hasActiveWait) {
          e.bucket = 'scheduled_wait';
        } else if (e.hasEnabledAutomation) {
          e.bucket = 'automation_bound';
        } else if (Array.isArray(e.staleBlockedTasks) && e.staleBlockedTasks.length > 0) {
          e.bucket = 'stale_task_blocked';
        }
      }

      // Finalize authoritative closeStrategy & worktreeTabCount AFTER all bucket/context/home transitions
      const normWsId = normalizeWorkspaceIdKey(e.workspaceId);
      const psMatch = wsById.get(e.workspaceId) ? psByPath.get(normalizeFsPath(wsById.get(e.workspaceId)?.path)) : undefined;
      const normPsWsId = normalizeWorkspaceIdKey(psMatch?.worktreeId);
      const tabCount = Math.max(
        normWsId ? (openTabsResult.tabCountByWorkspace.get(normWsId) || 0) : 0,
        normPsWsId ? (openTabsResult.tabCountByWorkspace.get(normPsWsId) || 0) : 0
      );
      const ptyCount = ptyCountByWorkspace.get(e.workspaceId) || 0;
      const livePtyTerm = rawHostTerminalByKey.get(e.key) || null;
      const inBotChats = Boolean(cleanSid && chatMetaMap.has(cleanSid));
      const isBotFolder = Boolean(e.isBotFolder ?? (e.isBot || botFolderWorkspaceIds.has(e.workspaceId)));
      e.isBotFolder = isBotFolder;
      e.worktreeTabCount = tabCount;
      const strategy = resolveEntryCloseStrategy({
        isHome: e.isHome,
        hasHomeContext: Boolean(e.hasHomeContext),
        isBotFolder,
        isBot: e.isBot,
        isDispatchedWorker: Boolean(e.isDispatchedWorker),
        bucket: e.bucket,
        rawState: e.rawState,
        waitingOnChildren: e.waitingOnChildren,
        hasPendingDecisionGate: Boolean(e.hasPendingDecisionGate),
        hasActiveWait: Boolean(e.hasActiveWait),
        hasEnabledAutomation: Boolean(e.hasEnabledAutomation),
        waitName: e.waitName || null,
        staleBlockedTasks: e.staleBlockedTasks,
        itemStatus: e.itemStatus,
        sessionId: cleanSid || null,
        botName: e.botName,
        inBotChats,
        dispatchId: e.dispatchId || null,
        canWorkerRelease: Boolean(e.canWorkerRelease),
        livePtyTerminalId: livePtyTerm,
        inTabBar: Boolean(e.inTabBar),
        worktreeTabCount: tabCount,
        worktreePtyCount: ptyCount,
      });
      e.closeStrategy = strategy;
      e.canDirectClose =
        strategy === 'bot_chat_native' ||
        strategy === 'worker_release_native' ||
        strategy === 'terminal_native';
    }

    // Apply persistent hiddenStale filter AFTER `stale_task_blocked` bucket & DB-anchored `updatedAt` are finalized
    const hiddenFilter = applyHiddenStaleFilter(entries, hiddenStaleMap);
    if (hiddenFilter.removedCount > 0) {
      entries.length = 0;
      entries.push(...hiddenFilter.entries);
    }
    if (hiddenFilter.changed) {
      await saveHiddenStale();
    }

    let heavyContextCount = 0;
    let maxContextTokens = 0;
    for (const e of entries) {
      if (e.contextLevel === 'high' || e.contextLevel === 'critical') {
        heavyContextCount++;
      }
      if (!e.justCompacted && typeof e.contextTokens === 'number' && e.contextTokens > maxContextTokens) {
        maxContextTokens = e.contextTokens;
      }
    }

    // Final deterministic sort AFTER DB turn timestamps anchor `updatedAt`
    const entryOrderScore = (e: RadarEntry): number => {
      if (e.bucket === 'interrupted') return 0;
      if (e.bucket === 'needs_you') return 1;
      if (isActivelyWorkingEntry(e)) return 2;
      if (e.bucket === 'working') return 2.5;
      if (e.bucket === 'scheduled_wait') return 2.7;
      if (e.bucket === 'just_done') return 3;
      if (e.bucket === 'stale_task_blocked') return 3.5;
      if (e.bucket === 'automation_bound') return 3.7;
      if (e.bucket === 'closable') return 4;
      return 5;
    };
    const entryOrderAnchor = (e: RadarEntry): number => {
      if (isActivelyWorkingEntry(e)) {
        if (e.lastTurnCompletedAt) {
          return e.stateStartedAt >= e.lastTurnCompletedAt ? e.stateStartedAt : e.updatedAt || 0;
        }
        return e.lastTurnStartedAt || e.stateStartedAt || e.sessionCreatedAt || e.updatedAt || 0;
      }
      return e.lastTurnCompletedAt || e.justCompletedAt || e.lastTurnStartedAt || e.sessionCreatedAt || e.updatedAt || 0;
    };
    entries.sort(
      (a, b) =>
        (entryOrderScore(a) - entryOrderScore(b)) ||
        (entryOrderAnchor(b) - entryOrderAnchor(a)) ||
        a.key.localeCompare(b.key)
    );

    const botWorkspaceIds = new Set(entries.filter((e) => e.isBot).map((e) => e.workspaceId));
    const closableEntries = entries.filter((e) => e.bucket === 'closable');
    const activeWorkingCount = entries.filter(isActivelyWorkingEntry).length;
    const waitingParentCount = entries.filter((e) => e.bucket === 'working' && !isActivelyWorkingEntry(e)).length;
    const scheduledWaitCount = entries.filter((e) => e.bucket === 'scheduled_wait').length;

    const snapshot: RadarSnapshot = {
      version: PLUGIN_VERSION,
      updatedAt: Date.now(),
      hostLocale: getWorkerHostLocale(),
      counts: {
        interrupted: entries.filter((e) => e.bucket === 'interrupted').length,
        needsYou: entries.filter((e) => e.bucket === 'needs_you').length,
        working: activeWorkingCount,
        waiting: waitingParentCount,
        scheduledWait: scheduledWaitCount,
        closable: closableEntries.length,
        closableDirect: closableEntries.filter((e) => e.canDirectClose).length,
        closableHomes: closableEntries.filter((e) => e.isHome).length,
        staleTaskBlocked: entries.filter((e) => e.bucket === 'stale_task_blocked').length,
        justCompleted: entries.filter((e) => e.bucket === 'just_done').length,
        homeIdle: entries.filter((e) => e.bucket === 'home_idle').length,
        totalBots: botWorkspaceIds.size,
        heavyContext: heavyContextCount,
        maxContextTokens,
      },
      platform: process.platform,
      entries,
      settings,
      cliAvailable: psResult.ok,
    };

    latestSnapshot = snapshot;
    // Prune stale liveEvents older than 15s so old push events never linger
    for (const [pk, ev] of liveEvents.entries()) {
      if (now - ev.receivedAt > 15_000) liveEvents.delete(pk);
    }

    await updateStatusBar(snapshot);
    const nextSig = JSON.stringify({
      version: snapshot.version,
      counts: snapshot.counts,
      entries: snapshot.entries,
      settings: snapshot.settings,
      cliAvailable: snapshot.cliAvailable,
    });
    if (nextSig !== lastPostedSnapshotSig) {
      lastPostedSnapshotSig = nextSig;
      orca.panels.post('state', snapshot);
    }
    return snapshot;
  }

  let refreshQueued = false;
  let refreshQueuedForceItems = false;

  function refreshNow(forceItems = false): Promise<RadarSnapshot> {
    if (refreshInFlight) {
      refreshQueued = true;
      if (forceItems) refreshQueuedForceItems = true;
      return refreshInFlight;
    }
    refreshInFlight = doRefresh(forceItems).finally(() => {
      refreshInFlight = null;
      if (refreshQueued && !disposed) {
        const nextForce = refreshQueuedForceItems;
        refreshQueued = false;
        refreshQueuedForceItems = false;
        void refreshNow(nextForce);
      }
    });
    return refreshInFlight;
  }

  function scheduleRefresh(delayMs = 250, forceItems = false): void {
    if (disposed) return;
    if (forceItems) refreshQueuedForceItems = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const nextForce = refreshQueuedForceItems;
      refreshQueuedForceItems = false;
      if (!disposed) void refreshNow(nextForce);
    }, delayMs);
  }

  function clearFocusVerifyTimers(): void {
    if (focusVerifyProbeTimer1) {
      clearTimeout(focusVerifyProbeTimer1);
      focusVerifyProbeTimer1 = null;
    }
    if (focusVerifyProbeTimer2) {
      clearTimeout(focusVerifyProbeTimer2);
      focusVerifyProbeTimer2 = null;
    }
    if (focusVerifyProbeTimer3) {
      clearTimeout(focusVerifyProbeTimer3);
      focusVerifyProbeTimer3 = null;
    }
    if (focusVerifyTimeoutTimer) {
      clearTimeout(focusVerifyTimeoutTimer);
      focusVerifyTimeoutTimer = null;
    }
    activeFocusVerifyProbe = null;
  }

  async function runKeepPanelOpenOnce(): Promise<boolean> {
    if (disposed) return false;
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin) return false;
    if (!resolvedPluginKey) {
      await inspectInstalledSelf(bin);
    }
    const tryOpenKey = async (key: string): Promise<boolean> => {
      try {
        const { stdout } = await execFileAsync(bin, ['plugin', 'open', key, '--panel', 'radar', '--json'], {
          timeout: 3000,
        });
        let ok = true;
        try {
          const parsed = JSON.parse(stdout) as { ok?: boolean };
          if (parsed && parsed.ok === false) ok = false;
        } catch {
          // Non-JSON stdout with exit code 0: treat as ok
        }
        if (ok) {
          resolvedPluginKey = key;
          return true;
        }
      } catch {
        // Try next candidate
      }
      return false;
    };

    const candidates = resolvedPluginKey
      ? [resolvedPluginKey, 'local.bot-radar', 'silaswei-io.bot-radar'].filter((v, i, arr) => arr.indexOf(v) === i)
      : ['local.bot-radar', 'silaswei-io.bot-radar'];
    for (const key of candidates) {
      if (await tryOpenKey(key)) return true;
    }
    // Re-discover installed pluginKey (e.g. git/dev/catalog install on another machine)
    const selfInfo = await inspectInstalledSelf(bin);
    if (selfInfo?.pluginKey && !candidates.includes(selfInfo.pluginKey)) {
      if (await tryOpenKey(selfInfo.pluginKey)) return true;
    }
    return false;
  }

  async function runKeepPanelOpenWithRetry(): Promise<boolean> {
    if (keepPanelInFlight) return await keepPanelInFlight;
    keepPanelInFlight = (async () => {
      try {
        if (await runKeepPanelOpenOnce()) return true;
        if (disposed) return false;
        await sleep(180);
        if (disposed) return false;
        return await runKeepPanelOpenOnce();
      } finally {
        keepPanelInFlight = null;
      }
    })();
    return await keepPanelInFlight;
  }

  async function keepPanelOpen(delayMs = 60): Promise<void> {
    if (disposed) return;
    if (keepPanelTimer) {
      clearTimeout(keepPanelTimer);
      keepPanelTimer = null;
    }
    if (delayMs <= 0) {
      void runKeepPanelOpenWithRetry();
      return;
    }
    keepPanelTimer = setTimeout(() => {
      keepPanelTimer = null;
      if (!disposed) void runKeepPanelOpenWithRetry();
    }, delayMs);
  }

  function schedulePostFocusPanelVerify(callerPanelId?: string | null): void {
    clearFocusVerifyTimers();
    const seq = ++focusVerifySeq;
    focusVerifyDone = false;

    const sendProbe = (probe: number) => {
      if (disposed || focusVerifyDone || seq !== focusVerifySeq) return;
      activeFocusVerifyProbe = { seq, probe };
      try {
        orca.panels.post(
          'pingVisible',
          { seq, probe },
          callerPanelId ? { panel: callerPanelId } : undefined
        );
      } catch {
        focusVerifyDone = true;
        clearFocusVerifyTimers();
        void keepPanelOpen(0);
        return;
      }
      if (focusVerifyTimeoutTimer) clearTimeout(focusVerifyTimeoutTimer);
      focusVerifyTimeoutTimer = setTimeout(() => {
        focusVerifyTimeoutTimer = null;
        if (
          disposed ||
          focusVerifyDone ||
          seq !== focusVerifySeq ||
          !activeFocusVerifyProbe ||
          activeFocusVerifyProbe.seq !== seq ||
          activeFocusVerifyProbe.probe !== probe
        ) {
          return;
        }
        // Panel did not reply in time (likely unmounted or hidden by Orca on workspace/chat switch)
        focusVerifyDone = true;
        clearFocusVerifyTimers();
        void keepPanelOpen(0);
      }, 300);
    };

    focusVerifyProbeTimer1 = setTimeout(() => {
      focusVerifyProbeTimer1 = null;
      sendProbe(1);
    }, 70);

    focusVerifyProbeTimer2 = setTimeout(() => {
      focusVerifyProbeTimer2 = null;
      sendProbe(2);
    }, 360);

    focusVerifyProbeTimer3 = setTimeout(() => {
      focusVerifyProbeTimer3 = null;
      sendProbe(3);
    }, 780);
  }

  async function ensurePanelVisibleAfterAction(
    callerPanelId?: string | null,
    forceReopenFirst = false
  ): Promise<void> {
    if (disposed) return;
    if (forceReopenFirst) {
      await runKeepPanelOpenWithRetry();
      if (disposed) return;
      await sleep(160);
    }
    schedulePostFocusPanelVerify(callerPanelId || null);
  }

  async function focusEntry(
    workspaceId: string,
    terminalId?: string | null,
    sessionId?: string | null,
    botName?: string | null,
    isBot = true,
    restorePanel = false,
    isDispatchedWorker = false,
    meta?: {
      worktreeTabCount?: number;
      targetTitle?: string | null;
      workspaceLabel?: string | null;
    }
  ): Promise<FocusResult> {
    let focused = false;
    let focusedStepKind: FocusStep['kind'] | null = null;
    let lastError = '';
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);

    const tryFocusBotChat = async (targetBot: string, sid: string): Promise<boolean> => {
      if (!bin || !targetBot || !sid) return false;
      try {
        const { stdout } = await execFileAsync(
          bin,
          ['bot', 'chats', 'open', `chat:${sid}`, '--bot', targetBot, '--focus', '--json'],
          { timeout: 5000 }
        );
        const parsed = JSON.parse(stdout) as {
          ok?: boolean;
          result?: { focused?: boolean; sessionId?: string; chatId?: string };
          error?: { message?: string };
        };
        if (parsed?.ok) return true;
        if (parsed?.error?.message) lastError = parsed.error.message;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      return false;
    };

    const tryFocusTerminal = async (termId: string): Promise<boolean> => {
      if (!termId) return false;
      try {
        const res = await orca.host.call('terminal.focus', { terminalId: termId });
        if (res?.focused) return true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (bin) {
        try {
          const { stdout } = await execFileAsync(bin, ['terminal', 'switch', '--terminal', termId, '--json'], { timeout: 4000 });
          let ok = true;
          try {
            const parsed = JSON.parse(stdout) as { ok?: boolean; error?: { message?: string } };
            if (parsed && parsed.ok === false) {
              ok = false;
              if (parsed.error?.message) lastError = parsed.error.message;
            }
          } catch {
            // Non-JSON exit 0
          }
          if (ok) return true;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      return false;
    };

    const rawBot = (botName || '').trim();
    const mappedBot = workspaceId ? (canonicalBotNameByWorkspaceId.get(workspaceId) || '') : '';
    const trimmedBot =
      mappedBot && (!rawBot || (botListCache && botListCache.names.size > 0 && !botListCache.names.has(rawBot)))
        ? mappedBot
        : (rawBot || mappedBot);
    const rawSid = (sessionId || '').trim() || (isBot && !isDispatchedWorker && trimmedBot ? (latestBotHomeChatIds.get(trimmedBot) || '') : '');
    const cleanSid = normalizeSessionUuid(rawSid);
    const plan = resolveFocusPlan({
      workspaceId,
      terminalId,
      sessionId: rawSid,
      botName: trimmedBot,
      isBot,
      isDispatchedWorker,
    });

    for (const step of plan) {
      if (focused) break;
      if (step.kind === 'terminal') {
        focused = await tryFocusTerminal(step.terminalId);
        if (focused) focusedStepKind = 'terminal';
      } else if (step.kind === 'bot_chat') {
        focused = await tryFocusBotChat(step.botName, step.sessionId);
        if (focused) focusedStepKind = 'bot_chat';
      } else if (step.kind === 'workspace') {
        try {
          await orca.host.call('workspace.open', { workspaceId: step.workspaceId });
          focused = true;
          focusedStepKind = 'workspace';
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
        if (!focused && bin && !step.workspaceId.startsWith('folder:')) {
          try {
            const activateSelector =
              step.workspaceId.includes('::') && !step.workspaceId.startsWith('id:') && !step.workspaceId.startsWith('identity:')
                ? `id:${step.workspaceId}`
                : step.workspaceId;
            await execFileAsync(bin, ['worktree', 'activate', '--worktree', activateSelector, '--json'], { timeout: 4500 });
            focused = true;
            focusedStepKind = 'workspace';
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
          }
        }
      }
    }

    if (focused && focusedStepKind) {
      let outcome: FocusResult = { ok: true, focusMode: 'exact' };
      if (focusedStepKind === 'workspace' && cleanSid) {
        const tabState = await inspectSessionTabStateInProfileDb(cleanSid);
        const totalTabs = Math.max(meta?.worktreeTabCount || 0, tabState.groupTabCount || 0);
        outcome = resolveFocusOutcome({
          focusedStepKind,
          hasTargetSessionId: true,
          worktreeTabCount: totalTabs,
          isActiveTab: tabState.isActiveTab,
          targetTitle: meta?.targetTitle ? cleanSnippet(meta.targetTitle, 36) : null,
          workspaceLabel: meta?.workspaceLabel || null,
        });
      }
      if (restorePanel) {
        await keepPanelOpen();
      }
      return outcome;
    }
    const isEn = resolveWorkerLang() === 'en';
    return {
      ok: false,
      error: lastError
        ? (isEn ? `Focus failed: ${cleanSnippet(lastError, 70)}` : `跳转失败：${cleanSnippet(lastError, 70)}`)
        : (isEn ? 'Unable to locate this chat (it may have been closed or expired)' : '无法定位该会话（可能已被关闭或已失效）'),
    };
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function sendCloseTabShortcutToOrca(): Promise<{ ok: boolean; error?: string }> {
    if (process.platform === 'darwin') {
      try {
        await execFileAsync(
          'osascript',
          [
            '-e',
            'tell application "Orca" to activate',
            '-e',
            'delay 0.08',
            '-e',
            'tell application "System Events" to tell process "Orca" to keystroke "w" using command down',
          ],
          { timeout: 4000 }
        );
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (process.platform === 'win32') {
      try {
        const psScript = [
          '$ws = New-Object -ComObject WScript.Shell;',
          '$null = $ws.AppActivate("Orca");',
          'Start-Sleep -Milliseconds 100;',
          '$ws.SendKeys("^w")',
        ].join(' ');
        await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
          timeout: 5000,
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // Linux: try xdotool (X11) then wtype (Wayland)
    try {
      await execFileAsync('xdotool', ['key', '--clearmodifiers', 'ctrl+w'], { timeout: 3500 });
      return { ok: true };
    } catch {
      try {
        await execFileAsync('wtype', ['-M', 'ctrl', 'w', '-m', 'ctrl'], { timeout: 3500 });
        return { ok: true };
      } catch (err) {
        const isEn = resolveWorkerLang() === 'en';
        return {
          ok: false,
          error: isEn
            ? `Auto-close on Linux requires xdotool or wtype (or press Ctrl+W manually): ${err instanceof Error ? err.message : String(err)}`
            : `Linux 自动关闭需安装 xdotool 或 wtype（或手动按 Ctrl+W）: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  async function releasePluginFocusToMainWindow(): Promise<void> {
    // Collapsing the right sidebar briefly guarantees keyboard focus leaves the isolated plugin iframe
    // so Cmd+W reaches Orca's active chat tab reliably instead of being swallowed by the plugin webview.
    try {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' });
      await sleep(120);
    } catch {
      // ignore if unavailable
    }
  }

  async function closeBotChatsNativeForWorker(
    bin: string,
    botName: string,
    sessionIds: string[],
    homeChatId?: string | null
  ) {
    return closeBotChatsNative(
      bin,
      botName,
      sessionIds,
      homeChatId || latestBotHomeChatIds.get(botName) || null,
      { sleepMs: sleep, automationsBySid: automationsCache?.bySid || null, lang: resolveWorkerLang() }
    );
  }

  /**
   * Native Bot Home Chat Reset (`orca bot new-chat --bot <name> --json`):
   * Archives the old Home Chat to history and starts a fresh 0-token Home Chat while preserving SOUL & MEMORY.
   */
  async function resetBotHomeChatNative(
    bin: string,
    botName: string
  ): Promise<{ ok: boolean; newChatId?: string | null; error?: string }> {
    const isEn = resolveWorkerLang() === 'en';
    if (!bin || !botName) return { ok: false, error: isEn ? 'Missing Bot name or Orca CLI' : '缺少 Bot 名称或 Orca CLI' };
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['bot', 'new-chat', '--bot', botName, '--json'],
        { timeout: 10000 }
      );
      const parsed = JSON.parse(stdout) as {
        ok?: boolean;
        result?: {
          chatId?: string;
          id?: string;
          sessionId?: string;
          chat?: { id?: string; chatId?: string };
        };
        error?: { message?: string };
      };
      if (!parsed?.ok) {
        return { ok: false, error: parsed?.error?.message || (isEn ? 'Failed to reset Home Chat' : '重置主会话失败') };
      }
      const newId = normalizeSessionUuid(
        parsed.result?.chatId ||
          parsed.result?.sessionId ||
          parsed.result?.id ||
          parsed.result?.chat?.id ||
          parsed.result?.chat?.chatId ||
          null
      );
      if (newId) {
        latestBotHomeChatIds.set(botName, newId);
      }
      return { ok: true, newChatId: newId };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const rawStdout = (e.stdout || '').trim();
      if (rawStdout.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawStdout) as { error?: { message?: string } };
          if (parsed?.error?.message) {
            return { ok: false, error: parsed.error.message };
          }
        } catch {
          // ignore
        }
      }
      return { ok: false, error: e.stderr?.trim() || e.message || String(err) };
    }
  }

  /**
   * Native Supervised Worker Release:
   * Calls `orca orchestration worker-release --dispatch <dispatchId> --json` and verifies tab closure.
   */
  async function releaseWorkerNative(
    bin: string,
    dispatchId: string,
    sessionId?: string | null
  ): Promise<{ ok: boolean; fallbackToWorktreeGui?: boolean; error?: string }> {
    const isEn = resolveWorkerLang() === 'en';
    if (!bin || !dispatchId) return { ok: false, error: isEn ? 'Missing dispatchId' : '缺少 dispatchId' };
    try {
      const { stdout } = await execFileAsync(
        bin,
        ['orchestration', 'worker-release', '--dispatch', dispatchId, '--json'],
        { timeout: 8000 }
      );
      const parsed = JSON.parse(stdout) as {
        ok?: boolean;
        result?: {
          releaseState?: string;
          terminalState?: string;
          action?: string;
          reason?: string;
        };
        error?: { message?: string };
      };
      if (!parsed?.ok) {
        return { ok: false, fallbackToWorktreeGui: true, error: parsed?.error?.message || (isEn ? 'worker-release failed' : 'worker-release 返回失败') };
      }
      const RETAINED_RELEASE_STATES = new Set([
        'retained',
        'retained_active',
        'retained_by_user',
        'retained_unsettled',
      ]);
      const st = String(parsed.result?.releaseState || parsed.result?.terminalState || parsed.result?.action || '')
        .trim()
        .toLowerCase();
      if (RETAINED_RELEASE_STATES.has(st)) {
        return { ok: false, fallbackToWorktreeGui: true, error: parsed.result?.reason || (isEn ? 'Orca retained this worker tab' : 'Orca 保留了该 Worker 标签') };
      }
      // Verify tab actually disappeared from agent_session_tabs (handles already_released historical tabs)
      const cleanSid = normalizeSessionUuid(sessionId);
      if (cleanSid) {
        await sleep(220);
        const tabsAfter = await fetchAuthoritativeOpenTabs();
        if (tabsAfter.dbAvailable && tabsAfter.tabsBySid.has(cleanSid)) {
          return { ok: false, fallbackToWorktreeGui: true };
        }
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        fallbackToWorktreeGui: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Verified 4-Gate Single-Tab Git-Worktree Chat Closer:
   * Used ONLY for standalone / post-release Git-worktree Chat tabs (where Orca CLI has no chat close API).
   * NEVER calls `orca bot chats open --bot <parentBot>`.
   * Gate 1: Verify fresh state is idle AND this worktree has EXACTLY 1 open chat tab & 0 PTY terminals.
   * Gate 2: `workspace.open` + `workspace.readContext` exact workspace verification.
   * Gate 3: Release sidebar focus + send Cmd+W / Ctrl+W.
   * Gate 4: Mandatory post-close verification against `agent_session_tabs` — never falsely reports success.
   */
  async function closeWorktreeChatViaGui(
    cliPath: string,
    entry: { workspaceId: string; sessionId: string | null },
    options?: { skipSidebarToggle?: boolean }
  ): Promise<{ ok: boolean; permissionError?: boolean; error?: string }> {
    const isEn = resolveWorkerLang() === 'en';
    const cleanSid = normalizeSessionUuid(entry.sessionId);
    const workspaceId = (entry.workspaceId || '').trim();
    if (!cleanSid || !workspaceId) {
      return { ok: false, error: isEn ? 'Missing workspace or session ID; cannot safely close' : '缺少工作区或会话 ID，无法安全关闭' };
    }

    // Gate 1: Live state + single-tab exclusivity verification
    const [openNow, tabsBefore, wsAgentsRes] = await Promise.all([
      fetchOpenAgents(cliPath),
      fetchAuthoritativeOpenTabs(),
      orca.host.call('agents.list', { workspaceId }).catch(() => ({ agents: [] })),
    ]);
    const live = openNow?.get(cleanSid);
    const liveState = (live?.state || '').toLowerCase();
    if (live && (liveState === 'working' || liveState === 'running' || liveState === 'blocked' || liveState === 'waiting' || liveState === 'permission')) {
      return { ok: false, error: isEn ? 'Worker resumed active/review state; skipped safely' : '该 Worker 已恢复进行中/待确认状态，已自动跳过防误关' };
    }
    const tabRec = tabsBefore.tabsBySid.get(cleanSid);
    if (tabsBefore.dbAvailable && !tabRec) {
      // Tab is already closed in Orca!
      return { ok: true };
    }
    const normWsId = normalizeWorkspaceIdKey(tabRec?.workspaceId || workspaceId);
    const wsTabCount = normWsId ? (tabsBefore.tabCountByWorkspace.get(normWsId) || 0) : 0;
    const livePtyCount = (wsAgentsRes?.agents || []).filter((ag) => isLivePtyTerminalHandle(ag.terminalId)).length;
    if (wsTabCount > 1 || livePtyCount > 0) {
      return {
        ok: false,
        error: isEn
          ? 'This Git worktree has multiple open tabs; open the card and press Cmd+W to close safely'
          : '该 Git 工作区包含多个打开标签，Orca 暂未提供单标签聚焦 API，为防误关请点击卡片进入后按 Cmd+W 关闭',
      };
    }

    // Gate 2: Open exact Git worktree and verify focused workspace via `workspace.readContext`
    try {
      await orca.host.call('workspace.open', { workspaceId });
      await sleep(220);
      const ctx = await orca.host.call('workspace.readContext', undefined).catch(() => null);
      if (ctx?.workspaceId && normalizeWorkspaceIdKey(ctx.workspaceId) !== normalizeWorkspaceIdKey(workspaceId)) {
        return {
          ok: false,
          error: isEn
            ? 'Workspace focus verification did not match target Git worktree; aborted safely'
            : '工作区焦点校验未匹配目标 Git worktree，为防误关已中止',
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: isEn
          ? `Failed to open target workspace (aborted safely): ${err instanceof Error ? err.message : String(err)}`
          : `打开目标工作区失败（为防误关已中止）：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Gate 3: Release plugin iframe focus & send close tab shortcut once
    if (!options?.skipSidebarToggle) {
      guiCloseInFlightCount++;
      await releasePluginFocusToMainWindow();
    }
    try {
      await sleep(200);
      const keyRes = await sendCloseTabShortcutToOrca();
      if (!keyRes.ok) {
        const lower = (keyRes.error || '').toLowerCase();
        const isPerm = lower.includes('1002') || lower.includes('assistive') || lower.includes('not allowed');
        return { ok: false, permissionError: isPerm, error: keyRes.error };
      }

      // Gate 4: Mandatory post-close verification against authoritative `agent_session_tabs`
      for (let attempt = 0; attempt < 3; attempt++) {
        await sleep(attempt === 0 ? 320 : 240);
        const tabsAfter = await fetchAuthoritativeOpenTabs();
        if (!tabsAfter.dbAvailable || !tabsAfter.tabsBySid.has(cleanSid)) {
          return { ok: true };
        }
      }
      return {
        ok: false,
        error: isEn
          ? 'Shortcut sent but tab stayed open (check Accessibility permission or press Cmd+W manually)'
          : '快捷键已发送但 Orca 未关闭该工作区标签（请检查辅助功能权限，或点击卡片进入后按 Cmd+W）',
      };
    } finally {
      if (!options?.skipSidebarToggle) {
        guiCloseInFlightCount = Math.max(0, guiCloseInFlightCount - 1);
      }
    }
  }

  /**
   * Legacy 4-Gate Safe Bot Side-Chat Closer (fallback ONLY for older Orca builds without `orca bot chats close`).
   * Includes mandatory post-close verification against `agent_session_tabs`.
   */
  async function closeSingleChatViaGuiLegacy(
    bin: string,
    cliPath: string,
    entry: { sessionId: string | null; botName: string | null; workspaceId: string; isBotFolder?: boolean; isHome?: boolean },
    options?: { skipSidebarToggle?: boolean }
  ): Promise<{ ok: boolean; permissionError?: boolean; error?: string }> {
    const isEn = resolveWorkerLang() === 'en';
    const cleanSid = normalizeSessionUuid(entry.sessionId);
    const botName = (entry.botName || '').trim();

    if (entry.isHome || !entry.isBotFolder || !cleanSid || !botName) {
      return {
        ok: false,
        error: isEn
          ? 'Exact-focus close is only supported for Bot sub-chats (skipped safely)'
          : '仅支持对 Bot 目录内的支线对话执行精确聚焦关闭（已跳过防误关）',
      };
    }
    const openNow = await fetchOpenAgents(cliPath);
    const live = openNow?.get(cleanSid);
    const liveState = (live?.state || '').toLowerCase();
    if (live && (liveState === 'working' || liveState === 'running' || liveState === 'blocked' || liveState === 'waiting' || liveState === 'permission')) {
      return {
        ok: false,
        error: isEn
          ? 'This chat resumed active/review state; skipped safely'
          : '该对话已恢复进行中/待确认状态，已自动跳过防误关',
      };
    }
    const freshItems = await fetchBotItems(cliPath, [botName], true);
    const botOpenItems = freshItems.get(botName) || [];
    const blockingItem = botOpenItems.find((it) => {
      if ((it.chat?.id || '').toLowerCase() !== cleanSid) return false;
      const kind = classifyBotItemForRadar(it).kind;
      return kind === 'needs_you' || kind === 'waiting' || kind === 'in_progress_active';
    });
    if (blockingItem) {
      return {
        ok: false,
        error: isEn
          ? `Linked to open Item #${blockingItem.number} (review/waiting); close blocked`
          : `该对话关联未完成任务 #${blockingItem.number}（待确认/等回流），已禁止关闭`,
      };
    }

    if (!options?.skipSidebarToggle) {
      await releasePluginFocusToMainWindow();
    }

    try {
      const { stdout } = await execFileAsync(
        bin,
        ['bot', 'chats', 'open', `chat:${cleanSid}`, '--bot', botName, '--focus', '--json'],
        { timeout: 5000 }
      );
      const parsed = JSON.parse(stdout) as {
        ok?: boolean;
        result?: { focused?: boolean; sessionId?: string; chatId?: string };
        error?: { message?: string };
      };
      const focusedId = (parsed?.result?.sessionId || parsed?.result?.chatId || '').toLowerCase();
      if (!parsed?.ok || parsed?.result?.focused !== true || focusedId !== cleanSid) {
        return {
          ok: false,
          error: parsed?.error?.message || (isEn ? 'Exact focus check failed; aborted safely' : '精准聚焦校验未通过，为防误关已中止'),
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: isEn
          ? `Exact focus failed (aborted safely): ${err instanceof Error ? err.message : String(err)}`
          : `精准聚焦失败（为防误关已中止）：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    await sleep(260);
    const keyRes = await sendCloseTabShortcutToOrca();
    if (!keyRes.ok) {
      const lower = (keyRes.error || '').toLowerCase();
      const isPerm = lower.includes('1002') || lower.includes('assistive') || lower.includes('not allowed');
      return { ok: false, permissionError: isPerm, error: keyRes.error };
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(attempt === 0 ? 300 : 220);
      const tabsAfter = await fetchAuthoritativeOpenTabs();
      if (!tabsAfter.dbAvailable || !tabsAfter.tabsBySid.has(cleanSid)) {
        return { ok: true };
      }
    }
    return {
      ok: false,
      error: isEn
        ? 'Shortcut sent but tab stayed open (check Accessibility permission or press Cmd+W manually)'
        : '快捷键已发送但标签仍未关闭（请检查辅助功能权限或手动按 Cmd+W）',
    };
  }

  async function retrySingleSession(bin: string, sessionId: string | null): Promise<{ ok: boolean; error?: string }> {
    const isEn = resolveWorkerLang() === 'en';
    if (!sessionId) return { ok: false, error: isEn ? 'Missing session ID' : '缺少会话 ID' };
    const handle = sessionId.startsWith('orca_session_id:') ? sessionId : `orca_session_id:${sessionId}`;
    const prompt = isEn
      ? 'The previous response was interrupted unexpectedly. Please continue from where you left off and report back as usual.'
      : '上轮响应异常中断，请从断点继续完成当前任务并按原规则汇报。';
    try {
      await execFileAsync(bin, ['agent', 'send', handle, prompt, '--json'], { timeout: 8000 });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function closeTerminalOnly(terminalId: string): Promise<boolean> {
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin || !terminalId) return false;
    try {
      await execFileAsync(bin, ['terminal', 'close', '--terminal', terminalId, '--tab', '--json'], {
        timeout: 4000,
      });
      return true;
    } catch {
      return false;
    }
  }

  function resetPollTimer(seconds: number): void {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!disposed) void refreshNow();
    }, seconds * 1000);
  }

  const dAgent = orca.events.on('agent.status.changed', (ev) => {
    liveEvents.set(ev.paneKey, {
      workspaceId: ev.workspaceId,
      workspaceListId: ev.workspaceListId,
      paneKey: ev.paneKey,
      terminalId: ev.terminalId,
      title: ev.title,
      state: ev.state,
      outcome: ev.mainAgent?.outcome,
      receivedAt: ev.receivedAt || Date.now(),
      stateStartedAt: ev.mainAgent?.stateStartedAt || ev.receivedAt || Date.now(),
      sessionId: ev.sessionId,
    });
    scheduleRefresh(150, true);
  });

  const dWsChanged = orca.events.on('workspace.changed', () => scheduleRefresh(400));
  const dWsCreated = orca.events.on('workspace.created', () => scheduleRefresh(400));
  const dWsRemoved = orca.events.on('workspace.removed', (ev) => {
    for (const [paneKey, rec] of liveEvents.entries()) {
      if (rec.workspaceId === ev.workspaceId || rec.workspaceListId === ev.workspaceListId) {
        liveEvents.delete(paneKey);
      }
    }
    scheduleRefresh(300);
  });

  const dSettings = orca.settings.onDidChange(async () => {
    const s = await readSettings();
    lastStatusBarKey = '';
    lastPostedSnapshotSig = '';
    resetPollTimer(s.pollIntervalSeconds);
    scheduleRefresh(150, true);
  });

  orca.panels.handle('syncLocale', async (payload: unknown) => {
    const p = (payload || {}) as { locale?: string };
    const changed = await syncHostLocale(p.locale);
    if (changed && initialized) {
      await updateStatusBar(latestSnapshot);
      scheduleRefresh(80, true);
    }
    return { ok: true, hostLocale: getWorkerHostLocale() };
  });

  orca.panels.handle('getState', async (payload: unknown) => {
    const p = (payload || {}) as { locale?: string };
    const locChanged = await syncHostLocale(p.locale);
    if (!initialized || locChanged) return await refreshNow(locChanged);
    scheduleRefresh(50);
    return latestSnapshot;
  });

  orca.panels.handle('refresh', async () => await refreshNow(true));

  orca.panels.handle('focus', async (payload: unknown, context) => {
    const p = (payload || {}) as {
      key?: string;
      workspaceId?: string;
      terminalId?: string | null;
      sessionId?: string | null;
      botName?: string | null;
      isDispatchedWorker?: boolean;
    };
    const entry = p.key ? latestSnapshot.entries.find((e) => e.key === p.key) : undefined;
    clearFocusVerifyTimers();
    focusVerifyDone = true;
    reopenRequestedDuringFocus = false;
    focusInFlightCount++;
    let res: FocusResult;
    try {
      res = await focusEntry(
        p.workspaceId || entry?.workspaceId || '',
        p.terminalId || entry?.terminalId || null,
        p.sessionId || entry?.sessionId || null,
        p.botName || entry?.botName || null,
        entry ? entry.isBot : Boolean(p.botName && !p.isDispatchedWorker),
        false,
        Boolean(entry?.isDispatchedWorker ?? p.isDispatchedWorker),
        {
          worktreeTabCount: entry?.worktreeTabCount,
          targetTitle: entry?.title || null,
          workspaceLabel: formatEntryWorkspaceLabel(entry),
        }
      );
    } finally {
      focusInFlightCount = Math.max(0, focusInFlightCount - 1);
    }
    if (res.ok) {
      if (reopenRequestedDuringFocus || context?.signal?.aborted) {
        reopenRequestedDuringFocus = false;
        focusVerifyDone = true;
        clearFocusVerifyTimers();
        void keepPanelOpen(0);
      } else {
        schedulePostFocusPanelVerify(context?.panel?.id || null);
      }
    } else {
      reopenRequestedDuringFocus = false;
    }
    return res;
  });

  orca.panels.handle('pongVisible', async (payload: unknown) => {
    const p = (payload || {}) as { seq?: number; probe?: number; visible?: boolean };
    if (typeof p.seq !== 'number' || p.seq !== focusVerifySeq) {
      return { ok: true, stale: true };
    }
    if (focusVerifyTimeoutTimer) {
      clearTimeout(focusVerifyTimeoutTimer);
      focusVerifyTimeoutTimer = null;
    }
    activeFocusVerifyProbe = null;
    if (p.visible === false) {
      focusVerifyDone = true;
      clearFocusVerifyTimers();
      if (focusInFlightCount > 0) {
        reopenRequestedDuringFocus = true;
      } else {
        void keepPanelOpen(0);
      }
      return { ok: true, reopened: true };
    }
    if (typeof p.probe === 'number' && p.probe >= 3) {
      focusVerifyDone = true;
      clearFocusVerifyTimers();
    }
    return { ok: true, visible: true };
  });

  orca.panels.handle('reopenPanel', async () => {
    focusVerifyDone = true;
    clearFocusVerifyTimers();
    if (focusInFlightCount > 0 || guiCloseInFlightCount > 0) {
      reopenRequestedDuringFocus = true;
      return { ok: true, deferred: true };
    }
    void keepPanelOpen(0);
    return { ok: true };
  });

  orca.panels.handle('ackJustCompleted', async (payload: unknown) => {
    const p = (payload || {}) as { key?: string; keys?: string[]; all?: boolean };
    if (p.all) {
      justCompletedMap = {};
    } else if (Array.isArray(p.keys) && p.keys.length > 0) {
      for (const k of p.keys) {
        if (k && k in justCompletedMap) delete justCompletedMap[k];
      }
    } else if (p.key && p.key in justCompletedMap) {
      delete justCompletedMap[p.key];
    }
    await saveJustCompleted();
    return await refreshNow();
  });

  orca.panels.handle('ignoreInterrupt', async (payload: unknown) => {
    const p = (payload || {}) as { key?: string };
    const fresh = await refreshNow();
    const target = p.key ? fresh.entries.find((e) => e.key === p.key) : undefined;
    const k = target?.key || p.key || '';
    if (k) {
      ignoredAlertsMap[k] = Math.max(target?.updatedAt || 0, Date.now());
      await saveIgnoredAlerts();
    }
    return await refreshNow();
  });

  orca.panels.handle('retryOne', async (payload: unknown) => {
    const p = (payload || {}) as { key?: string; sessionId?: string | null };
    const fresh = await refreshNow();
    const isEn = resolveWorkerLang(fresh.settings) === 'en';
    const target = p.key ? fresh.entries.find((e) => e.key === p.key) : undefined;
    const sid = p.sessionId || target?.sessionId || null;
    if (target && target.bucket !== 'interrupted') {
      return { snapshot: fresh, ok: false, error: isEn ? 'This chat is not currently interrupted' : '该对话当前不是异常中断状态' };
    }
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin) return { snapshot: fresh, ok: false, error: isEn ? 'Orca CLI not found' : '未找到 orca CLI' };
    const res = await retrySingleSession(bin, sid);
    await sleep(350);
    const snap = await refreshNow();
    return { snapshot: snap, ok: res.ok, error: res.error };
  });

  orca.panels.handle('retryAllInterrupted', async (payload: unknown) => {
    const p = (payload || {}) as { keys?: string[] };
    const keyFilter = Array.isArray(p.keys) && p.keys.length > 0 ? new Set(p.keys) : null;
    const fresh = await refreshNow();
    const targets = fresh.entries.filter(
      (e) => e.bucket === 'interrupted' && e.sessionId && (!keyFilter || keyFilter.has(e.key))
    );
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin) return { snapshot: fresh, retried: 0, failed: targets.length };

    let retried = 0;
    let failed = 0;
    for (const t of targets) {
      const res = await retrySingleSession(bin, t.sessionId);
      if (res.ok) retried++;
      else failed++;
      await sleep(180);
    }
    await sleep(350);
    const snap = await refreshNow();
    return { snapshot: snap, retried, failed };
  });

  orca.panels.handle('resetHomeChat', async (payload: unknown, context) => {
    const p = (payload || {}) as { key?: string; botName?: string | null };
    const isEn = resolveWorkerLang() === 'en';
    if (batchRunning) {
      return {
        snapshot: latestSnapshot,
        ok: false,
        error: isEn ? 'A batch close task is currently running; please try again shortly' : '当前有批量关闭任务正在进行中，请稍后再试',
      };
    }
    const fresh = await refreshNow(true);
    const target = p.key
      ? fresh.entries.find((e) => e.key === p.key)
      : fresh.entries.find((e) => e.isBot && e.isHome && p.botName && (e.botName === p.botName || e.name === p.botName));
    const botName = (p.botName || target?.botName || target?.name || '').trim();
    if (!botName) {
      return { snapshot: fresh, ok: false, error: isEn ? 'Could not identify target Bot name' : '未识别到目标 Bot 名称' };
    }
    if (
      target &&
      (target.bucket === 'working' ||
        target.bucket === 'needs_you' ||
        target.bucket === 'scheduled_wait' ||
        target.hasActiveWait ||
        target.waitingOnChildren ||
        target.itemStatus === 'needs_you' ||
        target.itemStatus === 'waiting')
    ) {
      return {
        snapshot: fresh,
        ok: false,
        error: isEn
          ? 'This Home Chat is currently active, awaiting review, or waiting on child tasks; reset blocked'
          : '该主会话当前正在运行、待确认或等待子任务回流，已禁止清空',
      };
    }
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin) {
      return { snapshot: fresh, ok: false, error: isEn ? 'Orca CLI not found' : '未找到 orca CLI' };
    }
    const res = await resetBotHomeChatNative(bin, botName);
    if (res.ok) {
      await ensurePanelVisibleAfterAction(context?.panel?.id || null, true);
    }
    const snap = await refreshNow(true);
    return { snapshot: snap, ok: res.ok, newChatId: res.newChatId || null, error: res.error };
  });

  orca.panels.handle('closeOne', async (payload: unknown, context) => {
    const p = (payload || {}) as {
      key?: string;
      terminalId?: string | null;
      sessionId?: string | null;
      botName?: string | null;
      workspaceId?: string;
      canDirectClose?: boolean;
    };
    const lang = resolveWorkerLang();
    const isEn = lang === 'en';
    if (batchRunning) {
      return { snapshot: latestSnapshot, closed: false, error: isEn ? 'A batch close task is currently running' : '当前有批量关闭任务正在进行中' };
    }
    // Re-evaluate fresh state before closing
    const fresh = await refreshNow(true);
    const target = p.key ? fresh.entries.find((e) => e.key === p.key) : undefined;
    if (!target) {
      return { snapshot: fresh, closed: true };
    }
    const guard = evaluateEntryCloseGuard(target, { allowInterrupted: true, lang });
    if (!guard.allowed) {
      return {
        snapshot: fresh,
        closed: false,
        error:
          guard.reason ||
          (isEn
            ? 'This chat cannot be closed right now (active, waiting, needs confirmation, or Home Chat)'
            : '该对话当前不可关闭（待确认、等待回流、正在运行或为主入口）'),
      };
    }

    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    const strategy = target.closeStrategy || 'manual_only';
    let closed = false;
    let permissionError = false;
    let closeError: string | undefined;
    let touchedGui = false;
    let focusShifted = false;

    if (strategy === 'worker_release_native' && bin && target.dispatchId) {
      const rel = await releaseWorkerNative(bin, target.dispatchId, target.sessionId);
      if (rel.ok) {
        closed = true;
      } else if (rel.fallbackToWorktreeGui && !target.isBotFolder && target.inTabBar) {
        const guiRes = await closeWorktreeChatViaGui(s.orcaCliPath, {
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
        });
        touchedGui = true;
        closed = guiRes.ok;
        permissionError = Boolean(guiRes.permissionError);
        closeError = guiRes.error;
      } else {
        closeError = rel.error || (isEn ? 'Failed to release worker' : 'Worker 释放失败');
      }
    } else if (strategy === 'terminal_native' && target.terminalId && isLivePtyTerminalHandle(target.terminalId)) {
      closed = await closeTerminalOnly(target.terminalId);
      if (!closed) closeError = isEn ? 'Failed to close terminal tab' : '关闭终端标签失败';
    } else if (strategy === 'bot_chat_native') {
      if (!bin) {
        return { snapshot: fresh, closed: false, error: isEn ? 'Orca CLI not found' : '未找到 orca CLI' };
      }
      const cleanSid = normalizeSessionUuid(target.sessionId);
      const bName = (target.botName || '').trim();
      if (!cleanSid || !bName) {
        return { snapshot: fresh, closed: false, error: isEn ? 'Missing Bot name or session ID' : '缺少 Bot 名称或会话 ID' };
      }
      const nativeRes = await closeBotChatsNativeForWorker(bin, bName, [cleanSid], latestBotHomeChatIds.get(bName));
      if (nativeRes.focusShifted) focusShifted = true;
      if (nativeRes.unsupportedCommand) {
        // Fallback ONLY for legacy Orca builds lacking `orca bot chats close`
        const legacyRes = await closeSingleChatViaGuiLegacy(bin, s.orcaCliPath, {
          sessionId: cleanSid,
          botName: bName,
          workspaceId: target.workspaceId,
          isBotFolder: target.isBotFolder,
          isHome: target.isHome,
        });
        touchedGui = true;
        closed = legacyRes.ok;
        permissionError = Boolean(legacyRes.permissionError);
        closeError = legacyRes.error;
      } else if (nativeRes.closedIds.has(cleanSid)) {
        closed = true;
      } else {
        closeError = nativeRes.refused.get(cleanSid) || nativeRes.error || (isEn ? 'Orca refused to close this chat' : 'Orca 拒绝关闭该对话');
      }
    } else if (strategy === 'worktree_chat_gui') {
      const guiRes = await closeWorktreeChatViaGui(s.orcaCliPath, {
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
      });
      touchedGui = true;
      closed = guiRes.ok;
      permissionError = Boolean(guiRes.permissionError);
      closeError = guiRes.error;
    } else {
      closeError = isEn
        ? 'This workspace has multiple open tabs and no single-tab close API; open the card and press Cmd+W'
        : '该工作区含多个打开标签且 Orca 暂未提供单标签关闭 API，请点击卡片进入后按 Cmd+W 关闭';
    }

    if (closed) {
      markRecentlyClosed(target.key, target.sessionId);
    }
    // Always verify/keep Bot Deck panel open after ANY close (Orca can collapse the right sidebar when an active tab closes!)
    await ensurePanelVisibleAfterAction(context?.panel?.id || null, touchedGui || focusShifted);

    const snap = await refreshNow(true);
    return { snapshot: snap, closed, permissionError, error: closeError };
  });

  orca.panels.handle('removeStale', async (payload: unknown, context) => {
    const p = (payload || {}) as {
      key?: string;
      sessionId?: string | null;
      botName?: string | null;
      workspaceId?: string;
    };
    const lang = resolveWorkerLang();
    const isEn = lang === 'en';
    if (batchRunning) {
      return {
        ok: false,
        error: isEn ? 'A batch close task is currently running; please try again shortly' : '当前有批量关闭任务正在进行中，请稍后再试',
        snapshot: latestSnapshot,
      };
    }
    const fresh = await refreshNow(true);
    const cleanPayloadSid = normalizeSessionUuid(p.sessionId || null);
    const target =
      (p.key ? fresh.entries.find((e) => e.key === p.key) : undefined) ||
      (cleanPayloadSid ? fresh.entries.find((e) => normalizeSessionUuid(e.sessionId) === cleanPayloadSid) : undefined);

    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    const result = await executeRemoveStaleAction({
      target,
      payloadKey: p.key,
      payloadSessionId: p.sessionId,
      payloadBotName: p.botName,
      hiddenStaleMap,
      lang,
      tryNativeClose: bin
        ? async (bName, sid) => {
            const nativeRes = await closeBotChatsNativeForWorker(bin, bName, [sid], latestBotHomeChatIds.get(bName));
            return {
              closed: !nativeRes.unsupportedCommand && nativeRes.closedIds.has(sid),
              focusShifted: Boolean(nativeRes.focusShifted),
            };
          }
        : undefined,
      onClosed: (key, sid) => markRecentlyClosed(key, sid),
      onSaveHiddenStale: saveHiddenStale,
    });

    if (result.focusShifted || result.mode === 'closed') {
      await ensurePanelVisibleAfterAction(context?.panel?.id || null, Boolean(result.focusShifted));
    }

    const snap = await refreshNow(true);
    return {
      ok: result.ok,
      mode: result.mode,
      error: result.error,
      snapshot: snap,
    };
  });

  orca.panels.handle('stopBatchClose', async () => {
    batchCancelRequested = true;
    return { ok: true };
  });

  async function runBatchCloseBackground(
    keyFilter: Set<string> | null,
    callerPanelId?: string | null,
    includeHomeBots?: string[] | null
  ): Promise<void> {
    let closedTabs = 0;
    let closedChats = 0;
    let resetHomesCount = 0;
    let failedCount = 0;
    let manualSkippedCount = 0;
    let permissionError = false;
    let cancelled = false;
    let touchedGui = false;
    let focusShifted = false;
    let lastErrorSummary = '';

    try {
      const fresh = await refreshNow(true);
      const targets =
        keyFilter && keyFilter.size === 0
          ? []
          : fresh.entries.filter(
              (e) =>
                evaluateEntryCloseGuard(e, { allowInterrupted: false }).allowed &&
                (!keyFilter || keyFilter.has(e.key))
            );

      const requestedHomeBots = Array.from(
        new Set((includeHomeBots || []).map((b) => String(b || '').trim()).filter(Boolean))
      );
      const eligibleHomeBots = requestedHomeBots.filter((bName) => {
        const homeEntry = fresh.entries.find(
          (e) => e.isBot && e.isHome && (e.botName === bName || e.name === bName)
        );
        if (!homeEntry) return false;
        if (
          homeEntry.bucket === 'working' ||
          homeEntry.bucket === 'needs_you' ||
          homeEntry.bucket === 'scheduled_wait' ||
          homeEntry.hasActiveWait ||
          homeEntry.waitingOnChildren ||
          homeEntry.itemStatus === 'needs_you' ||
          homeEntry.itemStatus === 'waiting'
        ) {
          return false;
        }
        return Boolean(homeEntry.hasHomeContext);
      });

      const s = await readSettings();
      const batchIsEn = resolveWorkerLang(s) === 'en';
      const bin = resolveOrcaCli(s.orcaCliPath);
      const total = targets.length + eligibleHomeBots.length;
      let doneSoFar = 0;

      // Phase 1: Native batch `orca bot chats close` CONCURRENTLY across all Bots (instant, zero focus hijack)
      const botNativeByBot = new Map<string, RadarEntry[]>();
      const nonBotTargets: RadarEntry[] = [];
      for (const t of targets) {
        if (t.closeStrategy === 'bot_chat_native' && t.botName && t.sessionId) {
          const arr = botNativeByBot.get(t.botName) || [];
          arr.push(t);
          botNativeByBot.set(t.botName, arr);
        } else {
          nonBotTargets.push(t);
        }
      }

      const legacyFallbackTargets: RadarEntry[] = [];
      const botGroups = Array.from(botNativeByBot.entries());
      if (botGroups.length > 0 && !disposed && !batchCancelRequested) {
        orca.panels.post('batchProgress', {
          running: true,
          current: Math.min(total, doneSoFar + 1),
          total,
          title: batchIsEn ? `Closing chats for ${botGroups.length} Bots...` : `并行原生关闭 ${botGroups.length} 个 Bot 对话...`,
        });
        await mapWithConcurrency(botGroups, 6, async ([bName, botEntries]) => {
          if (disposed || batchCancelRequested) {
            cancelled = true;
            return;
          }
          if (!bin) {
            failedCount += botEntries.length;
            doneSoFar += botEntries.length;
            return;
          }
          const sids = botEntries
            .map((e) => normalizeSessionUuid(e.sessionId))
            .filter((id): id is string => Boolean(id));
          const res = await closeBotChatsNativeForWorker(bin, bName, sids, latestBotHomeChatIds.get(bName));
          if (res.focusShifted) focusShifted = true;
          if (res.unsupportedCommand) {
            legacyFallbackTargets.push(...botEntries);
            return;
          }
          for (const e of botEntries) {
            const sid = normalizeSessionUuid(e.sessionId);
            if (sid && res.closedIds.has(sid)) {
              closedChats++;
              markRecentlyClosed(e.key, e.sessionId);
            } else {
              failedCount++;
              if (sid && res.refused.has(sid) && !lastErrorSummary) {
                lastErrorSummary = res.refused.get(sid) || '';
              }
            }
            doneSoFar++;
          }
          orca.panels.post('batchProgress', {
            running: true,
            current: Math.min(total, doneSoFar),
            total,
            title: batchIsEn ? `${bName} done` : `${bName} 已处理`,
          });
        });
      }

      // Phase 1b: Optional concurrent Bot Home Chat reset (`orca bot new-chat`) when explicitly opted-in via confirm modal
      if (eligibleHomeBots.length > 0 && !disposed && !batchCancelRequested) {
        orca.panels.post('batchProgress', {
          running: true,
          current: Math.min(total, doneSoFar + 1),
          total,
          title: batchIsEn ? `Resetting ${eligibleHomeBots.length} Home Chats...` : `并行清空 ${eligibleHomeBots.length} 个主会话...`,
        });
        await mapWithConcurrency(eligibleHomeBots, 6, async (bName) => {
          if (disposed || batchCancelRequested) {
            cancelled = true;
            return;
          }
          if (!bin) {
            failedCount++;
            doneSoFar++;
            return;
          }
          const res = await resetBotHomeChatNative(bin, bName);
          if (res.ok) {
            resetHomesCount++;
            focusShifted = true;
          } else {
            failedCount++;
            if (res.error && !lastErrorSummary) lastErrorSummary = res.error;
          }
          doneSoFar++;
          orca.panels.post('batchProgress', {
            running: true,
            current: Math.min(total, doneSoFar),
            total,
            title: batchIsEn ? `${bName} Home reset` : `${bName} 主会话已清空`,
          });
        });
      }

      // Phase 2: Native `worker-release` & `terminal close` CONCURRENTLY (zero GUI focus hijack)
      const guiTargets: RadarEntry[] = [...legacyFallbackTargets];
      const nativeNonBotTargets: RadarEntry[] = [];
      for (const t of nonBotTargets) {
        if (
          (t.closeStrategy === 'worker_release_native' && bin && t.dispatchId) ||
          (t.closeStrategy === 'terminal_native' && t.terminalId && isLivePtyTerminalHandle(t.terminalId))
        ) {
          nativeNonBotTargets.push(t);
        } else if (t.closeStrategy === 'worktree_chat_gui') {
          guiTargets.push(t);
        } else {
          // `manual_only` (multi-tab Git worktree Chat): never risk blind Cmd+W
          doneSoFar++;
          manualSkippedCount++;
        }
      }

      if (nativeNonBotTargets.length > 0 && !disposed && !batchCancelRequested) {
        await mapWithConcurrency(nativeNonBotTargets, 6, async (t) => {
          if (disposed || batchCancelRequested) {
            cancelled = true;
            return;
          }
          if (t.closeStrategy === 'worker_release_native' && bin && t.dispatchId) {
            const rel = await releaseWorkerNative(bin, t.dispatchId, t.sessionId);
            if (rel.ok) {
              closedTabs++;
              doneSoFar++;
              markRecentlyClosed(t.key, t.sessionId);
            } else if (rel.fallbackToWorktreeGui && !t.isBotFolder && t.inTabBar) {
              guiTargets.push(t);
            } else {
              failedCount++;
              doneSoFar++;
              if (rel.error && !lastErrorSummary) lastErrorSummary = rel.error;
            }
          } else if (t.closeStrategy === 'terminal_native' && t.terminalId && isLivePtyTerminalHandle(t.terminalId)) {
            if (await closeTerminalOnly(t.terminalId)) {
              closedTabs++;
              markRecentlyClosed(t.key, t.sessionId);
            } else {
              failedCount++;
            }
            doneSoFar++;
          }
          orca.panels.post('batchProgress', {
            running: true,
            current: Math.min(total, doneSoFar),
            total,
            title: t.title,
          });
        });
      }

      // Phase 3: Verified GUI close ONLY for remaining single-tab Git-worktree chats (or legacy Orca fallback)
      if (!cancelled && guiTargets.length > 0) {
        guiCloseInFlightCount++;
        try {
          await releasePluginFocusToMainWindow();
          touchedGui = true;
          for (const t of guiTargets) {
            if (disposed || batchCancelRequested) {
              cancelled = true;
              break;
            }
            orca.panels.post('batchProgress', { running: true, current: Math.min(total, ++doneSoFar), total, title: t.title });
            const res =
              t.isBotFolder && bin
                ? await closeSingleChatViaGuiLegacy(
                    bin,
                    s.orcaCliPath,
                    {
                      sessionId: t.sessionId,
                      botName: t.botName,
                      workspaceId: t.workspaceId,
                      isBotFolder: t.isBotFolder,
                      isHome: t.isHome,
                    },
                    { skipSidebarToggle: true }
                  )
                : await closeWorktreeChatViaGui(
                    s.orcaCliPath,
                    {
                      workspaceId: t.workspaceId,
                      sessionId: t.sessionId,
                    },
                    { skipSidebarToggle: true }
                  );
            if (res.permissionError) {
              permissionError = true;
              failedCount++;
              break;
            }
            if (res.ok) {
              closedChats++;
              markRecentlyClosed(t.key, t.sessionId);
            } else {
              failedCount++;
              if (res.error && !lastErrorSummary) lastErrorSummary = res.error;
            }
          }
        } finally {
          guiCloseInFlightCount = Math.max(0, guiCloseInFlightCount - 1);
        }
      }
    } finally {
      batchRunning = false;
      batchCancelRequested = false;
      orca.panels.post('batchProgress', { running: false, current: 0, total: 0, title: '' });
      // Always restore & verify Bot Deck panel stays open after batch close completes!
      await ensurePanelVisibleAfterAction(callerPanelId || null, touchedGui || focusShifted);
      const snap = await refreshNow(true);
      orca.panels.post('batchDone', {
        snapshot: snap,
        closedTabs,
        closedChats,
        resetHomesCount,
        failedCount,
        manualSkippedCount,
        lastErrorSummary,
        permissionError,
        cancelled,
      });
    }
  }

  orca.panels.handle('closeAllClosable', async (payload: unknown, context) => {
    if (batchRunning) {
      return { started: false, alreadyRunning: true };
    }
    const p = (payload || {}) as { keys?: string[]; includeHomeBots?: string[] };
    const keyFilter = Array.isArray(p.keys) ? new Set(p.keys) : null;
    const includeHomeBots = Array.isArray(p.includeHomeBots) ? p.includeHomeBots : [];
    batchRunning = true;
    batchCancelRequested = false;
    // Run asynchronously so Orca's 30s RPC timeout never interrupts large batches
    void runBatchCloseBackground(keyFilter, context?.panel?.id || null, includeHomeBots);
    return { started: true };
  });

  orca.panels.handle('toggleSetting', async (payload: unknown) => {
    const p = (payload || {}) as { key?: string; value?: unknown };
    if (p.key === 'notifyAll') {
      const next = Boolean(p.value);
      await orca.settings.set('notifyOnNeedsYou', next);
      await orca.settings.set('notifyOnDone', next);
    } else if (p.key === 'notifyOnNeedsYou' || p.key === 'notifyOnDone' || p.key === 'onlyBotsDefault') {
      await orca.settings.set(p.key, Boolean(p.value));
    }
    return await refreshNow();
  });

  orca.panels.handle('updateSettings', async (payload: unknown) => {
    const p = (payload || {}) as Partial<RadarSettings> & { hostLocale?: string };
    if (typeof p.hostLocale === 'string' && p.hostLocale.trim()) {
      await syncHostLocale(p.hostLocale);
    }
    if (p.language !== undefined) {
      await orca.settings.set('language', normalizeLanguagePreference(p.language));
      lastStatusBarKey = '';
      lastPostedSnapshotSig = '';
    }
    if (typeof p.notifyOnNeedsYou === 'boolean') {
      await orca.settings.set('notifyOnNeedsYou', p.notifyOnNeedsYou);
    }
    if (typeof p.notifyOnDone === 'boolean') {
      await orca.settings.set('notifyOnDone', p.notifyOnDone);
    }
    if (typeof p.onlyBotsDefault === 'boolean') {
      await orca.settings.set('onlyBotsDefault', p.onlyBotsDefault);
    }
    if (p.pollIntervalSeconds !== undefined) {
      const poll = Math.min(60, Math.max(2, Math.round(Number(p.pollIntervalSeconds) || 3)));
      await orca.settings.set('pollIntervalSeconds', poll);
      resetPollTimer(poll);
    }
    if (typeof p.orcaCliPath === 'string') {
      await orca.settings.set('orcaCliPath', p.orcaCliPath.trim());
    }
    let nextWarn: number | null = null;
    if (p.contextWarnTokens !== undefined) {
      nextWarn = Math.min(500_000, Math.max(20_000, Math.round(Number(p.contextWarnTokens) || 90_000)));
      await orca.settings.set('contextWarnTokens', nextWarn);
    }
    if (p.contextHighTokens !== undefined) {
      const minHigh = (nextWarn ?? (await readSettings()).contextWarnTokens) + 20_000;
      const nextHigh = Math.min(800_000, Math.max(minHigh, Math.round(Number(p.contextHighTokens) || 160_000)));
      await orca.settings.set('contextHighTokens', nextHigh);
    }
    return await refreshNow(true);
  });

  orca.panels.handle('resetSettings', async () => {
    await orca.settings.set('language', 'auto');
    await orca.settings.set('notifyOnNeedsYou', false);
    await orca.settings.set('notifyOnDone', false);
    await orca.settings.set('onlyBotsDefault', false);
    await orca.settings.set('pollIntervalSeconds', 3);
    await orca.settings.set('orcaCliPath', '');
    await orca.settings.set('contextWarnTokens', 90_000);
    await orca.settings.set('contextHighTokens', 160_000);
    lastStatusBarKey = '';
    lastPostedSnapshotSig = '';
    resetPollTimer(3);
    return await refreshNow(true);
  });

  orca.panels.handle('resetCaches', async (payload: unknown) => {
    const p = (payload || {}) as { scope?: 'dismissed' | 'ignored' | 'all' };
    const scope = p.scope || 'all';
    if (scope === 'dismissed' || scope === 'all') {
      recentClosedAt.clear();
      await purgeLegacyDismissed();
    }
    if (scope === 'ignored' || scope === 'all') {
      ignoredAlertsMap = {};
      await saveIgnoredAlerts();
    }
    if (shouldResetHiddenStale(scope)) {
      hiddenStaleMap = {};
      await saveHiddenStale();
    }
    if (scope === 'all') {
      justCompletedMap = {};
      await saveJustCompleted();
    }
    return await refreshNow(true);
  });

  function compareSemver(a: string, b: string): number {
    const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  function hasLocalSourceDiff(sourceDir: string): boolean {
    const files = ['orca-plugin.json', join('src', 'worker.ts'), join('panel', 'index.html')];
    for (const rel of files) {
      const srcPath = join(sourceDir, rel);
      const curPath = join(RUNNING_PLUGIN_ROOT, rel);
      if (!existsSync(srcPath) || !existsSync(curPath)) continue;
      try {
        if (!readFileSync(srcPath).equals(readFileSync(curPath))) return true;
      } catch {
        // ignore read errors
      }
    }
    return false;
  }

  interface InstalledSelfInfo {
    pluginKey: string;
    version: string;
    status: string;
    isDev: boolean;
    sourceKind: string;
    sourceRef: string;
    resolvedCommit: string | null;
    contentHash: string | null;
  }

  async function inspectInstalledSelf(bin: string): Promise<InstalledSelfInfo | null> {
    try {
      const { stdout } = await execFileAsync(bin, ['plugin', 'list', '--json'], { timeout: 6000 });
      const parsed = JSON.parse(stdout || '{}') as {
        ok?: boolean;
        result?: {
          plugins?: Array<{
            pluginKey?: string;
            version?: string;
            status?: string;
            isDev?: boolean;
            source?: {
              kind?: string;
              reference?: string;
              resolvedCommit?: string | null;
              contentHash?: string | null;
            };
          }>;
        };
      };
      const plugins = parsed?.result?.plugins || [];
      const self = plugins.find((x) => x.pluginKey === resolvedPluginKey)
        || plugins.find((x) => (x.pluginKey || '').endsWith('.bot-radar'))
        || null;
      if (!self?.pluginKey) return null;
      resolvedPluginKey = self.pluginKey;
      return {
        pluginKey: self.pluginKey,
        version: self.version || PLUGIN_VERSION,
        status: self.status || 'running',
        isDev: Boolean(self.isDev),
        sourceKind: self.isDev ? 'dev' : (self.source?.kind || 'unknown'),
        sourceRef: self.source?.reference || '',
        resolvedCommit: self.source?.resolvedCommit || null,
        contentHash: self.source?.contentHash || null,
      };
    } catch {
      return null;
    }
  }

  async function fetchRemoteLatestInfo(repoUrlOrDir: string, isLocalDir: boolean): Promise<{
    remoteUrl: string | null;
    latestTagVersion: string | null;
    remoteHeadCommit: string | null;
    localHeadCommit: string | null;
    localDirty: boolean;
    localAhead: number;
    localBehind: number;
  }> {
    let remoteUrl: string | null = isLocalDir ? null : repoUrlOrDir;
    let localHeadCommit: string | null = null;
    let localDirty = false;
    let localAhead = 0;
    let localBehind = 0;

    if (isLocalDir && existsSync(join(repoUrlOrDir, '.git'))) {
      try {
        const { stdout: urlOut } = await execFileAsync('git', ['-C', repoUrlOrDir, 'remote', 'get-url', 'origin'], { timeout: 3000 });
        if (urlOut.trim()) remoteUrl = urlOut.trim();
      } catch {
        remoteUrl = DEFAULT_UPSTREAM_REPO;
      }
      try {
        const { stdout: headOut } = await execFileAsync('git', ['-C', repoUrlOrDir, 'rev-parse', '--short', 'HEAD'], { timeout: 3000 });
        localHeadCommit = headOut.trim() || null;
      } catch {}
      try {
        const { stdout: stOut } = await execFileAsync('git', ['-C', repoUrlOrDir, 'status', '--porcelain'], { timeout: 3000 });
        localDirty = stOut.trim().length > 0;
      } catch {}
      try {
        await execFileAsync('git', ['-C', repoUrlOrDir, 'fetch', '--quiet', '--tags', 'origin'], { timeout: 8000 });
        const { stdout: abOut } = await execFileAsync('git', ['-C', repoUrlOrDir, 'rev-list', '--left-right', '--count', 'HEAD...@{u}'], { timeout: 3000 });
        const parts = abOut.trim().split(/\s+/);
        localAhead = parseInt(parts[0] || '0', 10) || 0;
        localBehind = parseInt(parts[1] || '0', 10) || 0;
      } catch {}
    }

    const queryTarget = remoteUrl || DEFAULT_UPSTREAM_REPO;
    let latestTagVersion: string | null = null;
    let remoteHeadCommit: string | null = null;
    try {
      const { stdout } = await execFileAsync('git', ['ls-remote', '--heads', '--tags', '--refs', queryTarget], { timeout: 8000 });
      const tags: string[] = [];
      for (const line of stdout.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) continue;
        const [sha, ref] = parts;
        if (ref === 'refs/heads/main' || ref === 'refs/heads/master') {
          if (!remoteHeadCommit || ref === 'refs/heads/main') remoteHeadCommit = sha.slice(0, 7);
        }
        const m = ref.match(/^refs\/tags\/v?(\d+\.\d+\.\d+)$/);
        if (m) tags.push(m[1]);
      }
      if (tags.length > 0) {
        tags.sort((x, y) => compareSemver(y, x));
        latestTagVersion = tags[0];
      }
    } catch {
      // Offline or unreachable remote is non-fatal
    }

    return {
      remoteUrl: queryTarget,
      latestTagVersion,
      remoteHeadCommit,
      localHeadCommit,
      localDirty,
      localAhead,
      localBehind,
    };
  }

  orca.panels.handle('checkUpdate', async () => {
    const s = await readSettings();
    const isEn = resolveWorkerLang(s) === 'en';
    const bin = resolveOrcaCli(s.orcaCliPath);
    const checkedAt = Date.now();
    if (!bin) {
      return {
        ok: false,
        checkedAt,
        pluginKey: resolvedPluginKey || 'local.bot-radar',
        currentVersion: PLUGIN_VERSION,
        sourceKind: 'unknown',
        sourceRef: '',
        hasUpdate: false,
        canRunUpdate: false,
        summary: isEn ? 'Orca CLI not found; configure the path below and retry' : '未找到 Orca CLI，请在下方填写路径后重试',
        error: 'Orca CLI not found',
      };
    }

    const self = await inspectInstalledSelf(bin);
    const pluginKey = self?.pluginKey || resolvedPluginKey || 'local.bot-radar';
    const currentVersion = self?.version || PLUGIN_VERSION;
    const sourceKind = self?.sourceKind || 'unknown';
    const sourceRef = self?.sourceRef || '';

    let localVersion: string | null = null;
    let localChanged = false;
    if ((sourceKind === 'local-path' || sourceKind === 'dev') && sourceRef && existsSync(join(sourceRef, 'orca-plugin.json'))) {
      try {
        const manifest = JSON.parse(readFileSync(join(sourceRef, 'orca-plugin.json'), 'utf8')) as { version?: string };
        localVersion = manifest.version || null;
      } catch {}
      localChanged = hasLocalSourceDiff(sourceRef);
    }

    const isLocalDir = (sourceKind === 'local-path' || sourceKind === 'dev') && Boolean(sourceRef && existsSync(sourceRef));
    const remoteRepoHint = sourceKind === 'git' && sourceRef ? sourceRef : DEFAULT_UPSTREAM_REPO;
    const remoteInfo = await fetchRemoteLatestInfo(isLocalDir ? sourceRef : remoteRepoHint, isLocalDir);

    let hasUpdate = false;
    let updateSource: 'local' | 'remote' | 'catalog' | 'none' = 'none';
    let targetVersion: string | null = null;
    let summary = isEn ? `Up to date (v${currentVersion})` : `已是最新版本 (v${currentVersion})`;

    if (sourceKind === 'local-path' || sourceKind === 'dev') {
      if (localVersion && compareSemver(localVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'local';
        targetVersion = localVersion;
        summary = isEn
          ? `New local version v${localVersion} (installed v${currentVersion}); ready to update`
          : `本地源码有新版本 v${localVersion}（当前 v${currentVersion}），可一键更新`;
      } else if (localChanged) {
        hasUpdate = true;
        updateSource = 'local';
        targetVersion = localVersion || currentVersion;
        summary = isEn
          ? 'Local source has changes vs running copy; ready to sync'
          : '本地源码已修改（与运行中副本有差异），可一键同步更新';
      } else if (remoteInfo.localBehind > 0) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.latestTagVersion || remoteInfo.remoteHeadCommit;
        summary = isEn
          ? `Remote is ${remoteInfo.localBehind} commit${remoteInfo.localBehind === 1 ? '' : 's'} ahead; ready to pull & update`
          : `远程仓库领先 ${remoteInfo.localBehind} 个提交，可拉取并更新`;
      } else if (remoteInfo.latestTagVersion && compareSemver(remoteInfo.latestTagVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.latestTagVersion;
        summary = isEn
          ? `New remote release v${remoteInfo.latestTagVersion} (installed v${currentVersion})`
          : `远端发布新版本 v${remoteInfo.latestTagVersion}（当前 v${currentVersion}）`;
      } else if (remoteInfo.localAhead > 0) {
        summary = isEn
          ? `Up to date (v${currentVersion} · ${remoteInfo.localAhead} ahead of remote)`
          : `已是最新版本 (v${currentVersion} · 本地领先远端 ${remoteInfo.localAhead} 提交)`;
      }
    } else if (sourceKind === 'git') {
      const installedShort = self?.resolvedCommit ? self.resolvedCommit.slice(0, 7) : null;
      if (remoteInfo.latestTagVersion && compareSemver(remoteInfo.latestTagVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.latestTagVersion;
        summary = isEn
          ? `New version v${remoteInfo.latestTagVersion} available (installed v${currentVersion})`
          : `发现新版本 v${remoteInfo.latestTagVersion}（当前 v${currentVersion}），可立即更新`;
      } else if (remoteInfo.remoteHeadCommit && installedShort && remoteInfo.remoteHeadCommit !== installedShort) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.remoteHeadCommit;
        summary = isEn
          ? `New commits available (${installedShort} → ${remoteInfo.remoteHeadCommit})`
          : `仓库有新提交 (${installedShort} → ${remoteInfo.remoteHeadCommit})，可立即更新`;
      }
    } else if (sourceKind === 'catalog') {
      if (remoteInfo.latestTagVersion && compareSemver(remoteInfo.latestTagVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'catalog';
        targetVersion = remoteInfo.latestTagVersion;
        summary = isEn
          ? `New version v${remoteInfo.latestTagVersion} available (installed v${currentVersion})`
          : `发现新版本 v${remoteInfo.latestTagVersion}（当前 v${currentVersion}），可尝试更新`;
      }
    }

    return {
      ok: true,
      checkedAt,
      pluginKey,
      currentVersion,
      sourceKind,
      sourceRef,
      installedCommit: self?.resolvedCommit ? self.resolvedCommit.slice(0, 7) : null,
      localVersion,
      localChanged,
      localDirty: remoteInfo.localDirty,
      localAhead: remoteInfo.localAhead,
      localBehind: remoteInfo.localBehind,
      remoteVersion: remoteInfo.latestTagVersion,
      remoteCommit: remoteInfo.remoteHeadCommit,
      localHeadCommit: remoteInfo.localHeadCommit,
      hasUpdate,
      updateSource,
      targetVersion,
      canRunUpdate: sourceKind !== 'unknown',
      summary,
    };
  });

  orca.panels.handle('runUpdate', async () => {
    const s = await readSettings();
    const isEn = resolveWorkerLang(s) === 'en';
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin) {
      return { ok: false, error: isEn ? 'Orca CLI not found; configure its path in Settings' : '未找到 Orca CLI，请在设置中配置路径' };
    }

    const self = await inspectInstalledSelf(bin);
    const pluginKey = self?.pluginKey || resolvedPluginKey || 'local.bot-radar';
    const prevVersion = self?.version || PLUGIN_VERSION;
    const sourceKind = self?.sourceKind || 'unknown';
    const sourceRef = self?.sourceRef || '';

    let pulledRemote = false;
    if (sourceKind === 'local-path' && sourceRef && existsSync(join(sourceRef, '.git'))) {
      try {
        const { stdout: stOut } = await execFileAsync('git', ['-C', sourceRef, 'status', '--porcelain'], { timeout: 3000 });
        if (!stOut.trim()) {
          await execFileAsync('git', ['-C', sourceRef, 'fetch', '--quiet', '--tags', 'origin'], { timeout: 8000 });
          const { stdout: abOut } = await execFileAsync('git', ['-C', sourceRef, 'rev-list', '--left-right', '--count', 'HEAD...@{u}'], { timeout: 3000 });
          const parts = abOut.trim().split(/\s+/);
          const ahead = parseInt(parts[0] || '0', 10) || 0;
          const behind = parseInt(parts[1] || '0', 10) || 0;
          if (ahead === 0 && behind > 0) {
            await execFileAsync('git', ['-C', sourceRef, 'pull', '--ff-only', 'origin'], { timeout: 15000 });
            pulledRemote = true;
          }
        }
      } catch {
        // Non-fatal: continue reinstalling from local folder
      }
    }

    const args = self?.isDev && sourceRef
      ? ['plugin', 'dev', 'reload', sourceRef, '--json']
      : ['plugin', 'update', pluginKey, '--json'];

    try {
      const { stdout } = await execFileAsync(bin, args, { timeout: 30000 });
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(stdout || '{}'); } catch {}
      const resultObj = (parsed.result || parsed) as Record<string, unknown>;
      const newVersion = String(resultObj.version || resultObj.newVersion || prevVersion);
      return {
        ok: true,
        updated: true,
        pulledRemote,
        pluginKey,
        previousVersion: prevVersion,
        newVersion,
        message: isEn
          ? (pulledRemote
              ? `Pulled latest code and updated plugin (${pluginKey} v${newVersion})`
              : `Plugin updated to latest (${pluginKey} v${newVersion})`)
          : (pulledRemote
              ? `已拉取最新代码并更新插件 (${pluginKey} v${newVersion})`
              : `插件已更新至最新 (${pluginKey} v${newVersion})`),
      };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      const raw = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`;
      let parsedErr: Record<string, unknown> | null = null;
      try {
        if (e.stdout && e.stdout.trim().startsWith('{')) parsedErr = JSON.parse(e.stdout.trim());
      } catch {}

      const errObj = parsedErr?.error as { code?: string; message?: string; data?: { approvalFingerprint?: string } } | undefined;
      const errCode = String(errObj?.code || '').trim().toLowerCase();
      const rawDataFp = typeof errObj?.data?.approvalFingerprint === 'string' ? errObj.data.approvalFingerprint.trim() : '';
      const structuredFp = /^ap1-[a-f0-9]+$/i.test(rawDataFp) ? rawDataFp : null;
      const approvalRequired =
        e.code === 3 || errCode === 'approval_required' || errCode === 'approval_stale' || Boolean(structuredFp);
      if (approvalRequired) {
        const fp = structuredFp || (raw.match(/ap1-[a-f0-9]+/i)?.[0] ?? null);
        const approveCommand = fp
          ? `orca plugin update ${pluginKey} --approve ${fp}`
          : `orca plugin update ${pluginKey}`;
        return {
          ok: false,
          approvalRequired: true,
          approveCommand,
          error: isEn
            ? 'This version changes permissions; run the approval command in a terminal to update.'
            : '新版本包含权限或能力变更，需在终端执行一次授权命令确认后才能更新。',
        };
      }

      const errMsg = String(
        errObj?.message
        || e.stderr?.trim()
        || e.message
        || (isEn ? 'Update failed' : '更新失败')
      ).slice(0, 260);
      return {
        ok: false,
        error: errMsg,
      };
    }
  });

  orca.panels.handle('copyToClipboard', async (payload: unknown) => {
    const isEn = resolveWorkerLang() === 'en';
    const p = (payload || {}) as { text?: string };
    const text = typeof p.text === 'string' ? p.text : '';
    if (!text) return { ok: false, error: isEn ? 'Nothing to copy' : '没有可复制的内容' };

    const writeViaSpawn = (cmd: string, args: string[]): Promise<boolean> =>
      new Promise((resolve) => {
        try {
          const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            resolve(ok);
          };
          const timer = setTimeout(() => {
            try { child.kill(); } catch {}
            finish(false);
          }, 3000);
          child.on('error', () => {
            clearTimeout(timer);
            finish(false);
          });
          child.on('close', (code: number | null) => {
            clearTimeout(timer);
            finish(code === 0);
          });
          child.stdin.end(text, 'utf8');
        } catch {
          resolve(false);
        }
      });

    if (process.platform === 'darwin') {
      const ok = await writeViaSpawn('pbcopy', []);
      return ok ? { ok: true } : { ok: false, error: isEn ? 'pbcopy failed to write clipboard' : 'pbcopy 写入剪贴板失败' };
    }
    if (process.platform === 'win32') {
      const ok = await writeViaSpawn('clip', []);
      return ok ? { ok: true } : { ok: false, error: isEn ? 'clip failed to write clipboard' : 'clip 写入剪贴板失败' };
    }
    const okWl = await writeViaSpawn('wl-copy', []);
    if (okWl) return { ok: true };
    const okXclip = await writeViaSpawn('xclip', ['-selection', 'clipboard']);
    return okXclip ? { ok: true } : { ok: false, error: isEn ? 'Failed to write clipboard' : '剪贴板写入失败' };
  });

  orca.commands.register('botRadar.refresh', async () => {
    const snap = await refreshNow(true);
    const isEn = resolveWorkerLang(snap.settings) === 'en';
    return isEn
      ? `Refreshed: ${snap.counts.needsYou} needs you · ${snap.counts.working} active · ${snap.counts.closable} closable`
      : `已刷新：${snap.counts.needsYou} 待确认 · ${snap.counts.working} 进行中 · ${snap.counts.closable} 可安全关闭`;
  });

  orca.commands.register('botRadar.focusNextNeedsYou', async () => {
    const snap = await refreshNow(true);
    const isEn = resolveWorkerLang(snap.settings) === 'en';
    const target = snap.entries.find((e) => e.bucket === 'needs_you')
      || snap.entries.find((e) => e.bucket === 'closable');
    if (!target) return isEn ? 'No chats need confirmation or cleanup.' : '当前没有待确认或可关闭的对话。';
    await focusEntry(
      target.workspaceId,
      target.terminalId,
      target.sessionId,
      target.botName,
      target.isBot,
      false,
      Boolean(target.isDispatchedWorker)
    );
    return isEn ? `Focused ${target.name}` : `已跳转到 ${target.name}`;
  });

  orca.commands.register('botRadar.toggleNotify', async () => {
    const s = await readSettings();
    const isEn = resolveWorkerLang(s) === 'en';
    const next = !(s.notifyOnNeedsYou || s.notifyOnDone);
    await orca.settings.set('notifyOnNeedsYou', next);
    await orca.settings.set('notifyOnDone', next);
    await refreshNow();
    return isEn
      ? (next ? 'Bot desktop notifications enabled' : 'Bot desktop notifications muted')
      : (next ? '已开启 Bot 桌面通知' : '已关闭 Bot 桌面通知');
  });

  orca.commands.register('botRadar.clearRead', async () => {
    const fresh = await refreshNow(true);
    const s = await readSettings();
    const isEn = resolveWorkerLang(s) === 'en';
    const bin = resolveOrcaCli(s.orcaCliPath);
    const targets = fresh.entries.filter(
      (e) => evaluateEntryCloseGuard(e, { allowInterrupted: false, lang: isEn ? 'en' : 'zh' }).allowed
    );
    let closedCount = 0;

    // 1. Native Bot chats batch close
    const byBot = new Map<string, RadarEntry[]>();
    for (const t of targets) {
      if (t.closeStrategy === 'bot_chat_native' && t.botName && t.sessionId) {
        const arr = byBot.get(t.botName) || [];
        arr.push(t);
        byBot.set(t.botName, arr);
      }
    }
    if (bin) {
      await mapWithConcurrency(Array.from(byBot.entries()), 6, async ([bName, list]) => {
        const sids = list.map((x) => normalizeSessionUuid(x.sessionId)).filter((id): id is string => Boolean(id));
        const res = await closeBotChatsNativeForWorker(bin, bName, sids, latestBotHomeChatIds.get(bName));
        for (const x of list) {
          const sid = normalizeSessionUuid(x.sessionId);
          if (sid && res.closedIds.has(sid)) {
            closedCount++;
            markRecentlyClosed(x.key, x.sessionId);
          }
        }
      });
    }

    // 2. Native worker-release & terminal close (concurrent)
    const nativeOthers = targets.filter(
      (t) =>
        (t.closeStrategy === 'worker_release_native' && bin && t.dispatchId) ||
        (t.closeStrategy === 'terminal_native' && t.terminalId && isLivePtyTerminalHandle(t.terminalId))
    );
    await mapWithConcurrency(nativeOthers, 6, async (t) => {
      if (t.closeStrategy === 'worker_release_native' && bin && t.dispatchId) {
        const rel = await releaseWorkerNative(bin, t.dispatchId, t.sessionId);
        if (rel.ok) {
          closedCount++;
          markRecentlyClosed(t.key, t.sessionId);
        }
      } else if (t.closeStrategy === 'terminal_native' && t.terminalId && isLivePtyTerminalHandle(t.terminalId)) {
        if (await closeTerminalOnly(t.terminalId)) {
          closedCount++;
          markRecentlyClosed(t.key, t.sessionId);
        }
      }
    });

    await refreshNow(true);
    return isEn
      ? (closedCount > 0 ? `Closed ${closedCount} completed chat${closedCount === 1 ? '' : 's'}/tab${closedCount === 1 ? '' : 's'}` : 'No completed chats available to close')
      : (closedCount > 0 ? `已原生关闭 ${closedCount} 条已完成对话/标签` : '当前没有可原生关闭的已完成会话');
  });

  void (async () => {
    await loadHostLocale();
    await loadJustCompleted();
    await purgeLegacyDismissed();
    await loadIgnoredAlerts();
    await loadHiddenStale();
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (bin) void inspectInstalledSelf(bin);
    await refreshNow();
    if (!disposed) resetPollTimer(s.pollIntervalSeconds);
  })();

  return {
    dispose() {
      disposed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (keepPanelTimer) clearTimeout(keepPanelTimer);
      clearFocusVerifyTimers();
      dAgent.dispose();
      dWsChanged.dispose();
      dWsCreated.dispose();
      dWsRemoved.dispose();
      dSettings.dispose();
    },
  };
}

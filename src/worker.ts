import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { OrcaWorkerApi } from 'orca/worker';

const execFileAsync = promisify(execFile);
const DEFAULT_UPSTREAM_REPO = 'https://github.com/silaswei-io/orca-bot-radar.git';
const RUNNING_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type BucketKind = 'interrupted' | 'needs_you' | 'working' | 'just_done' | 'closable' | 'home_idle';
export type ContextLevel = 'ok' | 'warn' | 'high' | 'critical';

export interface RadarEntry {
  key: string;
  workspaceId: string;
  terminalId: string | null;
  sessionId: string | null;
  name: string;
  botName: string | null;
  project: string;
  isBot: boolean;
  isHome: boolean;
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
  contextTokens?: number | null;
  contextWindow?: number | null;
  contextPercent?: number | null;
  contextLevel?: ContextLevel | null;
  lastCompactedAt?: number | null;
  justCompacted?: boolean;
}

export interface RadarSettings {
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
  counts: {
    interrupted: number;
    needsYou: number;
    working: number;
    waiting: number;
    closable: number;
    closableDirect: number;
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
const JUST_COMPLETED_TTL_MS = 24 * 60 * 60 * 1000;
const JUST_DONE_FRESH_MS = 15 * 60 * 1000;
const NOTIFY_COOLDOWN_MS = 30 * 1000;
const BOT_ITEMS_CACHE_TTL_MS = 10 * 1000;
const CONTEXT_METRICS_CACHE_TTL_MS = 4 * 1000;
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionContextMetric {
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

function resolveOrcaSessionDbPath(): string {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'orca', 'agent-session-domain.db');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'orca', 'agent-session-domain.db');
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(xdg, 'orca', 'agent-session-domain.db');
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

async function queryOrcaSessionDbRows(sql: string): Promise<Record<string, unknown>[] | null> {
  const dbPath = resolveOrcaSessionDbPath();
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
  just_done: 3,
  closable: 4,
  home_idle: 5,
};

const MODEL_ERROR_RE = /(rate.?limit|quota.?exceeded|insufficient_quota|429\b|502\b|503\b|504\b|overloaded|context_length_exceeded|token.?limit|timed?\s*out|econnreset|socket hang up|unexpected eof|api\s*error|internal server error|bad gateway|service unavailable|stream\s*(error|interrupted|aborted)|模型响应异常|额度不足|配额耗尽|请求超时|连接中断|生成中断)/i;

export function detectInterruptReason(params: {
  rawState: string;
  outcome?: string | null;
  interrupted?: boolean;
  lastMessage?: string;
  rawLastMessage?: string | null;
  prompt?: string | null;
  isHome?: boolean;
}): string | null {
  const s = (params.rawState || '').toLowerCase();
  if (s === 'working' || s === 'running' || s === 'blocked' || s === 'waiting' || s === 'permission') {
    return null;
  }
  const out = (params.outcome || '').toLowerCase();
  // User-initiated Stop/Cancel is intentional, never classify as an error
  if (out === 'cancellation' || out === 'cancelled' || out === 'canceled') return null;
  if (out === 'failure') return '执行失败';
  if (out === 'interruption') return '会话中断';
  if (params.interrupted) return '会话异常中断';
  // Confirmed normal completion — never misclassify technical replies mentioning "502"/"timeout" etc.
  if (out === 'success') return null;

  const msg = (params.lastMessage || '').trim();
  if (msg && MODEL_ERROR_RE.test(msg)) {
    return '模型/接口响应异常';
  }

  // Intentional silent finish (e.g. multi-bot reply ending with NO_REPLY) is not an empty-reply interruption
  const rawTrim = (params.rawLastMessage || '').trim();
  if (rawTrim === 'NO_REPLY') return null;

  // Non-home chat stopped in `done` with zero assistant reply and non-trivial prompt, while outcome is not confirmed success
  const p = (params.prompt || '').trim();
  if (!params.isHome && s === 'done' && !msg && p && p !== 'Getting set up') {
    return '无回复异常中断';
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

function cleanHumanPrompt(text: string | null | undefined, maxLen = 140): string {
  if (!text) return '';
  // Strip any system/orca metadata blocks or leading tags if present
  const stripped = text
    .replace(/\[(?:Orca|Your MEMORY\.md)[^\]]*\][\s\S]*?>>>\s*/g, '')
    .replace(/\[(?:Orca|Your MEMORY\.md)[^\]]*\]\s*/g, '')
    .replace(/\[Image #\d+\]\s*/g, '[图片] ')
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
  const DISMISSED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  let justCompletedMap: Record<string, number> = {};
  let dismissedMap: Record<string, number> = {};
  let ignoredAlertsMap: Record<string, number> = {};
  const latestBotHomeChatIds = new Map<string, string>();
  const originDelegatorCache = new Map<string, { parentSid: string | null; fetchedAt: number }>();
  const ORIGIN_NULL_TTL_MS = 15_000;
  const proseFallbackCache = new Map<string, { fetchedAt: number; text: string }>();
  let botItemsCache: { fetchedAt: number; byBot: Map<string, BotItemMeta[]> } | null = null;
  let contextMetricsCache: { fetchedAt: number; key: string; bySession: Map<string, SessionContextMetric> } | null = null;
  let lastOpenAgentsMap: Map<string, OpenAgentItem> | null = null;
  let lastWorktreePsItems: PsWorktree[] | null = null;
  const lastBotChatsByBot = new Map<string, BotChatMeta[]>();
  let lastPostedSnapshotSig = '';
  let lastStatusBarKey = '';
  let resolvedPluginKey: string | null = null;
  let keepPanelTimer: ReturnType<typeof setTimeout> | null = null;
  let keepPanelInFlight: Promise<boolean> | null = null;
  let focusInFlightCount = 0;
  let reopenRequestedDuringFocus = false;
  let focusVerifySeq = 0;
  let focusVerifyDone = true;
  let focusVerifyProbeTimer1: ReturnType<typeof setTimeout> | null = null;
  let focusVerifyProbeTimer2: ReturnType<typeof setTimeout> | null = null;
  let focusVerifyTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let activeFocusVerifyProbe: { seq: number; probe: number } | null = null;
  const PLUGIN_VERSION = '2.8.3';
  let latestSnapshot: RadarSnapshot = {
    version: PLUGIN_VERSION,
    updatedAt: Date.now(),
    counts: {
      interrupted: 0,
      needsYou: 0,
      working: 0,
      waiting: 0,
      closable: 0,
      closableDirect: 0,
      justCompleted: 0,
      homeIdle: 0,
      totalBots: 0,
      heavyContext: 0,
      maxContextTokens: 0,
    },
    platform: process.platform,
    entries: [],
    settings: {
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
    force = false
  ): Promise<Map<string, SessionContextMetric>> {
    const validIds = Array.from(
      new Set(
        sessionIds
          .map((s) => s.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase())
          .filter((s) => SESSION_UUID_RE.test(s))
      )
    ).sort();
    if (validIds.length === 0) return new Map();

    const cacheKey = validIds.join(',');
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
             CAST(json_extract(record_json, '$.createdAt') AS INTEGER) AS created_at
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
    for (const row of humanPromptRows || []) {
      const sid = String(row.session_id || '').toLowerCase();
      if (!sid || lastHumanPromptBySid.has(sid)) continue;
      const cleaned = cleanHumanPrompt(typeof row.txt === 'string' ? row.txt : '', 140);
      if (cleaned) lastHumanPromptBySid.set(sid, cleaned);
    }

    const sessionCreatedBySid = new Map<string, number>();
    for (const row of createdRows || []) {
      const sid = String(row.session_id || '').toLowerCase();
      const ts = Number(row.created_at);
      if (sid && Number.isFinite(ts) && ts > 0) {
        sessionCreatedBySid.set(sid, ts);
      }
    }

    const latestTurnBySid = new Map<string, { ordinal: number; tokens: number; windowTokens: number | null }>();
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

      if (!latestTurnBySid.has(sid)) {
        const parsed = parseContextUsageJson(typeof row.cu === 'string' ? row.cu : null);
        if (parsed) {
          latestTurnBySid.set(sid, {
            ordinal: Number(row.ordinal) || 0,
            tokens: parsed.tokens,
            windowTokens: parsed.windowTokens,
          });
        }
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

    const bySession = new Map<string, SessionContextMetric>();
    for (const sid of validIds) {
      const turn = latestTurnBySid.get(sid);
      const cmp = latestCompactBySid.get(sid);
      const timing = timingBySid.get(sid);
      const createdAt = sessionCreatedBySid.get(sid) ?? null;
      const lastHumanPrompt = lastHumanPromptBySid.get(sid) ?? null;
      if (!turn && !cmp && !timing && createdAt === null && !lastHumanPrompt) continue;

      const baseTiming = {
        sessionCreatedAt: createdAt,
        firstTurnStartedAt: timing?.firstTurnStartedAt ?? null,
        lastTurnStartedAt: timing?.lastTurnStartedAt ?? null,
        lastTurnCompletedAt: timing?.lastTurnCompletedAt ?? null,
        lastTurnDurationMs: timing?.lastTurnDurationMs ?? null,
        totalActiveDurationMs: timing && timing.totalActiveDurationMs > 0 ? timing.totalActiveDurationMs : null,
        turnCount: timing?.turnCount ?? 0,
        lastHumanPrompt,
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

  async function fetchSessionOriginDelegators(sessionIds: string[]): Promise<Map<string, string | null>> {
    const cleanIds = Array.from(
      new Set(
        sessionIds
          .map((s) => s.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase())
          .filter((s) => SESSION_UUID_RE.test(s))
      )
    );
    const now = Date.now();
    const uncached = cleanIds.filter((id) => {
      const cached = originDelegatorCache.get(id);
      if (!cached) return true;
      if (cached.parentSid !== null) return false;
      return now - cached.fetchedAt >= ORIGIN_NULL_TTL_MS;
    });
    if (uncached.length > 0) {
      const inList = uncached.map((id) => `'${id}'`).join(',');
      // Inspect ONLY each session's very first visible user message:
      // a human-initiated chat starts with a normal prompt (NO `From: ORCA_SESSION_ID:`) and must NEVER be mis-parented under a sub-bot that later replies to it!
      const sql = `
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
               substr(json_extract(j.payload_json, '$.body.blocks[0].text'), 1, 360) AS txt
        FROM first_user f
        JOIN journal_items j ON j.session_id = f.session_id AND j.epoch = f.epoch AND j.ordinal = f.first_ord
      `;
      const rows = await queryOrcaSessionDbRows(sql);
      if (rows !== null) {
        const found = new Map<string, string>();
        for (const row of rows) {
          const sid = String(row.session_id || '').toLowerCase();
          if (!sid || found.has(sid)) continue;
          const txt = typeof row.txt === 'string' ? row.txt : '';
          if (!txt || !txt.trimStart().startsWith('──── From:') || isReplyOrStatusPrompt(txt)) continue;
          const parentUid = extractSessionUuid(txt);
          if (parentUid && parentUid !== sid) {
            found.set(sid, parentUid);
          }
        }
        const fetchedAt = Date.now();
        for (const id of uncached) {
          originDelegatorCache.set(id, { parentSid: found.get(id) ?? null, fetchedAt });
        }
        // Keep cache bounded on long-running workers
        if (originDelegatorCache.size > 600) {
          const cutoff = fetchedAt - 7 * 24 * 60 * 60 * 1000;
          for (const [k, v] of originDelegatorCache.entries()) {
            if (v.fetchedAt < cutoff) originDelegatorCache.delete(k);
          }
        }
      }
    }
    const out = new Map<string, string | null>();
    for (const id of cleanIds) {
      const cached = originDelegatorCache.get(id);
      if (cached) out.set(id, cached.parentSid);
    }
    return out;
  }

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
      const cancelledPairs = new Set<string>();
      const originByChildSid = new Map<string, string>();

      // Inbox returns newest-first; scan oldest-first for true origin & cancellation tracking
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
          const subjBody = `${m?.subject || ''} ${m?.body || ''}`;
          if (typ === 'handoff' && /撤回|取消|停止|stop|cancel/i.test(subjBody)) {
            cancelledPairs.add(`${fromSid}->${toSid}`);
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
          (!toSid || !cancelledPairs.has(`${fromSid}->${toSid}`)) &&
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

  async function loadDismissed(): Promise<void> {
    try {
      const saved = await orca.storage.get(DISMISSED_STORAGE_KEY);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        dismissedMap = saved as Record<string, number>;
      }
    } catch {
      dismissedMap = {};
    }
  }

  async function saveDismissed(): Promise<void> {
    const cutoff = Date.now() - DISMISSED_TTL_MS;
    const pruned: Record<string, number> = {};
    for (const [k, ts] of Object.entries(dismissedMap)) {
      if (typeof ts === 'number' && ts >= cutoff) pruned[k] = ts;
    }
    dismissedMap = pruned;
    try {
      await orca.storage.set(DISMISSED_STORAGE_KEY, pruned);
    } catch {
      // ignore
    }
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
    const cutoff = Date.now() - DISMISSED_TTL_MS;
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

  function isActivelyWorkingEntry(e: RadarEntry): boolean {
    return e.bucket === 'working' && !e.waitingOnChildren && e.itemStatus !== 'waiting';
  }

  function isSystemMaintenanceChat(e: RadarEntry): boolean {
    const t = `${e.title || ''} ${e.lastHumanPrompt || ''}`.trim();
    return /^Tidy-up:/i.test(t) || /^memory tidy/i.test(t);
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

      // If a task is working, waiting on children, needs attention, interrupted, or is a delegated/system chat, clear any stale just-completed badge
      if (
        (e.bucket === 'working' ||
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

      if (e.bucket === 'interrupted' && settings.notifyOnNeedsYou) {
        lastNotifyAt.set(e.key, now);
        await orca.host.call('notifications.show', {
          title: `⚠️ ${e.name} 异常中断`,
          body: `${e.interruptReason || '模型/会话异常'}：${e.lastMessage || e.title}`,
        }).catch(() => {});
      } else if (e.bucket === 'needs_you' && settings.notifyOnNeedsYou) {
        lastNotifyAt.set(e.key, now);
        await orca.host.call('notifications.show', {
          title: `🤖 ${e.name} 需要你确认`,
          body: e.lastMessage || e.title || '等待你的确认或授权',
        }).catch(() => {});
      } else if (isTopLevelBotChat && prev === 'working' && e.bucket === 'just_done' && settings.notifyOnDone) {
        lastNotifyAt.set(e.key, now);
        await orca.host.call('notifications.show', {
          title: `✅ ${e.name} 任务刚完成`,
          body: e.lastMessage || e.title || '上次进行中的任务已转为完成，点击查看结果',
        }).catch(() => {});
      }
    }

    if (changedJustCompleted) {
      await saveJustCompleted();
    }
    return changedJustCompleted;
  }

  async function updateStatusBar(snapshot: RadarSnapshot): Promise<void> {
    const { interrupted, needsYou, working, waiting, closable, justCompleted, heavyContext, maxContextTokens } = snapshot.counts;
    const now = Date.now();
    const freshJustDone = snapshot.entries.filter((e) => {
      if (e.bucket !== 'just_done') return false;
      const doneAt = e.lastTurnCompletedAt || e.justCompletedAt || e.updatedAt || 0;
      return doneAt > 0 && now - doneAt < JUST_DONE_FRESH_MS;
    }).length;
    const doneLabel = freshJustDone > 0 ? '刚完成' : '待看完成';
    let text = '全员空闲';

    if (interrupted > 0) {
      text = justCompleted > 0 ? `${interrupted} 异常 · ${justCompleted} ${doneLabel}` : `${interrupted} 异常中断`;
    } else if (needsYou > 0) {
      text = working > 0 ? `${needsYou} 待确认 · ${working} 工作中` : `${needsYou} 待确认`;
    } else if (justCompleted > 0) {
      text = working > 0 ? `${justCompleted} ${doneLabel} · ${working} 工作中` : `${justCompleted} ${doneLabel}`;
    } else if (working > 0) {
      text = closable > 0 ? `${working} 工作中 · ${closable} 可关闭` : `${working} 工作中`;
    } else if (waiting > 0) {
      text = `${waiting} 等待回流`;
    } else if (closable > 0) {
      text = `${closable} 可关闭`;
    }

    const ctxTip =
      heavyContext > 0
        ? ` | 重上下文: ${heavyContext}（最高 ${formatContextTokensShort(maxContextTokens)}）`
        : '';
    const waitTip = waiting > 0 ? ` | 等待回流: ${waiting}` : '';
    const tooltip = `Bot 工作台 — 异常: ${interrupted} | 待确认: ${needsYou} | 工作中: ${working}${waitTip} | 未读完成: ${justCompleted} | 可关闭: ${closable}${ctxTip}（点击刷新）`;
    const sbKey = `${text}|${tooltip}`;
    if (sbKey === lastStatusBarKey) return;
    lastStatusBarKey = sbKey;
    await orca.host.call('statusBar.update', {
      id: 'bot-radar-status',
      icon: 'bot',
      text,
      tone: 'neutral',
      tooltip,
      visible: true,
    }).catch(() => {});
  }

  async function doRefresh(forceItems = false): Promise<RadarSnapshot> {
    const settings = await readSettings();
    const [wsResult, psResult, openAgentsMap] = await Promise.all([
      orca.host.call('workspace.list', { includeStatus: true }).catch(() => ({
        workspaces: [],
        truncated: false,
      })),
      fetchWorktreePs(settings.orcaCliPath),
      fetchOpenAgents(settings.orcaCliPath),
    ]);

    const psByPath = new Map<string, PsWorktree>();
    const psById = new Map<string, PsWorktree>();
    const sessionToBotName = new Map<string, string>();
    const botNamesSet = new Set<string>();

    for (const wt of psResult.items) {
      const normWtPath = normalizeFsPath(wt.path);
      if (normWtPath) psByPath.set(normWtPath, wt);
      if (wt.worktreeId) psById.set(wt.worktreeId, wt);
      if (wt.botHome && wt.bot) botNamesSet.add(wt.bot);
      const ownerName = wt.bot || wt.displayName || '';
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
    for (const w of wsList) {
      wsById.set(w.id, w);
      const normWPath = normalizeFsPath(w.path);
      if (normWPath) wsByPath.set(normWPath, w);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      if (ps?.worktreeId) wsByPsWorktreeId.set(ps.worktreeId, w);
      if (looksLikeBotHome(w.path, w.project, ps?.botHome)) {
        botNamesSet.add(ps?.bot || w.name);
      }
    }

    // Fetch exact Bot chat metadata, open Bot Items & live orchestration inbox in parallel
    const botNamesArr = Array.from(botNamesSet);
    const openSidsSet = openAgentsMap ? new Set(openAgentsMap.keys()) : null;
    const [chatMetaMap, botItemsByBot, orchInbox] = await Promise.all([
      fetchBotChatsMeta(settings.orcaCliPath, botNamesArr),
      fetchBotItems(settings.orcaCliPath, botNamesArr, forceItems),
      fetchOrchestrationInboxState(settings.orcaCliPath, openSidsSet, forceItems),
    ]);

    const activeWorkspaces = wsList.filter((w) => {
      const normWPath = normalizeFsPath(w.path);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      const isBot = looksLikeBotHome(w.path, w.project, ps?.botHome);
      const st = w.status?.state;
      return isBot || Boolean(ps?.agents?.length) || st === 'working' || st === 'permission' || st === 'done' || w.status?.unread;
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

    await Promise.all(
      activeWorkspaces.slice(0, 25).map(async (w) => {
        try {
          const res = await orca.host.call('agents.list', { workspaceId: w.id });
          if (res?.agents?.length) agentsByWorkspace.set(w.id, res.agents);
        } catch {
          // ignore
        }
      })
    );

    const entries: RadarEntry[] = [];
    const globalSeenSessions = new Set<string>();
    const now = Date.now();

    for (const w of wsList) {
      const normWPath = normalizeFsPath(w.path);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      const wPath = normWPath || normalizeFsPath(ps?.path);
      const isBot = looksLikeBotHome(w.path, w.project, ps?.botHome);
      const displayName = isBot
        ? (ps?.bot || ps?.displayName || w.name || 'Bot')
        : (w.name || w.branch || ps?.displayName || '工作区');
      const botName = isBot ? displayName : (ps?.bot || null);
      const projectName = w.project || ps?.repo || (isBot ? 'Bots' : '工作区');

      const hostAgents = agentsByWorkspace.get(w.id) || [];
      const psAgents = ps?.agents || [];
      const wsLiveEvents = Array.from(liveEvents.values()).filter(
        (ev) => ev.workspaceListId === w.id || ev.workspaceId === w.id
      );

      const seenSessions = new Set<string>();
      const seenKeys = new Set<string>();

      for (const pa of psAgents) {
        const sid = pa.orcaSessionId ? pa.orcaSessionId.toLowerCase() : null;
        if (sid && (seenSessions.has(sid) || globalSeenSessions.has(sid))) continue;

        const chatMeta = sid ? chatMetaMap.get(sid) : undefined;
        // Skip chats already closed in Orca or no longer open in `orca agent list`
        if (chatMeta?.closed) continue;
        if (sid && openAgentsMap && !openAgentsMap.has(sid)) continue;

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
        const psState = (openAg?.state || pa.state || 'done').toLowerCase();
        // Use strictly per-session timestamps to prevent one active chat from polluting sibling chats' updatedAt
        const sessionUpdated = Math.max(
          openAg?.updatedAt || 0,
          pa.updatedAt || 0,
          pa.lastActivityAt || 0,
          chatMeta?.lastActivityAt || 0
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
        const isHome = Boolean(chatMeta?.home);
        const isActiveState =
          rawState === 'working' ||
          rawState === 'running' ||
          rawState === 'blocked' ||
          rawState === 'waiting' ||
          rawState === 'permission';
        // Side chats always preserve delegation origin; Home Chats also detect active delegation when currently running/blocked for another Bot
        const fromUuid = !isHome || isActiveState ? extractDelegatorSessionUuid(pa.prompt, pa.parentPaneKey) : null;
        const delegatedFromRaw = fromUuid
          ? (sessionToBotName.get(fromUuid) || null)
          : (!isHome && !isBot ? (ps?.bot || null) : null);
        const delegatedFrom = delegatedFromRaw && delegatedFromRaw !== displayName ? delegatedFromRaw : null;
        const delegationLabel = extractPromptSubject(pa.prompt);

        const openTitle = openAg?.title && openAg.title !== displayName ? openAg.title : '';
        const rawTitle =
          (chatMeta?.title && chatMeta.title !== 'Home' ? chatMeta.title : '') ||
          openTitle ||
          pa.taskTitle ||
          delegationLabel ||
          (isHome ? 'Home 主入口' : displayName);

        // Fallback: if latest prompt was overwritten by a worker/child reply, infer delegator from title prefix "<BotName>: ..."
        let titleDelegator: string | null = null;
        if (!isHome && !delegatedFrom && rawTitle.includes(':')) {
          const prefix = rawTitle.split(':')[0].trim();
          if (botNamesSet.has(prefix) && prefix !== displayName) {
            titleDelegator = prefix;
          }
        }
        const finalDelegatedFrom = delegatedFrom || (!isHome ? titleDelegator : null);
        const cleanTitle =
          finalDelegatedFrom && rawTitle.startsWith(`${finalDelegatedFrom}:`)
            ? rawTitle.slice(finalDelegatedFrom.length + 1).trim() || rawTitle
            : rawTitle;

        const outcome = (useFreshEv ? freshEv?.outcome : null) || pa.mainAgent?.outcome || null;
        const rawLastMsg = pa.lastAssistantMessage || chatMeta?.lastSaid || null;
        const lastMsg = cleanSnippet(rawLastMsg);
        const interruptReason = detectInterruptReason({
          rawState,
          outcome,
          interrupted: Boolean(pa.interrupted),
          lastMessage: lastMsg,
          rawLastMessage: rawLastMsg,
          prompt: pa.prompt || chatMeta?.lastAsked,
          isHome,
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

        // Bot chats always focus via exact `orca bot chats open chat:<sid> --bot <name> --focus`; keep terminalId strictly for non-Bot code workers
        const terminalId = isBot ? null : (matchHost?.terminalId || matchEv?.terminalId || null);
        entries.push({
          key,
          workspaceId: w.id,
          terminalId,
          sessionId: pa.orcaSessionId || matchHost?.sessionId || null,
          name: displayName,
          botName,
          project: projectName,
          isBot,
          isHome,
          canDirectClose: Boolean(!isBot && terminalId),
          agentType: matchHost?.agent || pa.agentType || null,
          title: cleanTitle,
          bucket,
          rawState,
          outcome,
          interruptReason,
          justCompletedAt: justCompletedMap[key] || null,
          waitingOnChildren: false,
          toolName: pa.toolName || null,
          lastMessage: lastMsg,
          delegatedFrom: finalDelegatedFrom,
          delegatedFromSessionId: fromUuid,
          delegationLabel,
          updatedAt: updatedAt || now,
          stateStartedAt: matchHost?.stateStartedAt || matchEv?.stateStartedAt || updatedAt || now,
        });
      }

      // Fallback ONLY when `orca agent list` CLI is unavailable AND psAgents yielded nothing
      // (When openAgentsMap is available, seenKeys.size === 0 means the last open chat was genuinely closed — never resurrect it from hostAgents!)
      if (seenKeys.size === 0 && !openAgentsMap) {
        for (const ag of hostAgents) {
          const sid = ag.sessionId ? ag.sessionId.toLowerCase() : null;
          if (sid && (seenSessions.has(sid) || globalSeenSessions.has(sid))) continue;
          const title = ag.task?.title || (ag.title && ag.title !== displayName ? ag.title : '主对话');
          const key = `${w.id}::${sid || ag.terminalId || title}`;
          if (seenKeys.has(key)) continue;
          if (sid) {
            seenSessions.add(sid);
            globalSeenSessions.add(sid);
          }
          seenKeys.add(key);

          const updatedAt = Math.max(ag.stateStartedAt || 0, w.status?.lastActivityAt || 0);
          const bucket: BucketKind =
            ag.state === 'blocked' || ag.state === 'waiting'
              ? 'needs_you'
              : ag.state === 'working'
                ? 'working'
                : isBot
                  ? 'home_idle'
                  : 'closable';

          entries.push({
            key,
            workspaceId: w.id,
            terminalId: isBot ? null : (ag.terminalId || null),
            sessionId: ag.sessionId || null,
            name: displayName,
            botName,
            project: projectName,
            isBot,
            isHome: isBot,
            canDirectClose: Boolean(!isBot && ag.terminalId),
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
          if (chatMeta?.closed) continue;

          const key = `${w.id}::${sid}`;
          if (seenKeys.has(key)) continue;
          seenSessions.add(sid);
          globalSeenSessions.add(sid);
          seenKeys.add(key);

          const matchHost = hostAgents.find((ag) => Boolean(ag.sessionId && ag.sessionId.toLowerCase() === sid));
          const matchEv = wsLiveEvents.find((ev) => Boolean(ev.sessionId && ev.sessionId.toLowerCase() === sid));
          const terminalId = isBot ? null : (matchHost?.terminalId || matchEv?.terminalId || null);

          const rawState = (oa.state || 'done').toLowerCase();
          const isHome = Boolean(chatMeta?.home);
          const rawLastMsg = oa.lastAssistantMessage || chatMeta?.lastSaid || null;
          const lastMsg = cleanSnippet(rawLastMsg);
          const interruptReason = detectInterruptReason({
            rawState,
            outcome: null,
            interrupted: false,
            lastMessage: lastMsg,
            rawLastMessage: rawLastMsg,
            prompt: chatMeta?.lastAsked,
            isHome,
          });
          const rawTitle =
            (chatMeta?.title && chatMeta.title !== 'Home' ? chatMeta.title : '') ||
            (oa.title && oa.title !== displayName ? oa.title : '') ||
            (isHome ? 'Home 主入口' : displayName);
          const isActiveFallback =
            rawState === 'working' ||
            rawState === 'running' ||
            rawState === 'blocked' ||
            rawState === 'waiting' ||
            rawState === 'permission';
          const fallbackFromUuid = !isHome || isActiveFallback ? extractDelegatorSessionUuid(chatMeta?.lastAsked) : null;
          let fallbackDelegator: string | null = fallbackFromUuid
            ? (sessionToBotName.get(fallbackFromUuid) || null)
            : (!isHome && !isBot && botName && botName !== displayName ? botName : null);
          if (fallbackDelegator === displayName) fallbackDelegator = null;
          if (!isHome && !fallbackDelegator && rawTitle.includes(':')) {
            const prefix = rawTitle.split(':')[0].trim();
            if (botNamesSet.has(prefix) && prefix !== displayName) fallbackDelegator = prefix;
          }
          const cleanTitle =
            fallbackDelegator && rawTitle.startsWith(`${fallbackDelegator}:`)
              ? rawTitle.slice(fallbackDelegator.length + 1).trim() || rawTitle
              : rawTitle;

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
            isHome,
            canDirectClose: Boolean(!isBot && terminalId),
            agentType: matchHost?.agent || oa.agent || null,
            title: cleanTitle,
            bucket,
            rawState,
            outcome: null,
            interruptReason,
            justCompletedAt: justCompletedMap[key] || null,
            waitingOnChildren: false,
            toolName: null,
            lastMessage: lastMsg,
            delegatedFrom: fallbackDelegator,
            delegatedFromSessionId: fallbackFromUuid,
            delegationLabel: extractPromptSubject(chatMeta?.lastAsked),
            updatedAt: oa.updatedAt || chatMeta?.lastActivityAt || w.status?.lastActivityAt || 0,
            stateStartedAt: matchHost?.stateStartedAt || matchEv?.stateStartedAt || oa.updatedAt || chatMeta?.lastActivityAt || 0,
          });
        }
      }

      // Guarantee every permanent Bot has a home_idle anchor so all 8 Bots stay visible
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
          isHome: true,
          canDirectClose: false,
          agentType: null,
          title: 'Home 主入口',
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
        const name = isBot
          ? (matchedPs?.bot || matchedPs?.displayName || matchedWs?.name || oa.workspace || 'Bot')
          : (matchedWs?.name || matchedWs?.branch || matchedPs?.displayName || oa.workspace || '工作区');
        const projectName = matchedWs?.project || matchedPs?.repo || oa.repo || (isBot ? 'Bots' : '工作区');
        const matchedHostAgents = matchedWs ? (agentsByWorkspace.get(matchedWs.id) || []) : [];
        const matchHost = matchedHostAgents.find((ag) => Boolean(ag.sessionId && ag.sessionId.toLowerCase() === sid));
        const terminalId = isBot ? null : (matchHost?.terminalId || null);

        coveredSids.add(sid);
        globalSeenSessions.add(sid);

        const isHome = Boolean(chatMeta?.home);
        const rawState = (oa.state || 'done').toLowerCase();
        const rawLastMsg = oa.lastAssistantMessage || chatMeta?.lastSaid || null;
        const lastMsg = cleanSnippet(rawLastMsg);
        const interruptReason = detectInterruptReason({
          rawState,
          outcome: null,
          interrupted: false,
          lastMessage: lastMsg,
          rawLastMessage: rawLastMsg,
          prompt: chatMeta?.lastAsked,
          isHome,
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
          (isHome ? 'Home 主入口' : name);
        const isActiveOpen =
          rawState === 'working' ||
          rawState === 'running' ||
          rawState === 'blocked' ||
          rawState === 'waiting' ||
          rawState === 'permission';
        const fallbackFromUuid = !isHome || isActiveOpen ? extractDelegatorSessionUuid(chatMeta?.lastAsked) : null;
        let fallbackDelegator: string | null = fallbackFromUuid
          ? (sessionToBotName.get(fallbackFromUuid) || null)
          : null;
        if (fallbackDelegator === name) fallbackDelegator = null;
        if (!isHome && !fallbackDelegator && rawTitle.includes(':')) {
          const prefix = rawTitle.split(':')[0].trim();
          if (botNamesSet.has(prefix) && prefix !== name) fallbackDelegator = prefix;
        }
        const cleanTitle =
          fallbackDelegator && rawTitle.startsWith(`${fallbackDelegator}:`)
            ? rawTitle.slice(fallbackDelegator.length + 1).trim() || rawTitle
            : rawTitle;
        entries.push({
          key: `${wsId || 'open'}::${sid}`,
          workspaceId: wsId,
          terminalId,
          sessionId: oa.orcaSessionId || sid,
          name,
          botName: isBot ? name : (matchedPs?.bot || null),
          project: projectName,
          isBot,
          isHome,
          canDirectClose: Boolean(!isBot && terminalId),
          agentType: matchHost?.agent || oa.agent || null,
          title: cleanTitle,
          bucket,
          rawState,
          outcome: null,
          interruptReason,
          justCompletedAt: justCompletedMap[`${wsId || 'open'}::${sid}`] || null,
          waitingOnChildren: false,
          toolName: null,
          lastMessage: lastMsg,
          delegatedFrom: fallbackDelegator,
          delegatedFromSessionId: fallbackFromUuid,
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
        const bName = ps?.bot || ps?.displayName || w.name || 'Bot';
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
          e.waitingOnChildren = true;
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
        title: cleanSnippet(item.title, 140) || `待确认任务 #${item.number}`,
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

    // Filter out sessions already closed/dismissed by the user when Orca's `agent list` still retains them in memory;
    // automatically un-dismiss if the session receives new activity or resumes working/needs_you.
    let dismissedChanged = false;
    const activeEntries: RadarEntry[] = [];
    for (const e of entries) {
      const dismissedAt = dismissedMap[e.key];
      if (!e.isHome && typeof dismissedAt === 'number') {
        const hasNewActivity = e.updatedAt > dismissedAt + 1000 || e.bucket === 'working' || e.bucket === 'needs_you';
        if (hasNewActivity) {
          delete dismissedMap[e.key];
          dismissedChanged = true;
          activeEntries.push(e);
        }
        continue;
      }
      activeEntries.push(e);
    }
    if (dismissedChanged) {
      await saveDismissed();
    }
    entries.length = 0;
    entries.push(...activeEntries);

    // Ensure every permanent Bot still has a home_idle anchor if all its side chats were dismissed
    for (const w of wsList) {
      const normWPath = normalizeFsPath(w.path);
      const ps = (normWPath ? psByPath.get(normWPath) : undefined) || psById.get(w.id);
      const isBot = looksLikeBotHome(w.path, w.project, ps?.botHome);
      if (isBot && !entries.some((e) => e.workspaceId === w.id)) {
        const displayName = ps?.bot || ps?.displayName || w.name || 'Bot';
        entries.push({
          key: `${w.id}::home`,
          workspaceId: w.id,
          terminalId: null,
          sessionId: latestBotHomeChatIds.get(displayName) || null,
          name: displayName,
          botName: displayName,
          project: w.project || ps?.repo || 'Bots',
          isBot: true,
          isHome: true,
          canDirectClose: false,
          agentType: null,
          title: 'Home 主入口',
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

    // Ensure sessionToBotName covers every entry (including sessions recovered only from `orca agent list`)
    for (const e of entries) {
      if (e.sessionId && e.isBot && e.name) {
        sessionToBotName.set(e.sessionId.toLowerCase(), e.name);
      }
    }

    // Recover exact original parent session UUIDs for ALL side chats (overrides stale latest-prompt delegators!),
    // active Home-chat delegators & non-NO_REPLY assistant summaries from local read-only Orca session DB
    const needOriginSids = entries
      .filter((e) => !e.isHome && e.sessionId)
      .map((e) => e.sessionId as string);
    const needActiveHomeDelegatorSids = entries
      .filter(
        (e) =>
          e.isHome &&
          !e.delegatedFromSessionId &&
          e.sessionId &&
          (e.bucket === 'working' || e.bucket === 'needs_you' || e.bucket === 'interrupted')
      )
      .map((e) => e.sessionId as string);
    const needProseSids = entries
      .filter((e) => !e.lastMessage && e.sessionId)
      .map((e) => e.sessionId as string);
    const [originDelegatorMap, activeHomeDelegatorMap, proseFallbackMap] = await Promise.all([
      needOriginSids.length > 0 ? fetchSessionOriginDelegators(needOriginSids) : Promise.resolve(new Map<string, string | null>()),
      needActiveHomeDelegatorSids.length > 0 ? fetchActiveHomeDelegators(needActiveHomeDelegatorSids) : Promise.resolve(new Map<string, string | null>()),
      needProseSids.length > 0 ? fetchLastMeaningfulProse(needProseSids, forceItems) : Promise.resolve(new Map<string, string>()),
    ]);
    for (const e of entries) {
      const cleanSid = e.sessionId
        ? e.sessionId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase()
        : '';
      if (!cleanSid) continue;
      if (!e.isHome) {
        // DB first-message origin is ground truth for Bot side chats; for non-Bot code workers, preserve parentPaneKey/prompt links!
        const hasDbOriginRecord = originDelegatorMap.has(cleanSid);
        const dbOrigin = hasDbOriginRecord ? originDelegatorMap.get(cleanSid) : undefined;
        const inboxOrigin = orchInbox.originByChildSid.get(cleanSid) || null;
        if (hasDbOriginRecord && dbOrigin && dbOrigin !== cleanSid) {
          e.delegatedFromSessionId = dbOrigin;
          const parentBot = sessionToBotName.get(dbOrigin);
          if (parentBot && parentBot !== e.name) {
            e.delegatedFrom = parentBot;
            if (e.title.startsWith(`${parentBot}:`)) {
              e.title = e.title.slice(parentBot.length + 1).trim() || e.title;
            }
          }
        } else if (e.isBot && hasDbOriginRecord && dbOrigin === null) {
          // Confirmed human-initiated Bot side chat (first user message had NO `From: ORCA_SESSION_ID:`):
          // NEVER let a later sub-bot message or title prefix misclassify the user's direct chat as a child!
          e.delegatedFromSessionId = null;
          e.delegatedFrom = null;
        } else if (!e.delegatedFromSessionId && inboxOrigin && inboxOrigin !== cleanSid) {
          e.delegatedFromSessionId = inboxOrigin;
          const parentBot = sessionToBotName.get(inboxOrigin);
          if (!e.delegatedFrom && parentBot && parentBot !== e.name) {
            e.delegatedFrom = parentBot;
          }
        }
      } else if (!e.delegatedFromSessionId) {
        const originParent = activeHomeDelegatorMap.get(cleanSid);
        if (originParent && originParent !== cleanSid) {
          e.delegatedFromSessionId = originParent;
          const parentBot = sessionToBotName.get(originParent);
          if (!e.delegatedFrom && parentBot && parentBot !== e.name) {
            e.delegatedFrom = parentBot;
          }
        }
      }
      if (!e.lastMessage) {
        const prose = proseFallbackMap.get(cleanSid);
        if (prose) e.lastMessage = prose;
      }
    }

    // Safety protection & unified hierarchy status:
    // Promote any session with pending unanswered orchestration questions/handoffs OR active children (including multi-hop ancestors) to `等待回流`,
    // so a parent waiting on a sub-bot is NEVER falsely marked `已完成`!
    for (let pass = 0; pass < 6; pass++) {
      const activeParentSessionIds = new Set<string>(orchInbox.pendingParentSids);
      for (const e of entries) {
        if ((e.bucket === 'working' || e.bucket === 'needs_you' || e.bucket === 'interrupted') && e.delegatedFromSessionId) {
          activeParentSessionIds.add(e.delegatedFromSessionId.toLowerCase());
        }
      }
      let promoted = false;
      for (const e of entries) {
        if (
          (e.bucket === 'closable' || e.bucket === 'just_done' || e.bucket === 'home_idle') &&
          e.sessionId &&
          activeParentSessionIds.has(e.sessionId.toLowerCase())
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

    // Ensure delegated sub-bot chats, code workers, waiting parents, system Tidy-up chats & active/error entries never carry a stale justCompletedAt badge,
    // and any unread just-completed top-level chat stays in `just_done` (NEVER `closable` until marked read!)
    for (const e of entries) {
      if (
        !e.isBot ||
        e.delegatedFrom ||
        e.delegatedFromSessionId ||
        e.waitingOnChildren ||
        isSystemMaintenanceChat(e) ||
        e.bucket === 'working' ||
        e.bucket === 'needs_you' ||
        e.bucket === 'interrupted'
      ) {
        e.justCompletedAt = null;
      } else if (e.justCompletedAt && (e.bucket === 'closable' || e.bucket === 'home_idle')) {
        e.bucket = 'just_done';
      }
    }

    await maybeNotify(entries, settings);

    // Attach live context usage metrics (Antigravity / OpenCode / Codex) from Orca's local read-only session DB
    const sessionIdsForContext = entries
      .map((e) => e.sessionId)
      .filter((sid): sid is string => Boolean(sid));
    const ctxMetricsMap = await fetchSessionsContextMetrics(sessionIdsForContext, forceItems);
    let heavyContextCount = 0;
    let maxContextTokens = 0;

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
          if (metric.tokens > maxContextTokens) {
            maxContextTokens = metric.tokens;
          }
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
        e.contextTokens = null;
        e.contextWindow = null;
        e.contextPercent = null;
        e.contextLevel = null;
        e.lastCompactedAt = null;
        e.justCompacted = false;
      }

      if (e.contextLevel === 'high' || e.contextLevel === 'critical') {
        heavyContextCount++;
      }
    }

    // Final deterministic sort AFTER DB turn timestamps anchor `updatedAt`
    const entryOrderScore = (e: RadarEntry): number => {
      if (e.bucket === 'interrupted') return 0;
      if (e.bucket === 'needs_you') return 1;
      if (isActivelyWorkingEntry(e)) return 2;
      if (e.bucket === 'working') return 2.5;
      if (e.bucket === 'just_done') return 3;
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

    const snapshot: RadarSnapshot = {
      version: PLUGIN_VERSION,
      updatedAt: Date.now(),
      counts: {
        interrupted: entries.filter((e) => e.bucket === 'interrupted').length,
        needsYou: entries.filter((e) => e.bucket === 'needs_you').length,
        working: activeWorkingCount,
        waiting: waitingParentCount,
        closable: closableEntries.length,
        closableDirect: closableEntries.filter((e) => e.canDirectClose).length,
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
  }

  async function focusEntry(
    workspaceId: string,
    terminalId?: string | null,
    sessionId?: string | null,
    botName?: string | null,
    isBot = true,
    restorePanel = false
  ): Promise<{ ok: boolean; error?: string }> {
    let focused = false;
    let lastError = '';
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);

    // 1. Official exact Bot chat focus FIRST for Bot sessions (`orca bot chats open chat:<id> --bot <name> --focus --json`)
    //    NEVER let a terminal handle hijack a Bot chat or fall back to opening a random sibling/child tab in the workspace!
    const resolvedBot = isBot ? (botName || '').trim() : '';
    const rawSid = (sessionId || '').trim() || (resolvedBot ? (latestBotHomeChatIds.get(resolvedBot) || '') : '');
    const cleanSid = rawSid.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim();
    if (isBot && bin && resolvedBot && cleanSid) {
      try {
        const { stdout } = await execFileAsync(
          bin,
          ['bot', 'chats', 'open', `chat:${cleanSid}`, '--bot', resolvedBot, '--focus', '--json'],
          { timeout: 5000 }
        );
        const parsed = JSON.parse(stdout) as {
          ok?: boolean;
          result?: { focused?: boolean; sessionId?: string; chatId?: string };
          error?: { message?: string };
        };
        if (parsed?.ok) {
          focused = true;
        } else if (parsed?.error?.message) {
          lastError = parsed.error.message;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    // 2. Exact terminal focus ONLY for non-Bot code workers with a live terminal handle
    if (!focused && !isBot && terminalId) {
      try {
        const res = await orca.host.call('terminal.focus', { terminalId });
        if (res?.focused) focused = true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (!focused && bin) {
        try {
          await execFileAsync(bin, ['terminal', 'switch', '--terminal', terminalId, '--json'], { timeout: 4000 });
          focused = true;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    // 3. Fallback for regular Git worktrees / folder workspaces (or Bot workspace only when no sessionId exists)
    if (!focused && workspaceId && (!isBot || !cleanSid)) {
      try {
        await orca.host.call('workspace.open', { workspaceId });
        focused = true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (!focused && bin && !workspaceId.startsWith('folder:')) {
        try {
          const activateSelector =
            workspaceId.includes('::') && !workspaceId.startsWith('id:') && !workspaceId.startsWith('identity:')
              ? `id:${workspaceId}`
              : workspaceId;
          await execFileAsync(bin, ['worktree', 'activate', '--worktree', activateSelector, '--json'], { timeout: 4500 });
          focused = true;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (focused) {
      // Only force-reopen the right sidebar when explicitly requested (e.g. global command or after our own close flow).
      // Calling `orca plugin open` on every panel click causes Orca to flash & reopen the sidebar when switching to an empty Home Chat.
      if (restorePanel) {
        await keepPanelOpen();
      }
      return { ok: true };
    }
    return {
      ok: false,
      error: lastError ? `跳转失败：${cleanSnippet(lastError, 70)}` : '无法定位该会话（可能已被关闭或已失效）',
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
        return {
          ok: false,
          error: `Linux 自动关闭需安装 xdotool 或 wtype（或手动按 Ctrl+W）: ${err instanceof Error ? err.message : String(err)}`,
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

  /**
   * 4-Gate Safe Native Bot Side-Chat Closer:
   * Gate 1: Reject Home Chat / non-Bot / live working/waiting/blocked session (fresh `agent list` check).
   * Gate 2: Officially focus EXACT session via `orca bot chats open chat:<sid> --bot <bot> --focus --json`
   *         and strictly verify `ok === true && focused === true && sessionId === target`. NEVER fall back to `workspace.open`.
   * Gate 3: Wait 260ms and send Cmd+W / Ctrl+W once. On Accessibility permission error, abort honestly.
   * Gate 4: Return success only after shortcut succeeds; caller persists dismissedMap.
   */
  async function closeSingleChatViaGui(
    bin: string,
    cliPath: string,
    entry: { sessionId: string | null; botName: string | null; workspaceId: string; isBot?: boolean; isHome?: boolean },
    options?: { skipSidebarToggle?: boolean }
  ): Promise<{ ok: boolean; permissionError?: boolean; error?: string }> {
    const rawSid = (entry.sessionId || '').trim();
    const cleanSid = rawSid.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim();
    const sidLower = cleanSid.toLowerCase();
    const botName = (entry.botName || '').trim();

    // Gate 1: Never touch Home Chat, non-Bot, or missing exact session target
    if (entry.isHome || entry.isBot === false || !cleanSid || !botName) {
      return { ok: false, error: '仅支持对具名 Bot 支线对话执行精确关闭（已跳过防误关）' };
    }
    const openNow = await fetchOpenAgents(cliPath);
    const live = openNow?.get(sidLower);
    const liveState = (live?.state || '').toLowerCase();
    if (live && (liveState === 'working' || liveState === 'running' || liveState === 'blocked' || liveState === 'waiting' || liveState === 'permission')) {
      return { ok: false, error: '该对话已恢复进行中/待确认状态，已自动跳过防误关' };
    }
    // Gate 1b: Never close a chat linked to an active `needs_you` / `waiting` / live-worker `in_progress` Bot Item
    const freshItems = await fetchBotItems(cliPath, [botName], true);
    const botOpenItems = freshItems.get(botName) || [];
    const blockingItem = botOpenItems.find((it) => {
      if ((it.chat?.id || '').toLowerCase() !== sidLower) return false;
      const kind = classifyBotItemForRadar(it).kind;
      return kind === 'needs_you' || kind === 'waiting' || kind === 'in_progress_active';
    });
    if (blockingItem) {
      return { ok: false, error: `该对话关联未完成任务 #${blockingItem.number}（待确认/等回流），已禁止关闭` };
    }

    if (!options?.skipSidebarToggle) {
      await releasePluginFocusToMainWindow();
    }

    // Gate 2: Official exact tab focus — ZERO fallback to `workspace.open`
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
      if (!parsed?.ok || parsed?.result?.focused !== true || focusedId !== sidLower) {
        return {
          ok: false,
          error: parsed?.error?.message || '精准聚焦校验未通过，为防误关已中止',
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: `精准聚焦失败（为防误关已中止）：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Gate 3: Wait for Orca renderer focus to settle on that exact tab, then send close shortcut
    await sleep(260);
    const keyRes = await sendCloseTabShortcutToOrca();
    if (!keyRes.ok) {
      const lower = (keyRes.error || '').toLowerCase();
      const isPerm = lower.includes('1002') || lower.includes('assistive') || lower.includes('not allowed');
      return { ok: false, permissionError: isPerm, error: keyRes.error };
    }
    await sleep(220);
    return { ok: true };
  }

  async function retrySingleSession(bin: string, sessionId: string | null): Promise<{ ok: boolean; error?: string }> {
    if (!sessionId) return { ok: false, error: '缺少会话 ID' };
    const handle = sessionId.startsWith('orca_session_id:') ? sessionId : `orca_session_id:${sessionId}`;
    const prompt = '上轮响应异常中断，请从断点继续完成当前任务并按原规则汇报。';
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
    resetPollTimer(s.pollIntervalSeconds);
    scheduleRefresh(150, true);
  });

  orca.panels.handle('getState', async () => {
    if (!initialized) return await refreshNow();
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
    };
    const entry = p.key ? latestSnapshot.entries.find((e) => e.key === p.key) : undefined;
    clearFocusVerifyTimers();
    focusVerifyDone = true;
    reopenRequestedDuringFocus = false;
    focusInFlightCount++;
    let res: { ok: boolean; error?: string };
    try {
      res = await focusEntry(
        p.workspaceId || entry?.workspaceId || '',
        p.terminalId || entry?.terminalId || null,
        p.sessionId || entry?.sessionId || null,
        p.botName || entry?.botName || null,
        entry ? entry.isBot : Boolean(p.botName),
        false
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
    if (typeof p.probe === 'number' && p.probe >= 2) {
      focusVerifyDone = true;
      clearFocusVerifyTimers();
    }
    return { ok: true, visible: true };
  });

  orca.panels.handle('reopenPanel', async () => {
    focusVerifyDone = true;
    clearFocusVerifyTimers();
    if (focusInFlightCount > 0) {
      reopenRequestedDuringFocus = true;
      return { ok: true, deferred: true };
    }
    void keepPanelOpen(0);
    return { ok: true };
  });

  orca.panels.handle('ackJustCompleted', async (payload: unknown) => {
    const p = (payload || {}) as { key?: string; all?: boolean };
    if (p.all) {
      justCompletedMap = {};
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
    const target = p.key ? fresh.entries.find((e) => e.key === p.key) : undefined;
    const sid = p.sessionId || target?.sessionId || null;
    if (target && target.bucket !== 'interrupted') {
      return { snapshot: fresh, ok: false, error: '该对话当前不是异常中断状态' };
    }
    const s = await readSettings();
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin) return { snapshot: fresh, ok: false, error: '未找到 orca CLI' };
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

  orca.panels.handle('closeOne', async (payload: unknown) => {
    const p = (payload || {}) as {
      key?: string;
      terminalId?: string | null;
      sessionId?: string | null;
      botName?: string | null;
      workspaceId?: string;
      canDirectClose?: boolean;
    };
    if (batchRunning) {
      return { snapshot: latestSnapshot, closed: false, error: '当前有批量关闭任务正在进行中' };
    }
    // Verify entry is still safely closable (or explicitly force-closing an interrupted chat)
    const fresh = await refreshNow(true);
    const target = p.key ? fresh.entries.find((e) => e.key === p.key) : undefined;
    if (
      target &&
      (target.isHome ||
        target.waitingOnChildren ||
        target.itemStatus === 'needs_you' ||
        target.itemStatus === 'waiting' ||
        (target.bucket !== 'closable' && target.bucket !== 'interrupted'))
    ) {
      return { snapshot: fresh, closed: false, error: '该对话当前不可关闭（待确认、等待回流、正在运行或为主入口）' };
    }

    let closed = false;
    let permissionError = false;
    let closeError: string | undefined;

    if (p.canDirectClose && p.terminalId) {
      closed = await closeTerminalOnly(p.terminalId);
      if (closed && (target?.key || p.key)) {
        dismissedMap[target?.key || p.key || ''] = Math.max(target?.updatedAt || 0, Date.now());
        await saveDismissed();
      }
    } else if (target?.isBot || p.botName) {
      const s = await readSettings();
      const bin = resolveOrcaCli(s.orcaCliPath);
      if (!bin) {
        return { snapshot: fresh, closed: false, error: '未找到 orca CLI' };
      }
      const res = await closeSingleChatViaGui(bin, s.orcaCliPath, {
        sessionId: p.sessionId || target?.sessionId || null,
        botName: p.botName || target?.botName || null,
        workspaceId: p.workspaceId || target?.workspaceId || '',
        isBot: target ? target.isBot : true,
        isHome: target?.isHome,
      });
      closed = res.ok;
      permissionError = Boolean(res.permissionError);
      closeError = res.error;
      if (closed && (target?.key || p.key)) {
        dismissedMap[target?.key || p.key || ''] = Math.max(target?.updatedAt || 0, Date.now());
        await saveDismissed();
      }
      await keepPanelOpen();
    } else {
      // Non-Bot session without terminalId: safely dismiss from workbench without blind Cmd+W
      const dismissKey = target?.key || p.key || '';
      if (dismissKey) {
        dismissedMap[dismissKey] = Math.max(target?.updatedAt || 0, Date.now());
        await saveDismissed();
        closed = true;
      }
    }

    const snap = await refreshNow();
    return { snapshot: snap, closed, permissionError, error: closeError };
  });

  orca.panels.handle('stopBatchClose', async () => {
    batchCancelRequested = true;
    return { ok: true };
  });

  async function runBatchCloseBackground(keyFilter: Set<string> | null): Promise<void> {
    let closedTabs = 0;
    let closedChats = 0;
    let failedCount = 0;
    let permissionError = false;
    let cancelled = false;

    try {
      const fresh = await refreshNow(true);
      const targets = fresh.entries.filter(
        (e) =>
          e.bucket === 'closable' &&
          !e.isHome &&
          !e.waitingOnChildren &&
          e.itemStatus !== 'needs_you' &&
          e.itemStatus !== 'waiting' &&
          (!keyFilter || keyFilter.has(e.key))
      );

      const s = await readSettings();
      const bin = resolveOrcaCli(s.orcaCliPath);
      const total = targets.length;
      const hasGuiTargets = targets.some((t) => !(t.canDirectClose && t.terminalId) && t.isBot && t.sessionId && t.botName);
      if (hasGuiTargets) {
        await releasePluginFocusToMainWindow();
      }

      for (let i = 0; i < total; i++) {
        if (disposed || batchCancelRequested) {
          cancelled = true;
          break;
        }
        const t = targets[i];
        orca.panels.post('batchProgress', { running: true, current: i + 1, total, title: t.title });

        if (t.canDirectClose && t.terminalId) {
          if (await closeTerminalOnly(t.terminalId)) {
            closedTabs++;
            dismissedMap[t.key] = Math.max(t.updatedAt || 0, Date.now());
          } else {
            failedCount++;
          }
        } else if (bin && t.isBot && t.sessionId && t.botName) {
          const res = await closeSingleChatViaGui(
            bin,
            s.orcaCliPath,
            {
              sessionId: t.sessionId,
              botName: t.botName,
              workspaceId: t.workspaceId,
              isBot: t.isBot,
              isHome: t.isHome,
            },
            { skipSidebarToggle: true }
          );
          if (res.permissionError) {
            permissionError = true;
            break;
          }
          if (res.ok) {
            closedChats++;
            dismissedMap[t.key] = Math.max(t.updatedAt || 0, Date.now());
          } else {
            failedCount++;
          }
        } else {
          // Non-Bot without terminal handle: dismiss from workbench safely
          dismissedMap[t.key] = Math.max(t.updatedAt || 0, Date.now());
          closedChats++;
        }
      }
      await saveDismissed();
    } finally {
      batchRunning = false;
      batchCancelRequested = false;
      orca.panels.post('batchProgress', { running: false, current: 0, total: 0, title: '' });
      await keepPanelOpen();
      const snap = await refreshNow();
      orca.panels.post('batchDone', {
        snapshot: snap,
        closedTabs,
        closedChats,
        failedCount,
        permissionError,
        cancelled,
      });
    }
  }

  orca.panels.handle('closeAllClosable', async (payload: unknown) => {
    if (batchRunning) {
      return { started: false, alreadyRunning: true };
    }
    const p = (payload || {}) as { keys?: string[] };
    const keyFilter = Array.isArray(p.keys) && p.keys.length > 0 ? new Set(p.keys) : null;
    batchRunning = true;
    batchCancelRequested = false;
    // Run asynchronously so Orca's 30s RPC timeout never interrupts large batches
    void runBatchCloseBackground(keyFilter);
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
    const p = (payload || {}) as Partial<RadarSettings>;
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
    await orca.settings.set('notifyOnNeedsYou', false);
    await orca.settings.set('notifyOnDone', false);
    await orca.settings.set('onlyBotsDefault', false);
    await orca.settings.set('pollIntervalSeconds', 3);
    await orca.settings.set('orcaCliPath', '');
    await orca.settings.set('contextWarnTokens', 90_000);
    await orca.settings.set('contextHighTokens', 160_000);
    resetPollTimer(3);
    return await refreshNow(true);
  });

  orca.panels.handle('resetCaches', async (payload: unknown) => {
    const p = (payload || {}) as { scope?: 'dismissed' | 'ignored' | 'all' };
    const scope = p.scope || 'all';
    if (scope === 'dismissed' || scope === 'all') {
      dismissedMap = {};
      await saveDismissed();
    }
    if (scope === 'ignored' || scope === 'all') {
      ignoredAlertsMap = {};
      await saveIgnoredAlerts();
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
        summary: '未找到 Orca CLI，请在下方填写路径后重试',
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
    let summary = `已是最新版本 (v${currentVersion})`;

    if (sourceKind === 'local-path' || sourceKind === 'dev') {
      if (localVersion && compareSemver(localVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'local';
        targetVersion = localVersion;
        summary = `本地源码有新版本 v${localVersion}（当前 v${currentVersion}），可一键更新`;
      } else if (localChanged) {
        hasUpdate = true;
        updateSource = 'local';
        targetVersion = localVersion || currentVersion;
        summary = `本地源码已修改（与运行中副本有差异），可一键同步更新`;
      } else if (remoteInfo.localBehind > 0) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.latestTagVersion || remoteInfo.remoteHeadCommit;
        summary = `远程仓库领先 ${remoteInfo.localBehind} 个提交，可拉取并更新`;
      } else if (remoteInfo.latestTagVersion && compareSemver(remoteInfo.latestTagVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.latestTagVersion;
        summary = `远端发布新版本 v${remoteInfo.latestTagVersion}（当前 v${currentVersion}）`;
      } else if (remoteInfo.localAhead > 0) {
        summary = `已是最新版本 (v${currentVersion} · 本地领先远端 ${remoteInfo.localAhead} 提交)`;
      }
    } else if (sourceKind === 'git') {
      const installedShort = self?.resolvedCommit ? self.resolvedCommit.slice(0, 7) : null;
      if (remoteInfo.latestTagVersion && compareSemver(remoteInfo.latestTagVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.latestTagVersion;
        summary = `发现新版本 v${remoteInfo.latestTagVersion}（当前 v${currentVersion}），可立即更新`;
      } else if (remoteInfo.remoteHeadCommit && installedShort && remoteInfo.remoteHeadCommit !== installedShort) {
        hasUpdate = true;
        updateSource = 'remote';
        targetVersion = remoteInfo.remoteHeadCommit;
        summary = `仓库有新提交 (${installedShort} → ${remoteInfo.remoteHeadCommit})，可立即更新`;
      }
    } else if (sourceKind === 'catalog') {
      if (remoteInfo.latestTagVersion && compareSemver(remoteInfo.latestTagVersion, currentVersion) > 0) {
        hasUpdate = true;
        updateSource = 'catalog';
        targetVersion = remoteInfo.latestTagVersion;
        summary = `发现新版本 v${remoteInfo.latestTagVersion}（当前 v${currentVersion}），可尝试更新`;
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
    const bin = resolveOrcaCli(s.orcaCliPath);
    if (!bin) {
      return { ok: false, error: '未找到 Orca CLI，请在设置中配置路径' };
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
        message: pulledRemote
          ? `已拉取最新代码并更新插件 (${pluginKey} v${newVersion})`
          : `插件已更新至最新 (${pluginKey} v${newVersion})`,
      };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      const raw = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`;
      let parsedErr: Record<string, unknown> | null = null;
      try {
        if (e.stdout && e.stdout.trim().startsWith('{')) parsedErr = JSON.parse(e.stdout.trim());
      } catch {}

      const errCode = String((parsedErr?.error as Record<string, unknown> | undefined)?.code || '');
      const fpMatch = raw.match(/ap1-[a-f0-9]+/i);
      if (e.code === 3 || errCode === 'approval_required' || errCode === 'approval_stale' || fpMatch) {
        const approveCommand = fpMatch
          ? `orca plugin update ${pluginKey} --approve ${fpMatch[0]}`
          : `orca plugin update ${pluginKey}`;
        return {
          ok: false,
          approvalRequired: true,
          approveCommand,
          error: '新版本包含权限或能力变更，需在终端执行一次授权命令确认后才能更新。',
        };
      }

      const errMsg = String(
        (parsedErr?.error as Record<string, unknown> | undefined)?.message
        || e.stderr?.trim()
        || e.message
        || '更新失败'
      ).slice(0, 260);
      return {
        ok: false,
        error: errMsg,
      };
    }
  });

  orca.commands.register('botRadar.refresh', async () => {
    const snap = await refreshNow(true);
    return `已刷新：${snap.counts.needsYou} 待确认 · ${snap.counts.working} 进行中 · ${snap.counts.closable} 可安全关闭`;
  });

  orca.commands.register('botRadar.focusNextNeedsYou', async () => {
    const snap = await refreshNow(true);
    const target = snap.entries.find((e) => e.bucket === 'needs_you')
      || snap.entries.find((e) => e.bucket === 'closable');
    if (!target) return '当前没有待确认或可关闭的对话。';
    await focusEntry(target.workspaceId, target.terminalId, target.sessionId, target.botName, target.isBot, false);
    return `已跳转到 ${target.name}`;
  });

  orca.commands.register('botRadar.toggleNotify', async () => {
    const s = await readSettings();
    const next = !(s.notifyOnNeedsYou || s.notifyOnDone);
    await orca.settings.set('notifyOnNeedsYou', next);
    await orca.settings.set('notifyOnDone', next);
    await refreshNow();
    return next ? '已开启 Bot 桌面通知' : '已关闭 Bot 桌面通知';
  });

  orca.commands.register('botRadar.clearRead', async () => {
    const targets = latestSnapshot.entries.filter((e) => e.bucket === 'closable' && e.canDirectClose && e.terminalId);
    let closedTabs = 0;
    for (const t of targets) {
      if (t.terminalId && await closeTerminalOnly(t.terminalId)) closedTabs++;
    }
    await refreshNow();
    return closedTabs > 0
      ? `已直接关闭 ${closedTabs} 个已完成终端标签`
      : '当前没有可直接关闭的终端标签（Bot 原生对话需在左侧栏手动关闭）';
  });

  void (async () => {
    await loadJustCompleted();
    await loadDismissed();
    await loadIgnoredAlerts();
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

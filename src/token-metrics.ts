import { createHash } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import { join } from 'node:path';

export type TurnTokenScope = 'turn' | 'session';

export interface TranscriptTokenStep {
  createdAtMs: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface SessionTokenMetrics {
  turnInputTokens: number | null;
  turnCacheReadTokens: number | null;
  turnOutputTokens: number | null;
  turnTotalTokens: number | null;
  turnCacheHitRate: number | null;
  turnTokenScope: TurnTokenScope | null;
  sessionInputTokens: number | null;
  sessionCacheReadTokens: number | null;
  sessionOutputTokens: number | null;
  sessionTotalTokens: number | null;
  sessionCacheHitRate: number | null;
}

export const EMPTY_SESSION_TOKEN_METRICS: SessionTokenMetrics = {
  turnInputTokens: null,
  turnCacheReadTokens: null,
  turnOutputTokens: null,
  turnTotalTokens: null,
  turnCacheHitRate: null,
  turnTokenScope: null,
  sessionInputTokens: null,
  sessionCacheReadTokens: null,
  sessionOutputTokens: null,
  sessionTotalTokens: null,
  sessionCacheHitRate: null,
};

/** 2000-01-01T00:00:00Z in ms — guards against bogus small integers being treated as epoch ms. */
const MIN_VALID_EPOCH_MS = 946_684_800_000;
/**
 * AGY transcript.jsonl `created_at` has 1-second resolution (e.g. "2026-12-30T09:19:39Z"),
 * whereas Orca DB `observedAt` has millisecond resolution. 2000ms slack prevents dropping
 * a MODEL step emitted in the same second as the owner's prompt or under slight clock skew.
 */
export const DEFAULT_TURN_BOUNDARY_SLACK_MS = 2_000;

/**
 * Extract human prompt timestamp in Unix milliseconds from journal row `observedAt`,
 * falling back to the `orca:<ms>-...` prefix in `itemId`.
 */
export function extractHumanPromptTimestampMs(observedAt: unknown, itemId?: unknown): number | null {
  const normalizeEpoch = (raw: number): number | null => {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
    return ms >= MIN_VALID_EPOCH_MS ? ms : null;
  };

  if (typeof observedAt === 'number') {
    const parsed = normalizeEpoch(observedAt);
    if (parsed !== null) return parsed;
  } else if (typeof observedAt === 'string' && observedAt.trim()) {
    const num = Number(observedAt.trim());
    const parsed = normalizeEpoch(num);
    if (parsed !== null) return parsed;
  }

  if (typeof itemId === 'string' && itemId) {
    const m = itemId.match(/^orca:(\d{10,16})-/i);
    if (m) {
      const parsed = normalizeEpoch(Number(m[1]));
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/**
 * Exact same session hash as `silaswei.agy-multi-quota` (`src/token-usage.ts`):
 * `sha256(sessionId).slice(0, 32)`.
 */
export function computeSessionDirHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

/**
 * Cache hit rate percentage (0..100), aligned with `silaswei.agy-multi-quota`:
 * `cacheReadTokens / (inputTokens + cacheReadTokens)`.
 * Returns `null` when denominator is 0 (no input tokens) so callers never fabricate `0%`.
 */
export function computeCacheHitRatePercent(inputTokens: number, cacheReadTokens: number): number | null {
  const safeIn = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
  const safeCache = Number.isFinite(cacheReadTokens) ? Math.max(0, cacheReadTokens) : 0;
  const denom = safeIn + safeCache;
  if (denom <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((safeCache / denom) * 100)));
}

/**
 * Parse an AGY `transcript.jsonl` file into per-step token records.
 * Strictly aligned with `silaswei.agy-multi-quota/src/token-usage.ts`:
 * - `input_tokens` = uncached new input tokens (does NOT include `cache_read_tokens`)
 * - `cache_read_tokens` = cached input tokens read from prompt cache
 * - `output_tokens` = model output tokens
 * - `totalTokens = inputTokens + cacheReadTokens + outputTokens`
 */
export function parseTranscriptTokenSteps(text: string, fallbackMtimeMs = 0): TranscriptTokenStep[] {
  const steps: TranscriptTokenStep[] = [];
  const len = text.length;
  let start = 0;

  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = len;
    const rawLine = text.slice(start, end);
    start = end + 1;

    if (rawLine.length < 2) continue;
    if (!rawLine.includes('"output_tokens"') && !rawLine.includes('"input_tokens"')) continue;

    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;

    // Only MODEL steps carry LLM token usage (allow omitted source for synthetic/checkpoint records)
    if (typeof obj.source === 'string' && obj.source !== 'MODEL') continue;

    const rawIn = obj.input_tokens;
    const rawOut = obj.output_tokens;
    const hasInput = typeof rawIn === 'number' && Number.isFinite(rawIn);
    const hasOutput = typeof rawOut === 'number' && Number.isFinite(rawOut);
    if (!hasInput && !hasOutput) continue;

    const inputTokens = hasInput ? Math.max(0, Math.trunc(rawIn)) : 0;
    const outputTokens = hasOutput ? Math.max(0, Math.trunc(rawOut)) : 0;
    const rawCache = obj.cache_read_tokens;
    const cacheReadTokens =
      typeof rawCache === 'number' && Number.isFinite(rawCache) ? Math.max(0, Math.trunc(rawCache)) : 0;

    let tsMs = NaN;
    if (typeof obj.created_at === 'string' && obj.created_at.trim()) {
      tsMs = Date.parse(obj.created_at);
    } else if (typeof obj.created_at === 'number' && Number.isFinite(obj.created_at)) {
      tsMs = obj.created_at >= 1e12 ? obj.created_at : obj.created_at * 1000;
    }
    if (Number.isNaN(tsMs)) {
      if (fallbackMtimeMs > 0) tsMs = fallbackMtimeMs;
      else continue;
    }

    steps.push({
      createdAtMs: Math.trunc(tsMs),
      inputTokens,
      cacheReadTokens,
      outputTokens,
    });
  }

  return steps;
}

/**
 * Extract a real token-consumption step from Orca DB `$.body.contextUsage` for non-AGY providers
 * (such as Claude / Codex).
 * Returns `null` when BOTH `cacheReadInputTokens` and `outputTokens` are 0/missing — this
 * prevents treating context-window estimates (which only fill `inputTokens`) as real token usage
 * or fabricating `0%` cache hit rates.
 */
export function parseDbTurnTokenStep(
  contextUsageJson: string | null | undefined,
  fallbackTsMs: number
): TranscriptTokenStep | null {
  if (!contextUsageJson || typeof contextUsageJson !== 'string') return null;
  try {
    const parsed = JSON.parse(contextUsageJson) as {
      used?: {
        capturedAt?: number;
        usage?: {
          inputTokens?: number;
          cacheReadInputTokens?: number;
          cacheCreationInputTokens?: number;
          outputTokens?: number;
        };
      };
    };
    const usage = parsed?.used?.usage;
    if (!usage || typeof usage !== 'object') return null;

    const rawCacheRead =
      typeof usage.cacheReadInputTokens === 'number' && Number.isFinite(usage.cacheReadInputTokens)
        ? Math.max(0, Math.trunc(usage.cacheReadInputTokens))
        : 0;
    const rawOutput =
      typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)
        ? Math.max(0, Math.trunc(usage.outputTokens))
        : 0;

    // Require genuine non-zero cacheRead or output so context-only estimates never masquerade as usage
    if (rawCacheRead <= 0 && rawOutput <= 0) return null;

    const rawInput =
      typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)
        ? Math.max(0, Math.trunc(usage.inputTokens))
        : 0;
    const rawCacheCreate =
      typeof usage.cacheCreationInputTokens === 'number' && Number.isFinite(usage.cacheCreationInputTokens)
        ? Math.max(0, Math.trunc(usage.cacheCreationInputTokens))
        : 0;

    const capturedAt =
      typeof parsed?.used?.capturedAt === 'number' && Number.isFinite(parsed.used.capturedAt) && parsed.used.capturedAt > 0
        ? Math.trunc(parsed.used.capturedAt)
        : 0;
    const tsMs = fallbackTsMs > 0 ? Math.trunc(fallbackTsMs) : capturedAt;

    return {
      createdAtMs: tsMs,
      inputTokens: rawInput + rawCacheCreate,
      cacheReadTokens: rawCacheRead,
      outputTokens: rawOutput,
    };
  } catch {
    return null;
  }
}

function sumSteps(steps: readonly TranscriptTokenStep[]): {
  input: number;
  cacheRead: number;
  output: number;
  total: number;
  cacheHitRate: number | null;
} | null {
  if (steps.length === 0) return null;
  let input = 0;
  let cacheRead = 0;
  let output = 0;
  for (const s of steps) {
    input += s.inputTokens;
    cacheRead += s.cacheReadTokens;
    output += s.outputTokens;
  }
  const total = input + cacheRead + output;
  if (total <= 0) return null;
  return {
    input,
    cacheRead,
    output,
    total,
    cacheHitRate: computeCacheHitRatePercent(input, cacheRead),
  };
}

/**
 * Aggregate per-step token records into current-turn (since `lastHumanPromptAt`)
 * and session-cumulative metrics.
 */
export function aggregateTokenSteps(
  steps: readonly TranscriptTokenStep[],
  options: {
    lastHumanPromptAt?: number | null;
    isDispatchedWorker?: boolean;
    boundarySlackMs?: number;
  } = {}
): SessionTokenMetrics {
  const sessionSum = sumSteps(steps);
  if (!sessionSum) {
    return { ...EMPTY_SESSION_TOKEN_METRICS };
  }

  const hasHumanAnchor = Boolean(
    !options.isDispatchedWorker &&
      typeof options.lastHumanPromptAt === 'number' &&
      Number.isFinite(options.lastHumanPromptAt) &&
      options.lastHumanPromptAt > 0
  );

  if (!hasHumanAnchor) {
    return {
      turnInputTokens: sessionSum.input,
      turnCacheReadTokens: sessionSum.cacheRead,
      turnOutputTokens: sessionSum.output,
      turnTotalTokens: sessionSum.total,
      turnCacheHitRate: sessionSum.cacheHitRate,
      turnTokenScope: 'session',
      sessionInputTokens: sessionSum.input,
      sessionCacheReadTokens: sessionSum.cacheRead,
      sessionOutputTokens: sessionSum.output,
      sessionTotalTokens: sessionSum.total,
      sessionCacheHitRate: sessionSum.cacheHitRate,
    };
  }

  const slack =
    typeof options.boundarySlackMs === 'number' && Number.isFinite(options.boundarySlackMs) && options.boundarySlackMs >= 0
      ? options.boundarySlackMs
      : DEFAULT_TURN_BOUNDARY_SLACK_MS;
  const cutoff = (options.lastHumanPromptAt as number) - slack;
  const turnSteps = steps.filter((s) => s.createdAtMs >= cutoff);
  const turnSum = sumSteps(turnSteps);

  return {
    turnInputTokens: turnSum ? turnSum.input : null,
    turnCacheReadTokens: turnSum ? turnSum.cacheRead : null,
    turnOutputTokens: turnSum ? turnSum.output : null,
    turnTotalTokens: turnSum ? turnSum.total : null,
    turnCacheHitRate: turnSum ? turnSum.cacheHitRate : null,
    turnTokenScope: 'turn',
    sessionInputTokens: sessionSum.input,
    sessionCacheReadTokens: sessionSum.cacheRead,
    sessionOutputTokens: sessionSum.output,
    sessionTotalTokens: sessionSum.total,
    sessionCacheHitRate: sessionSum.cacheHitRate,
  };
}

interface CachedTranscriptEntry {
  mtimeMs: number;
  size: number;
  steps: TranscriptTokenStep[];
  lastAccessedAt: number;
}

async function safeStat(filePath: string): Promise<Stats | null> {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
}

export interface LoadSessionTokenTarget {
  sessionId: string;
  nativeId?: string | null;
  provider?: string | null;
  lastHumanPromptAt: number | null;
  isDispatchedWorker?: boolean;
  dbFallbackSteps?: TranscriptTokenStep[];
}

/**
 * On-demand AGY `transcript.jsonl` reader with bounded in-memory cache keyed by
 * `(filePath, mtimeMs, size)`. Zero full-directory scans; zero disk re-reads when unchanged.
 */
export class TranscriptTokenCache {
  private readonly maxEntries: number;
  private readonly cache = new Map<string, CachedTranscriptEntry>();
  private accessSeq = 0;
  public stats = { hits: 0, misses: 0, evictions: 0 };

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(8, maxEntries);
  }

  size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.stats = { hits: 0, misses: 0, evictions: 0 };
  }

  private evictIfNeeded(): void {
    while (this.cache.size > this.maxEntries) {
      let oldestKey: string | null = null;
      let oldestSeq = Infinity;
      for (const [k, v] of this.cache.entries()) {
        if (v.lastAccessedAt < oldestSeq) {
          oldestSeq = v.lastAccessedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.cache.delete(oldestKey);
      this.stats.evictions += 1;
    }
  }

  async resolveTranscriptFile(
    sessionId: string,
    nativeId: string | null | undefined,
    agySessionsDir: string
  ): Promise<{ filePath: string; stat: Stats } | null> {
    if (!sessionId || !agySessionsDir) return null;
    const dirHash = computeSessionDirHash(sessionId);
    const brainDir = join(agySessionsDir, dirHash, 'brain');

    // Fast path: O(1) direct stat using `adopted_native_id` from `agent_session_records`
    const cleanNative = typeof nativeId === 'string' ? nativeId.trim() : '';
    if (cleanNative && !cleanNative.includes('/') && !cleanNative.includes('\\') && !cleanNative.startsWith('.')) {
      const directPath = join(brainDir, cleanNative, '.system_generated', 'logs', 'transcript.jsonl');
      const st = await safeStat(directPath);
      if (st && st.isFile()) {
        return { filePath: directPath, stat: st };
      }
    }

    // Fallback: inspect only THIS session's `brain/` directory (never scans sibling sessions)
    let entries;
    try {
      entries = await fs.readdir(brainDir, { withFileTypes: true });
    } catch {
      return null;
    }

    let best: { filePath: string; stat: Stats } | null = null;
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name || ent.name.startsWith('.')) continue;
      const candPath = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      const st = await safeStat(candPath);
      if (!st || !st.isFile()) continue;
      if (
        !best ||
        st.size > best.stat.size ||
        (st.size === best.stat.size && st.mtimeMs > best.stat.mtimeMs) ||
        (st.size === best.stat.size && st.mtimeMs === best.stat.mtimeMs && candPath < best.filePath)
      ) {
        best = { filePath: candPath, stat: st };
      }
    }
    return best;
  }

  async readParsedSteps(filePath: string, st: Stats): Promise<TranscriptTokenStep[]> {
    const existing = this.cache.get(filePath);
    if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
      existing.lastAccessedAt = ++this.accessSeq;
      this.stats.hits += 1;
      return existing.steps;
    }

    this.stats.misses += 1;
    let text = '';
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch {
      return existing?.steps ?? [];
    }
    const steps = parseTranscriptTokenSteps(text, st.mtimeMs);
    this.cache.set(filePath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      steps,
      lastAccessedAt: ++this.accessSeq,
    });
    this.evictIfNeeded();
    return steps;
  }

  async loadForSession(
    target: LoadSessionTokenTarget,
    agySessionsDir: string,
    boundarySlackMs = DEFAULT_TURN_BOUNDARY_SLACK_MS
  ): Promise<SessionTokenMetrics> {
    const prov = (target.provider || '').trim().toLowerCase();
    // Try AGY transcript when provider is antigravity or unspecified
    if (!prov || prov === 'antigravity') {
      const found = await this.resolveTranscriptFile(target.sessionId, target.nativeId, agySessionsDir);
      if (found) {
        const steps = await this.readParsedSteps(found.filePath, found.stat);
        if (steps.length > 0) {
          return aggregateTokenSteps(steps, {
            lastHumanPromptAt: target.lastHumanPromptAt,
            isDispatchedWorker: target.isDispatchedWorker,
            boundarySlackMs,
          });
        }
      }
    }

    // Non-AGY smooth fallback when DB carries real non-zero cacheReadInputTokens / outputTokens
    if (target.dbFallbackSteps && target.dbFallbackSteps.length > 0) {
      return aggregateTokenSteps(target.dbFallbackSteps, {
        lastHumanPromptAt: target.lastHumanPromptAt,
        isDispatchedWorker: target.isDispatchedWorker,
        boundarySlackMs,
      });
    }

    return { ...EMPTY_SESSION_TOKEN_METRICS };
  }
}

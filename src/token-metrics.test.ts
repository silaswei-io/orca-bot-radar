import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TranscriptTokenCache,
  aggregateTokenSteps,
  computeCacheHitRatePercent,
  computeSessionDirHash,
  extractHumanPromptTimestampMs,
  parseDbTurnTokenStep,
  parseTranscriptTokenSteps,
} from './token-metrics.ts';

function writeTranscriptFile(baseDir: string, relParts: string[], lines: string[]): string {
  const fullPath = path.join(baseDir, ...relParts, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${lines.join('\n')}\n`, 'utf8');
  return fullPath;
}

test('extractHumanPromptTimestampMs extracts observedAt ms, normalizes seconds, and falls back to orca:<ms>- itemId', () => {
  // Direct ms timestamp
  assert.equal(extractHumanPromptTimestampMs(1798623756909, 'orca:1798623756879-abc'), 1798623756909);
  assert.equal(extractHumanPromptTimestampMs('1798623756909', null), 1798623756909);

  // Unix seconds normalized to ms
  assert.equal(extractHumanPromptTimestampMs(1798623756, null), 1798623756000);

  // Fallback to itemId when observedAt is null / 0 / invalid
  assert.equal(extractHumanPromptTimestampMs(null, 'orca:1798623756879-75fe9c04'), 1798623756879);
  assert.equal(extractHumanPromptTimestampMs(0, 'orca:1798623756879-75fe9c04'), 1798623756879);
  assert.equal(extractHumanPromptTimestampMs('NaN', 'orca:1798623756-short'), 1798623756000);

  // Reject bogus small integers & missing inputs
  assert.equal(extractHumanPromptTimestampMs(42, 'not-orca-id'), null);
  assert.equal(extractHumanPromptTimestampMs(null, null), null);
});

test('parseTranscriptTokenSteps & computeCacheHitRatePercent align 100% with agy-multi-quota caliber', () => {
  const ts1 = '2026-12-30T09:19:39Z';
  const ts2 = '2026-12-30T09:19:51Z';
  const content = [
    // Non-MODEL lines must be ignored
    JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: ts1, input_tokens: 99999 }),
    JSON.stringify({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: ts1, output_tokens: 88888 }),
    // Partial/corrupt JSON mid-write must be ignored safely
    '{"source":"MODEL","input_tokens":500,"output_tokens":',
    // Real AGY MODEL step 1 (cold prompt: 23811 new input, 0 cache read, 1356 output)
    JSON.stringify({
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-xhigh',
      created_at: ts1,
      input_tokens: 23811,
      cache_read_tokens: 0,
      output_tokens: 1356,
    }),
    // Real AGY MODEL step 2 (8295 uncached new input + 23812 cache read + 409 output)
    JSON.stringify({
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-xhigh',
      created_at: ts2,
      input_tokens: 8295,
      cache_read_tokens: 23812,
      output_tokens: 409,
    }),
    // Synthetic CHECKPOINT without source field (preserved just like agy-multi-quota)
    JSON.stringify({
      type: 'CHECKPOINT',
      created_at: ts2,
      input_tokens: 500,
      cache_read_tokens: 2000,
      output_tokens: 100,
    }),
  ].join('\n');

  const steps = parseTranscriptTokenSteps(content);
  assert.equal(steps.length, 3);
  assert.deepEqual(steps[0], {
    createdAtMs: Date.parse(ts1),
    inputTokens: 23811,
    cacheReadTokens: 0,
    outputTokens: 1356,
  });
  assert.deepEqual(steps[1], {
    createdAtMs: Date.parse(ts2),
    inputTokens: 8295,
    cacheReadTokens: 23812,
    outputTokens: 409,
  });
  assert.deepEqual(steps[2], {
    createdAtMs: Date.parse(ts2),
    inputTokens: 500,
    cacheReadTokens: 2000,
    outputTokens: 100,
  });

  // Zero denominator returns null (never fake 0%)
  assert.equal(computeCacheHitRatePercent(0, 0), null);
  // Genuine 0 cache read with >0 input returns 0
  assert.equal(computeCacheHitRatePercent(23811, 0), 0);
  // Step 2: 23812 / (8295 + 23812) = 74.16% -> 74
  assert.equal(computeCacheHitRatePercent(8295, 23812), 74);
});

test('aggregateTokenSteps separates current turn (with 2s truncation slack) from session cumulative and handles worker/empty scopes', () => {
  const tOld = Date.parse('2026-12-30T09:10:00Z');
  // User prompt arrived at 09:20:00.850Z; AGY transcript created_at truncates to 09:20:00.000Z (-850ms)
  const humanPromptAt = Date.parse('2026-12-30T09:20:00.850Z');
  const tTurn1 = Date.parse('2026-12-30T09:20:00Z');
  const tTurn2 = Date.parse('2026-12-30T09:20:15Z');

  const steps = [
    { createdAtMs: tOld, inputTokens: 10_000, cacheReadTokens: 40_000, outputTokens: 1_000 },
    { createdAtMs: tTurn1, inputTokens: 2_000, cacheReadTokens: 18_000, outputTokens: 500 },
    { createdAtMs: tTurn2, inputTokens: 1_000, cacheReadTokens: 19_000, outputTokens: 500 },
  ];

  // Human session: turn includes tTurn1 & tTurn2 (despite 850ms second-truncation), excludes tOld
  const humanMetrics = aggregateTokenSteps(steps, { lastHumanPromptAt: humanPromptAt, isDispatchedWorker: false });
  assert.equal(humanMetrics.turnTokenScope, 'turn');
  assert.equal(humanMetrics.turnInputTokens, 3_000);
  assert.equal(humanMetrics.turnCacheReadTokens, 37_000);
  assert.equal(humanMetrics.turnOutputTokens, 1_000);
  assert.equal(humanMetrics.turnTotalTokens, 41_000);
  // 37000 / (3000 + 37000) = 92.5% -> 93%
  assert.equal(humanMetrics.turnCacheHitRate, 93);
  // Session cumulative: in=13000, cache=77000, out=2000, total=92000, hit=77000/90000=86%
  assert.equal(humanMetrics.sessionInputTokens, 13_000);
  assert.equal(humanMetrics.sessionCacheReadTokens, 77_000);
  assert.equal(humanMetrics.sessionOutputTokens, 2_000);
  assert.equal(humanMetrics.sessionTotalTokens, 92_000);
  assert.equal(humanMetrics.sessionCacheHitRate, 86);

  // Fresh prompt with no MODEL step yet: turn* must be null (no fake 0%), session* preserved
  const pendingMetrics = aggregateTokenSteps(steps, {
    lastHumanPromptAt: Date.parse('2026-12-30T09:25:00Z'),
    isDispatchedWorker: false,
  });
  assert.equal(pendingMetrics.turnTokenScope, 'turn');
  assert.equal(pendingMetrics.turnTotalTokens, null);
  assert.equal(pendingMetrics.turnCacheHitRate, null);
  assert.equal(pendingMetrics.sessionTotalTokens, 92_000);
  assert.equal(pendingMetrics.sessionCacheHitRate, 86);

  // Dispatched worker (no human prompt): aggregates entire subtask with scope='session'
  const workerMetrics = aggregateTokenSteps(steps, { lastHumanPromptAt: null, isDispatchedWorker: true });
  assert.equal(workerMetrics.turnTokenScope, 'session');
  assert.equal(workerMetrics.turnTotalTokens, 92_000);
  assert.equal(workerMetrics.turnCacheHitRate, 86);
  assert.equal(workerMetrics.sessionTotalTokens, 92_000);

  // Empty steps -> all null
  const empty = aggregateTokenSteps([], { lastHumanPromptAt: humanPromptAt });
  assert.equal(empty.turnTotalTokens, null);
  assert.equal(empty.turnCacheHitRate, null);
  assert.equal(empty.sessionTotalTokens, null);
  assert.equal(empty.sessionCacheHitRate, null);
});

test('parseDbTurnTokenStep accepts real Claude/Codex usage and rejects context-only estimates (zero fake 0%)', () => {
  // AGY/OpenCode context estimate (cacheRead=0, output=0) -> MUST return null
  const agyEstimate = JSON.stringify({
    used: {
      kind: 'estimate',
      capturedAt: 1797008228453,
      usage: { inputTokens: 364726, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0 },
    },
    window: { tokens: 1048576 },
  });
  assert.equal(parseDbTurnTokenStep(agyEstimate, 1797008228453), null);

  // Real Claude turn usage (non-zero cacheRead & output) -> accepted cleanly
  const claudeUsage = JSON.stringify({
    used: {
      kind: 'estimate',
      capturedAt: 1798623800000,
      usage: { inputTokens: 1200, cacheCreationInputTokens: 800, cacheReadInputTokens: 18000, outputTokens: 600 },
    },
  });
  const step = parseDbTurnTokenStep(claudeUsage, 1798623800000);
  assert.deepEqual(step, {
    createdAtMs: 1798623800000,
    inputTokens: 2000,
    cacheReadTokens: 18000,
    outputTokens: 600,
  });
});

test('TranscriptTokenCache caches by (filePath, mtimeMs, size), invalidates on write, evicts over cap, and falls back for non-AGY', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-tok-cache-'));
  try {
    const agyDir = path.join(tmpDir, 'agy-sessions');
    const sid = '11111111-2222-3333-4444-555555555555';
    const nativeId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const dirHash = computeSessionDirHash(sid);

    const t1 = '2026-12-30T10:00:00Z';
    const t2 = '2026-12-30T10:01:00Z';
    const tp = writeTranscriptFile(agyDir, [dirHash, 'brain', nativeId], [
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: t1, input_tokens: 5000, cache_read_tokens: 15000, output_tokens: 500 }),
    ]);

    const cache = new TranscriptTokenCache(8);

    // 1. Cold read -> cache miss
    const m1 = await cache.loadForSession(
      { sessionId: sid, nativeId, provider: 'antigravity', lastHumanPromptAt: Date.parse(t1), isDispatchedWorker: false },
      agyDir
    );
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.hits, 0);
    assert.equal(m1.turnTotalTokens, 20500);
    assert.equal(m1.turnCacheHitRate, 75);

    // 2. Unchanged file -> cache hit (zero re-read!)
    const m2 = await cache.loadForSession(
      { sessionId: sid, nativeId, provider: 'antigravity', lastHumanPromptAt: Date.parse(t1), isDispatchedWorker: false },
      agyDir
    );
    assert.equal(cache.stats.misses, 1);
    assert.equal(cache.stats.hits, 1);
    assert.equal(m2.turnTotalTokens, 20500);

    // 3. Append a new MODEL step -> file size changes -> cache invalidated & re-parsed
    fs.appendFileSync(
      tp,
      `${JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: t2, input_tokens: 1000, cache_read_tokens: 19000, output_tokens: 500 })}\n`,
      'utf8'
    );
    const m3 = await cache.loadForSession(
      { sessionId: sid, nativeId, provider: 'antigravity', lastHumanPromptAt: Date.parse(t2), isDispatchedWorker: false },
      agyDir
    );
    assert.equal(cache.stats.misses, 2);
    assert.equal(m3.turnTotalTokens, 20500);
    assert.equal(m3.turnCacheHitRate, 95);
    assert.equal(m3.sessionTotalTokens, 41000);
    assert.equal(m3.sessionCacheHitRate, 85);

    // 4. Fallback inside session brain/ when nativeId is null
    const mFallback = await cache.loadForSession(
      { sessionId: sid, nativeId: null, provider: 'antigravity', lastHumanPromptAt: Date.parse(t2), isDispatchedWorker: false },
      agyDir
    );
    assert.equal(mFallback.turnTotalTokens, 20500);
    assert.equal(cache.stats.hits, 2);

    // 5. Non-AGY provider (claude) uses dbFallbackSteps smoothly; empty returns null
    const claudeMetrics = await cache.loadForSession(
      {
        sessionId: '22222222-2222-2222-2222-222222222222',
        provider: 'claude',
        lastHumanPromptAt: Date.parse(t2),
        dbFallbackSteps: [{ createdAtMs: Date.parse(t2), inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 400 }],
      },
      agyDir
    );
    assert.equal(claudeMetrics.turnTotalTokens, 10400);
    assert.equal(claudeMetrics.turnCacheHitRate, 90);

    const noDataMetrics = await cache.loadForSession(
      {
        sessionId: '33333333-3333-3333-3333-333333333333',
        provider: 'codex',
        lastHumanPromptAt: Date.parse(t2),
      },
      agyDir
    );
    assert.equal(noDataMetrics.turnTotalTokens, null);
    assert.equal(noDataMetrics.turnCacheHitRate, null);

    // 6. Bounded eviction when exceeding maxEntries (8)
    for (let i = 0; i < 10; i++) {
      const s = `00000000-0000-0000-0000-0000000000${String(i).padStart(2, '0')}`;
      const h = computeSessionDirHash(s);
      writeTranscriptFile(agyDir, [h, 'brain', `conv-${i}`], [
        JSON.stringify({ source: 'MODEL', created_at: t1, input_tokens: 100, cache_read_tokens: 900, output_tokens: 50 }),
      ]);
      await cache.loadForSession({ sessionId: s, nativeId: `conv-${i}`, provider: 'antigravity', lastHumanPromptAt: null }, agyDir);
    }
    assert.ok(cache.size() <= 8, `Expected bounded cache <= 8, got ${cache.size()}`);
    assert.ok(cache.stats.evictions >= 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

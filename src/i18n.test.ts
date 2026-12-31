import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  detectInterruptReason,
  evaluateEntryCloseGuard,
  executeRemoveStaleAction,
  formatNotificationPayload,
  formatStatusBarPayload,
  formatStructuredCloseBlockersReason,
  normalizeLanguagePreference,
  parseSessionAutomationsMap,
  resolveEffectiveLanguage,
  translateBotChatCloseReason,
} from './worker.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = JSON.parse(readFileSync(resolve(REPO_ROOT, 'orca-plugin.json'), 'utf8'));
const PKG = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'));
const README = readFileSync(resolve(REPO_ROOT, 'README.md'), 'utf8');
const PANEL_HTML = readFileSync(resolve(REPO_ROOT, 'panel/index.html'), 'utf8');
const WORKER_TS = readFileSync(resolve(REPO_ROOT, 'src/worker.ts'), 'utf8');

function extractScript(html: string): string {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'panel/index.html must contain inline <script>');
  return m[1];
}

class MiniClassList {
  private set = new Set<string>();
  constructor(initial = '') {
    this.setFromString(initial);
  }
  setFromString(cls: string) {
    this.set = new Set(cls.split(/\s+/).filter(Boolean));
  }
  add(...names: string[]) {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  contains(name: string) {
    return this.set.has(name);
  }
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) {
      this.set.add(name);
      return true;
    }
    this.set.delete(name);
    return false;
  }
  toString() {
    return Array.from(this.set).join(' ');
  }
}

class MiniElement {
  id: string;
  tagName: string;
  attrs = new Map<string, string>();
  classList: MiniClassList;
  style: Record<string, string> = {};
  textContent = '';
  innerHTML = '';
  value = '';
  checked = false;
  disabled = false;
  indeterminate = false;
  scrollTop = 0;
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  title = '';
  lang = '';
  dataset: Record<string, string> = {};

  constructor(id = '', tagName = 'DIV', initialClass = '', attrs: Record<string, string> = {}) {
    this.id = id;
    this.tagName = tagName;
    this.classList = new MiniClassList(initialClass);
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  get className() {
    return this.classList.toString();
  }
  set className(v: string) {
    this.classList.setFromString(v);
  }
  getAttribute(k: string) {
    return this.attrs.has(k) ? this.attrs.get(k)! : null;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  dispatchEvent(type: string, ev: Record<string, unknown> = {}) {
    for (const fn of this.listeners.get(type) || []) fn(ev);
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  closest(selector: string): MiniElement | null {
    for (const part of selector.split(',').map((s) => s.trim())) {
      if (part.startsWith('#') && this.id === part.slice(1)) return this;
      if (part.startsWith('[') && part.endsWith(']') && this.attrs.has(part.slice(1, -1))) return this;
    }
    return null;
  }
  blur() {}
  remove() {}
  getBoundingClientRect() {
    return { top: 0, bottom: 50, left: 0, right: 300, width: 300, height: 50 };
  }
}

function createI18nPanelHarness(opts: {
  orcaLocale?: string;
  navigatorLanguage?: string;
  innerWidth?: number;
  rpcHandler?: (method: string, data?: unknown) => unknown;
} = {}) {
  const storage = new Map<string, string>();
  const elements = new Map<string, MiniElement>();
  const reg = (id: string, tag = 'DIV', cls = '', attrs: Record<string, string> = {}) => {
    const el = new MiniElement(id, tag, cls, attrs);
    elements.set(id, el);
    return el;
  };
  const ids = [
    'searchInput', 'btnNotify', 'btnRefresh', 'btnSettings', 'toast', 'workspaceSplit', 'listShell',
    'scopeSectionHead', 'scopeTabsGroup', 'tabScopeHome', 'tabScopeHomeLabel', 'scopeHomeCount', 'scopeHomeDot',
    'tabScopeSub', 'tabScopeSubLabel', 'scopeSubCount', 'scopeSubDot', 'sortWrap', 'sortSelect',
    'sortOptDefault', 'sortOptContext', 'sortOptDuration', 'filterStrip',
    'kpiAllLabel', 'kpiAll', 'kpiInterruptedLabel', 'kpiInterrupted', 'kpiNeedsLabel', 'kpiNeeds',
    'kpiWorkingLabel', 'kpiWorking', 'kpiJustDoneLabel', 'kpiJustDone', 'kpiClosableLabel', 'kpiClosable',
    'subToolbar', 'botFilterScroll', 'scopeBatchOps', 'btnBatchRetry', 'btnNextNeeds', 'btnAckAllDone', 'btnBatchClose',
    'treeContent', 'emptyLoadingText', 'sideInspector', 'settingsShell', 'settingsHeadTitle', 'btnSettingsBack',
    'settingsCardLangTitle', 'lblLanguage', 'setLanguage', 'langOptAuto', 'descLanguage',
    'settingsVerCardTitle', 'setCurrentVer', 'setSourceTag', 'updateBadge', 'updateSummary', 'updateMeta',
    'approveBox', 'approveReason', 'approveCmd', 'btnCopyApprove', 'btnCheckUpdate', 'btnRunUpdate',
    'settingsCardNotifyTitle', 'lblNotifyNeeds', 'descNotifyNeeds', 'lblNotifyDone', 'descNotifyDone', 'descNotifyTip',
    'lblOnlyBots', 'descOnlyBots', 'settingsCardSyncTitle', 'lblPollInterval', 'lblWarnK', 'lblHighK', 'lblCliPath',
    'btnResetSettings', 'btnSaveSettings', 'settingsCardMaintTitle', 'descMaint', 'btnClearDismissed', 'btnClearIgnored',
    'setNotifyNeeds', 'setNotifyDone', 'setOnlyBots', 'setPollInterval', 'setWarnK', 'setHighK', 'setCliPath',
    'batchConfirmModal', 'batchModalTitle', 'btnCloseBatchModal', 'modalSideSection', 'chkCleanSide',
    'modalSideTitle', 'modalSideSub', 'modalHomeSection', 'chkCleanHomes', 'modalHomeTitle', 'modalHomeDesc',
    'modalHomeBotChips', 'btnCancelBatchModal', 'btnConfirmBatchModal',
  ];
  for (const id of ids) reg(id);
  elements.get('sortSelect')!.value = 'default';
  elements.get('setLanguage')!.value = 'auto';

  const kpiButtons = [
    new MiniElement('', 'BUTTON', 'kpi all selected', { 'data-filter': 'all' }),
    new MiniElement('', 'BUTTON', 'kpi interrupted zero-hide', { 'data-filter': 'interrupted' }),
    new MiniElement('', 'BUTTON', 'kpi needs zero-hide', { 'data-filter': 'needs_you' }),
    new MiniElement('', 'BUTTON', 'kpi working', { 'data-filter': 'working' }),
    new MiniElement('', 'BUTTON', 'kpi just-done', { 'data-filter': 'just_done' }),
    new MiniElement('', 'BUTTON', 'kpi closable', { 'data-filter': 'closable' }),
  ];
  const docElement = new MiniElement('html', 'HTML');
  const rpcCalls: Array<{ method: string; data: unknown }> = [];
  const docMock = {
    title: '',
    visibilityState: 'visible',
    documentElement: docElement,
    body: { appendChild: () => {} },
    getElementById: (id: string) => elements.get(id) || null,
    querySelectorAll: (sel: string) => (sel === '.kpi' ? kpiButtons : []),
    createElement: (tag: string) => new MiniElement('', tag.toUpperCase()),
    elementFromPoint: () => null,
    addEventListener: () => {},
  };
  const winMock: Record<string, unknown> = {
    innerWidth: opts.innerWidth ?? 300,
    innerHeight: 720,
    getSelection: () => ({ toString: () => '' }),
    addEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    orca: {
      locale: opts.orcaLocale,
      plugin: {
        request: async (method: string, data?: unknown) => {
          rpcCalls.push({ method, data });
          if (opts.rpcHandler) return opts.rpcHandler(method, data);
          return null;
        },
        on: () => {},
      },
    },
  };

  const ctx = vm.createContext({
    window: winMock,
    document: docMock,
    localStorage: {
      getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
      setItem: (k: string, v: string) => storage.set(k, String(v)),
      removeItem: (k: string) => storage.delete(k),
    },
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)' }),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
    cancelAnimationFrame: () => {},
    navigator: opts.navigatorLanguage !== undefined ? { language: opts.navigatorLanguage } : {},
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    parseInt,
    isFinite,
  });

  vm.runInContext(extractScript(PANEL_HTML), ctx);

  const api = vm.runInContext(
    `({
      getState: () => state,
      render: () => render(),
      getUiLang: () => getUiLang(),
      resolveUiLang: (p, l) => resolveUiLang(p, l),
      bucketLabel: (b, r, w, i, e) => bucketLabel(b, r, w, i, e),
      fmtDuration: (ms) => fmtDuration(ms),
      fmtTriggerCountdown: (t, n) => fmtTriggerCountdown(t, n),
      fmtScheduledTriggerMeta: (t, n) => fmtScheduledTriggerMeta(t, n),
      openBatchConfirmModal: (m) => openBatchConfirmModal(m),
      buildDetailStatsHtml: (e) => buildDetailStatsHtml(e),
      buildEntryDetailHtml: (e, m) => buildEntryDetailHtml(e, m),
      renderSettingsPanel: (s) => renderSettingsPanel(s),
    })`,
    ctx
  );

  return { api, elements, docMock, docElement, rpcCalls, storage };
}

test('v2.18.0 Brand & Manifest contract: Bot 任务台 · Bot Deck, preserved id/assets/icon.path, language enum setting, zero legacy brand names', () => {
  assert.equal(MANIFEST.id, 'bot-radar');
  assert.equal(MANIFEST.version, '2.18.0');
  assert.equal(PKG.version, '2.18.0');
  assert.equal(MANIFEST.name, 'Bot 任务台 · Bot Deck');
  assert.equal(MANIFEST.contributes.panels[0].title, 'Bot 任务台');
  assert.equal(MANIFEST.contributes.statusBarItems[0].tooltip, 'Bot 任务台：点击立即刷新状态');
  assert.equal(
    MANIFEST.contributes.panels[0].icon.path,
    'M7.5 3H16.5M5.2 6.8H18.8M5.2 10.6H18.8A2.2 2.2 0 0 1 21 12.8V18.8A2.2 2.2 0 0 1 18.8 21H5.2A2.2 2.2 0 0 1 3 18.8V12.8A2.2 2.2 0 0 1 5.2 10.6ZM7.2 15.8H12M17.05 15.8A0.45 0.45 0 1 0 16.15 15.8A0.45 0.45 0 1 0 17.05 15.8'
  );
  for (const cmd of MANIFEST.contributes.commands) {
    assert.ok(cmd.id.startsWith('botRadar.'), `Technical command ID preserved: ${cmd.id}`);
    assert.ok(cmd.title.startsWith('Bot 任务台: '), `Visible command title uses Bot 任务台: ${cmd.title}`);
  }
  const langSetting = MANIFEST.contributes.settings.find((s: { key: string }) => s.key === 'language');
  assert.ok(langSetting, 'Manifest must declare language setting');
  assert.equal(langSetting.type, 'string');
  assert.equal(langSetting.default, 'auto');
  assert.deepEqual(langSetting.enum, ['auto', 'zh', 'en']);

  // Zero legacy brand names in user-visible files
  const legacyRe = /Bot Radar|Bot 雷达|Bot 工作台|图谱/;
  assert.doesNotMatch(JSON.stringify(MANIFEST), legacyRe);
  assert.doesNotMatch(JSON.stringify(PKG), legacyRe);
  assert.doesNotMatch(README, legacyRe);
  assert.doesNotMatch(PANEL_HTML, legacyRe);
  assert.doesNotMatch(WORKER_TS, legacyRe);
});

test('Backend i18n: resolveEffectiveLanguage, statusBar, notifications, close guards, blockers, and removeStale in zh & en', async () => {
  assert.equal(normalizeLanguagePreference('ZH'), 'zh');
  assert.equal(normalizeLanguagePreference('en'), 'en');
  assert.equal(normalizeLanguagePreference('invalid'), 'auto');

  assert.equal(resolveEffectiveLanguage('auto', 'zh-CN'), 'zh');
  assert.equal(resolveEffectiveLanguage('auto', 'ZH-Hant-TW'), 'zh');
  assert.equal(resolveEffectiveLanguage('auto', 'en-US'), 'en');
  assert.equal(resolveEffectiveLanguage('auto', 'ja-JP'), 'en');
  assert.equal(resolveEffectiveLanguage('auto', ''), 'en');
  assert.equal(resolveEffectiveLanguage('zh', 'en-US'), 'zh');
  assert.equal(resolveEffectiveLanguage('en', 'zh-CN'), 'en');

  const now = 1_760_000_000_000;
  const snap = {
    counts: {
      interrupted: 0,
      needsYou: 2,
      working: 3,
      waiting: 1,
      scheduledWait: 1,
      closable: 4,
      closableDirect: 4,
      closableHomes: 0,
      staleTaskBlocked: 0,
      justCompleted: 0,
      homeIdle: 1,
      totalBots: 6,
      heavyContext: 1,
      maxContextTokens: 210_000,
    },
    entries: [],
  };
  const sbZh = formatStatusBarPayload(snap, 'zh', now);
  const sbEn = formatStatusBarPayload(snap, 'en', now);
  assert.equal(sbZh.text, '2 待确认 · 3 工作中');
  assert.match(sbZh.tooltip, /^Bot 任务台 — /);
  assert.equal(sbEn.text, '2 review · 3 working');
  assert.match(sbEn.tooltip, /^Bot Deck — /);
  assert.doesNotMatch(sbEn.text, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(sbEn.tooltip, /[\u4e00-\u9fff]/);

  const notifEn = formatNotificationPayload(
    'interrupted',
    { name: '04-Dev', title: 'Build API', lastMessage: 'Timeout', interruptReason: 'Execution failed' },
    'en'
  );
  assert.match(notifEn.title, /04-Dev interrupted/);
  assert.doesNotMatch(notifEn.title + notifEn.body, /[\u4e00-\u9fff]/);

  assert.equal(detectInterruptReason({ rawState: 'done', outcome: 'failure', lang: 'en' }), 'Execution failed');
  assert.equal(detectInterruptReason({ rawState: 'done', outcome: 'failure', lang: 'zh' }), '执行失败');

  const guardEn = evaluateEntryCloseGuard(
    {
      isHome: false,
      waitingOnChildren: false,
      bucket: 'stale_task_blocked',
      staleBlockedTasks: [{ runId: 'r1', taskId: 't1', status: 'blocked' }],
    },
    { lang: 'en' }
  );
  assert.equal(guardEn.allowed, false);
  assert.match(guardEn.reason || '', /Bot Deck/);
  assert.doesNotMatch(guardEn.reason || '', /[\u4e00-\u9fff]/);

  const blockerEn = formatStructuredCloseBlockersReason(['pinned_tab', 'active_scheduled_wait'], undefined, 'en');
  assert.match(blockerEn, /Cannot close chat: tab is pinned/);
  assert.doesNotMatch(blockerEn, /[\u4e00-\u9fff]/);

  const translatedEn = translateBotChatCloseReason('Cannot close home chat', 'en');
  assert.match(translatedEn, /Bot Home Chat/);
  assert.doesNotMatch(translatedEn, /[\u4e00-\u9fff]/);

  const autoMapEn = parseSessionAutomationsMap(
    [{ id: 'a1', enabled: true, once: { at: now + 60_000 }, bot: { runsIn: 'chat', chat: { sessionId: '00000000-0000-0000-0000-000000000099' } } }],
    'en'
  );
  assert.equal(autoMapEn.get('00000000-0000-0000-0000-000000000099')?.primaryWaitName, 'Scheduled Wait');

  const rmEn = await executeRemoveStaleAction({
    target: { key: 'k1', bucket: 'working', isBot: true, isHome: false, updatedAt: now },
    hiddenStaleMap: {},
    lang: 'en',
    onSaveHiddenStale: async () => {},
  });
  assert.equal(rmEn.ok, false);
  assert.doesNotMatch(rmEn.error || '', /[\u4e00-\u9fff]/);
});

test('Frontend i18n: auto/zh/en with orca.locale & navigator.language, live switching, and zero Chinese leak in English mode', async () => {
  // 1. Auto follows orca.locale -> en-US
  const hEn = createI18nPanelHarness({ orcaLocale: 'en-US', innerWidth: 300 });
  assert.equal(hEn.api.getUiLang(), 'en');
  assert.equal(hEn.docMock.title, 'Bot Deck');
  assert.equal(hEn.docElement.lang, 'en');
  assert.equal(hEn.elements.get('tabScopeHomeLabel')!.textContent, 'Home');
  assert.equal(hEn.elements.get('tabScopeSubLabel')!.textContent, 'Sub-chats');
  assert.equal(hEn.elements.get('kpiAllLabel')!.textContent, 'All');
  assert.equal(hEn.elements.get('kpiInterruptedLabel')!.textContent, 'Alerts');
  assert.equal(hEn.elements.get('kpiNeedsLabel')!.textContent, 'Needs You');
  assert.equal(hEn.elements.get('settingsVerCardTitle')!.textContent, 'Bot Deck · Version & Updates');

  // 2. Fallback to navigator.language when orca.locale is empty
  const hNavZh = createI18nPanelHarness({ orcaLocale: '', navigatorLanguage: 'zh-CN' });
  assert.equal(hNavZh.api.getUiLang(), 'zh');
  assert.equal(hNavZh.docMock.title, 'Bot 任务台');

  const hNavJa = createI18nPanelHarness({ orcaLocale: '', navigatorLanguage: 'ja-JP' });
  assert.equal(hNavJa.api.getUiLang(), 'en');

  // 3. Full English snapshot rendering: cards, expanded 6-tile stats, interrupted multi-button bar, scheduled wait, stale blocked, modal, inspector
  const now = Date.now();
  const enSnapshot = {
    version: '2.18.0',
    updatedAt: now,
    platform: 'darwin',
    cliAvailable: true,
    settings: {
      language: 'en',
      notifyOnNeedsYou: false,
      notifyOnDone: false,
      onlyBotsDefault: false,
      pollIntervalSeconds: 3,
      orcaCliPath: '',
      contextWarnTokens: 90_000,
      contextHighTokens: 160_000,
    },
    entries: [
      {
        key: 'sub:parent',
        workspaceId: 'ws-1',
        sessionId: '00000000-0000-0000-0000-000000000101',
        name: '01-Lead',
        botName: '01-Lead',
        project: 'Bots',
        isBot: true,
        isHome: false,
        canDirectClose: false,
        title: 'Release v2.18.0 Pipeline',
        bucket: 'working',
        rawState: 'done',
        waitingOnChildren: true,
        lastMessage: 'Coordinating child tasks',
        lastHumanPromptAt: now - 125_000,
        updatedAt: now - 5_000,
        stateStartedAt: now - 125_000,
        turnCount: 4,
        contextTokens: 260_000,
        contextWindow: 300_000,
        contextPercent: 87,
        contextLevel: 'critical',
        turnTotalTokens: 45_000,
        turnInputTokens: 8_000,
        turnCacheReadTokens: 35_000,
        turnOutputTokens: 2_000,
        turnCacheHitRate: 81,
        sessionTotalTokens: 190_000,
        sessionCacheHitRate: 85,
      },
      {
        key: 'sub:child1',
        workspaceId: 'ws-2',
        sessionId: '00000000-0000-0000-0000-000000000102',
        name: '04-Dev',
        botName: '04-Dev',
        project: 'Bots',
        isBot: true,
        isHome: false,
        delegatedFrom: '01-Lead',
        delegatedFromSessionId: '00000000-0000-0000-0000-000000000101',
        canDirectClose: false,
        title: 'Implement i18n',
        bucket: 'working',
        rawState: 'working',
        waitingOnChildren: false,
        lastMessage: 'Editing panel',
        updatedAt: now - 2_000,
        stateStartedAt: now - 40_000,
        contextTokens: 80_000,
        contextLevel: 'ok',
      },
      {
        key: 'sub:child2',
        workspaceId: 'ws-3',
        sessionId: '00000000-0000-0000-0000-000000000103',
        name: '05-QA',
        botName: '05-QA',
        project: 'Bots',
        isBot: true,
        isHome: false,
        delegatedFrom: '01-Lead',
        delegatedFromSessionId: '00000000-0000-0000-0000-000000000101',
        canDirectClose: true,
        title: 'Verify narrow sidebar',
        bucket: 'closable',
        rawState: 'done',
        waitingOnChildren: false,
        lastMessage: 'All checks passed',
        updatedAt: now - 10_000,
        stateStartedAt: now - 50_000,
        contextTokens: 32_000,
        contextLevel: 'ok',
      },
      {
        key: 'sub:int',
        workspaceId: 'ws-4',
        sessionId: '00000000-0000-0000-0000-000000000104',
        name: '02-Research',
        botName: '02-Research',
        project: 'Bots',
        isBot: true,
        isHome: false,
        canDirectClose: true,
        title: 'Market benchmark',
        bucket: 'interrupted',
        rawState: 'done',
        interruptReason: 'Execution failed',
        waitingOnChildren: false,
        lastMessage: 'Upstream timeout',
        updatedAt: now - 30_000,
        stateStartedAt: now - 90_000,
      },
      {
        key: 'sub:wait',
        workspaceId: 'ws-5',
        sessionId: '00000000-0000-0000-0000-000000000105',
        name: '03-UI',
        botName: '03-UI',
        project: 'Bots',
        isBot: true,
        isHome: false,
        canDirectClose: false,
        title: 'Check deploy timer',
        bucket: 'scheduled_wait',
        rawState: 'done',
        hasActiveWait: true,
        waitName: 'Deploy check',
        waitUntilAt: now + 20 * 60_000,
        scheduledWaits: [{ id: 'w1', name: 'Deploy check', kind: 'once_wait', triggerAt: now + 20 * 60_000, rrule: null }],
        waitingOnChildren: false,
        lastMessage: 'Waiting',
        updatedAt: now - 15_000,
        stateStartedAt: now - 60_000,
      },
      {
        key: 'sub:stale',
        workspaceId: 'ws-6',
        sessionId: '00000000-0000-0000-0000-000000000106',
        name: '06-Copy',
        botName: '06-Copy',
        project: 'Bots',
        isBot: true,
        isHome: false,
        canDirectClose: false,
        title: 'Old blocked worker',
        bucket: 'stale_task_blocked',
        rawState: 'done',
        staleBlockedTasks: [{ runId: 'r1', taskId: 't1', status: 'blocked' }],
        waitingOnChildren: false,
        lastMessage: '',
        updatedAt: now - 40_000,
        stateStartedAt: now - 100_000,
      },
    ],
  };

  hEn.api.getState().snapshot = enSnapshot;
  hEn.api.getState().expandedCardKeys.add('sub:parent');
  hEn.api.getState().expandedCardKeys.add('sub:int');
  hEn.api.getState().expandedCardKeys.add('sub:wait');
  hEn.api.getState().expandedCardKeys.add('sub:stale');
  hEn.api.render();

  const treeHtml = hEn.elements.get('treeContent')!.innerHTML;
  assert.doesNotMatch(treeHtml, /[\u4e00-\u9fff]/, 'Zero Chinese characters may appear in English mode card tree');
  assert.match(treeHtml, /Subtasks \(1\/2 active\)/);
  assert.match(treeHtml, /Duration/);
  assert.match(treeHtml, /Context<em class="detail-stat-flag">Over<\/em>/);
  assert.match(treeHtml, /Turn tokens/);
  assert.match(treeHtml, /Cache hit/);
  assert.match(treeHtml, /Session total/);
  assert.match(treeHtml, /Open ↗/);
  assert.match(treeHtml, /Retry/);
  assert.match(treeHtml, /Ignore/);
  assert.match(treeHtml, /Close/);
  assert.match(treeHtml, /<span>Hide<\/span>/);
  assert.match(treeHtml, /Stale Blocked/);
  assert.match(treeHtml, /Triggers at .+ \(in ~20m\)/);

  // Collapsed parent subbar shows M/N active →
  hEn.api.getState().expandedCardKeys.delete('sub:parent');
  hEn.api.render();
  assert.match(hEn.elements.get('treeContent')!.innerHTML, /1\/2 active →/);

  // Batch confirm modal in English has zero Chinese
  hEn.api.openBatchConfirmModal('side');
  assert.doesNotMatch(hEn.elements.get('batchModalTitle')!.textContent, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(hEn.elements.get('modalSideTitle')!.textContent, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(hEn.elements.get('modalSideSub')!.textContent, /[\u4e00-\u9fff]/);

  // Settings panel in English has zero Chinese (except bilingual card title 'Language / 界面语言' & '简体中文' option)
  hEn.api.renderSettingsPanel(enSnapshot);
  assert.doesNotMatch(hEn.elements.get('updateBadge')!.textContent, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(hEn.elements.get('updateSummary')!.textContent, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(hEn.elements.get('btnCheckUpdate')!.textContent, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(hEn.elements.get('btnSaveSettings')!.textContent, /[\u4e00-\u9fff]/);

  // Live language switch via #setLanguage -> 'zh' overrides orca.locale='en-US' immediately
  const langSelect = hEn.elements.get('setLanguage')!;
  langSelect.value = 'zh';
  await langSelect.dispatchEvent('change', { target: langSelect });
  assert.equal(hEn.api.getUiLang(), 'zh');
  assert.equal(hEn.docMock.title, 'Bot 任务台');
  assert.equal(hEn.elements.get('tabScopeHomeLabel')!.textContent, '主会话');
  assert.equal(hEn.elements.get('tabScopeSubLabel')!.textContent, '子会话');
  const updateCall = hEn.rpcCalls.find((c) => c.method === 'updateSettings');
  assert.ok(updateCall, 'Changing #setLanguage must invoke updateSettings RPC immediately');
  assert.equal((updateCall.data as { language: string }).language, 'zh');
});

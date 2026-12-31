import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PANEL_HTML = readFileSync(resolve(REPO_ROOT, 'panel/index.html'), 'utf8');
const MANIFEST_JSON = JSON.parse(readFileSync(resolve(REPO_ROOT, 'orca-plugin.json'), 'utf8'));
const WORKER_TS = readFileSync(resolve(REPO_ROOT, 'src/worker.ts'), 'utf8');

function extractScriptFromHtml(html: string): string {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'panel/index.html must contain an inline <script> block');
  return m[1];
}

class MockClassList {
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

class MockElement {
  id: string;
  tagName: string;
  attrs = new Map<string, string>();
  classList: MockClassList;
  style: Record<string, string> = {};
  textContent = '';
  innerHTML = '';
  value = '';
  checked = false;
  disabled = false;
  indeterminate = false;
  scrollTop = 0;
  scrollHeight = 120;
  offsetHeight = 120;
  clientWidth = 100;
  scrollWidth = 100;
  clientHeight = 120;
  parent: MockElement | null = null;
  isConnected = true;
  listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(id = '', tagName = 'DIV', initialClass = '', attrs: Record<string, string> = {}) {
    this.id = id;
    this.tagName = tagName;
    this.classList = new MockClassList(initialClass);
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }

  get className() {
    return this.classList.toString();
  }
  set className(val: string) {
    this.classList.setFromString(val);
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
  closest(selector: string): MockElement | null {
    const parts = selector.split(',').map((s) => s.trim());
    for (const p of parts) {
      if (p.startsWith('#') && this.id === p.slice(1)) return this;
      if (p.startsWith('[') && p.endsWith(']')) {
        const attr = p.slice(1, -1);
        if (this.attrs.has(attr)) return this;
      }
      const clsAttr = p.match(/^\.([a-zA-Z0-9_-]+)\[([a-zA-Z0-9_-]+)\]$/);
      if (clsAttr && this.classList.contains(clsAttr[1]) && this.attrs.has(clsAttr[2])) return this;
    }
    return this.parent ? this.parent.closest(selector) : null;
  }
  blur() {}
  remove() {}
  getBoundingClientRect() {
    return { top: 40, bottom: 100, left: 0, right: 320, width: 320, height: 60 };
  }
}

interface HarnessOptions {
  initialStorage?: Record<string, string>;
  snapshot?: Record<string, unknown> | null;
  rpcHandler?: (method: string, data?: unknown) => unknown;
  locale?: string;
  navigatorLanguage?: string;
  innerWidth?: number;
}

function createPanelHarness(opts: HarnessOptions = {}) {
  const storage = new Map<string, string>(Object.entries(opts.initialStorage || {}));
  const localStorageMock = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };

  const elements = new Map<string, MockElement>();
  const reg = (id: string, tag = 'DIV', cls = '', attrs: Record<string, string> = {}) => {
    const el = new MockElement(id, tag, cls, attrs);
    elements.set(id, el);
    return el;
  };

  // Register all DOM nodes referenced by panel/index.html
  reg('searchInput', 'INPUT', 'search');
  reg('btnNotify', 'BUTTON', 'icon-btn');
  reg('btnRefresh', 'BUTTON', 'icon-btn');
  reg('btnSettings', 'BUTTON', 'icon-btn');
  reg('toast', 'DIV', 'toast');
  reg('workspaceSplit', 'DIV', 'workspace-split open');
  reg('listShell', 'DIV', 'list-shell');
  reg('scopeSectionHead', 'DIV', 'section-head');
  reg('scopeTabsGroup', 'DIV', 'scope-tabs');
  reg('tabScopeHome', 'BUTTON', 'scope-tab', { 'data-scope': 'home', 'aria-selected': 'false' });
  reg('tabScopeHomeLabel', 'SPAN', 'scope-tab-label');
  reg('scopeHomeCount', 'SPAN', 'scope-tab-count');
  reg('scopeHomeDot', 'SPAN', 'scope-tab-dot hidden');
  reg('tabScopeSub', 'BUTTON', 'scope-tab active', { 'data-scope': 'sub', 'aria-selected': 'true' });
  reg('tabScopeSubLabel', 'SPAN', 'scope-tab-label');
  reg('scopeSubCount', 'SPAN', 'scope-tab-count');
  reg('scopeSubDot', 'SPAN', 'scope-tab-dot hidden');
  reg('sortWrap', 'DIV', 'sort-wrap');
  const sortSelect = reg('sortSelect', 'SELECT', 'sort-select');
  sortSelect.value = 'default';
  reg('sortOptDefault', 'OPTION');
  reg('sortOptContext', 'OPTION');
  reg('sortOptDuration', 'OPTION');
  reg('filterStrip', 'DIV', 'filter-strip');
  reg('kpiAllLabel', 'SPAN', 'kpi-label');
  reg('kpiAll', 'SPAN', 'kpi-num');
  reg('kpiInterruptedLabel', 'SPAN', 'kpi-label');
  reg('kpiInterrupted', 'SPAN', 'kpi-num');
  reg('kpiNeedsLabel', 'SPAN', 'kpi-label');
  reg('kpiNeeds', 'SPAN', 'kpi-num');
  reg('kpiWorkingLabel', 'SPAN', 'kpi-label');
  reg('kpiWorking', 'SPAN', 'kpi-num');
  reg('kpiJustDoneLabel', 'SPAN', 'kpi-label');
  reg('kpiJustDone', 'SPAN', 'kpi-num');
  reg('kpiClosableLabel', 'SPAN', 'kpi-label');
  reg('kpiClosable', 'SPAN', 'kpi-num');
  reg('subToolbar', 'DIV', 'sub-toolbar hidden');
  reg('botFilterScroll', 'DIV', 'bot-filter-scroll');
  reg('scopeBatchOps', 'DIV', 'scope-batch-ops');
  reg('btnBatchRetry', 'BUTTON', 'batch-action-btn primary');
  reg('btnNextNeeds', 'BUTTON', 'batch-action-btn warn');
  reg('btnAckAllDone', 'BUTTON', 'batch-action-btn primary');
  reg('btnBatchClose', 'BUTTON', 'batch-action-btn danger');
  reg('treeContent', 'DIV', 'tree-content');
  reg('emptyLoadingText', 'DIV', 'empty');
  reg('sideInspector', 'ASIDE', 'side-inspector');
  reg('settingsShell', 'DIV', 'settings-shell');
  reg('settingsHeadTitle', 'SPAN');
  reg('btnSettingsBack', 'BUTTON', 'mini-btn');
  reg('settingsCardLangTitle', 'SPAN');
  reg('lblLanguage', 'LABEL');
  const setLanguage = reg('setLanguage', 'SELECT');
  setLanguage.value = 'auto';
  reg('langOptAuto', 'OPTION');
  reg('descLanguage', 'DIV');
  reg('settingsVerCardTitle', 'SPAN');
  reg('setCurrentVer', 'SPAN');
  reg('setSourceTag', 'SPAN');
  reg('updateBadge', 'SPAN');
  reg('updateSummary', 'DIV');
  reg('updateMeta', 'DIV');
  reg('approveBox', 'DIV');
  reg('approveReason', 'SPAN');
  reg('approveCmd', 'CODE');
  reg('btnCopyApprove', 'BUTTON');
  reg('btnCheckUpdate', 'BUTTON');
  reg('btnRunUpdate', 'BUTTON');
  reg('settingsCardNotifyTitle', 'SPAN');
  reg('lblNotifyNeeds', 'SPAN');
  reg('descNotifyNeeds', 'SPAN');
  reg('lblNotifyDone', 'SPAN');
  reg('descNotifyDone', 'SPAN');
  reg('descNotifyTip', 'DIV');
  reg('lblOnlyBots', 'SPAN');
  reg('descOnlyBots', 'SPAN');
  reg('settingsCardSyncTitle', 'SPAN');
  reg('lblPollInterval', 'LABEL');
  reg('lblWarnK', 'LABEL');
  reg('lblHighK', 'LABEL');
  reg('lblCliPath', 'LABEL');
  reg('btnResetSettings', 'BUTTON');
  reg('btnSaveSettings', 'BUTTON');
  reg('settingsCardMaintTitle', 'SPAN');
  reg('descMaint', 'DIV');
  reg('btnClearDismissed', 'BUTTON');
  reg('btnClearIgnored', 'BUTTON');
  reg('setNotifyNeeds', 'INPUT');
  reg('setNotifyDone', 'INPUT');
  reg('setOnlyBots', 'INPUT');
  reg('setPollInterval', 'INPUT');
  reg('setWarnK', 'INPUT');
  reg('setHighK', 'INPUT');
  reg('setCliPath', 'INPUT');
  reg('batchConfirmModal', 'DIV', 'modal-backdrop');
  reg('batchModalTitle', 'SPAN', 'modal-title');
  reg('btnCloseBatchModal', 'BUTTON', 'mini-btn');
  reg('modalSideSection', 'DIV', 'modal-section');
  reg('chkCleanSide', 'INPUT');
  reg('modalSideTitle', 'SPAN');
  reg('modalSideSub', 'DIV');
  reg('modalHomeSection', 'DIV', 'modal-section');
  reg('chkCleanHomes', 'INPUT');
  reg('modalHomeTitle', 'SPAN');
  reg('modalHomeDesc', 'DIV');
  reg('modalHomeBotChips', 'DIV');
  reg('btnCancelBatchModal', 'BUTTON');
  reg('btnConfirmBatchModal', 'BUTTON');

  const kpiButtons = [
    new MockElement('', 'BUTTON', 'kpi all selected', { 'data-filter': 'all' }),
    new MockElement('', 'BUTTON', 'kpi interrupted zero-hide', { 'data-filter': 'interrupted' }),
    new MockElement('', 'BUTTON', 'kpi needs zero-hide', { 'data-filter': 'needs_you' }),
    new MockElement('', 'BUTTON', 'kpi working', { 'data-filter': 'working' }),
    new MockElement('', 'BUTTON', 'kpi just-done', { 'data-filter': 'just_done' }),
    new MockElement('', 'BUTTON', 'kpi closable', { 'data-filter': 'closable' }),
  ];

  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const liveDurNodes: MockElement[] = [];
  const docElement = new MockElement('html', 'HTML');
  (docElement as unknown as { dataset: Record<string, string> }).dataset = {};

  const documentMock = {
    visibilityState: 'visible',
    documentElement: docElement,
    body: { appendChild: () => {} },
    getElementById: (id: string) => elements.get(id) || null,
    querySelectorAll: (sel: string) => {
      if (sel === '.kpi') return kpiButtons;
      if (sel === '[data-live-dur-key]') return liveDurNodes;
      return [];
    },
    createElement: (tag: string) => new MockElement('', tag.toUpperCase()),
    elementFromPoint: () => null,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const arr = docListeners.get(type) || [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
  };

  const rpcCalls: Array<{ method: string; data: unknown }> = [];
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  let currentSelectionText = '';
  const windowMock: Record<string, unknown> = {
    innerWidth: opts.innerWidth ?? 320,
    innerHeight: 720,
    getSelection: () => ({ toString: () => currentSelectionText }),
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const arr = winListeners.get(type) || [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    orca: {
      locale: opts.locale !== undefined ? opts.locale : 'zh-CN',
      plugin: {
        request: async (method: string, data?: unknown) => {
          rpcCalls.push({ method, data });
          if (opts.rpcHandler) return opts.rpcHandler(method, data);
          if (method === 'getState') return opts.snapshot ?? null;
          return { ok: true };
        },
        on: () => {},
      },
    },
  };

  let nextTimerId = 1;
  const pendingTimers = new Map<number, { fn: () => void; ms: number }>();
  const context = vm.createContext({
    window: windowMock,
    document: documentMock,
    localStorage: localStorageMock,
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)' }),
    setTimeout: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      pendingTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      pendingTimers.delete(id);
    },
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 0;
    },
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

  const scriptCode = extractScriptFromHtml(PANEL_HTML);
  vm.runInContext(scriptCode, context);

  // Expose state and helpers from context
  const api = vm.runInContext(
    `({
      getState: () => state,
      render: () => render(),
      openBatchConfirmModal: (m) => openBatchConfirmModal(m),
      hydratePanelCache: () => hydratePanelCache(),
      loadScopePreference: () => loadScopePreference(),
      buildHoverHierarchyHtml: (entry) => buildHoverHierarchyHtml(entry),
      buildEntryDetailHtml: (entry, mode) => buildEntryDetailHtml(entry, mode),
      buildDetailStatsHtml: (entry) => buildDetailStatsHtml(entry),
      buildDurationTooltip: (entry) => buildDurationTooltip(entry),
      resolveDurationMs: (entry) => resolveDurationMs(entry),
      tickLiveTimers: () => tickLiveTimers(),
      renderChatItem: (entry, isDel, groupKeys, desc) => renderChatItem(entry, isDel, groupKeys, desc),
      resolveContextBarVisual: (entry) => resolveContextBarVisual(entry),
      hasStatusInlineDetail: (entry) => hasStatusInlineDetail(entry),
      buildStatusInlineDetailHtml: (entry) => buildStatusInlineDetailHtml(entry),
      buildInlineDetailHtml: (entry) => buildInlineDetailHtml(entry),
      buildInlineSubtaskTreeHtml: (entry, desc) => buildInlineSubtaskTreeHtml(entry, desc),
      handleOuterCardHover: (ev) => handleOuterCardHover(ev),
      matchesBucketFor: (bucketName, entry, cls) => matchesBucketFor(bucketName, entry, cls),
      isInProgressSubtask: (entry) => isInProgressSubtask(entry),
      isWaitingParent: (entry) => isWaitingParent(entry),
      isActivelyWorking: (entry) => isActivelyWorking(entry),
      isLiveDurationEntry: (entry) => isLiveDurationEntry(entry),
      bucketLabel: (bucket, rawState, waitingOnChildren, itemStatus, entry) => bucketLabel(bucket, rawState, waitingOnChildren, itemStatus, entry),
      badgeClassFor: (entry, fallback) => badgeClassFor(entry, fallback),
      fmtTriggerCountdown: (triggerAt, nowMs) => fmtTriggerCountdown(triggerAt, nowMs),
      fmtScheduledTriggerMeta: (triggerAt, nowMs) => fmtScheduledTriggerMeta(triggerAt, nowMs),
    })`,
    context
  );

  const flushTimers = () => {
    const batch = Array.from(pendingTimers.entries());
    pendingTimers.clear();
    for (const [, t] of batch) t.fn();
  };

  const clickEl = async (el: MockElement) => {
    for (const fn of docListeners.get('click') || []) {
      await fn({ target: el, stopPropagation: () => {} });
    }
  };

  return {
    api,
    elements,
    kpiButtons,
    liveDurNodes,
    storage,
    rpcCalls,
    clickEl,
    flushTimers,
    pendingTimers,
    setSelection(text: string) {
      currentSelectionText = text;
    },
    setSnapshot(snap: Record<string, unknown>) {
      api.getState().snapshot = snap;
      api.render();
    },
    setQuery(q: string) {
      const input = elements.get('searchInput')!;
      input.value = q;
      input.dispatchEvent('input', { target: input });
    },
    setSort(mode: string) {
      const sel = elements.get('sortSelect')!;
      sel.value = mode;
      sel.dispatchEvent('change', { target: sel });
    },
  };
}

function makeSampleSnapshot(overrides?: Partial<{ homeWorking: boolean; homeWaitingOnly: boolean; subWorking: boolean; subWaitingOnly: boolean }>) {
  const now = 1_760_000_000_000;
  const homeWorking = overrides?.homeWorking ?? true;
  const homeWaitingOnly = overrides?.homeWaitingOnly ?? false;
  const subWorking = overrides?.subWorking ?? true;
  const subWaitingOnly = overrides?.subWaitingOnly ?? false;

  return {
    version: '2.18.0',
    updatedAt: now,
    platform: 'darwin',
    cliAvailable: true,
    settings: {
      language: 'auto',
      notifyOnNeedsYou: false,
      notifyOnDone: false,
      onlyBotsDefault: false,
      pollIntervalSeconds: 3,
      orcaCliPath: '',
      contextWarnTokens: 90_000,
      contextHighTokens: 160_000,
    },
    entries: [
      // Home Chats (6 permanent Bots)
      {
        key: 'home:01',
        workspaceId: 'ws-bot-01',
        sessionId: '00000000-0000-0000-0000-000000000001',
        name: 'MacMini-01-招财',
        botName: 'MacMini-01-招财',
        project: 'Bots',
        isBot: true,
        isHome: true,
        hasHomeContext: true,
        canDirectClose: false,
        title: '双切换栏设计评审',
        bucket: homeWorking ? 'working' : 'closable',
        rawState: homeWorking ? 'working' : 'done',
        waitingOnChildren: false,
        lastMessage: '正在整理方案细节',
        updatedAt: now - 10_000,
        stateStartedAt: now - 60_000,
        sessionCreatedAt: now - 300_000,
        lastTurnDurationMs: 60_000,
        contextTokens: 48_000,
        contextLevel: 'ok',
      },
      {
        key: 'home:02',
        workspaceId: 'ws-bot-02',
        sessionId: '00000000-0000-0000-0000-000000000002',
        name: 'MacMini-02-调研分析',
        botName: 'MacMini-02-调研分析',
        project: 'Bots',
        isBot: true,
        isHome: true,
        hasHomeContext: true,
        canDirectClose: false,
        title: '竞品调研',
        bucket: homeWaitingOnly || homeWorking ? 'working' : 'closable',
        rawState: 'done',
        waitingOnChildren: homeWaitingOnly || homeWorking,
        lastMessage: '等待子任务回流',
        updatedAt: now - 20_000,
        stateStartedAt: now - 20_000,
        sessionCreatedAt: now - 400_000,
        lastTurnDurationMs: 25_000,
        contextTokens: 95_000,
        contextLevel: 'warn',
      },
      {
        key: 'home:03',
        workspaceId: 'ws-bot-03',
        sessionId: '00000000-0000-0000-0000-000000000003',
        name: 'MacMini-03-设计',
        botName: 'MacMini-03-设计',
        project: 'Bots',
        isBot: true,
        isHome: true,
        hasHomeContext: true,
        canDirectClose: false,
        title: '首页视觉稿',
        bucket: 'just_done',
        rawState: 'done',
        waitingOnChildren: false,
        justCompletedAt: now - 30_000,
        lastMessage: '视觉方案已完成',
        updatedAt: now - 30_000,
        stateStartedAt: now - 90_000,
        sessionCreatedAt: now - 500_000,
        lastTurnDurationMs: 90_000,
        contextTokens: 70_000,
        contextLevel: 'ok',
      },
      {
        key: 'home:04',
        workspaceId: 'ws-bot-04',
        sessionId: '00000000-0000-0000-0000-000000000004',
        name: 'MacMini-04-功能开发',
        botName: 'MacMini-04-功能开发',
        project: 'Bots',
        isBot: true,
        isHome: true,
        hasHomeContext: true,
        canDirectClose: false,
        title: '旧需求归档',
        bucket: 'closable',
        rawState: 'done',
        waitingOnChildren: false,
        lastMessage: '已完成改造',
        updatedAt: now - 120_000,
        stateStartedAt: now - 200_000,
        sessionCreatedAt: now - 600_000,
        lastTurnDurationMs: 180_000,
        contextTokens: 185_000,
        contextLevel: 'high',
      },
      {
        key: 'home:05',
        workspaceId: 'ws-bot-05',
        sessionId: '00000000-0000-0000-0000-000000000005',
        name: 'MacMini-05-测试',
        botName: 'MacMini-05-测试',
        project: 'Bots',
        isBot: true,
        isHome: true,
        hasHomeContext: false,
        canDirectClose: false,
        title: 'Home',
        bucket: 'home_idle',
        rawState: 'idle',
        waitingOnChildren: false,
        lastMessage: '',
        updatedAt: 0,
        stateStartedAt: 0,
        sessionCreatedAt: null,
        lastTurnDurationMs: null,
        contextTokens: 0,
        contextLevel: 'ok',
      },
      {
        key: 'home:06',
        workspaceId: 'ws-bot-06',
        sessionId: '00000000-0000-0000-0000-000000000006',
        name: 'MacMini-06-文案策划',
        botName: 'MacMini-06-文案策划',
        project: 'Bots',
        isBot: true,
        isHome: true,
        hasHomeContext: true,
        canDirectClose: false,
        title: '口播脚本',
        bucket: 'interrupted',
        rawState: 'done',
        interruptReason: '请求超时',
        waitingOnChildren: false,
        lastMessage: 'timeout',
        updatedAt: now - 40_000,
        stateStartedAt: now - 100_000,
        sessionCreatedAt: now - 700_000,
        lastTurnDurationMs: 40_000,
        contextTokens: 60_000,
        contextLevel: 'ok',
      },
      // Sub-sessions / Workers (4 root items)
      {
        key: 'sub:1',
        workspaceId: 'ws-bot-04',
        sessionId: '00000000-0000-0000-0000-000000000101',
        name: 'MacMini-04-功能开发',
        botName: 'MacMini-04-功能开发',
        project: 'orca-bot-radar',
        isBot: true,
        isHome: false,
        isDispatchedWorker: true,
        hasHomeContext: false,
        canDirectClose: true,
        title: '双切换栏前端改造',
        bucket: subWorking || subWaitingOnly ? 'working' : 'closable',
        rawState: subWorking ? 'working' : 'done',
        waitingOnChildren: !subWorking && subWaitingOnly,
        delegatedFrom: 'MacMini-01-招财',
        delegatedFromSessionId: '00000000-0000-0000-0000-000000000001',
        lastMessage: '正在编写单元测试',
        updatedAt: now - 5_000,
        stateStartedAt: now - 120_000,
        sessionCreatedAt: now - 120_000,
        lastTurnDurationMs: 120_000,
        contextTokens: 50_000,
        contextLevel: 'ok',
      },
      {
        key: 'sub:2',
        workspaceId: 'ws-bot-02',
        sessionId: '00000000-0000-0000-0000-000000000102',
        name: 'MacMini-02-调研分析',
        botName: 'MacMini-02-调研分析',
        project: 'Bots',
        isBot: true,
        isHome: false,
        hasHomeContext: false,
        canDirectClose: true,
        title: '搜索联动方案对比',
        bucket: 'just_done',
        rawState: 'done',
        waitingOnChildren: false,
        justCompletedAt: now - 25_000,
        delegatedFrom: 'MacMini-01-招财',
        lastMessage: '对比报告已输出',
        updatedAt: now - 25_000,
        stateStartedAt: now - 70_000,
        sessionCreatedAt: now - 200_000,
        lastTurnDurationMs: 45_000,
        contextTokens: 120_000,
        contextLevel: 'warn',
      },
      {
        key: 'sub:3',
        workspaceId: 'ws-bot-03',
        sessionId: '00000000-0000-0000-0000-000000000103',
        name: 'MacMini-03-设计',
        botName: 'MacMini-03-设计',
        project: 'Bots',
        isBot: true,
        isHome: false,
        hasHomeContext: false,
        canDirectClose: true,
        title: '双切换栏样式细化',
        bucket: 'closable',
        rawState: 'done',
        waitingOnChildren: false,
        delegatedFrom: 'MacMini-01-招财',
        lastMessage: '已完成定稿',
        updatedAt: now - 90_000,
        stateStartedAt: now - 400_000,
        sessionCreatedAt: now - 500_000,
        lastTurnDurationMs: 300_000,
        contextTokens: 210_000,
        contextLevel: 'high',
      },
      {
        key: 'sub:4',
        workspaceId: 'ws-bot-05',
        sessionId: '00000000-0000-0000-0000-000000000104',
        name: 'MacMini-05-测试',
        botName: 'MacMini-05-测试',
        project: 'Bots',
        isBot: true,
        isHome: false,
        hasHomeContext: false,
        canDirectClose: true,
        title: '待确认回归清单',
        bucket: 'needs_you',
        rawState: 'needs_you',
        waitingOnChildren: false,
        lastMessage: '请确认是否发布',
        updatedAt: now - 15_000,
        stateStartedAt: now - 60_000,
        sessionCreatedAt: now - 350_000,
        lastTurnDurationMs: 30_000,
        contextTokens: 32_000,
        contextLevel: 'ok',
      },
    ],
  };
}

test('HTML/CSS layout contract: no homeDock, no narrow hoverCard popover, peer scope tabs ordered home->sub left of sort, narrow guards, floating bottom toast, version 2.18.0', () => {
  assert.equal(MANIFEST_JSON.id, 'bot-radar');
  assert.equal(MANIFEST_JSON.name, 'Bot 任务台 · Bot Deck');
  assert.equal(MANIFEST_JSON.contributes.panels[0].title, 'Bot 任务台');
  assert.equal(typeof MANIFEST_JSON.contributes.panels[0].icon?.path, 'string');
  assert.match(MANIFEST_JSON.contributes.panels[0].icon.path, /^M/);
  assert.equal(MANIFEST_JSON.contributes.statusBarItems[0].icon, 'activity');
  assert.equal(MANIFEST_JSON.version, '2.18.0');
  assert.match(WORKER_TS, /const PLUGIN_VERSION = '2\.18\.0';/);
  assert.match(PANEL_HTML, /<title>Bot 任务台 · Bot Deck<\/title>/);
  assert.match(PANEL_HTML, /id="setCurrentVer">v2\.18\.0</);
  assert.match(
    PANEL_HTML,
    /\.toast\s*\{[^}]*position:\s*fixed;[^}]*bottom:\s*12px;[^}]*z-index:\s*90;[^}]*pointer-events:\s*none;/s
  );
  assert.doesNotMatch(PANEL_HTML, /id="homeDock"|\.home-dock\s*\{|\.home-tile\s*\{/);
  // Narrow sidebar hoverCard popup & dead hover-popover code must be 100% removed
  assert.doesNotMatch(
    PANEL_HTML,
    /id="hoverCard"|\.hover-card\b|hover-card-beak|data-hover-part|showHoverForPart|positionHoverCard|hideHoverCard|HOVER_OPEN_DELAY_MS|--shadow-hover-popover|--popover-beak-stroke/
  );
  // Wide #sideInspector stays intact
  assert.match(PANEL_HTML, /id="sideInspector" class="side-inspector"/);

  const homeTabIdx = PANEL_HTML.indexOf('id="tabScopeHome"');
  const subTabIdx = PANEL_HTML.indexOf('id="tabScopeSub"');
  const sortWrapIdx = PANEL_HTML.indexOf('id="sortWrap"');
  assert.ok(homeTabIdx > 0 && subTabIdx > homeTabIdx && sortWrapIdx > subTabIdx, 'Order must be 主会话 -> 子会话 -> sortWrap');

  assert.match(PANEL_HTML, /\.scope-tab\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s);
  assert.match(PANEL_HTML, /\.sort-select\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(PANEL_HTML, /@media\s*\(max-width:\s*280px\)/);

  // Unified soft-pastel semantic palette: closable (--info) uses calm Sky Blue, never indistinguishable gray
  assert.match(PANEL_HTML, /--info:\s*#0369a1;/);
  assert.match(PANEL_HTML, /--info-bg:\s*#edf6fd;/);
  // Compact no-wrap guards for subtask context numbers, metadata, and 2-row detail stat tiles
  assert.match(PANEL_HTML, /\.hover-tree-meta\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  assert.match(PANEL_HTML, /\.hover-tree-row2\s+\.ctx-num\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
  assert.match(PANEL_HTML, /\.card-subbar-right\s*\{[^}]*display:\s*inline-flex;[^}]*white-space:\s*nowrap;/s);
  assert.match(PANEL_HTML, /\.detail-stat-val\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(PANEL_HTML, /\.detail-stat-sub\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s);
});

test('Default scope falls back to sub and persists independently of expired snapshot cache', async () => {
  const h1 = createPanelHarness();
  assert.equal(h1.api.getState().activeScope, 'sub');

  h1.setSnapshot(makeSampleSnapshot());
  assert.equal(h1.elements.get('tabScopeSub')!.classList.contains('active'), true);
  assert.equal(h1.elements.get('tabScopeHome')!.classList.contains('active'), false);

  await h1.clickEl(h1.elements.get('tabScopeHome')!);
  assert.equal(h1.api.getState().activeScope, 'home');
  assert.equal(h1.storage.get('botRadar.activeScope.v1'), 'home');

  // Reopen with expired panelCache (>10 min old): must still restore 'home' from botRadar.activeScope.v1
  const expiredCache = JSON.stringify({ savedAt: Date.now() - 20 * 60 * 1000, snapshot: makeSampleSnapshot() });
  const h2 = createPanelHarness({
    initialStorage: {
      'botRadar.activeScope.v1': 'home',
      'botRadar.panelCache.v2': expiredCache,
    },
  });
  assert.equal(h2.api.hydratePanelCache(), false);
  assert.equal(h2.api.getState().activeScope, 'home');

  // Invalid stored value falls back cleanly to 'sub'
  const h3 = createPanelHarness({ initialStorage: { 'botRadar.activeScope.v1': 'invalid' } });
  assert.equal(h3.api.getState().activeScope, 'sub');
});

test('Home and Sub scopes use identical status classification and preserve closable Home vs 0-ctx idle Home', async () => {
  const h = createPanelHarness();
  h.setSnapshot(makeSampleSnapshot());

  // Default: Sub scope
  assert.equal(h.elements.get('scopeHomeCount')!.textContent, '6');
  assert.equal(h.elements.get('scopeSubCount')!.textContent, '4');
  assert.equal(h.elements.get('kpiAll')!.textContent, '4');
  assert.equal(h.elements.get('kpiInterrupted')!.textContent, '0');
  assert.equal(h.elements.get('kpiNeeds')!.textContent, '1');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '1');
  assert.equal(h.elements.get('kpiJustDone')!.textContent, '1');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '1');
  assert.ok(h.elements.get('treeContent')!.innerHTML.includes('data-key="sub:1"'));
  assert.ok(!h.elements.get('treeContent')!.innerHTML.includes('data-key="home:01"'));

  // Switch to Home scope
  await h.clickEl(h.elements.get('tabScopeHome')!);
  assert.equal(h.elements.get('kpiAll')!.textContent, '6');
  assert.equal(h.elements.get('kpiInterrupted')!.textContent, '1');
  assert.equal(h.elements.get('kpiNeeds')!.textContent, '0');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '2');
  assert.equal(h.elements.get('kpiJustDone')!.textContent, '1');
  // Only home:04 (hasHomeContext=true, closable) is in 可关闭; home:05 (0-ctx home_idle) is NOT
  assert.equal(h.elements.get('kpiClosable')!.textContent, '1');
  assert.ok(h.elements.get('treeContent')!.innerHTML.includes('data-key="home:05"'));

  // Filter Home scope to closable: must show home:04 with resetHome button, NOT home:05
  const closableKpi = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'closable')!;
  await h.clickEl(closableKpi);
  const closableHtml = h.elements.get('treeContent')!.innerHTML;
  assert.ok(closableHtml.includes('data-key="home:04"'));
  assert.ok(closableHtml.includes('data-action="resetHome"'));
  assert.ok(!closableHtml.includes('data-key="home:05"'));
});

test('Unselected scope tab shows restrained active dot (green for working, purple for waiting-only) and never on selected tab', async () => {
  const h = createPanelHarness();
  // On sub scope, home has active working -> green .live dot on home, hidden on sub
  h.setSnapshot(makeSampleSnapshot({ homeWorking: true, homeWaitingOnly: false, subWorking: true }));
  assert.equal(h.elements.get('scopeHomeDot')!.className, 'scope-tab-dot live');
  assert.equal(h.elements.get('scopeSubDot')!.className, 'scope-tab-dot hidden');

  // Home has waiting-only (no active working) -> purple .wait dot on home
  h.setSnapshot(makeSampleSnapshot({ homeWorking: false, homeWaitingOnly: true, subWorking: true }));
  assert.equal(h.elements.get('scopeHomeDot')!.className, 'scope-tab-dot wait');
  assert.equal(h.elements.get('scopeSubDot')!.className, 'scope-tab-dot hidden');

  // Home has neither working nor waiting -> hidden on both
  h.setSnapshot(makeSampleSnapshot({ homeWorking: false, homeWaitingOnly: false, subWorking: true }));
  assert.equal(h.elements.get('scopeHomeDot')!.className, 'scope-tab-dot hidden');
  assert.equal(h.elements.get('scopeSubDot')!.className, 'scope-tab-dot hidden');

  // Switch to home scope: now sub is unselected -> green .live dot on sub, hidden on home
  await h.clickEl(h.elements.get('tabScopeHome')!);
  assert.equal(h.elements.get('scopeHomeDot')!.className, 'scope-tab-dot hidden');
  assert.equal(h.elements.get('scopeSubDot')!.className, 'scope-tab-dot live');

  // Sub waiting-only -> purple .wait dot on sub
  h.setSnapshot(makeSampleSnapshot({ homeWorking: true, subWorking: false, subWaitingOnly: true }));
  assert.equal(h.elements.get('scopeHomeDot')!.className, 'scope-tab-dot hidden');
  assert.equal(h.elements.get('scopeSubDot')!.className, 'scope-tab-dot wait');
});

test('Search dynamically updates both scope tab counts, active KPIs, and unselected active dot', async () => {
  const h = createPanelHarness();
  h.setSnapshot(makeSampleSnapshot());

  // "双切换栏" matches 1 Home Chat (home:01) and 2 Sub-sessions (sub:1, sub:3)
  h.setQuery('双切换栏');
  assert.equal(h.elements.get('scopeHomeCount')!.textContent, '1');
  assert.equal(h.elements.get('scopeSubCount')!.textContent, '2');
  assert.equal(h.elements.get('kpiAll')!.textContent, '2');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '1');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '1');
  assert.equal(h.elements.get('scopeHomeDot')!.className, 'scope-tab-dot live');

  // "旧需求归档" matches only closable home:04 (0 working) -> home count 1, sub count 0, home dot hidden
  h.setQuery('旧需求归档');
  assert.equal(h.elements.get('scopeHomeCount')!.textContent, '1');
  assert.equal(h.elements.get('scopeSubCount')!.textContent, '0');
  assert.equal(h.elements.get('kpiAll')!.textContent, '0');
  assert.equal(h.elements.get('scopeHomeDot')!.className, 'scope-tab-dot hidden');
});

test('Sorting (context / duration / default) works identically in both scopes', async () => {
  const h = createPanelHarness();
  h.setSnapshot(makeSampleSnapshot());

  // Sub scope context sort: sub:3 (210k) -> sub:2 (120k) -> sub:1 (50k) -> sub:4 (32k)
  h.setSort('context');
  const subHtml = h.elements.get('treeContent')!.innerHTML;
  assert.ok(subHtml.indexOf('data-key="sub:3"') < subHtml.indexOf('data-key="sub:2"'));
  assert.ok(subHtml.indexOf('data-key="sub:2"') < subHtml.indexOf('data-key="sub:1"'));

  // Home scope context sort: home:04 (185k) -> home:02 (95k) -> home:03 (70k)
  await h.clickEl(h.elements.get('tabScopeHome')!);
  const homeCtxHtml = h.elements.get('treeContent')!.innerHTML;
  assert.ok(homeCtxHtml.indexOf('data-key="home:04"') < homeCtxHtml.indexOf('data-key="home:02"'));
  assert.ok(homeCtxHtml.indexOf('data-key="home:02"') < homeCtxHtml.indexOf('data-key="home:03"'));

  // Home scope duration sort: home:04 (180s) -> home:03 (90s)
  h.setSort('duration');
  const homeDurHtml = h.elements.get('treeContent')!.innerHTML;
  assert.ok(homeDurHtml.indexOf('data-key="home:04"') < homeDurHtml.indexOf('data-key="home:03"'));
});

test('Batch clean confirmation modal NEVER pre-checks Home Chats by default, even heavy-context ones', async () => {
  const h = createPanelHarness();
  h.setSnapshot(makeSampleSnapshot());

  // Sub scope batch close modal: checks closable sub-sessions, touches 0 Home Chats
  const closableKpi = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'closable')!;
  await h.clickEl(closableKpi);
  await h.clickEl(h.elements.get('btnBatchClose')!);
  assert.equal(h.api.getState().batchModalOpen, true);
  assert.equal(h.api.getState().batchModalMode, 'side');
  assert.equal(h.elements.get('chkCleanSide')!.checked, true);
  assert.equal(h.api.getState().batchModalSelectedHomes.size, 0);
  await h.clickEl(h.elements.get('btnCancelBatchModal')!);

  // Home scope batch clean modal: home:04 has high context (185k) yet MUST start unchecked!
  await h.clickEl(h.elements.get('tabScopeHome')!);
  await h.clickEl(h.elements.get('btnBatchClose')!);
  assert.equal(h.api.getState().batchModalOpen, true);
  assert.equal(h.api.getState().batchModalMode, 'home');
  assert.equal(h.elements.get('chkCleanHomes')!.checked, false);
  assert.equal(h.api.getState().batchModalSelectedHomes.size, 0);
  assert.equal(h.elements.get('btnConfirmBatchModal')!.disabled, true);
});

test('Dispatched child Bot hover tree reuses main-card context thresholds (low/warn/high/critical/compact) and unified semantic status badges', () => {
  const now = Date.now();
  const h = createPanelHarness();
  const parentSid = '11111111-1111-1111-1111-111111111111';

  const makeChild = (overrides: Record<string, unknown>) => ({
    workspaceId: 'ws-bot-03',
    name: 'MacMini-03-UI美化🎨',
    botName: 'MacMini-03-UI美化🎨',
    project: 'Bots',
    isBot: true,
    isHome: false,
    isDispatchedWorker: false,
    canDirectClose: true,
    delegatedFrom: 'MacMini-01-招财💰',
    delegatedFromSessionId: parentSid,
    updatedAt: now - 30_000,
    stateStartedAt: now - 120_000,
    sessionCreatedAt: now - 120_000,
    lastTurnCompletedAt: now - 30_000,
    lastTurnDurationMs: 90_000,
    ...overrides,
  });

  const parent = {
    key: 'home:parent',
    workspaceId: 'ws-bot-01',
    sessionId: parentSid,
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '星流 APP 优化',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    lastMessage: '等待子任务回流',
    updatedAt: now - 5_000,
    stateStartedAt: now - 5_000,
    sessionCreatedAt: now - 600_000,
    lastTurnDurationMs: 40_000,
    contextTokens: 120_000,
    contextLevel: 'warn',
  };

  const children = [
    // 1. working + critical context (389k >= 250k)
    makeChild({
      key: 'child:working-critical',
      sessionId: '22222222-2222-2222-2222-222222222201',
      title: '双端收口纯瓷白星轨',
      bucket: 'working',
      rawState: 'working',
      waitingOnChildren: false,
      lastTurnCompletedAt: null,
      contextTokens: 389_000,
      contextLevel: 'critical',
    }),
    // 2. waiting-parent + high context (185k >= 160k)
    makeChild({
      key: 'child:waiting-high',
      sessionId: '22222222-2222-2222-2222-222222222202',
      title: '协调子任务汇总',
      bucket: 'working',
      rawState: 'done',
      waitingOnChildren: true,
      contextTokens: 185_000,
      contextLevel: 'high',
    }),
    // 3. just_done (fresh) + warn context (110k >= 90k)
    makeChild({
      key: 'child:just-done-warn',
      sessionId: '22222222-2222-2222-2222-222222222203',
      title: '详情抽屉视觉精修',
      bucket: 'just_done',
      rawState: 'done',
      justCompletedAt: now - 20_000,
      lastTurnCompletedAt: now - 20_000,
      contextTokens: 110_000,
      contextLevel: 'warn',
    }),
    // 4. closable + critical context (425k >= 250k)
    makeChild({
      key: 'child:closable-critical',
      sessionId: '22222222-2222-2222-2222-222222222204',
      title: '弹窗防杂乱清零',
      bucket: 'closable',
      rawState: 'done',
      contextTokens: 425_000,
      contextLevel: 'critical',
    }),
    // 5. needs_you + low context (42k < 90k)
    makeChild({
      key: 'child:needs-low',
      sessionId: '22222222-2222-2222-2222-222222222205',
      title: '等待主人拍板方案',
      bucket: 'needs_you',
      rawState: 'needs_you',
      contextTokens: 42_000,
      contextLevel: 'ok',
    }),
    // 6. interrupted + compacted context
    makeChild({
      key: 'child:interrupted-compact',
      sessionId: '22222222-2222-2222-2222-222222222206',
      title: '打包构建异常',
      bucket: 'interrupted',
      rawState: 'done',
      interruptReason: '上游超时',
      justCompacted: true,
      contextTokens: 20_000,
      contextLevel: 'ok',
    }),
  ];

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [parent, ...children],
  });

  const treeHtml: string = h.api.buildHoverHierarchyHtml(parent);
  // Header reflects M/N in-progress counts cleanly alongside non-duplicate alert stats
  assert.match(treeHtml, /子任务链路 \(2\/6 进行中\)<span class="hover-tree-head-stats">[\s\S]*· 1 异常[\s\S]*· 1 待确认[\s\S]*<\/span>/);
  assert.doesNotMatch(treeHtml, /· 1 工作中|· 1 等回流/);

  // Helper to isolate one rendered hover-tree-node block by its data-key
  const nodeBlock = (key: string): string => {
    const marker = `data-key="${key}"`;
    const idx = treeHtml.indexOf(marker);
    assert.ok(idx !== -1, `Expected node block for ${key}`);
    const start = treeHtml.lastIndexOf('<div class="hover-tree-node', idx);
    const next = treeHtml.indexOf('<div class="hover-tree-node', idx);
    return treeHtml.slice(start, next === -1 ? treeHtml.length : next);
  };

  // 1. working + 389k critical
  const n1 = nodeBlock('child:working-critical');
  assert.match(n1, /class="status-chip working active-working"><span class="dot live"><\/span>工作中<\/span>/);
  assert.match(n1, /class="hover-tree-meta live"/);
  assert.match(n1, /class="ctx-num critical"[^>]*>389k<\/span>/);
  assert.doesNotMatch(n1, /style="padding:1px 6px/);

  // 2. waiting-parent + 185k high
  const n2 = nodeBlock('child:waiting-high');
  assert.match(n2, /class="status-chip working waiting-parent"><span class="dot"><\/span>等待回流<\/span>/);
  assert.match(n2, /class="hover-tree-meta waiting-parent"/);
  assert.match(n2, /class="ctx-num high"[^>]*>185k<\/span>/);

  // 3. just_done + 110k warn
  const n3 = nodeBlock('child:just-done-warn');
  assert.match(n3, /class="status-chip just_done"><span class="dot"><\/span>刚完成<\/span>/);
  assert.match(n3, /class="hover-tree-meta just_done"/);
  assert.match(n3, /class="ctx-num warn"[^>]*>110k<\/span>/);

  // 4. closable + 425k critical (must NOT mix 425k as plain gray text inside hover-tree-meta)
  const n4 = nodeBlock('child:closable-critical');
  assert.match(n4, /class="status-chip closable"><span class="dot"><\/span>可关闭<\/span>/);
  assert.match(n4, /class="ctx-num critical"[^>]*>425k<\/span>/);
  assert.doesNotMatch(n4, /hover-tree-meta[^>]*>[^<]*425k/);

  // 5. needs_you + 42k low (default ctx-num without elevated class)
  const n5 = nodeBlock('child:needs-low');
  assert.match(n5, /class="status-chip needs_you"><span class="dot"><\/span>待确认<\/span>/);
  assert.match(n5, /class="hover-tree-meta needs_you"/);
  assert.match(n5, /class="ctx-num"[^>]*>42k<\/span>/);

  // 6. interrupted + compacted
  const n6 = nodeBlock('child:interrupted-compact');
  assert.match(n6, /class="status-chip interrupted"><span class="dot"><\/span>异常中断<\/span>/);
  assert.match(n6, /class="hover-tree-meta interrupted"/);
  assert.match(n6, /class="ctx-num compact"[^>]*>已压缩<\/span>/);
});

test('Main card bottom subtask strip (card-subbar) applies distinct semantic status classes and target child context coloring', () => {
  const now = Date.now();
  const h = createPanelHarness();
  h.setSnapshot(makeSampleSnapshot());

  const parent = {
    key: 'home:p',
    workspaceId: 'ws-bot-01',
    sessionId: '33333333-3333-3333-3333-333333333333',
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '主任务',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    lastMessage: '等待子任务回流',
    updatedAt: now,
    stateStartedAt: now,
    contextTokens: 50_000,
    contextLevel: 'ok',
  };

  const cases = [
    {
      label: 'interrupted + critical 292k',
      child: { key: 'c:int', workspaceId: 'ws-3', name: 'MacMini-03-UI美化🎨', isBot: true, isHome: false, bucket: 'interrupted', rawState: 'done', contextTokens: 292_000, contextLevel: 'critical' },
      expectBarCls: 'card-subbar interrupted',
      expectCtxCls: 'card-subbar-ctx ctx-num critical',
      expectCtxText: '292k',
    },
    {
      label: 'needs_you + high 175k',
      child: { key: 'c:needs', workspaceId: 'ws-3', name: 'MacMini-03-UI美化🎨', isBot: true, isHome: false, bucket: 'needs_you', rawState: 'needs_you', contextTokens: 175_000, contextLevel: 'high' },
      expectBarCls: 'card-subbar needs_you urgent',
      expectCtxCls: 'card-subbar-ctx ctx-num high',
      expectCtxText: '175k',
    },
    {
      label: 'working + warn 105k',
      child: { key: 'c:work', workspaceId: 'ws-3', name: 'MacMini-03-UI美化🎨', isBot: true, isHome: false, bucket: 'working', rawState: 'working', waitingOnChildren: false, contextTokens: 105_000, contextLevel: 'warn' },
      expectBarCls: 'card-subbar live',
      expectCtxCls: 'card-subbar-ctx ctx-num warn',
      expectCtxText: '105k',
    },
    {
      label: 'waiting-parent + low 36k',
      child: { key: 'c:wait', workspaceId: 'ws-4', name: 'MacMini-04-功能开发⚙️', isBot: true, isHome: false, bucket: 'working', rawState: 'done', waitingOnChildren: true, contextTokens: 36_000, contextLevel: 'ok' },
      expectBarCls: 'card-subbar waiting-parent',
      expectCtxCls: 'card-subbar-ctx ctx-num',
      expectCtxText: '36k',
    },
    {
      label: 'just_done + compact',
      child: { key: 'c:done', workspaceId: 'ws-2', name: 'MacMini-02-调研分析🔎', isBot: true, isHome: false, bucket: 'just_done', rawState: 'done', justCompletedAt: now - 10_000, lastTurnCompletedAt: now - 10_000, justCompacted: true, contextTokens: 15_000, contextLevel: 'ok' },
      expectBarCls: 'card-subbar just_done',
      expectCtxCls: 'card-subbar-ctx ctx-num compact',
      expectCtxText: '已压缩',
    },
    {
      label: 'closable + critical 389k',
      child: { key: 'c:close', workspaceId: 'ws-3', name: 'MacMini-03-UI美化🎨', isBot: true, isHome: false, bucket: 'closable', rawState: 'done', contextTokens: 389_000, contextLevel: 'critical' },
      expectBarCls: 'card-subbar closable',
      expectCtxCls: 'card-subbar-ctx ctx-num critical',
      expectCtxText: '389k',
    },
  ];

  for (const tc of cases) {
    const html: string = h.api.renderChatItem(parent, false, null, [tc.child]);
    assert.ok(
      html.includes(`class="${tc.expectBarCls}"`),
      `[${tc.label}] expected "${tc.expectBarCls}" in card-subbar`
    );
    assert.ok(
      html.includes(`class="${tc.expectCtxCls}"`) && html.includes(`>${tc.expectCtxText}</span>`),
      `[${tc.label}] expected "${tc.expectCtxCls}" with "${tc.expectCtxText}"`
    );
  }
});

test('End-to-end duration: working & waiting-parent tick live from lastHumanPromptAt, completed guards bounds, worker keeps independent timing, duration sort aligns', async () => {
  const now = Date.now();
  const h = createPanelHarness();

  const workingHuman = {
    key: 'home:work-e2e',
    workspaceId: 'ws-1',
    sessionId: '44444444-4444-4444-4444-444444444401',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '端到端工作中',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastMessage: '处理中',
    updatedAt: now - 5_000,
    stateStartedAt: now - 15_000,
    sessionCreatedAt: now - 900_000,
    lastHumanPromptAt: now - 185_000, // 3m05s ago
    lastTurnDurationMs: 15_000,
    turnCount: 3,
    contextTokens: 80_000,
    contextLevel: 'ok',
  };

  const waitingHuman = {
    key: 'home:wait-e2e',
    workspaceId: 'ws-2',
    sessionId: '44444444-4444-4444-4444-444444444402',
    name: 'MacMini-02-调研',
    botName: 'MacMini-02-调研',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '端到端等待回流',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    lastMessage: '等待子任务回流',
    updatedAt: now - 10_000,
    stateStartedAt: now - 10_000,
    sessionCreatedAt: now - 1_200_000,
    lastHumanPromptAt: now - 312_000, // 5m12s ago
    lastTurnCompletedAt: now - 250_000,
    lastTurnDurationMs: 31_000,
    turnCount: 4,
    contextTokens: 110_000,
    contextLevel: 'warn',
  };

  const doneHuman = {
    key: 'home:done-e2e',
    workspaceId: 'ws-3',
    sessionId: '44444444-4444-4444-4444-444444444403',
    name: 'MacMini-03-设计',
    botName: 'MacMini-03-设计',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '端到端已完成',
    bucket: 'just_done',
    rawState: 'done',
    waitingOnChildren: false,
    lastMessage: '设计已定稿',
    updatedAt: now - 20_000,
    sessionCreatedAt: now - 600_000,
    lastHumanPromptAt: now - 268_000, // 248s = 4m08s E2E
    lastTurnCompletedAt: now - 20_000,
    lastTurnDurationMs: 25_000,
    turnCount: 2,
    contextTokens: 60_000,
    contextLevel: 'ok',
  };

  const badDoneHuman = {
    key: 'home:bad-done',
    workspaceId: 'ws-4',
    sessionId: '44444444-4444-4444-4444-444444444404',
    name: 'MacMini-04-开发',
    botName: 'MacMini-04-开发',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '边界防御',
    bucket: 'closable',
    rawState: 'done',
    waitingOnChildren: false,
    lastMessage: '已停止',
    updatedAt: now - 50_000,
    lastHumanPromptAt: now - 5_000, // prompt AFTER stale doneAt!
    lastTurnCompletedAt: now - 50_000,
    lastTurnDurationMs: null,
    contextTokens: 40_000,
    contextLevel: 'ok',
  };

  const dispatchedWorker = {
    key: 'sub:worker-indep',
    workspaceId: 'ws-w',
    sessionId: '44444444-4444-4444-4444-444444444405',
    name: 'MacMini-04-开发',
    botName: 'MacMini-04-开发',
    project: 'orca-bot-radar',
    isBot: true,
    isHome: false,
    isDispatchedWorker: true,
    canDirectClose: true,
    title: '独立计时 Worker',
    bucket: 'closable',
    rawState: 'done',
    waitingOnChildren: false,
    lastMessage: '已完成单测',
    updatedAt: now - 10_000,
    sessionCreatedAt: now - 80_000,
    lastHumanPromptAt: null,
    lastTurnCompletedAt: now - 10_000,
    lastTurnDurationMs: 42_000,
    contextTokens: 55_000,
    contextLevel: 'ok',
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [workingHuman, waitingHuman, doneHuman, badDoneHuman, dispatchedWorker],
  });

  // Working & waiting-parent both measure E2E from lastHumanPromptAt
  const dWork: number = h.api.resolveDurationMs(workingHuman);
  const dWait: number = h.api.resolveDurationMs(waitingHuman);
  const dDone: number = h.api.resolveDurationMs(doneHuman);
  const dBad: number | null = h.api.resolveDurationMs(badDoneHuman);
  const dWorker: number = h.api.resolveDurationMs(dispatchedWorker);

  assert.ok(dWork >= 184_000 && dWork <= 195_000, `working E2E expected ~185s, got ${dWork}`);
  assert.ok(dWait >= 311_000 && dWait <= 325_000, `waiting-parent E2E expected ~312s, got ${dWait}`);
  assert.equal(dDone, 248_000);
  assert.equal(dBad, null, 'doneAt < lastHumanPromptAt without fallback must return null, never negative');
  assert.equal(dWorker, 42_000, 'dispatched worker must keep independent timing');

  // Outer cards stay clean without elapsed duration; hover/detail inspector renders live data-live-dur-key for BOTH working (green) and waiting-parent (purple)
  const workCardHtml: string = h.api.renderChatItem(workingHuman, false, null, []);
  const waitCardHtml: string = h.api.renderChatItem(waitingHuman, false, null, []);
  assert.doesNotMatch(workCardHtml, /已跑 |耗时 |\d+轮|data-live-dur-key/);
  assert.doesNotMatch(waitCardHtml, /已跑 |耗时 |\d+轮|data-live-dur-key/);

  const workDetailHtml: string = h.api.buildEntryDetailHtml(workingHuman, 'hover');
  const waitDetailHtml: string = h.api.buildEntryDetailHtml(waitingHuman, 'hover');
  assert.match(workDetailHtml, /class="detail-stat-val live" data-live-dur-key="home:work-e2e" data-live-dur-prefix="已跑 "/);
  assert.match(waitDetailHtml, /class="detail-stat-val wait" data-live-dur-key="home:wait-e2e" data-live-dur-prefix="已跑 "/);

  // tickLiveTimers updates BOTH working & waiting-parent nodes in-place
  const liveWorkEl = new MockElement('', 'SPAN', 'meta-seg live', { 'data-live-dur-key': 'home:work-e2e', 'data-live-dur-prefix': '已跑 ' });
  const liveWaitEl = new MockElement('', 'SPAN', 'meta-seg wait', { 'data-live-dur-key': 'home:wait-e2e', 'data-live-dur-prefix': '已跑 ' });
  h.liveDurNodes.push(liveWorkEl, liveWaitEl);
  h.api.tickLiveTimers();
  assert.match(liveWorkEl.textContent, /^已跑 3分/);
  assert.match(liveWaitEl.textContent, /^已跑 5分/);

  // Duration tooltip contains all 4 required breakdown lines
  const waitTip: string = h.api.buildDurationTooltip(waitingHuman);
  assert.match(waitTip, /本次指令发起：/);
  assert.match(waitTip, /本次端到端已跑：/);
  assert.match(waitTip, /会话全程跨度：/);
  assert.match(waitTip, /最近单轮耗时：31秒/);

  const doneTip: string = h.api.buildDurationTooltip(doneHuman);
  assert.match(doneTip, /本次指令发起：/);
  assert.match(doneTip, /本次端到端耗时：4分8秒/);
  assert.match(doneTip, /会话全程跨度：/);
  assert.match(doneTip, /最近单轮耗时：25秒/);

  // Duration sort (耗时↓) in Home scope follows E2E durations: waitingHuman (312s) > doneHuman (248s) > workingHuman (185s) > badDoneHuman (null)
  await h.clickEl(h.elements.get('tabScopeHome')!);
  h.setSort('duration');
  const sortedHtml = h.elements.get('treeContent')!.innerHTML;
  assert.ok(sortedHtml.indexOf('data-key="home:wait-e2e"') < sortedHtml.indexOf('data-key="home:done-e2e"'));
  assert.ok(sortedHtml.indexOf('data-key="home:done-e2e"') < sortedHtml.indexOf('data-key="home:work-e2e"'));
  assert.ok(sortedHtml.indexOf('data-key="home:work-e2e"') < sortedHtml.indexOf('data-key="home:bad-done"'));
});

test('Finalized UI contract: outer card shows Bot + Context ONLY (no total token/hit rate/time/duration/turns) and collapses empty footer; hover & wide detail keep complete metrics', () => {
  const now = Date.now();
  const h = createPanelHarness();

  const withTokens = {
    key: 'home:tok-yes',
    workspaceId: 'ws-1',
    sessionId: '55555555-5555-5555-5555-555555555501',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '雷达统计升级',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    lastHumanPrompt: '帮我加端到端耗时和本轮 Token 消耗与缓存命中率',
    lastHumanPromptAt: now - 190_000,
    lastMessage: '已派发开发 Bot 落地并自测中',
    updatedAt: now - 5_000,
    sessionCreatedAt: now - 600_000,
    lastTurnDurationMs: 28_000,
    turnCount: 5,
    contextTokens: 179_000,
    contextWindow: 1_048_576,
    contextPercent: 17,
    contextLevel: 'high',
    turnInputTokens: 4_800,
    turnCacheReadTokens: 42_000,
    turnOutputTokens: 1_400,
    turnTotalTokens: 48_200,
    turnCacheHitRate: 90,
    turnTokenScope: 'turn',
    sessionInputTokens: 20_000,
    sessionCacheReadTokens: 155_000,
    sessionOutputTokens: 7_000,
    sessionTotalTokens: 182_000,
    sessionCacheHitRate: 89,
  };

  const withoutTokens = {
    key: 'home:tok-none',
    workspaceId: 'ws-2',
    sessionId: '55555555-5555-5555-5555-555555555502',
    name: 'MacMini-02-调研',
    botName: 'MacMini-02-调研',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '无 Token 数据会话',
    bucket: 'closable',
    rawState: 'done',
    waitingOnChildren: false,
    lastHumanPrompt: '这是一个普通提问',
    lastHumanPromptAt: now - 120_000,
    lastTurnCompletedAt: now - 30_000,
    lastMessage: '普通完成摘要',
    updatedAt: now - 30_000,
    turnCount: 2,
    contextTokens: 64_000,
    contextLevel: 'ok',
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

  const nanTokens = {
    ...withoutTokens,
    key: 'sub:tok-nan',
    isHome: false,
    bucket: 'working',
    rawState: 'working',
    sessionTotalTokens: Number.NaN,
    sessionCacheHitRate: Number.NaN,
    turnTotalTokens: 0,
    turnCacheHitRate: Number.NaN,
  };

  const workerWithTokens = {
    ...withTokens,
    key: 'sub:tok-worker',
    isHome: false,
    isDispatchedWorker: true,
    lastHumanPromptAt: null,
    waitingOnChildren: false,
    bucket: 'closable',
    rawState: 'done',
    turnTokenScope: 'session',
    sessionTotalTokens: 1_240_000,
    sessionCacheHitRate: 82,
    contextTokens: 198_000,
    contextLevel: 'high',
  };

  const subChild = {
    key: 'sub:child-live',
    workspaceId: 'ws-4',
    sessionId: '55555555-5555-5555-5555-555555555509',
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    contextTokens: 36_000,
    contextLevel: 'ok',
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [withTokens, withoutTokens, nanTokens, workerWithTokens, subChild],
  });

  // 1. Outer main card (Home) with real tokens: Row 1 eyebrow has Bot identity + · + static Context + read-only status-chip + fixed top-right expand toggle ONLY (NO 总/命中/timestamps/duration/turns)
  const cardHtml: string = h.api.renderChatItem(withTokens, false, null, []);
  assert.match(cardHtml, /<div class="item-eyebrow">[\s\S]*class="meta-seg actor">01-招财<\/span><span class="eyebrow-sep" aria-hidden="true">·<\/span><span class="eyebrow-ctx ctx-num high">179k<\/span>/);
  assert.match(cardHtml, /class="card-expand-btn" data-action="toggleCard"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(cardHtml, /item-meta-row|detail-toggle-btn|card-metrics-group|metric-slot|metric-ctx-btn|meta-seg tok|meta-seg cache|>总<|>命中<|182k|89%/);
  assert.doesNotMatch(cardHtml, /已跑 |耗时 |\b\d+轮\b|\b\d{2}:\d{2}\b/);

  // 2. Outer sub-session/worker card with 1.2M total tokens & 82% cache hit: eyebrow shows static 198k + fixed top-right expand button (NO 总 1.2M / 命中 82% / timestamps / duration / turns)
  const workerCardHtml: string = h.api.renderChatItem(workerWithTokens, false, null, []);
  assert.match(workerCardHtml, /<span class="eyebrow-sep" aria-hidden="true">·<\/span><span class="eyebrow-ctx ctx-num high">198k<\/span>/);
  assert.match(workerCardHtml, /class="card-expand-btn" data-action="toggleCard"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(workerCardHtml, /item-meta-row|detail-toggle-btn|card-metrics-group|metric-slot|metric-ctx-btn|>总<|>命中<|1\.2M|82%/);
  assert.doesNotMatch(workerCardHtml, /已跑 |耗时 |\b\d+轮\b|\b\d{2}:\d{2}\b/);

  // 3. Entries with context but missing / 0 / NaN token stats render static eyebrow ctx + fixed top-right expand button (NEVER render NaN, undefined, 总, or 命中)
  for (const emptyEntry of [withoutTokens, nanTokens]) {
    const emptyCardHtml: string = h.api.renderChatItem(emptyEntry, false, null, []);
    assert.doesNotMatch(emptyCardHtml, /NaN|undefined|item-meta-row|detail-toggle-btn|card-metrics-group|metric-slot|metric-ctx-btn|>总<|>命中<|meta-seg tok|meta-seg cache/);
    assert.match(emptyCardHtml, /<span class="eyebrow-sep" aria-hidden="true">·<\/span><span class="eyebrow-ctx ctx-num">64k<\/span>/);
    assert.match(emptyCardHtml, /class="card-expand-btn" data-action="toggleCard"[^>]*aria-expanded="false"/);
    assert.doesNotMatch(emptyCardHtml, /已跑 |耗时 |\b\d+轮\b|\b\d{2}:\d{2}\b/);
  }

  // 4. Card footer matrix (all 4 combinations of hasSubbar x hasOps across Home & Sub-session):
  // (a) No sub-Bot + No ops (working Home card & working Sub card & 0-ctx home_idle) -> NO .item-foot rendered at all
  const workingNoChildNoOps = h.api.renderChatItem(withTokens, false, null, []);
  assert.doesNotMatch(workingNoChildNoOps, /class="item-foot"|item-foot-spacer/);
  const subNoChildNoOps = h.api.renderChatItem(nanTokens, false, null, []);
  assert.doesNotMatch(subNoChildNoOps, /class="item-foot"|item-foot-spacer/);
  const idleHomeNoOps = h.api.renderChatItem(
    { ...withoutTokens, key: 'home:idle-0', hasHomeContext: false, bucket: 'home_idle', contextTokens: 0, lastMessage: '' },
    false,
    null,
    []
  );
  assert.doesNotMatch(idleHomeNoOps, /class="item-foot"|item-foot-spacer/);

  // (b) Has sub-Bot + No ops -> renders .item-foot with .card-subbar and NO .item-ops / NO .item-foot-spacer
  const withChildNoOps = h.api.renderChatItem(withTokens, false, null, [subChild]);
  assert.match(withChildNoOps, /class="item-foot"/);
  assert.match(withChildNoOps, /class="card-subbar live"/);
  assert.doesNotMatch(withChildNoOps, /class="item-ops"|item-foot-spacer/);
  // Sub-Bot strip itself stays free of timestamps / duration / turns
  const subbarOnly = withChildNoOps.slice(withChildNoOps.indexOf('card-subbar'));
  assert.doesNotMatch(subbarOnly, /已跑 |耗时 |\b\d+轮\b|\b\d{2}:\d{2}\b/);

  // (c) No sub-Bot + Has ops (closable Home with 清空 & closable Sub with 关闭) -> renders .item-foot with spacer + .item-ops
  const homeWithOpsOnly = h.api.renderChatItem(withoutTokens, false, null, []);
  assert.match(homeWithOpsOnly, /class="item-foot"/);
  assert.match(homeWithOpsOnly, /item-foot-spacer/);
  assert.match(homeWithOpsOnly, /class="item-ops"/);
  assert.match(homeWithOpsOnly, /data-action="resetHome"/);

  const subWithOpsOnly = h.api.renderChatItem(workerWithTokens, false, null, []);
  assert.match(subWithOpsOnly, /class="item-foot"/);
  assert.match(subWithOpsOnly, /item-foot-spacer/);
  assert.match(subWithOpsOnly, /data-action="closeOne"/);

  // (d) Has sub-Bot + Has ops -> renders .item-foot with BOTH .card-subbar and .item-ops (and no spacer)
  const withChildAndOps = h.api.renderChatItem(workerWithTokens, false, null, [subChild]);
  assert.match(withChildAndOps, /class="item-foot"/);
  assert.match(withChildAndOps, /class="card-subbar live"/);
  assert.match(withChildAndOps, /class="item-ops"/);
  assert.doesNotMatch(withChildAndOps, /item-foot-spacer/);

  // 5. Hover popover & Wide inspector with real token data preserve ALL timing, duration, turn count, and token breakdown:
  //    - NO 最新进展 / 你的提问 / 完成结果 / 等你确认 blocks
  //    - Row 1 has 本次耗时 / 上下文 / 轮次
  //    - Row 2 has 本轮消耗 / 缓存命中 / 会话累计
  //    - Timing line preserves start/prompt timestamps in BOTH hover & side modes
  for (const mode of ['hover', 'side'] as const) {
    const detailHtml: string = h.api.buildEntryDetailHtml(withTokens, mode);
    assert.doesNotMatch(detailHtml, /最新进展|你的提问|完成结果|等你确认|detail-body|detail-human/);
    assert.match(detailHtml, /detail-stats-primary/);
    assert.match(detailHtml, />本次耗时<\/span>/);
    assert.match(detailHtml, /data-live-dur-key="home:tok-yes"/);
    assert.match(detailHtml, /单轮 28秒/);
    assert.match(detailHtml, />上下文/);
    assert.match(detailHtml, />179k<\/span>/);
    assert.match(detailHtml, />轮次<\/span>/);
    assert.match(detailHtml, />5 轮<\/span>/);
    assert.match(detailHtml, /class="detail-timing-line"/);
    assert.match(detailHtml, /始于 \d{2}:\d{2}/);
    assert.match(detailHtml, /指令 /);

    assert.match(detailHtml, /detail-stats-tokens/);
    assert.match(detailHtml, />本轮消耗<\/span>/);
    assert.match(detailHtml, />48k<\/span>/);
    assert.match(detailHtml, /入4\.8k·出1\.4k/);
    assert.match(detailHtml, />缓存命中<\/span>/);
    assert.match(detailHtml, />90%<\/span>/);
    assert.match(detailHtml, /命中读 42k/);
    assert.match(detailHtml, />会话累计<\/span>/);
    assert.match(detailHtml, />182k<\/span>/);
    assert.match(detailHtml, /总命中 89%/);
  }

  // 6. Dispatched worker with session-scoped tokens shows 本任务消耗
  const workerDetailHtml: string = h.api.buildEntryDetailHtml(workerWithTokens, 'hover');
  assert.match(workerDetailHtml, />本任务消耗<\/span>/);
  assert.match(workerDetailHtml, /独立计时/);

  // 7. Entry without real token data MUST NOT render Row 2 and MUST NEVER fabricate 0%
  const noTokDetailHtml: string = h.api.buildEntryDetailHtml(withoutTokens, 'hover');
  assert.match(noTokDetailHtml, /detail-stats-primary/);
  assert.match(noTokDetailHtml, /class="detail-timing-line"/);
  assert.doesNotMatch(noTokDetailHtml, /detail-stats-tokens|本轮消耗|缓存命中|会话累计|0%/);
  assert.doesNotMatch(noTokDetailHtml, /最新进展|你的提问|完成结果/);
});

test('v2.17.11 Stale Task UI: stale_task_blocked shows 残留任务阻断 + concise human summary + red 删除 button (NO 复制恢复命令 / CLI code block, excluded from 可关闭 & batch close)', async () => {
  const now = Date.now();
  const h = createPanelHarness();
  const recoveryCmd =
    'orca orchestration run-use --id run_9762fe8f72a3 && orca orchestration task-update --id task_d762c0565e6a --run run_9762fe8f72a3 --status failed --result cancelled';

  const staleBlockedEntry = {
    key: 'sub:ff25de35',
    workspaceId: 'folder:bot4',
    sessionId: 'ff25de35-ecb4-4ea9-a17c-a0d4ca313864',
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'stale_task_blocked',
    title: 'Bot Radar 新增 AGY Token 用量统计模块',
    bucket: 'stale_task_blocked',
    rawState: 'done',
    waitingOnChildren: false,
    staleBlockedTasks: [{ runId: 'run_9762fe8f72a3', taskId: 'task_d762c0565e6a', status: 'blocked' }],
    staleTaskRecoveryCommand: recoveryCmd,
    lastMessage: '',
    updatedAt: now - 60_000,
    lastTurnCompletedAt: now - 60_000,
    lastTurnDurationMs: 32_000,
    turnCount: 3,
    contextTokens: 58_000,
    contextLevel: 'ok',
  };

  const normalClosable = {
    key: 'sub:normal-closable',
    workspaceId: 'folder:bot4',
    sessionId: '11111111-1111-4111-8111-111111111199',
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    closeStrategy: 'bot_chat_native',
    title: '真正可关闭子会话',
    bucket: 'closable',
    rawState: 'done',
    waitingOnChildren: false,
    lastMessage: '已完结',
    updatedAt: now - 120_000,
    contextTokens: 20_000,
    contextLevel: 'ok',
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [staleBlockedEntry, normalClosable],
  });

  // 1. Excluded from 可关闭 KPI & batch close targets (only normalClosable is counted)
  assert.equal(h.elements.get('kpiClosable')!.textContent, '1');
  assert.deepEqual(Array.from(h.api.getState().matchedClosableSideKeys), ['sub:normal-closable']);

  // 2. Switching to 可关闭 filter MUST hide stale_task_blocked completely
  const kpiClosableBtn = h.kpiButtons.find((k) => k.getAttribute('data-filter') === 'closable')!;
  await h.clickEl(kpiClosableBtn);
  const closableListHtml = h.elements.get('treeContent')!.innerHTML;
  assert.doesNotMatch(closableListHtml, /ff25de35|残留任务阻断|removeStale/);
  assert.match(closableListHtml, /sub:normal-closable/);

  // 3. Back in 全部, collapsed card shows 残留任务阻断, concise summary, red 删除 button (removeStale), NO copyRecoveryCmd / raw IDs / CLI command
  const kpiAllBtn = h.kpiButtons.find((k) => k.getAttribute('data-filter') === 'all')!;
  await h.clickEl(kpiAllBtn);
  const cardHtml: string = h.api.renderChatItem(staleBlockedEntry, false, null, []);
  assert.match(cardHtml, /class="status-chip stale-blocked">/);
  assert.doesNotMatch(cardHtml, /status-chip[^"]*is-toggleable/);
  assert.match(cardHtml, />残留任务阻断<\/span>/);
  assert.match(cardHtml, /存在 1 条已停 Worker 残留任务/);
  assert.match(cardHtml, /class="mini-btn danger"[^>]*data-action="removeStale"[^>]*>删除<\/button>/);
  assert.doesNotMatch(cardHtml, /data-action="closeOne"|data-action="copyRecoveryCmd"|复制恢复命令|orca orchestration run-use|task_d762c0565e6a|run_9762fe8f72a3/);

  // 4. Expanded card & side detail render concise human .detail-stale-box WITHOUT CLI command block or copyRecoveryCmd
  for (const mode of ['hover', 'side'] as const) {
    const detailHtml: string = h.api.buildEntryDetailHtml(staleBlockedEntry, mode);
    assert.match(detailHtml, /class="detail-stale-box"/);
    assert.match(detailHtml, /存在 1 条已停 Worker 残留任务阻断关闭；可在对话内让 Bot 取消，或点击「删除」直接移出任务台。/);
    assert.doesNotMatch(detailHtml, /copyRecoveryCmd|复制恢复命令|orca orchestration run-use|detail-stale-cmd|run_9762fe8f72a3|task_d762c0565e6a/);
    assert.match(detailHtml, /detail-stats-primary/);
    assert.match(detailHtml, />3 轮<\/span>/);
  }
});

test('Structured Automations UI: both active one-shot Wait (scheduled_wait) and recurring enabled automation (automation_bound) enter 进行中 as 定时等待 (NOT 等待回流) and block 可关闭', async () => {
  const now = Date.now();
  const h = createPanelHarness();
  const triggerAt = now + 15 * 60 * 1000;

  const scheduledWaitEntry = {
    key: 'sub:da5b1fd3',
    workspaceId: 'folder:bot1',
    sessionId: 'da5b1fd3-37b7-400c-95d3-69e05b22dd25',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'none',
    title: '星流UI优化',
    bucket: 'scheduled_wait',
    rawState: 'done',
    waitingOnChildren: false,
    hasActiveWait: true,
    hasEnabledAutomation: true,
    waitUntilAt: triggerAt,
    waitName: '客户端v2.0.3打包结束后立即接棒去毛边锐化',
    scheduledWaits: [
      {
        id: 'auto-wait-1',
        name: '客户端v2.0.3打包结束后立即接棒去毛边锐化',
        kind: 'once_wait',
        triggerAt,
        rrule: null,
      },
    ],
    enabledAutomations: [
      {
        id: 'auto-wait-1',
        name: '客户端v2.0.3打包结束后立即接棒去毛边锐化',
        kind: 'once_wait',
        triggerAt,
        rrule: null,
      },
    ],
    lastMessage: '',
    updatedAt: now - 30_000,
    contextTokens: 74_000,
    contextLevel: 'ok',
  };

  const recurringAutoEntry = {
    key: 'sub:recur-auto',
    workspaceId: 'folder:bot1',
    sessionId: '22222222-2222-4222-8222-222222222222',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'none',
    title: '每小时安全巡检专窗',
    bucket: 'automation_bound',
    rawState: 'done',
    waitingOnChildren: false,
    hasActiveWait: false,
    hasEnabledAutomation: true,
    enabledAutomations: [
      {
        id: 'auto-recur-1',
        name: '首尔安全巡检',
        kind: 'recurring',
        triggerAt: now + 3_600_000,
        rrule: 'FREQ=HOURLY;BYMINUTE=0',
      },
    ],
    lastMessage: '巡检正常',
    updatedAt: now - 180_000,
    contextTokens: 32_000,
    contextLevel: 'ok',
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [scheduledWaitEntry, recurringAutoEntry],
  });

  // 1. 进行中 KPI counts BOTH scheduledWaitEntry and recurringAutoEntry (2), 可关闭 KPI is 0, zero leak (全部 2 === 进行中 2)
  assert.equal(h.elements.get('kpiAll')!.textContent, '2');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '2');
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '定时等待');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '0');
  assert.deepEqual(Array.from(h.api.getState().matchedClosableSideKeys), []);

  // 2. Clicking 进行中 filter shows BOTH 星流UI优化 and 每小时安全巡检专窗 (strictly matches KPI count 2)
  const kpiWorkingBtn = h.kpiButtons.find((k) => k.getAttribute('data-filter') === 'working')!;
  await h.clickEl(kpiWorkingBtn);
  const workingHtml = h.elements.get('treeContent')!.innerHTML;
  assert.match(workingHtml, /星流UI优化/);
  assert.match(workingHtml, /每小时安全巡检专窗/);

  // 3. Outer card for scheduled_wait shows 定时等待 (NEVER 等待回流!), displays wait task name, NO closeOne, and collapses empty footer
  const waitCardHtml: string = h.api.renderChatItem(scheduledWaitEntry, false, null, []);
  assert.match(waitCardHtml, /class="status-chip scheduled-wait">/);
  assert.doesNotMatch(waitCardHtml, /status-chip[^"]*is-toggleable/);
  assert.match(waitCardHtml, /定时等待/);
  assert.doesNotMatch(waitCardHtml, /等待回流/);
  assert.match(waitCardHtml, /客户端v2\.0\.3打包结束后立即接棒去毛边锐化/);
  assert.doesNotMatch(waitCardHtml, /data-action="closeOne"|class="item-foot"/);

  // 4. Hover & side detail show .detail-wait-box with exact wait name & trigger time
  for (const mode of ['hover', 'side'] as const) {
    const detailHtml: string = h.api.buildEntryDetailHtml(scheduledWaitEntry, mode);
    assert.match(detailHtml, /class="detail-wait-box"/);
    assert.match(detailHtml, /定时等待 · 等待触发/);
    assert.match(detailHtml, /客户端v2\.0\.3打包结束后立即接棒去毛边锐化/);
    assert.match(detailHtml, /预计 .* 触发/);
    assert.doesNotMatch(detailHtml, /截至/);
  }

  // 5. Recurring enabled automation card shows 定时任务, NO closeOne, empty footer collapsed, and detail box shows rule
  const recurCardHtml: string = h.api.renderChatItem(recurringAutoEntry, false, null, []);
  assert.match(recurCardHtml, /class="status-chip automation-bound">/);
  assert.doesNotMatch(recurCardHtml, /status-chip[^"]*is-toggleable/);
  assert.match(recurCardHtml, />定时任务<\/span>/);
  assert.doesNotMatch(recurCardHtml, /data-action="closeOne"|class="item-foot"/);
  const recurDetailHtml: string = h.api.buildEntryDetailHtml(recurringAutoEntry, 'hover');
  assert.match(recurDetailHtml, /class="detail-wait-box"/);
  assert.match(recurDetailHtml, /首尔安全巡检/);
  assert.match(recurDetailHtml, /FREQ=HOURLY;BYMINUTE=0/);
});

test('v2.17.5 Unified card architecture: pure read-only status-chip, Zero-Shift eyebrow + top-right chevron, full-width title, unified sticky bottom bar (with needs_you dedup), polling state persistence, zero native title', async () => {
  // 1. CSS & state contract for v2.17.5 refactored card architecture
  assert.doesNotMatch(PANEL_HTML, /expandedDetailKeys|expandedSubtaskKeys|toggleDetail|toggleSubtasks/);
  assert.doesNotMatch(PANEL_HTML, /is-toggleable|\.item-meta-row\b|\.detail-toggle-btn\b|\.card-collapse-bar\b|\.item-ops-row\b|\.metric-ctx-btn\b/);
  assert.match(PANEL_HTML, /expandedCardKeys:\s*new Set\(\)/);
  assert.match(PANEL_HTML, /\.tree-item\.is-expanded\s*\{[^}]*overflow:\s*clip;[^}]*padding-bottom:\s*0;[^}]*cursor:\s*default;/s);
  assert.match(PANEL_HTML, /\.item-eyebrow\s*\{[^}]*display:\s*flex;[^}]*height:\s*22px;[^}]*min-height:\s*22px;[^}]*max-height:\s*22px;/s);
  assert.match(PANEL_HTML, /\.card-expand-btn\s*\{[^}]*cursor:\s*pointer;/s);
  assert.match(PANEL_HTML, /\.card-expand-btn\.is-open\s+\.expand-chevron\s*\{[^}]*transform:\s*rotate\(180deg\);/s);
  assert.match(PANEL_HTML, /\.tree-item\.is-expanded\s+\.item-title\s*\{[^}]*white-space:\s*normal;[^}]*overflow:\s*visible;[^}]*user-select:\s*text;/s);
  assert.match(PANEL_HTML, /\.card-inline-drawer\s*\{[^}]*user-select:\s*text;/s);
  assert.match(PANEL_HTML, /\.card-inline-detail\s*\{[^}]*border-top:\s*1px solid var\(--hairline\);/s);
  assert.match(PANEL_HTML, /\.card-expanded-bar\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0;[^}]*border-top:\s*1px solid var\(--hairline-strong\);[^}]*background:\s*var\(--collapse-bg\);/s);
  assert.match(PANEL_HTML, /\.list-shell\s*\{[^}]*padding:\s*2px 3px 0;/s);
  assert.match(PANEL_HTML, /\.detail-stats\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/s);

  const now = Date.now();
  const multiParentSid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const singleParentSid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

  const multiParent = {
    key: 'home:parent-multi',
    workspaceId: 'ws-bot-01',
    sessionId: multiParentSid,
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: 'Bot Radar 取消 Hover 弹窗改原地展开',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastHumanPrompt: '按方案 1 落地 v2.17.0',
    lastHumanPromptAt: now - 140_000,
    lastMessage: '这是一段很长的完整回复摘要内容，外层单行被截断后，点开卡片内详情抽屉可以一次完整看完并拖选复制。',
    updatedAt: now - 5_000,
    stateStartedAt: now - 45_000,
    sessionCreatedAt: now - 600_000,
    lastTurnDurationMs: 28_000,
    turnCount: 5,
    contextTokens: 174_000,
    contextWindow: 1_048_576,
    contextPercent: 17,
    contextLevel: 'high',
    turnInputTokens: 4_800,
    turnCacheReadTokens: 42_000,
    turnOutputTokens: 1_400,
    turnTotalTokens: 48_200,
    turnCacheHitRate: 90,
    turnTokenScope: 'turn',
    sessionTotalTokens: 1_820_000,
    sessionCacheHitRate: 89,
    agentType: 'antigravity',
  };
  const child1 = {
    key: 'sub:child-1',
    workspaceId: 'ws-bot-03',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
    name: 'MacMini-03-UI美化🎨',
    botName: 'MacMini-03-UI美化🎨',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    delegatedFrom: 'MacMini-01-招财💰',
    delegatedFromSessionId: multiParentSid,
    title: '精修卡片内原地展开样式与动画',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastMessage: '正在精修抽屉间距',
    updatedAt: now - 4_000,
    stateStartedAt: now - 35_000,
    contextTokens: 68_000,
    contextLevel: 'ok',
  };
  const child2 = {
    key: 'sub:child-2',
    workspaceId: 'ws-bot-04',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    delegatedFrom: 'MacMini-01-招财💰',
    delegatedFromSessionId: multiParentSid,
    title: '回归单测与插件构建验收',
    bucket: 'closable',
    rawState: 'done',
    waitingOnChildren: false,
    lastMessage: '已完成验证',
    updatedAt: now - 20_000,
    lastTurnCompletedAt: now - 20_000,
    lastTurnDurationMs: 52_000,
    contextTokens: 262_000,
    contextLevel: 'critical',
  };
  const singleParent = {
    key: 'home:parent-single',
    workspaceId: 'ws-bot-02',
    sessionId: singleParentSid,
    name: 'MacMini-02-调研分析🔎',
    botName: 'MacMini-02-调研分析🔎',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '单子任务父会话',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    lastMessage: '等待单个子任务返回',
    updatedAt: now - 8_000,
    contextTokens: 92_000,
    contextLevel: 'warn',
  };
  const singleChild = {
    key: 'sub:single-child',
    workspaceId: 'ws-bot-03',
    sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    name: 'MacMini-03-UI美化🎨',
    botName: 'MacMini-03-UI美化🎨',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    delegatedFrom: 'MacMini-02-调研分析🔎',
    delegatedFromSessionId: singleParentSid,
    title: '单子任务超长完整标题在原地展开后可完整阅读且显示耗时与上下文',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    stateStartedAt: now - 65_000,
    updatedAt: now - 3_000,
    contextTokens: 54_000,
    contextLevel: 'ok',
  };
  const waitEntry = {
    key: 'sub:wait-1',
    workspaceId: 'ws-bot-01',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: '定时等待检查',
    bucket: 'scheduled_wait',
    rawState: 'done',
    hasActiveWait: true,
    hasEnabledAutomation: true,
    waitName: '等待发版完成后回归',
    waitUntilAt: now + 600_000,
    scheduledWaits: [{ id: 'w1', name: '等待发版完成后回归', kind: 'once_wait', triggerAt: now + 600_000, rrule: null }],
    enabledAutomations: [{ id: 'w1', name: '等待发版完成后回归', kind: 'once_wait', triggerAt: now + 600_000, rrule: null }],
    contextTokens: 44_000,
    contextLevel: 'ok',
  };
  const staleEntry = {
    key: 'sub:stale-1',
    workspaceId: 'ws-bot-04',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: '残留任务阻断项',
    bucket: 'stale_task_blocked',
    rawState: 'done',
    staleBlockedTasks: [{ runId: 'run_abc', taskId: 'task_xyz', status: 'blocked' }],
    staleTaskRecoveryCommand: 'orca orchestration run-use --id run_abc',
    contextTokens: 52_000,
    contextLevel: 'ok',
  };
  const interruptedEntry = {
    key: 'sub:int-1',
    workspaceId: 'ws-bot-06',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6',
    name: 'MacMini-06-文案策划✍️',
    botName: 'MacMini-06-文案策划✍️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: '异常中断项',
    bucket: 'interrupted',
    rawState: 'done',
    interruptReason: '上游模型连接超时',
    lastMessage: 'ETIMEDOUT after 30s',
    contextTokens: 31_000,
    contextLevel: 'ok',
  };
  const needsEntry = {
    key: 'sub:needs-1',
    workspaceId: 'ws-bot-05',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7',
    name: 'MacMini-05-测试',
    botName: 'MacMini-05-测试',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: '待确认项',
    bucket: 'needs_you',
    rawState: 'needs_you',
    lastMessage: '请确认是否推送生产标签 v2.17.0',
    contextTokens: 29_000,
    contextLevel: 'ok',
  };
  const noCtxIdleHome = {
    key: 'home:idle-no-ctx',
    workspaceId: 'ws-bot-05',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8',
    name: 'MacMini-05-测试',
    botName: 'MacMini-05-测试',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: false,
    canDirectClose: false,
    title: 'Home',
    bucket: 'home_idle',
    rawState: 'idle',
    waitingOnChildren: false,
    lastMessage: '',
    updatedAt: 0,
    contextTokens: 0,
    contextLevel: 'ok',
  };

  const h = createPanelHarness();
  const baseEntries = [
    multiParent,
    child1,
    child2,
    singleParent,
    singleChild,
    waitEntry,
    staleEntry,
    interruptedEntry,
    needsEntry,
    noCtxIdleHome,
  ];
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: baseEntries,
  });

  // 2. Narrow mode hover MUST schedule 0 hover timers and open 0 popovers anywhere on the list
  const fakeCard = new MockElement('c1', 'DIV', 'tree-item', { 'data-hover-entry': 'home:parent-multi' });
  h.pendingTimers.clear();
  h.api.handleOuterCardHover({ target: fakeCard, clientX: 120, clientY: 100 });
  assert.equal(h.pendingTimers.size, 0, 'narrow mode hover MUST schedule zero popover timers');
  assert.equal(h.elements.get('hoverCard'), undefined, 'hoverCard DOM node must not exist');

  // 3. Click card body -> immediate rpc('focus', ...) jump
  const cardBody = new MockElement('', 'DIV', 'tree-item', {
    'data-action': 'focus',
    'data-key': 'home:parent-multi',
    'data-ws': 'ws-bot-01',
    'data-sid': multiParentSid,
    'data-bot': 'MacMini-01-招财💰',
  });
  const titleSpan = new MockElement('', 'SPAN', 'item-title');
  titleSpan.parent = cardBody;
  h.rpcCalls.length = 0;
  await h.clickEl(titleSpan);
  assert.equal(h.rpcCalls.length, 1);
  assert.equal(h.rpcCalls[0].method, 'focus');
  assert.equal((h.rpcCalls[0].data as { key?: string }).key, 'home:parent-multi');

  // Switch to Home scope so home:parent-multi, home:parent-single, home:idle-no-ctx render in #treeContent
  await h.clickEl(h.elements.get('tabScopeHome')!);
  let treeHtml = h.elements.get('treeContent')!.innerHTML;
  // Collapsed outer card:
  // - Row 1 eyebrow has Bot identity (+ · + static ctx when present) on left, read-only status-chip + fixed top-right .card-expand-btn on right
  // - Row 2 full-width .item-title directly inside .tree-item
  // - Zero middle .item-meta-row / .detail-toggle-btn; zero interactive status-chip
  // - Collapsed outer card subbar is ALWAYS a direct focus button (NEVER toggleCard, zero downward caret):
  //   multi shows M/N 进行中 →, single shows 直达 →, both carry data-dispatched
  assert.match(treeHtml, /<div class="item-eyebrow">[\s\S]*<span class="meta-seg actor">01-招财💰<\/span><span class="eyebrow-sep" aria-hidden="true">·<\/span><span class="eyebrow-ctx ctx-num high">174k<\/span>[\s\S]*<span class="status-chip working active-working"><span class="dot live"><\/span>工作中<\/span>[\s\S]*<button type="button" class="card-expand-btn" data-action="toggleCard" data-key="home:parent-multi" aria-expanded="false" aria-label="展开卡片详情"><svg class="expand-chevron"/);
  assert.match(treeHtml, /<div class="item-title">Bot Radar 取消 Hover 弹窗改原地展开<\/div>/);
  assert.match(treeHtml, /<span class="meta-seg actor">05-测试<\/span>\s*<\/div>\s*<div class="item-eyebrow-right">\s*<span class="status-chip home_idle">/);
  assert.doesNotMatch(treeHtml, /item-meta-row|detail-toggle-btn|is-toggleable|role="button"|subbar-caret|card-subbar-main|card-subbar-jump/);
  assert.match(treeHtml, /class="card-subbar live" data-subbar-mode="multi" data-action="focus" data-key="sub:child-1"[^>]*data-dispatched="0"[^>]*>(?:(?!<\/button>)[\s\S])*<span class="card-subbar-count is-live">1\/2 进行中 →<\/span><\/span><\/button>/);
  assert.match(treeHtml, /class="card-subbar live" data-subbar-mode="single" data-action="focus" data-key="sub:single-child"[^>]*data-dispatched="0"[^>]*>(?:(?!<\/button>)[\s\S])*<span class="card-subbar-count">直达 →<\/span><\/span><\/button>/);
  // Zero native title="..." anywhere inside rendered cards!
  assert.doesNotMatch(treeHtml, /\btitle=/, 'collapsed outer cards MUST contain zero native title attributes');

  // 4. Clicking read-only status-chip or static eyebrow ctx on collapsed card bubbles to card focus (NEVER toggles expand);
  //    clicking fixed top-right .card-expand-btn expands full card without triggering focus!
  const staticStatusChip = new MockElement('', 'SPAN', 'status-chip working active-working');
  staticStatusChip.parent = cardBody;
  h.rpcCalls.length = 0;
  await h.clickEl(staticStatusChip);
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-multi'), false, 'clicking read-only status-chip MUST NOT expand card');
  assert.equal(h.rpcCalls.length, 1, 'clicking read-only status-chip on collapsed card MUST bubble to focus');
  assert.equal(h.rpcCalls[0].method, 'focus');

  const staticCtxSpan = new MockElement('', 'SPAN', 'eyebrow-ctx ctx-num high');
  staticCtxSpan.parent = cardBody;
  h.rpcCalls.length = 0;
  await h.clickEl(staticCtxSpan);
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-multi'), false, 'clicking static eyebrow ctx MUST NOT expand card');
  assert.equal(h.rpcCalls.length, 1);

  const expandBtn = new MockElement('', 'BUTTON', 'card-expand-btn', {
    'data-action': 'toggleCard',
    'data-key': 'home:parent-multi',
  });
  expandBtn.parent = cardBody;
  h.rpcCalls.length = 0;
  await h.clickEl(expandBtn);
  assert.equal(h.rpcCalls.filter((c) => c.method === 'focus').length, 0, 'expanding card MUST NOT trigger focus');
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-multi'), true);
  treeHtml = h.elements.get('treeContent')!.innerHTML;

  const multiMarker = treeHtml.indexOf('data-hover-entry="home:parent-multi"');
  const multiStart = treeHtml.lastIndexOf('<div class="tree-item', multiMarker);
  const nextWrap = treeHtml.indexOf('<div class="work-item-wrap', multiMarker);
  const multiCardSlice = treeHtml.slice(multiStart, nextWrap === -1 ? treeHtml.length : nextWrap);
  // Expanded card has .is-expanded (and NO outer data-action="focus" so reading/selecting text never accidentally jumps),
  // top-right .card-expand-btn rotates to .is-open (aria-expanded="true"), hides collapsed .card-subbar,
  // shows full unwrapped title + full body + 6-grid stats + tiled 子任务链路 (2) + unified sticky bottom bar (打开对话 ↗ + 收起 ▴)!
  assert.match(multiCardSlice, /tree-item [^"]*is-expanded/);
  assert.doesNotMatch(multiCardSlice.slice(0, multiCardSlice.indexOf('>')), /data-action="focus"/, 'expanded card outer shell MUST NOT trigger accidental focus jump');
  assert.match(multiCardSlice, /<button type="button" class="card-expand-btn is-open" data-action="toggleCard" data-key="home:parent-multi" aria-expanded="true" aria-label="收起卡片详情">/);
  assert.doesNotMatch(multiCardSlice, /class="card-subbar/, 'expanded card MUST replace collapsed subbar with full subtask list (zero duplication)');
  assert.match(multiCardSlice, /class="item-msg is-expanded">这是一段很长的完整回复摘要内容，外层单行被截断后，点开卡片内详情抽屉可以一次完整看完并拖选复制。<\/div>/);
  assert.match(multiCardSlice, /class="card-inline-drawer card-inline-detail" data-inline-drawer="card" data-drawer-root="home:parent-multi" data-action="inlineDrawerNoop"/);
  assert.doesNotMatch(multiCardSlice, /inline-detail-summary/);
  assert.match(multiCardSlice, />本次耗时<\/span>[\s\S]*data-live-dur-key="home:parent-multi"/);
  assert.match(multiCardSlice, />本轮消耗<\/span>[\s\S]*>48k<\/span>[\s\S]*入4\.8k·出1\.4k/);
  assert.match(multiCardSlice, />缓存命中<\/span>[\s\S]*>90%<\/span>[\s\S]*命中读 42k/);
  assert.match(multiCardSlice, />会话累计<\/span>[\s\S]*>1\.8M<\/span>[\s\S]*总命中 89%/);
  assert.match(multiCardSlice, /class="detail-foot inline-detail-foot"[\s\S]*始于 [\s\S]*窗口 1\.0M[\s\S]*antigravity/);
  assert.doesNotMatch(multiCardSlice, /class="detail-foot inline-detail-foot"[^>]*>[^<]*(?:指令 |· 17%)/);
  assert.match(multiCardSlice, /子任务链路 \(1\/2 进行中\)/);
  assert.match(multiCardSlice, /精修卡片内原地展开样式与动画/);
  assert.match(multiCardSlice, /回归单测与插件构建验收/);
  assert.match(multiCardSlice, /<div class="card-expanded-bar" data-action="inlineDrawerNoop">[\s\S]*<button type="button" class="expanded-open-btn" data-action="focus" data-key="home:parent-multi"[^>]*>打开对话 ↗<\/button>[\s\S]*<button type="button" class="expanded-collapse-btn" data-action="collapseCard" data-key="home:parent-multi" aria-label="收起卡片详情"><span>收起<\/span><svg class="collapse-caret"[^>]*>.*<\/svg><\/button>\s*<\/div>\s*<\/div>/);
  assert.doesNotMatch(treeHtml, /\btitle=/, 'expanded card MUST contain zero native title attributes');

  // Clicking inside the expanded drawer or expanded bar blank space hits inlineDrawerNoop and NEVER triggers focus
  const drawerEl = new MockElement('', 'DIV', 'card-inline-drawer card-inline-detail', {
    'data-inline-drawer': 'card',
    'data-action': 'inlineDrawerNoop',
  });
  drawerEl.parent = cardBody;
  const statNode = new MockElement('', 'DIV', 'detail-stat-val');
  statNode.parent = drawerEl;
  h.rpcCalls.length = 0;
  await h.clickEl(statNode);
  assert.equal(h.rpcCalls.length, 0, 'clicking inside inline detail drawer MUST NOT trigger focus');

  // Clicking explicit 打开对话 ↗ button in expanded bottom bar jumps directly to the session
  const openChatBtn = new MockElement('', 'BUTTON', 'expanded-open-btn', {
    'data-action': 'focus',
    'data-key': 'home:parent-multi',
    'data-ws': 'ws-bot-01',
    'data-sid': multiParentSid,
    'data-bot': 'MacMini-01-招财💰',
  });
  h.rpcCalls.length = 0;
  await h.clickEl(openChatBtn);
  assert.equal(h.rpcCalls.length, 1);
  assert.equal(h.rpcCalls[0].method, 'focus');
  assert.equal((h.rpcCalls[0].data as { key?: string }).key, 'home:parent-multi');

  // Clicking a child node inside the inline subtask list jumps directly to that child session
  const childNode = new MockElement('', 'DIV', 'hover-tree-node', {
    'data-action': 'focus',
    'data-key': 'sub:child-1',
    'data-ws': 'ws-bot-03',
    'data-sid': child1.sessionId,
    'data-bot': child1.botName,
  });
  childNode.parent = drawerEl;
  h.rpcCalls.length = 0;
  await h.clickEl(childNode);
  assert.equal(h.rpcCalls.length, 1);
  assert.equal(h.rpcCalls[0].method, 'focus');
  assert.equal((h.rpcCalls[0].data as { key?: string }).key, 'sub:child-1');

  // 5. Collapsed .card-subbar (both single and multi) is purely a direct jump to targetChild (NEVER toggles expand);
  //    expanding single-subtask card goes solely through top-right .card-expand-btn
  const singleSubbarBtn = new MockElement('', 'BUTTON', 'card-subbar live', {
    'data-subbar-mode': 'single',
    'data-action': 'focus',
    'data-key': 'sub:single-child',
    'data-ws': 'ws-bot-03',
    'data-sid': singleChild.sessionId,
    'data-bot': singleChild.botName,
    'data-dispatched': '0',
  });
  h.rpcCalls.length = 0;
  await h.clickEl(singleSubbarBtn);
  assert.equal(h.rpcCalls.length, 1);
  assert.equal(h.rpcCalls[0].method, 'focus');
  assert.equal((h.rpcCalls[0].data as { key?: string }).key, 'sub:single-child');
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-single'), false, '.card-subbar click MUST NOT toggle parent expand state');

  const singleExpandBtn = new MockElement('', 'BUTTON', 'card-expand-btn', {
    'data-action': 'toggleCard',
    'data-key': 'home:parent-single',
  });
  h.rpcCalls.length = 0;
  await h.clickEl(singleExpandBtn);
  assert.equal(h.rpcCalls.length, 0, 'top-right expand button click MUST NOT trigger focus');
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-single'), true);
  treeHtml = h.elements.get('treeContent')!.innerHTML;
  assert.match(treeHtml, /data-drawer-root="home:parent-single"[\s\S]*子任务链路 \(1\)[\s\S]*单子任务超长完整标题在原地展开后可完整阅读且显示耗时与上下文/);

  // 6. Polling refresh state preservation: updating snapshot MUST keep expandedCardKeys open; removing an entry cleans only that key!
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now + 3_000,
    entries: baseEntries.map((item) =>
      item.key === 'home:parent-multi' ? { ...item, contextTokens: 178_000, lastMessage: '轮询刷新后的最新摘要文本' } : item
    ),
  });
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-multi'), true);
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-single'), true);
  treeHtml = h.elements.get('treeContent')!.innerHTML;
  assert.match(treeHtml, /178k/);
  assert.match(treeHtml, /轮询刷新后的最新摘要文本/);
  assert.match(treeHtml, /data-inline-drawer="card" data-drawer-root="home:parent-multi"/);

  // Clicking bottom collapse button collapses cleanly WITHOUT triggering focus!
  const collapseBarBtn = new MockElement('', 'BUTTON', 'expanded-collapse-btn', {
    'data-action': 'collapseCard',
    'data-key': 'home:parent-multi',
  });
  collapseBarBtn.parent = cardBody;
  h.rpcCalls.length = 0;
  await h.clickEl(collapseBarBtn);
  assert.equal(h.rpcCalls.length, 0, 'clicking bottom collapse button MUST NOT trigger focus');
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-multi'), false);
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-single'), true);

  // Removing home:parent-single from snapshot cleans its stale expanded key
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now + 6_000,
    entries: baseEntries.filter((item) => item.key !== 'home:parent-single'),
  });
  assert.equal(h.api.getState().expandedCardKeys.has('home:parent-single'), false);

  // 7. Specialized status entries (定时等待 / 残留任务阻断 / 异常中断 / 待确认):
  //    - status-chip MUST NEVER have is-toggleable or data-action="toggleCard"
  //    - Expanding via fixed top-right .card-expand-btn renders status diagnostic box + unified bottom bar (business ops right, needs_you deduped to left 去处理 ↗!)
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now + 9_000,
    entries: baseEntries,
  });
  await h.clickEl(h.elements.get('tabScopeSub')!);
  const subCollapsedHtml = h.elements.get('treeContent')!.innerHTML;
  assert.doesNotMatch(subCollapsedHtml, /status-chip[^"]*is-toggleable|status-chip[^>]*data-action=|status-chip[^>]*role="button"/, 'ALL status chips MUST be 100% pure read-only badges');

  assert.equal(h.api.hasStatusInlineDetail(multiParent), false);
  for (const special of [waitEntry, staleEntry, interruptedEntry, needsEntry]) {
    assert.equal(h.api.hasStatusInlineDetail(special), true);
    const topExpandBtn = new MockElement('', 'BUTTON', 'card-expand-btn', {
      'data-action': 'toggleCard',
      'data-key': special.key,
    });
    h.rpcCalls.length = 0;
    await h.clickEl(topExpandBtn);
    assert.equal(h.rpcCalls.length, 0, `expanding ${special.key} via top-right chevron MUST NOT trigger focus`);
    assert.equal(h.api.getState().expandedCardKeys.has(special.key), true);
  }
  const subTreeExpandedHtml = h.elements.get('treeContent')!.innerHTML;
  assert.doesNotMatch(subTreeExpandedHtml, /status-chip[^"]*is-toggleable|status-chip[^>]*data-action=/);
  assert.match(subTreeExpandedHtml, /class="detail-wait-box"[\s\S]*等待发版完成后回归/);
  assert.match(subTreeExpandedHtml, /class="detail-stale-box"[\s\S]*存在 1 条已停 Worker 残留任务阻断关闭[\s\S]*class="card-expanded-bar"[\s\S]*打开对话 ↗[\s\S]*class="mini-btn danger"[^>]*data-action="removeStale"[^>]*>删除<\/button>[\s\S]*收起/);
  assert.doesNotMatch(subTreeExpandedHtml, /copyRecoveryCmd|复制恢复命令|orca orchestration run-use/);
  assert.match(subTreeExpandedHtml, /class="detail-status-box interrupted"[\s\S]*上游模型连接超时[\s\S]*class="card-expanded-bar"[\s\S]*打开对话 ↗[\s\S]*重试[\s\S]*忽略[\s\S]*关闭[\s\S]*收起/);
  // needs_you expanded bar upgrades left button to 去处理 ↗ and MUST NOT render a duplicate 去处理 → or 打开对话 ↗ button!
  const needsStart = subTreeExpandedHtml.indexOf('data-hover-entry="sub:needs-1"');
  const needsSlice = subTreeExpandedHtml.slice(needsStart, subTreeExpandedHtml.indexOf('<div class="work-item-wrap', needsStart) === -1 ? subTreeExpandedHtml.length : subTreeExpandedHtml.indexOf('<div class="work-item-wrap', needsStart));
  assert.match(needsSlice, /class="detail-status-box needs_you"[\s\S]*请确认是否推送生产标签 v2\.17\.0/);
  assert.match(needsSlice, /<button type="button" class="expanded-open-btn warn" data-action="focus" data-key="sub:needs-1"[^>]*>去处理 ↗<\/button>/);
  assert.doesNotMatch(needsSlice, /打开对话 ↗|去处理 →|card-expanded-ops/, 'needs_you expanded bottom bar MUST deduplicate jump actions into single 去处理 ↗');
  assert.doesNotMatch(subTreeExpandedHtml, /\btitle=/, 'ALL sub-session cards & specialized drawers MUST have zero native title attributes');
});

test('Outer card eyebrow architecture: Bot identity + static Context (when present) + read-only status-chip + fixed top-right chevron; compacted & critical tiers preserved; inline detail retains all metrics', () => {
  assert.match(PANEL_HTML, /\.eyebrow-ctx\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/s);
  assert.doesNotMatch(PANEL_HTML, /\.card-metrics-group|\.metric-slot|\.item-meta-row\b|\.detail-toggle-btn\b|@media\s*\(max-width:\s*304px\)/);

  const now = Date.now();
  const h = createPanelHarness();
  const lowHitCritical = {
    key: 'sub:low-hit',
    workspaceId: 'folder:bot4',
    sessionId: '33333333-3333-4333-8333-333333333333',
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: '极简外层卡片与原地详情完整指标回归测试',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastMessage: '处理中',
    updatedAt: now - 5_000,
    lastTurnDurationMs: 42_000,
    turnCount: 6,
    contextTokens: 262_000,
    contextWindow: 1_048_576,
    contextPercent: 25,
    contextLevel: 'critical',
    turnInputTokens: 120_000,
    turnCacheReadTokens: 45_000,
    turnOutputTokens: 6_000,
    turnTotalTokens: 171_000,
    turnCacheHitRate: 27,
    turnTokenScope: 'turn',
    sessionTotalTokens: 8_700_000,
    sessionCacheHitRate: 28,
  };
  const compactNoTok = {
    ...lowHitCritical,
    key: 'sub:compact-notok',
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    justCompacted: true,
    contextTokens: 12_000,
    sessionTotalTokens: undefined,
    sessionCacheHitRate: undefined,
  };
  const noCtxZero = {
    ...lowHitCritical,
    key: 'home:no-ctx-zero',
    isHome: true,
    hasHomeContext: false,
    bucket: 'home_idle',
    rawState: 'idle',
    lastMessage: '',
    justCompacted: false,
    contextTokens: 0,
  };
  const noCtxNaN = {
    ...noCtxZero,
    key: 'sub:no-ctx-nan',
    isHome: false,
    bucket: 'closable',
    rawState: 'done',
    contextTokens: Number.NaN,
  };
  const noCtxNull = {
    ...noCtxZero,
    key: 'sub:no-ctx-null',
    isHome: false,
    bucket: 'closable',
    rawState: 'done',
    contextTokens: null,
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [lowHitCritical, compactNoTok, noCtxZero, noCtxNaN, noCtxNull],
  });

  // Outer card eyebrow shows Bot name + · + static Context (critical tier preserved) + read-only status chip + fixed top-right expand toggle; total token & hit rate stay hidden when collapsed
  const lowHitHtml: string = h.api.renderChatItem(lowHitCritical, false, null, []);
  assert.match(lowHitHtml, /<div class="item-eyebrow-left">\s*<span class="meta-seg actor">04-功能开发⚙️<\/span><span class="eyebrow-sep" aria-hidden="true">·<\/span><span class="eyebrow-ctx ctx-num critical">262k<\/span>\s*<\/div>/);
  assert.match(lowHitHtml, /<div class="item-eyebrow-right">\s*<span class="status-chip working active-working"><span class="dot live"><\/span>工作中<\/span>\s*<button type="button" class="card-expand-btn" data-action="toggleCard" data-key="sub:low-hit" aria-expanded="false" aria-label="展开卡片详情">/);
  assert.doesNotMatch(lowHitHtml, /8\.7M|28%|27%|>总<|>命中<|card-metrics-group|metric-slot|metric-ctx-btn|item-meta-row|detail-toggle-btn|\btitle=/);

  // Inline detail drawer retains ALL detailed metrics (total token / cache hit rate / turn cost / duration / turns)
  const detailHtml: string = h.api.buildInlineDetailHtml(lowHitCritical);
  assert.match(detailHtml, />本次耗时<\/span>/);
  assert.match(detailHtml, />上下文<em class="detail-stat-flag">超红线<\/em><\/span>/);
  assert.match(detailHtml, />262k<\/span>/);
  assert.match(detailHtml, />6 轮<\/span>/);
  assert.match(detailHtml, />本轮消耗<\/span>/);
  assert.match(detailHtml, />171k<\/span>/);
  assert.match(detailHtml, />缓存命中<\/span>/);
  assert.match(detailHtml, /class="detail-stat-val hit-low">27%<\/span>/);
  assert.match(detailHtml, />会话累计<\/span>/);
  assert.match(detailHtml, />8\.7M<\/span>/);
  assert.match(detailHtml, /总命中 28%/);
  assert.doesNotMatch(detailHtml, /\btitle=/);

  // Compacted card renders eyebrow · 已压缩 + top-right chevron
  const compactHtml: string = h.api.renderChatItem(compactNoTok, false, null, []);
  assert.match(compactHtml, /<span class="meta-seg actor">01-招财💰<\/span><span class="eyebrow-sep" aria-hidden="true">·<\/span><span class="eyebrow-ctx ctx-num compact">已压缩<\/span>/);
  assert.match(compactHtml, /<button type="button" class="card-expand-btn" data-action="toggleCard" data-key="sub:compact-notok" aria-expanded="false"/);

  // Missing / 0 / NaN / null context omits · and ctx completely in eyebrow and keeps top-right chevron (NEVER renders 0 / 0k / NaN)
  for (const emptyCtxEntry of [noCtxZero, noCtxNaN, noCtxNull]) {
    const emptyCtxHtml: string = h.api.renderChatItem(emptyCtxEntry, false, null, []);
    const eyebrowMatch = emptyCtxHtml.match(/<div class="item-eyebrow-left">([\s\S]*?)<\/div>/);
    assert.ok(eyebrowMatch, `Expected .item-eyebrow-left for ${emptyCtxEntry.key}`);
    assert.match(eyebrowMatch[1], /class="meta-seg actor"/);
    assert.doesNotMatch(eyebrowMatch[1], /eyebrow-sep|eyebrow-ctx|ctx-num|0k|NaN|undefined|\btitle=/);
    assert.match(emptyCtxHtml, /<button type="button" class="card-expand-btn" data-action="toggleCard"/);
  }
});

test('v2.17.1 Inline detail deduplication: single in-place expanded .item-msg, selection-safe focus guard, and zero duplicate % or clock in footer', async () => {
  // 1. CSS contract: .item-msg.is-expanded cancels truncation with user-select: text; .inline-detail-summary is fully gone
  assert.match(
    PANEL_HTML,
    /\.item-msg\.is-expanded\s*\{[^}]*height:\s*auto;[^}]*white-space:\s*pre-wrap;[^}]*overflow:\s*visible;[^}]*user-select:\s*text;/s
  );
  assert.doesNotMatch(PANEL_HTML, /\.inline-detail-summary\b/);

  // Use deterministic same-day timestamps (e.g. 11:20:00 and 11:05:00 local time)
  const baseDate = new Date();
  baseDate.setHours(11, 20, 0, 0);
  const t1120 = baseDate.getTime();
  const t1105 = t1120 - 15 * 60_000;
  const t1125 = t1120 + 5 * 60_000;
  const longSummary = '这是唯一一份需要展示的完整长摘要文本，展开详情时只应由卡片原有 .item-msg 原地取消截断，绝不在抽屉内重复渲染第二遍。';

  const singleTurnWorking = {
    key: 'sub:dedup-single-turn',
    workspaceId: 'ws-bot-01',
    sessionId: '44444444-4444-4444-8444-444444444401',
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: '单轮工作中去重验证',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastMessage: longSummary,
    lastHumanPrompt: '验证去重',
    lastHumanPromptAt: t1120,
    firstTurnStartedAt: t1120,
    sessionCreatedAt: t1120,
    stateStartedAt: t1120,
    updatedAt: t1120 + 10_000,
    turnCount: 1,
    contextTokens: 28_000,
    contextWindow: 512_000,
    contextPercent: 5,
    contextLevel: 'ok',
    agentType: 'antigravity',
  };

  const multiTurnWithTool = {
    ...singleTurnWorking,
    key: 'sub:dedup-multi-tool',
    sessionId: '44444444-4444-4444-8444-444444444402',
    title: '多轮带工具增量信息验证',
    firstTurnStartedAt: t1105,
    sessionCreatedAt: t1105,
    turnCount: 4,
    toolName: 'run_command',
  };

  const completedSameMin = {
    ...singleTurnWorking,
    key: 'sub:dedup-done-same-min',
    sessionId: '44444444-4444-4444-8444-444444444403',
    title: '同分秒完成去重验证',
    bucket: 'closable',
    rawState: 'done',
    lastTurnCompletedAt: t1120 + 25_000,
    updatedAt: t1120 + 25_000,
    lastTurnDurationMs: 25_000,
  };

  const completedDiffMin = {
    ...completedSameMin,
    key: 'sub:dedup-done-diff-min',
    sessionId: '44444444-4444-4444-8444-444444444404',
    title: '跨分钟完成保留发起时间验证',
    lastTurnCompletedAt: t1125,
    updatedAt: t1125,
    lastTurnDurationMs: 300_000,
  };

  const emptyPlaceholder = {
    ...singleTurnWorking,
    key: 'sub:dedup-empty-msg',
    sessionId: '44444444-4444-4444-8444-444444444405',
    title: '空摘要占位验证',
    bucket: 'closable',
    rawState: 'done',
    lastMessage: '',
    lastHumanPrompt: '',
    lastHumanPromptAt: null,
    lastTurnCompletedAt: t1120,
    updatedAt: t1120,
  };

  const h = createPanelHarness();
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: t1120 + 30_000,
    entries: [singleTurnWorking, multiTurnWithTool, completedSameMin, completedDiffMin, emptyPlaceholder],
  });

  // 2. Collapsed state: .item-msg stays single-line (no is-expanded), summary appears exactly once
  const collapsedCardHtml: string = h.api.renderChatItem(singleTurnWorking, false, null, []);
  assert.match(collapsedCardHtml, new RegExp(`<div class="item-msg">${longSummary}</div>`));
  assert.doesNotMatch(collapsedCardHtml, /item-msg is-expanded/);
  assert.equal(collapsedCardHtml.split(longSummary).length - 1, 1);

  // 3. Expanded state on single-turn working card:
  //    - summary rendered EXACTLY ONCE via in-place .item-msg.is-expanded (ZERO duplicate in drawer)
  //    - 6-grid has 占窗口 5% and 11:20 发起
  //    - footer has ONLY incremental info (窗口 512k · antigravity), ZERO duplicate 5% or 11:20 / 指令 / 始于
  h.api.getState().expandedCardKeys.add(singleTurnWorking.key);
  const expandedCardHtml: string = h.api.renderChatItem(singleTurnWorking, false, null, []);
  assert.match(expandedCardHtml, new RegExp(`<div class="item-msg is-expanded">${longSummary}</div>`));
  assert.equal(expandedCardHtml.split(longSummary).length - 1, 1, 'expanded card MUST render summary text exactly once');

  const drawerHtmlMatch = expandedCardHtml.match(/<div class="card-inline-drawer card-inline-detail"[\s\S]*$/);
  assert.ok(drawerHtmlMatch, 'expanded card must contain inline detail drawer');
  assert.ok(!drawerHtmlMatch[0].includes(longSummary), 'inline detail drawer MUST NOT repeat summary text');
  assert.match(drawerHtmlMatch[0], /占窗口 5%/);
  assert.match(drawerHtmlMatch[0], /11:20 发起/);

  const footMatch = drawerHtmlMatch[0].match(/<div class="detail-foot inline-detail-foot">([\s\S]*?)<\/div>/);
  assert.ok(footMatch, 'inline detail drawer must render footer metadata');
  assert.match(footMatch[1], /窗口 512k/);
  assert.match(footMatch[1], /antigravity/);
  assert.doesNotMatch(footMatch[1], /5%|11:20|指令|始于/, 'footer MUST NOT duplicate 6-grid percentage or identical 11:20 timestamp');

  // Collapsing restores single-line .item-msg
  h.api.getState().expandedCardKeys.delete(singleTurnWorking.key);
  const recollapsedHtml: string = h.api.renderChatItem(singleTurnWorking, false, null, []);
  assert.match(recollapsedHtml, new RegExp(`<div class="item-msg">${longSummary}</div>`));
  assert.doesNotMatch(recollapsedHtml, /item-msg is-expanded/);

  // 4. Empty placeholder card stays concise .item-msg.placeholder even when card is expanded
  h.api.getState().expandedCardKeys.add(emptyPlaceholder.key);
  const emptyExpandedHtml: string = h.api.renderChatItem(emptyPlaceholder, false, null, []);
  assert.match(emptyExpandedHtml, /<div class="item-msg placeholder">暂无回复摘要<\/div>/);
  assert.doesNotMatch(emptyExpandedHtml, /item-msg is-expanded/);
  assert.equal(emptyExpandedHtml.split('暂无回复摘要').length - 1, 1);

  // 5. Incremental metadata preserved ONLY when distinct:
  //    - multi-turn with earlier firstStart (11:05 != 11:20) + active toolName -> shows 始于 11:05 & 工具 run_command, never 指令 11:20 or 5%
  const multiToolDetailHtml: string = h.api.buildInlineDetailHtml(multiTurnWithTool);
  const multiFoot = multiToolDetailHtml.match(/<div class="detail-foot inline-detail-foot">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(multiFoot, /始于 11:05/);
  assert.match(multiFoot, /工具 run_command/);
  assert.match(multiFoot, /窗口 512k/);
  assert.match(multiFoot, /antigravity/);
  assert.doesNotMatch(multiFoot, /指令 11:20|5%/);

  //    - completed in same minute (11:20 -> 11:20): 6-grid shows 11:20 完成, footer omits duplicate 11:20
  const doneSameDetailHtml: string = h.api.buildInlineDetailHtml(completedSameMin);
  assert.match(doneSameDetailHtml, /11:20 完成/);
  const doneSameFoot = doneSameDetailHtml.match(/<div class="detail-foot inline-detail-foot">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(doneSameFoot, /窗口 512k/);
  assert.doesNotMatch(doneSameFoot, /11:20|指令|完成|5%/);

  //    - completed in different minute (11:20 -> 11:25): 6-grid shows 11:25 完成, footer keeps incremental 指令 11:20 without repeating 11:25 完成 or 5%
  const doneDiffDetailHtml: string = h.api.buildInlineDetailHtml(completedDiffMin);
  assert.match(doneDiffDetailHtml, /11:25 完成/);
  const doneDiffFoot = doneDiffDetailHtml.match(/<div class="detail-foot inline-detail-foot">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(doneDiffFoot, /指令 11:20/);
  assert.doesNotMatch(doneDiffFoot, /11:25|完成|5%/);

  // 6. Drag-selecting text inside expanded .item-msg MUST NOT trigger accidental card focus jump
  const cardEl = new MockElement('', 'DIV', 'tree-item has-inline-open', {
    'data-action': 'focus',
    'data-key': singleTurnWorking.key,
    'data-ws': singleTurnWorking.workspaceId,
    'data-sid': singleTurnWorking.sessionId,
    'data-bot': singleTurnWorking.botName,
  });
  const expandedMsgEl = new MockElement('', 'DIV', 'item-msg is-expanded');
  expandedMsgEl.parent = cardEl;

  h.rpcCalls.length = 0;
  h.setSelection('需要复制的摘要片段');
  await h.clickEl(expandedMsgEl);
  assert.equal(h.rpcCalls.length, 0, 'non-empty window.getSelection() MUST suppress card focus jump');

  // Explicit navigation button still jumps even if stale selection exists
  const explicitJumpBtn = new MockElement('', 'BUTTON', 'mini-btn warn', {
    'data-action': 'focus',
    'data-key': singleTurnWorking.key,
    'data-ws': singleTurnWorking.workspaceId,
    'data-sid': singleTurnWorking.sessionId,
    'data-bot': singleTurnWorking.botName,
  });
  await h.clickEl(explicitJumpBtn);
  assert.equal(h.rpcCalls.length, 1, 'explicit button focus MUST still work');

  // Empty selection allows normal click-to-jump on card
  h.rpcCalls.length = 0;
  h.setSelection('');
  await h.clickEl(expandedMsgEl);
  assert.equal(h.rpcCalls.length, 1, 'empty selection MUST allow normal click-to-jump');
  assert.equal(h.rpcCalls[0].method, 'focus');
});

test('v2.17.3 Zero-gutter hidden scrollbars & non-clipped inline subtask expansion: zero scrollbar width squeeze and no nested subtask scrollbar', () => {
  // Global and container scrollbars MUST never reserve layout width (zero scrollbar-width: thin / 4px webkit-scrollbar)
  assert.doesNotMatch(PANEL_HTML, /scrollbar-width:\s*thin\b/);
  assert.doesNotMatch(PANEL_HTML, /::-webkit-scrollbar\s*\{[^}]*width:\s*[1-9]/s);
  assert.match(PANEL_HTML, /\*\s*\{[^}]*scrollbar-width:\s*none;[^}]*-ms-overflow-style:\s*none;/s);
  assert.match(PANEL_HTML, /\*::-webkit-scrollbar\s*\{[^}]*display:\s*none;[^}]*width:\s*0;[^}]*height:\s*0;/s);
  assert.match(PANEL_HTML, /\.list-shell\s*\{[^}]*overflow-y:\s*auto;[^}]*scrollbar-width:\s*none;[^}]*-ms-overflow-style:\s*none;/s);
  assert.match(PANEL_HTML, /\.side-inspector\s*\{[^}]*overflow-y:\s*auto;[^}]*scrollbar-width:\s*none;[^}]*-ms-overflow-style:\s*none;/s);
  assert.match(PANEL_HTML, /\.settings-shell\s*\{[^}]*overflow-y:\s*auto;[^}]*scrollbar-width:\s*none;[^}]*-ms-overflow-style:\s*none;/s);
  assert.match(PANEL_HTML, /\.hover-tree-list\s*\{[^}]*overflow-y:\s*auto;[^}]*scrollbar-width:\s*none;[^}]*-ms-overflow-style:\s*none;/s);
  assert.match(PANEL_HTML, /\.list-shell::-webkit-scrollbar,\s*\.side-inspector::-webkit-scrollbar,\s*\.settings-shell::-webkit-scrollbar,\s*\.hover-tree-list::-webkit-scrollbar\s*\{[^}]*display:\s*none;[^}]*width:\s*0;[^}]*height:\s*0;/s);

  // In-card inline subtask tree MUST expand naturally without local max-height scrolling or nested scrollbar clipping
  assert.match(PANEL_HTML, /\.card-inline-subtasks\s+\.hover-tree-list\s*\{[^}]*max-height:\s*none;[^}]*overflow-y:\s*visible;/s);
});

test('v2.17.7 Focus hardening, silent workspace_only & floating bottom toast: pickMostRecent prefers active working child, data-dispatched fallback works on stale entry, workspace_only stays silent while failures still toast without layout push', async () => {
  assert.match(
    PANEL_HTML,
    /\.toast\s*\{[^}]*position:\s*fixed;[^}]*left:\s*11px;[^}]*right:\s*11px;[^}]*bottom:\s*12px;[^}]*z-index:\s*90;[^}]*pointer-events:\s*none;/s
  );
  assert.doesNotMatch(PANEL_HTML, /受 Orca 接口限制请点选顶栏/);

  const now = Date.now();
  const h = createPanelHarness({
    rpcHandler: (method, data) => {
      if (method === 'focus') {
        const d = data as { key?: string };
        if (d.key === 'wt:multi-tab-worker') {
          return {
            ok: true,
            focusMode: 'workspace_only',
            workspaceLabel: 'ca-workspace · develop_V2.2.0',
            targetTitle: '只读核查：A-0187 及 Item538',
          };
        }
        if (d.key === 'wt:broken-worker') {
          return {
            ok: false,
            error: '目标工作区已关闭',
          };
        }
        return { ok: true, focusMode: 'exact' };
      }
      return { ok: true };
    },
  });

  const parent = {
    key: 'home:p-recent',
    workspaceId: 'folder:bot-1',
    sessionId: 'aaaaaaaa-1111-4111-8111-111111111111',
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '主任务',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    lastMessage: '等待子任务',
    updatedAt: now,
    stateStartedAt: now,
  };
  const olderWorkingChild = {
    key: 'sub:work-older',
    workspaceId: 'repo::/tmp/wt-older',
    sessionId: 'bbbbbbbb-1111-4111-8111-111111111111',
    name: 'older-branch',
    botName: null,
    project: 'ca-workspace',
    isBot: false,
    isDispatchedWorker: true,
    isHome: false,
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    title: '较早启动的工作中子任务',
    updatedAt: now - 120_000,
    stateStartedAt: now - 120_000,
    lastTurnStartedAt: now - 120_000,
  };
  const newerWorkingChild = {
    key: 'wt:multi-tab-worker',
    workspaceId: 'repo::/tmp/ca-workspace',
    sessionId: 'cccccccc-1111-4111-8111-111111111111',
    name: 'develop_V2.2.0',
    botName: null,
    project: 'ca-workspace',
    isBot: false,
    isDispatchedWorker: true,
    isHome: false,
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    title: '只读核查：A-0187 及 Item538',
    updatedAt: now - 5_000,
    stateStartedAt: now - 5_000,
    lastTurnStartedAt: now - 5_000,
  };
  const interruptedChild = {
    key: 'sub:interrupted-older',
    workspaceId: 'folder:bot-3',
    sessionId: 'dddddddd-1111-4111-8111-111111111111',
    name: 'MacMini-03-UI美化🎨',
    botName: 'MacMini-03-UI美化🎨',
    project: 'Bots',
    isBot: true,
    isDispatchedWorker: false,
    isHome: false,
    bucket: 'interrupted',
    rawState: 'done',
    title: '历史异常子任务',
    updatedAt: now - 1_000,
    stateStartedAt: now - 1_000,
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    entries: [parent, olderWorkingChild, newerWorkingChild, interruptedChild],
  });

  // 1. Subbar picks active working child FIRST over interrupted, and picks the MOST RECENT active working child (`newerWorkingChild`)
  const subbarCardHtml: string = h.api.renderChatItem(parent, false, null, [
    interruptedChild,
    olderWorkingChild,
    newerWorkingChild,
  ]);
  assert.match(
    subbarCardHtml,
    /<button type="button" class="card-subbar live" data-subbar-mode="multi" data-action="focus" data-key="wt:multi-tab-worker"[^>]*data-dispatched="1"[^>]*>[\s\S]*ca-workspace · develop_V2\.2\.0 · 工作中[\s\S]*<span class="card-subbar-count is-live">2\/3 进行中 →<\/span><\/span><\/button>/
  );
  assert.doesNotMatch(subbarCardHtml, /class="card-subbar[^"]*"[^>]*data-action="toggleCard"/);

  // 2. When NO child is working, subbar picks the most recent interrupted child
  const newerInterrupted = { ...interruptedChild, key: 'sub:int-newer', name: 'MacMini-04-功能开发⚙️', updatedAt: now + 5_000 };
  const olderInterrupted = { ...interruptedChild, key: 'sub:int-older', name: 'MacMini-02-调研分析🔎', updatedAt: now - 50_000 };
  const intSubbarHtml: string = h.api.renderChatItem(parent, false, null, [olderInterrupted, newerInterrupted]);
  assert.match(
    intSubbarHtml,
    /class="card-subbar interrupted" data-subbar-mode="multi" data-action="focus" data-key="sub:int-newer"[^>]*>[\s\S]*04-功能开发⚙️ · 异常中断[\s\S]*<span class="card-subbar-count is-danger">2\/2 异常 →<\/span>/
  );

  // 3. Clicking a card whose liveEntry is temporarily missing falls back to `data-dispatched="1"` attribute
  const staleWorkerBtn = new MockElement('', 'BUTTON', 'card-subbar live', {
    'data-action': 'focus',
    'data-key': 'wt:stale-missing-from-snapshot',
    'data-ws': 'repo::/tmp/ca-workspace',
    'data-term': 'structworker_1234',
    'data-sid': 'cccccccc-1111-4111-8111-111111111111',
    'data-bot': '',
    'data-dispatched': '1',
  });
  h.rpcCalls.length = 0;
  h.elements.get('toast')!.textContent = '';
  h.elements.get('toast')!.classList.remove('show');
  await h.clickEl(staleWorkerBtn);
  assert.equal(h.rpcCalls.length, 1);
  assert.equal(h.rpcCalls[0].method, 'focus');
  assert.equal((h.rpcCalls[0].data as { isDispatchedWorker?: boolean }).isDispatchedWorker, true);
  // exact focus stays silent (zero toast)
  assert.equal(h.elements.get('toast')!.classList.contains('show'), false);

  // 4. Clicking a multi-tab Git worktree worker returning `workspace_only` stays 100% silent (ZERO toast!)
  const multiTabBtn = new MockElement('', 'BUTTON', 'card-subbar live', {
    'data-action': 'focus',
    'data-key': 'wt:multi-tab-worker',
    'data-ws': 'repo::/tmp/ca-workspace',
    'data-sid': 'cccccccc-1111-4111-8111-111111111111',
    'data-dispatched': '1',
  });
  h.rpcCalls.length = 0;
  h.elements.get('toast')!.textContent = '';
  h.elements.get('toast')!.classList.remove('show');
  await h.clickEl(multiTabBtn);
  assert.equal(h.rpcCalls.length, 1);
  assert.equal(h.elements.get('toast')!.classList.contains('show'), false);
  assert.equal(h.elements.get('toast')!.textContent, '');

  // 5. Real focus failure (`ok: false`) still displays error in floating bottom toast
  const brokenBtn = new MockElement('', 'BUTTON', 'card-subbar live', {
    'data-action': 'focus',
    'data-key': 'wt:broken-worker',
    'data-ws': 'repo::/tmp/missing',
    'data-dispatched': '1',
  });
  h.rpcCalls.length = 0;
  await h.clickEl(brokenBtn);
  assert.equal(h.rpcCalls.length, 1);
  assert.equal(h.elements.get('toast')!.classList.contains('show'), true);
  assert.equal(h.elements.get('toast')!.textContent, '目标工作区已关闭');
});

function countRenderedRootCards(html: string): number {
  const matches = html.match(/class="work-item-wrap\b/g);
  return matches ? matches.length : 0;
}

test('v2.17.8 KPI root-card counting parity: 1 big session with 3 active working children counts as working=1 (not 4), scope tab counts root=1, subbar shows child count', async () => {
  const now = Date.now();
  const h = createPanelHarness();

  const homeBot1 = {
    key: 'home:01',
    workspaceId: 'ws-bot-01',
    sessionId: '10000000-0000-4000-8000-000000000001',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '主对话',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastMessage: '主会话运行中',
    updatedAt: now - 10_000,
    stateStartedAt: now - 30_000,
  };

  // 1 big sub-session root (active or waiting parent) with 3 actively working child workers
  const bigRoot = {
    key: 'sub:big-root',
    workspaceId: 'ws-bot-04',
    sessionId: '20000000-0000-4000-8000-000000000001',
    name: 'MacMini-04-功能开发',
    botName: 'MacMini-04-功能开发',
    project: 'orca-bot-radar',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '大会话协调任务',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    delegatedFrom: 'MacMini-01-招财',
    delegatedFromSessionId: homeBot1.sessionId,
    lastMessage: '正在协调 3 个子任务',
    updatedAt: now - 5_000,
    stateStartedAt: now - 60_000,
  };

  const makeChildWorker = (idx: number) => ({
    key: `sub:big-child-${idx}`,
    workspaceId: `repo::/tmp/wt-${idx}`,
    sessionId: `20000000-0000-4000-8000-00000000010${idx}`,
    name: `worker-${idx}`,
    botName: null,
    project: 'ca-workspace',
    isBot: false,
    isHome: false,
    isDispatchedWorker: true,
    canDirectClose: true,
    title: `并行子任务 ${idx}`,
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    delegatedFromSessionId: bigRoot.sessionId,
    lastMessage: `执行子任务 ${idx}`,
    updatedAt: now - idx * 1_000,
    stateStartedAt: now - 30_000,
  });

  const makeClosableSub = (idx: number) => ({
    key: `sub:closable-${idx}`,
    workspaceId: 'ws-bot-02',
    sessionId: `20000000-0000-4000-8000-00000000020${idx}`,
    name: 'MacMini-02-调研分析',
    botName: 'MacMini-02-调研分析',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: `已完成子任务 ${idx}`,
    bucket: 'closable',
    rawState: 'done',
    waitingOnChildren: false,
    delegatedFrom: 'MacMini-01-招财',
    delegatedFromSessionId: homeBot1.sessionId,
    lastMessage: '已完成',
    updatedAt: now - (100 + idx) * 1_000,
  });

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [
      homeBot1,
      bigRoot,
      makeChildWorker(1),
      makeChildWorker(2),
      makeChildWorker(3),
      makeClosableSub(1),
      makeClosableSub(2),
      makeClosableSub(3),
      makeClosableSub(4),
      makeClosableSub(5),
      makeClosableSub(6),
    ],
  });

  // Top scope & KPI pills: 7 root sub-sessions = 1 working + 6 closable (NEVER 4 working!)
  assert.equal(h.elements.get('scopeSubCount')!.textContent, '7');
  assert.equal(h.elements.get('kpiAll')!.textContent, '7');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '1');
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '进行中');
  assert.equal(h.elements.get('kpiJustDone')!.textContent, '0');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '6');

  // Scope tab tooltip uses root count (1), NOT descendant sum (4)
  assert.match(h.elements.get('tabScopeSub')!.title, /（1 个进行中）/);
  assert.match(h.elements.get('tabScopeHome')!.title, /（1 个进行中）/);

  // Click working pill -> renders EXACTLY 1 root card with collapsed subbar displaying child counts
  const workingBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'working')!;
  await h.clickEl(workingBtn);
  const workingHtml = h.elements.get('treeContent')!.innerHTML;
  assert.equal(countRenderedRootCards(workingHtml), 1);
  assert.match(workingHtml, /data-key="sub:big-root"/);
  assert.doesNotMatch(workingHtml, /等 3 个工作中|共 3 项/);
  assert.match(workingHtml, /<span class="card-subbar-count is-live">3\/3 进行中 →<\/span>/);

  // Expanding bigRoot shows 子任务链路 (3/3 进行中)
  h.api.getState().expandedCardKeys.add('sub:big-root');
  h.api.render();
  assert.match(h.elements.get('treeContent')!.innerHTML, /子任务链路 \(3\/3 进行中\)/);
  h.api.getState().expandedCardKeys.delete('sub:big-root');

  // Click closable pill -> renders EXACTLY 6 root cards
  const closableBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'closable')!;
  await h.clickEl(closableBtn);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 6);

  // Click all pill -> renders EXACTLY 7 root cards (1 active + 6 closable)
  const allBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'all')!;
  await h.clickEl(allBtn);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 7);
});

test('v2.17.9 Mutually exclusive primaryBucket for mixed hasScheduledWait + hasInterrupted: higher-priority interrupted owns the card exclusively (zero double counting)', async () => {
  const now = Date.now();
  const h = createPanelHarness();

  // Pure unit verification of matchesBucketFor based on primaryBucket
  assert.equal(h.api.matchesBucketFor('all', { bucket: 'scheduled_wait' }, { primaryBucket: 'interrupted' }), true);
  assert.equal(h.api.matchesBucketFor('interrupted', { bucket: 'scheduled_wait' }, { primaryBucket: 'interrupted' }), true);
  assert.equal(h.api.matchesBucketFor('working', { bucket: 'scheduled_wait' }, { primaryBucket: 'interrupted' }), false);

  const mixedRoot = {
    key: 'sub:mixed-sched-int',
    workspaceId: 'ws-bot-01',
    sessionId: '30000000-0000-4000-8000-000000000001',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    title: '定时等待且有中断子任务的大会话',
    bucket: 'scheduled_wait',
    rawState: 'done',
    waitingOnChildren: false,
    hasActiveWait: true,
    waitName: '等待打包完成',
    waitUntilAt: now + 180_000,
    updatedAt: now - 10_000,
  };
  const interruptedChild = {
    key: 'sub:mixed-int-child',
    workspaceId: 'ws-bot-04',
    sessionId: '30000000-0000-4000-8000-000000000002',
    name: 'MacMini-04-功能开发',
    botName: 'MacMini-04-功能开发',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '异常中断的子任务',
    bucket: 'interrupted',
    rawState: 'done',
    interruptReason: '请求超时',
    delegatedFromSessionId: mixedRoot.sessionId,
    updatedAt: now - 20_000,
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [mixedRoot, interruptedChild],
  });

  // Strict mutually exclusive primaryBucket: interrupted wins over scheduled_wait (all=1 = interrupted 1 + working 0)
  assert.equal(h.elements.get('kpiAll')!.textContent, '1');
  assert.equal(h.elements.get('kpiInterrupted')!.textContent, '1');
  assert.equal(h.elements.get('kpiNeeds')!.textContent, '0');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '0');
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '进行中');
  assert.equal(h.elements.get('kpiJustDone')!.textContent, '0');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '0');

  const workingBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'working')!;
  assert.equal(workingBtn.classList.contains('sched-only'), false);
  assert.equal(workingBtn.classList.contains('waiting-only'), false);
  await h.clickEl(workingBtn);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 0);

  const interruptedBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'interrupted')!;
  await h.clickEl(interruptedBtn);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 1);
  assert.match(h.elements.get('treeContent')!.innerHTML, /data-key="sub:mixed-sched-int"/);

  // Switch to home scope: since higher-priority interrupted preempted working, countWorkingBreakdown stays 0 (dot hidden)
  await h.clickEl(h.elements.get('tabScopeHome')!);
  assert.equal(h.elements.get('scopeSubDot')!.className, 'scope-tab-dot hidden');
  assert.doesNotMatch(h.elements.get('tabScopeSub')!.title, /定时等待|进行中/);
});

test('v2.17.9 Strict exhaustive & mutually exclusive invariant across all 6 KPI buckets with nested descendants & mixed states, while batch action buttons keep exact underlying session counts', async () => {
  const now = Date.now();
  const h = createPanelHarness();

  // Root 1: active working root + 2 active working children (root counts as 1 working)
  const r1 = {
    key: 'sub:r1-working',
    workspaceId: 'ws-bot-04',
    sessionId: '40000000-0000-4000-8000-000000000001',
    name: 'MacMini-04-功能开发',
    botName: 'MacMini-04-功能开发',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '进行中大会话',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    updatedAt: now - 1_000,
  };
  const r1c1 = {
    ...r1,
    key: 'sub:r1-c1',
    sessionId: '40000000-0000-4000-8000-000000000101',
    title: '进行中子任务1',
    delegatedFromSessionId: r1.sessionId,
  };
  const r1c2 = {
    ...r1,
    key: 'sub:r1-c2',
    sessionId: '40000000-0000-4000-8000-000000000102',
    title: '进行中子任务2',
    delegatedFromSessionId: r1.sessionId,
  };

  // Root 2: waiting-only parent + closable child (root counts as 1 working)
  const r2 = {
    key: 'sub:r2-waiting',
    workspaceId: 'ws-bot-02',
    sessionId: '40000000-0000-4000-8000-000000000002',
    name: 'MacMini-02-调研分析',
    botName: 'MacMini-02-调研分析',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '等回流大会话',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    updatedAt: now - 2_000,
  };
  const r2c1 = {
    ...r2,
    key: 'sub:r2-c1',
    sessionId: '40000000-0000-4000-8000-000000000201',
    title: '已完子任务',
    bucket: 'closable',
    waitingOnChildren: false,
    delegatedFromSessionId: r2.sessionId,
  };

  // Root 3: scheduled_wait root + 2 interrupted children -> primaryBucket = 'interrupted' ONLY (batch retry = 2 underlying interrupted sessions)
  const r3 = {
    key: 'sub:r3-mixed',
    workspaceId: 'ws-bot-01',
    sessionId: '40000000-0000-4000-8000-000000000003',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    title: '混合态定时等待',
    bucket: 'scheduled_wait',
    rawState: 'done',
    hasActiveWait: true,
    waitName: '等待下游',
    updatedAt: now - 3_000,
  };
  const r3c1 = {
    ...r3,
    key: 'sub:r3-c1',
    sessionId: '40000000-0000-4000-8000-000000000301',
    title: '异常子任务1',
    bucket: 'interrupted',
    hasActiveWait: false,
    delegatedFromSessionId: r3.sessionId,
  };
  const r3c2 = {
    ...r3,
    key: 'sub:r3-c2',
    sessionId: '40000000-0000-4000-8000-000000000302',
    title: '异常子任务2',
    bucket: 'interrupted',
    hasActiveWait: false,
    delegatedFromSessionId: r3.sessionId,
  };

  // Root 4: needs_you root + needs_you child (root counts as 1 needs_you)
  const r4 = {
    key: 'sub:r4-needs',
    workspaceId: 'ws-bot-05',
    sessionId: '40000000-0000-4000-8000-000000000004',
    name: 'MacMini-05-测试',
    botName: 'MacMini-05-测试',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '待确认大会话',
    bucket: 'needs_you',
    rawState: 'needs_you',
    updatedAt: now - 4_000,
  };
  const r4c1 = {
    ...r4,
    key: 'sub:r4-c1',
    sessionId: '40000000-0000-4000-8000-000000000401',
    title: '待确认子任务',
    delegatedFromSessionId: r4.sessionId,
  };

  // Root 5: just_done root + just_done child (root counts as 1 just_done)
  const r5 = {
    key: 'sub:r5-done',
    workspaceId: 'ws-bot-03',
    sessionId: '40000000-0000-4000-8000-000000000005',
    name: 'MacMini-03-设计',
    botName: 'MacMini-03-设计',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '新完成大会话',
    bucket: 'just_done',
    rawState: 'done',
    justCompletedAt: now - 5_000,
    updatedAt: now - 5_000,
  };
  const r5c1 = {
    ...r5,
    key: 'sub:r5-c1',
    sessionId: '40000000-0000-4000-8000-000000000501',
    title: '新完成子任务',
    delegatedFromSessionId: r5.sessionId,
  };

  // Root 6: closable root + 2 closable children (root counts as 1 closable; batch close counts all 3 closable + r2c1 = 4 underlying sessions)
  const r6 = {
    key: 'sub:r6-closable',
    workspaceId: 'ws-bot-06',
    sessionId: '40000000-0000-4000-8000-000000000006',
    name: 'MacMini-06-文案策划',
    botName: 'MacMini-06-文案策划',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '可关闭整组大会话',
    bucket: 'closable',
    rawState: 'done',
    updatedAt: now - 6_000,
  };
  const r6c1 = {
    ...r6,
    key: 'sub:r6-c1',
    sessionId: '40000000-0000-4000-8000-000000000601',
    title: '可关闭子任务1',
    delegatedFromSessionId: r6.sessionId,
  };
  const r6c2 = {
    ...r6,
    key: 'sub:r6-c2',
    sessionId: '40000000-0000-4000-8000-000000000602',
    title: '可关闭子任务2',
    delegatedFromSessionId: r6.sessionId,
  };

  // Root 7: pure automation_bound root (counts as 1 working -> schedWait breakdown)
  const r7 = {
    key: 'sub:r7-auto',
    workspaceId: 'ws-bot-01',
    sessionId: '40000000-0000-4000-8000-000000000007',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'none',
    title: '定时巡检专窗',
    bucket: 'automation_bound',
    rawState: 'done',
    hasEnabledAutomation: true,
    updatedAt: now - 7_000,
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [r1, r1c1, r1c2, r2, r2c1, r3, r3c1, r3c2, r4, r4c1, r5, r5c1, r6, r6c1, r6c2, r7],
  });

  // Verify exact expected root KPI numbers AND exact partition sum: 7 === 1 + 1 + 3 + 1 + 1
  const expectedByBucket: Array<{ filter: string; kpiId: string; expected: number }> = [
    { filter: 'all', kpiId: 'kpiAll', expected: 7 },
    { filter: 'interrupted', kpiId: 'kpiInterrupted', expected: 1 }, // r3 ONLY
    { filter: 'needs_you', kpiId: 'kpiNeeds', expected: 1 }, // r4
    { filter: 'working', kpiId: 'kpiWorking', expected: 3 }, // r1 (active) + r2 (waiting-only) + r7 (automation_bound)
    { filter: 'just_done', kpiId: 'kpiJustDone', expected: 1 }, // r5
    { filter: 'closable', kpiId: 'kpiClosable', expected: 1 }, // r6
  ];
  const subSum =
    Number(h.elements.get('kpiInterrupted')!.textContent) +
    Number(h.elements.get('kpiNeeds')!.textContent) +
    Number(h.elements.get('kpiWorking')!.textContent) +
    Number(h.elements.get('kpiJustDone')!.textContent) +
    Number(h.elements.get('kpiClosable')!.textContent);
  assert.equal(subSum, Number(h.elements.get('kpiAll')!.textContent));

  // Mixed working state (1 active + 1 waiting + 1 automation_bound) -> label stays 进行中 with neither waiting-only nor sched-only
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '进行中');
  const workingPill = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'working')!;
  assert.equal(workingPill.classList.contains('waiting-only'), false);
  assert.equal(workingPill.classList.contains('sched-only'), false);
  assert.match(workingPill.title, /1 个正在干活，1 条等待回流，1 条定时等待/);

  // Hard invariant: for EVERY bucket, badge count === rendered top-level root card count
  for (const { filter, kpiId, expected } of expectedByBucket) {
    assert.equal(h.elements.get(kpiId)!.textContent, String(expected), `KPI ${kpiId} must equal ${expected}`);
    const btn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === filter)!;
    await h.clickEl(btn);
    const renderedCount = countRenderedRootCards(h.elements.get('treeContent')!.innerHTML);
    assert.equal(renderedCount, expected, `Bucket "${filter}" rendered cards (${renderedCount}) MUST strictly equal KPI count (${expected})`);
  }

  // Batch action buttons still operate on exact underlying actionable sessions (NOT root-collapsed counts)
  // On 'closable' (currently active): r2c1 + r6 + r6c1 + r6c2 = 4 underlying closable side sessions
  assert.equal(h.elements.get('btnBatchClose')!.textContent, '批量关闭 (4)');

  // On 'interrupted': r3c1 + r3c2 = 2 underlying interrupted sessions
  const intBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'interrupted')!;
  await h.clickEl(intBtn);
  assert.equal(h.elements.get('btnBatchRetry')!.textContent, '批量重试 (2)');
});

test('v2.17.9 Complete primaryBucket rules: stale_task_blocked->interrupted, automation_bound->working(定时等待), priority precedence, Home home_idle exclusion, and batch safety', async () => {
  const now = Date.now();
  const h = createPanelHarness();

  // Part A: Pure automation_bound only -> working=1, label=定时等待, sched-only=true, unselected scope dot=sched
  const autoOnly = {
    key: 'sub:auto-only',
    workspaceId: 'ws-bot-01',
    sessionId: '50000000-0000-4000-8000-000000000001',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'none',
    title: '每小时定时巡检',
    bucket: 'automation_bound',
    rawState: 'done',
    hasEnabledAutomation: true,
    updatedAt: now - 1_000,
  };
  h.setSnapshot({ ...makeSampleSnapshot(), updatedAt: now, entries: [autoOnly] });
  assert.equal(h.elements.get('kpiAll')!.textContent, '1');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '1');
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '定时等待');
  const workingBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'working')!;
  assert.equal(workingBtn.classList.contains('sched-only'), true);
  assert.equal(workingBtn.classList.contains('waiting-only'), false);
  await h.clickEl(workingBtn);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 1);
  assert.match(h.elements.get('treeContent')!.innerHTML, /data-key="sub:auto-only"/);
  await h.clickEl(h.elements.get('tabScopeHome')!);
  assert.equal(h.elements.get('scopeSubDot')!.className, 'scope-tab-dot sched');
  assert.match(h.elements.get('tabScopeSub')!.title, /（1 个定时等待）/);
  await h.clickEl(h.elements.get('tabScopeSub')!);

  // Part B: Pure stale_task_blocked in interrupted -> btnBatchRetry MUST remain hidden & disabled without error
  const staleOnly = {
    key: 'sub:stale-only',
    workspaceId: 'ws-bot-04',
    sessionId: '50000000-0000-4000-8000-000000000002',
    name: 'MacMini-04-功能开发',
    botName: 'MacMini-04-功能开发',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'stale_task_blocked',
    title: '残留任务阻断会话',
    bucket: 'stale_task_blocked',
    rawState: 'done',
    staleBlockedTasks: [{ taskId: 'task_abc', runId: 'run_xyz' }],
    staleTaskRecoveryCommand: 'orca orchestration run-use --id run_xyz',
    updatedAt: now - 2_000,
  };
  h.setSnapshot({ ...makeSampleSnapshot(), updatedAt: now, entries: [staleOnly] });
  assert.equal(h.elements.get('kpiAll')!.textContent, '1');
  assert.equal(h.elements.get('kpiInterrupted')!.textContent, '1');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '0');
  const intBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'interrupted')!;
  assert.equal(intBtn.classList.contains('zero-hide'), false);
  await h.clickEl(intBtn);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 1);
  assert.match(h.elements.get('treeContent')!.innerHTML, /data-key="sub:stale-only"/);
  assert.equal(h.elements.get('btnBatchRetry')!.classList.contains('show'), false);
  assert.equal(h.elements.get('btnBatchRetry')!.disabled, true);

  // Part C: Fallback non-closable sub-session lands in closable bucket (zero leak) WITHOUT being added to batch close targets
  const fallbackUnknown = {
    key: 'sub:fallback-nonclosable',
    workspaceId: 'ws-bot-02',
    sessionId: '50000000-0000-4000-8000-000000000003',
    name: 'MacMini-02-调研分析',
    botName: 'MacMini-02-调研分析',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'none',
    title: '未知兜底状态子会话',
    bucket: 'unknown_future_state',
    rawState: 'done',
    updatedAt: now - 3_000,
  };
  h.setSnapshot({ ...makeSampleSnapshot(), updatedAt: now, entries: [fallbackUnknown] });
  assert.equal(h.elements.get('kpiAll')!.textContent, '1');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '1');
  const closableBtn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'closable')!;
  await h.clickEl(closableBtn);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 1);
  assert.deepEqual(Array.from(h.api.getState().matchedClosableSideKeys), []);
  assert.equal(h.elements.get('btnBatchClose')!.classList.contains('show'), false);
  assert.equal(h.elements.get('btnBatchClose')!.disabled, true);

  // Part D: Mixed parent-child priority matrix on Sub Tab -> 100% exhaustive sum invariant
  const m1Parent = {
    key: 'sub:m1-int-work',
    workspaceId: 'ws-bot-01',
    sessionId: '50000000-0000-4000-8000-000000000101',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: 'interrupted + working 混合',
    bucket: 'working',
    rawState: 'working',
    updatedAt: now - 10_000,
  };
  const m1Child = {
    ...m1Parent,
    key: 'sub:m1-child-int',
    sessionId: '50000000-0000-4000-8000-000000000102',
    bucket: 'interrupted',
    rawState: 'done',
    delegatedFromSessionId: m1Parent.sessionId,
  };

  const m2Parent = {
    key: 'sub:m2-stale-close',
    workspaceId: 'ws-bot-02',
    sessionId: '50000000-0000-4000-8000-000000000201',
    name: 'MacMini-02-调研分析',
    botName: 'MacMini-02-调研分析',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: 'stale_task_blocked + closable 混合',
    bucket: 'closable',
    rawState: 'done',
    updatedAt: now - 11_000,
  };
  const m2Child = {
    ...m2Parent,
    key: 'sub:m2-child-stale',
    sessionId: '50000000-0000-4000-8000-000000000202',
    bucket: 'stale_task_blocked',
    closeStrategy: 'stale_task_blocked',
    delegatedFromSessionId: m2Parent.sessionId,
  };

  const m3Parent = {
    key: 'sub:m3-needs-sched',
    workspaceId: 'ws-bot-03',
    sessionId: '50000000-0000-4000-8000-000000000301',
    name: 'MacMini-03-设计',
    botName: 'MacMini-03-设计',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: 'needs_you + scheduled_wait 混合',
    bucket: 'scheduled_wait',
    rawState: 'done',
    hasActiveWait: true,
    updatedAt: now - 12_000,
  };
  const m3Child = {
    ...m3Parent,
    key: 'sub:m3-child-needs',
    sessionId: '50000000-0000-4000-8000-000000000302',
    bucket: 'needs_you',
    rawState: 'needs_you',
    hasActiveWait: false,
    delegatedFromSessionId: m3Parent.sessionId,
  };

  const m4Parent = {
    key: 'sub:m4-work-done',
    workspaceId: 'ws-bot-04',
    sessionId: '50000000-0000-4000-8000-000000000401',
    name: 'MacMini-04-功能开发',
    botName: 'MacMini-04-功能开发',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: 'just_done parent + working child',
    bucket: 'just_done',
    rawState: 'done',
    updatedAt: now - 13_000,
  };
  const m4Child = {
    ...m4Parent,
    key: 'sub:m4-child-work',
    sessionId: '50000000-0000-4000-8000-000000000402',
    bucket: 'working',
    rawState: 'working',
    delegatedFromSessionId: m4Parent.sessionId,
  };

  const m5Parent = {
    key: 'sub:m5-done-close',
    workspaceId: 'ws-bot-05',
    sessionId: '50000000-0000-4000-8000-000000000501',
    name: 'MacMini-05-测试',
    botName: 'MacMini-05-测试',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: 'just_done + closable',
    bucket: 'closable',
    rawState: 'done',
    updatedAt: now - 14_000,
  };
  const m5Child = {
    ...m5Parent,
    key: 'sub:m5-child-done',
    sessionId: '50000000-0000-4000-8000-000000000502',
    bucket: 'just_done',
    delegatedFromSessionId: m5Parent.sessionId,
  };

  const m6Closable = {
    key: 'sub:m6-closable',
    workspaceId: 'ws-bot-06',
    sessionId: '50000000-0000-4000-8000-000000000601',
    name: 'MacMini-06-文案策划',
    botName: 'MacMini-06-文案策划',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: true,
    title: '纯可关闭子会话',
    bucket: 'closable',
    rawState: 'done',
    updatedAt: now - 15_000,
  };

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [m1Parent, m1Child, m2Parent, m2Child, m3Parent, m3Child, m4Parent, m4Child, m5Parent, m5Child, m6Closable, autoOnly],
  });

  // Expected exclusive counts: interrupted=2 (m1,m2), needs_you=1 (m3), working=2 (m4,autoOnly), just_done=1 (m5), closable=1 (m6); all=7
  const expectedMatrix = [
    { filter: 'all', kpiId: 'kpiAll', expected: 7 },
    { filter: 'interrupted', kpiId: 'kpiInterrupted', expected: 2 },
    { filter: 'needs_you', kpiId: 'kpiNeeds', expected: 1 },
    { filter: 'working', kpiId: 'kpiWorking', expected: 2 },
    { filter: 'just_done', kpiId: 'kpiJustDone', expected: 1 },
    { filter: 'closable', kpiId: 'kpiClosable', expected: 1 },
  ];
  const matrixSum =
    Number(h.elements.get('kpiInterrupted')!.textContent) +
    Number(h.elements.get('kpiNeeds')!.textContent) +
    Number(h.elements.get('kpiWorking')!.textContent) +
    Number(h.elements.get('kpiJustDone')!.textContent) +
    Number(h.elements.get('kpiClosable')!.textContent);
  assert.equal(matrixSum, 7);
  assert.equal(matrixSum, Number(h.elements.get('kpiAll')!.textContent));

  for (const { filter, kpiId, expected } of expectedMatrix) {
    assert.equal(h.elements.get(kpiId)!.textContent, String(expected));
    const btn = h.kpiButtons.find((b) => b.getAttribute('data-filter') === filter)!;
    await h.clickEl(btn);
    assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), expected);
  }

  // Part E: Home Tab exception — home_idle appears ONLY in 全部, NEVER in 可清理 (closable); stale_task_blocked->interrupted, automation_bound->working
  const homeEntries = [
    {
      key: 'home:idle-01',
      workspaceId: 'ws-bot-01',
      sessionId: '60000000-0000-4000-8000-000000000001',
      name: 'MacMini-01-招财',
      botName: 'MacMini-01-招财',
      project: 'Bots',
      isBot: true,
      isHome: true,
      hasHomeContext: false,
      title: 'Home',
      bucket: 'home_idle',
      rawState: 'idle',
      updatedAt: 0,
    },
    {
      key: 'home:closable-02',
      workspaceId: 'ws-bot-02',
      sessionId: '60000000-0000-4000-8000-000000000002',
      name: 'MacMini-02-调研分析',
      botName: 'MacMini-02-调研分析',
      project: 'Bots',
      isBot: true,
      isHome: true,
      hasHomeContext: true,
      title: '已闲置可清理主会话',
      bucket: 'closable',
      rawState: 'done',
      updatedAt: now - 20_000,
    },
    {
      key: 'home:stale-03',
      workspaceId: 'ws-bot-03',
      sessionId: '60000000-0000-4000-8000-000000000003',
      name: 'MacMini-03-设计',
      botName: 'MacMini-03-设计',
      project: 'Bots',
      isBot: true,
      isHome: true,
      hasHomeContext: true,
      title: '残留阻断主会话',
      bucket: 'stale_task_blocked',
      rawState: 'done',
      updatedAt: now - 21_000,
    },
    {
      key: 'home:auto-04',
      workspaceId: 'ws-bot-04',
      sessionId: '60000000-0000-4000-8000-000000000004',
      name: 'MacMini-04-功能开发',
      botName: 'MacMini-04-功能开发',
      project: 'Bots',
      isBot: true,
      isHome: true,
      hasHomeContext: true,
      title: '定时任务主会话',
      bucket: 'automation_bound',
      rawState: 'done',
      hasEnabledAutomation: true,
      updatedAt: now - 22_000,
    },
  ];

  h.setSnapshot({ ...makeSampleSnapshot(), updatedAt: now, entries: homeEntries });
  await h.clickEl(h.elements.get('tabScopeHome')!);
  assert.equal(h.elements.get('kpiAll')!.textContent, '4');
  assert.equal(h.elements.get('kpiInterrupted')!.textContent, '1'); // home:stale-03
  assert.equal(h.elements.get('kpiNeeds')!.textContent, '0');
  assert.equal(h.elements.get('kpiWorking')!.textContent, '1'); // home:auto-04
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '定时等待');
  assert.equal(h.elements.get('kpiJustDone')!.textContent, '0');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '1'); // home:closable-02 ONLY (NOT home:idle-01!)

  await h.clickEl(h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'all')!);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 4);
  assert.match(h.elements.get('treeContent')!.innerHTML, /data-key="home:idle-01"/);

  await h.clickEl(h.kpiButtons.find((b) => b.getAttribute('data-filter') === 'closable')!);
  assert.equal(countRenderedRootCards(h.elements.get('treeContent')!.innerHTML), 1);
  assert.match(h.elements.get('treeContent')!.innerHTML, /data-key="home:closable-02"/);
  assert.doesNotMatch(h.elements.get('treeContent')!.innerHTML, /data-key="home:idle-01"/);
});

test('v2.17.11 removeStale interaction: in-flight disabled 删除中... + double-click guard + closed/hidden toasts + immediate KPI refresh + error recovery', async () => {
  const now = Date.now();
  const staleEntry = {
    key: 'sub:stale-rm-1',
    workspaceId: 'folder:bot4',
    sessionId: '77777777-7777-4777-8777-777777777771',
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'stale_task_blocked',
    title: '残留任务阻断测试卡片',
    bucket: 'stale_task_blocked',
    rawState: 'done',
    waitingOnChildren: false,
    staleBlockedTasks: [
      { runId: 'run_111', taskId: 'task_111', status: 'blocked' },
      { runId: 'run_222', taskId: 'task_222', status: 'blocked' },
    ],
    staleTaskRecoveryCommand: 'orca orchestration run-use --id run_111',
    updatedAt: now - 10_000,
  };

  // 1. In-flight disabled state + double-click prevention + mode === 'hidden'
  let resolveRpc!: (val: unknown) => void;
  const hHidden = createPanelHarness({
    rpcHandler: (method) => {
      if (method === 'getState') return null;
      if (method === 'removeStale') {
        return new Promise((res) => {
          resolveRpc = res;
        });
      }
      return { ok: true };
    },
  });
  hHidden.setSnapshot({ ...makeSampleSnapshot(), updatedAt: now, entries: [staleEntry] });
  assert.equal(hHidden.elements.get('kpiInterrupted')!.textContent, '1');
  assert.match(hHidden.elements.get('treeContent')!.innerHTML, /存在 2 条已停 Worker 残留任务/);
  assert.doesNotMatch(PANEL_HTML, /copyRecoveryCmd|复制恢复命令/);

  const rmBtn = new MockElement('', 'BUTTON', 'mini-btn danger', {
    'data-action': 'removeStale',
    'data-key': staleEntry.key,
    'data-sid': staleEntry.sessionId,
    'data-bot': staleEntry.botName,
    'data-ws': staleEntry.workspaceId,
  });

  const firstClick = hHidden.clickEl(rmBtn);
  // While RPC is in-flight: button switches to disabled 删除中...
  const inFlightHtml = hHidden.elements.get('treeContent')!.innerHTML;
  assert.match(inFlightHtml, /class="mini-btn danger" disabled[^>]*data-action="removeStale"[^>]*>删除中\.\.\.<\/button>/);

  // Double-click while in-flight MUST NOT dispatch a second RPC
  await hHidden.clickEl(rmBtn);
  const removeCalls = hHidden.rpcCalls.filter((c) => c.method === 'removeStale');
  assert.equal(removeCalls.length, 1);
  assert.deepEqual(
    { ...(removeCalls[0].data as Record<string, unknown>) },
    {
      key: staleEntry.key,
      sessionId: staleEntry.sessionId,
      botName: staleEntry.botName,
      workspaceId: staleEntry.workspaceId,
    }
  );

  resolveRpc({
    ok: true,
    mode: 'hidden',
    snapshot: { ...makeSampleSnapshot(), updatedAt: now + 1000, entries: [] },
  });
  await firstClick;
  assert.equal(hHidden.elements.get('kpiInterrupted')!.textContent, '0');
  assert.equal(hHidden.elements.get('kpiAll')!.textContent, '0');
  assert.equal(hHidden.elements.get('toast')!.textContent, '已从任务台移除');
  assert.equal(hHidden.api.getState().removingStaleKeys.size, 0);

  // 2. mode === 'closed' -> toast '已关闭' & refreshes KPI to 0
  const hClosed = createPanelHarness({
    rpcHandler: async (method) => {
      if (method === 'getState') return null;
      if (method === 'removeStale') {
        return {
          ok: true,
          mode: 'closed',
          snapshot: { ...makeSampleSnapshot(), updatedAt: now + 2000, entries: [] },
        };
      }
      return { ok: true };
    },
  });
  hClosed.setSnapshot({ ...makeSampleSnapshot(), updatedAt: now, entries: [staleEntry] });
  await hClosed.clickEl(rmBtn);
  assert.equal(hClosed.elements.get('kpiInterrupted')!.textContent, '0');
  assert.equal(hClosed.elements.get('toast')!.textContent, '已关闭');

  // 3. Error response -> restores enabled 删除 button & shows error toast
  const hErr = createPanelHarness({
    rpcHandler: async (method) => {
      if (method === 'getState') return null;
      if (method === 'removeStale') {
        return { ok: false, error: '该对话当前正在运行或待确认，已取消删除' };
      }
      return { ok: true };
    },
  });
  hErr.setSnapshot({ ...makeSampleSnapshot(), updatedAt: now, entries: [staleEntry] });
  await hErr.clickEl(rmBtn);
  assert.equal(hErr.api.getState().removingStaleKeys.size, 0);
  assert.match(hErr.elements.get('toast')!.textContent, /已取消删除/);
  assert.match(hErr.elements.get('treeContent')!.innerHTML, /class="mini-btn danger" aria-label="删除残留任务阻断条目" data-action="removeStale"[^>]*>删除<\/button>/);
});

test('v2.17.12 Subtask M/N in-progress counter: collapsed card-subbar, semantic tone classes, isInProgressSubtask parity, and expanded buildHoverHierarchyHtml header', () => {
  const now = Date.now();
  const h = createPanelHarness();
  h.setSnapshot(makeSampleSnapshot());

  // 0. Pure function isInProgressSubtask matches v2.17.9 working segment 100%
  assert.equal(h.api.isInProgressSubtask(null), false);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'working', waitingOnChildren: false }), true);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'working', waitingOnChildren: true }), true);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'scheduled_wait' }), true);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'automation_bound' }), true);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'interrupted' }), false);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'stale_task_blocked' }), false);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'needs_you' }), false);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'just_done' }), false);
  assert.equal(h.api.isInProgressSubtask({ bucket: 'closable' }), false);

  const parentSid = '12121212-1212-4212-8212-121212121200';
  const parent = {
    key: 'home:p-v21712',
    workspaceId: 'ws-bot-01',
    sessionId: parentSid,
    name: 'MacMini-01-招财💰',
    botName: 'MacMini-01-招财💰',
    project: 'Bots',
    isBot: true,
    isHome: true,
    hasHomeContext: true,
    canDirectClose: false,
    title: '多子任务进度主卡片',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    lastMessage: '协调多个子任务',
    updatedAt: now,
    stateStartedAt: now,
    contextTokens: 80_000,
    contextLevel: 'ok',
  };
  const makeKid = (idx: number, overrides: Record<string, unknown>) => ({
    key: `sub:v21712-kid-${idx}`,
    workspaceId: 'ws-bot-04',
    sessionId: `12121212-1212-4212-8212-12121212120${idx}`,
    name: 'MacMini-04-功能开发⚙️',
    botName: 'MacMini-04-功能开发⚙️',
    project: 'Bots',
    isBot: true,
    isHome: false,
    delegatedFromSessionId: parentSid,
    title: `子任务 ${idx}`,
    bucket: 'closable',
    rawState: 'done',
    updatedAt: now - idx * 10_000,
    stateStartedAt: now - idx * 10_000,
    lastTurnCompletedAt: now - 10 * 60_000,
    contextTokens: 64_000,
    contextLevel: 'ok',
    ...overrides,
  });

  // 1. 6 subtasks, 0 in-progress (all done/closable) -> 0/6 进行中 → (is-idle) & NO redundant 等 6 个子任务
  const allDoneKids = [1, 2, 3, 4, 5, 6].map((i) => makeKid(i, { bucket: 'closable' }));
  const htmlAllDone: string = h.api.renderChatItem(parent, false, null, allDoneKids);
  assert.match(
    htmlAllDone,
    /class="card-subbar closable" data-subbar-mode="multi" data-action="focus" data-key="sub:v21712-kid-1"[^>]*>[\s\S]*04-功能开发⚙️ · 已完成[\s\S]*<span class="card-subbar-count is-idle">0\/6 进行中 →<\/span><\/span><\/button>/
  );
  assert.doesNotMatch(htmlAllDone, /等 6 个子任务|共 6 项/);

  // 2. 6 subtasks, 2 in-progress (1 active working + 1 waiting-parent) -> 2/6 进行中 → (is-live)
  const twoInProgressKids = [
    makeKid(1, { bucket: 'working', rawState: 'working', waitingOnChildren: false, updatedAt: now }),
    makeKid(2, { bucket: 'working', rawState: 'done', waitingOnChildren: true, updatedAt: now - 1000 }),
    makeKid(3, { bucket: 'closable' }),
    makeKid(4, { bucket: 'closable' }),
    makeKid(5, { bucket: 'just_done', justCompletedAt: now - 10_000, lastTurnCompletedAt: now - 10_000 }),
    makeKid(6, { bucket: 'closable' }),
  ];
  const htmlTwoLive: string = h.api.renderChatItem(parent, false, null, twoInProgressKids);
  assert.match(
    htmlTwoLive,
    /class="card-subbar live" data-subbar-mode="multi" data-action="focus" data-key="sub:v21712-kid-1"[^>]*>[\s\S]*04-功能开发⚙️ · 工作中[\s\S]*<span class="card-subbar-count is-live">2\/6 进行中 →<\/span><\/span><\/button>/
  );
  assert.doesNotMatch(htmlTwoLive, /等 \d+ 个/);

  // 2b. Waiting-only in-progress -> is-waiting; scheduled_wait/automation_bound-only -> is-sched
  const waitingOnlyKids = [
    makeKid(1, { bucket: 'working', rawState: 'done', waitingOnChildren: true }),
    makeKid(2, { bucket: 'closable' }),
  ];
  const htmlWaitOnly: string = h.api.renderChatItem(parent, false, null, waitingOnlyKids);
  assert.match(htmlWaitOnly, /04-功能开发⚙️ · 等待回流[\s\S]*<span class="card-subbar-count is-waiting">1\/2 进行中 →<\/span>/);

  const schedOnlyKids = [
    makeKid(1, { bucket: 'scheduled_wait', rawState: 'done' }),
    makeKid(2, { bucket: 'automation_bound', rawState: 'done' }),
    makeKid(3, { bucket: 'closable' }),
  ];
  const htmlSchedOnly: string = h.api.renderChatItem(parent, false, null, schedOnlyKids);
  assert.match(htmlSchedOnly, /04-功能开发⚙️ · 定时等待[\s\S]*<span class="card-subbar-count is-sched">2\/3 进行中 →<\/span>/);

  // 3. 0 in-progress, 1 interrupted or stale_task_blocked -> 1/6 异常 → (is-danger / is-blocked)
  const oneInterruptedKids = [
    makeKid(1, { bucket: 'interrupted', rawState: 'done' }),
    makeKid(2, { bucket: 'closable' }),
    makeKid(3, { bucket: 'closable' }),
    makeKid(4, { bucket: 'closable' }),
    makeKid(5, { bucket: 'closable' }),
    makeKid(6, { bucket: 'closable' }),
  ];
  const htmlOneInt: string = h.api.renderChatItem(parent, false, null, oneInterruptedKids);
  assert.match(htmlOneInt, /04-功能开发⚙️ · 异常中断[\s\S]*<span class="card-subbar-count is-danger">1\/6 异常 →<\/span>/);

  const oneBlockedKids = [
    makeKid(1, { bucket: 'stale_task_blocked', rawState: 'done' }),
    makeKid(2, { bucket: 'closable' }),
    makeKid(3, { bucket: 'closable' }),
    makeKid(4, { bucket: 'closable' }),
    makeKid(5, { bucket: 'closable' }),
    makeKid(6, { bucket: 'closable' }),
  ];
  const htmlOneBlocked: string = h.api.renderChatItem(parent, false, null, oneBlockedKids);
  assert.match(htmlOneBlocked, /04-功能开发⚙️ · 残留阻断[\s\S]*<span class="card-subbar-count is-blocked">1\/6 异常 →<\/span>/);

  // 4. 0 in-progress, 0 error, 1 needs_you -> 1/6 待确认 → (is-warn)
  const oneNeedsKids = [
    makeKid(1, { bucket: 'needs_you', rawState: 'needs_you' }),
    makeKid(2, { bucket: 'closable' }),
    makeKid(3, { bucket: 'closable' }),
    makeKid(4, { bucket: 'closable' }),
    makeKid(5, { bucket: 'closable' }),
    makeKid(6, { bucket: 'closable' }),
  ];
  const htmlOneNeeds: string = h.api.renderChatItem(parent, false, null, oneNeedsKids);
  assert.match(htmlOneNeeds, /04-功能开发⚙️ · 待确认[\s\S]*<span class="card-subbar-count is-warn">1\/6 待确认 →<\/span>/);

  // 5. Single subtask keeps 直达 → (with targetCtxHtml)
  const singleKid = [makeKid(1, { bucket: 'working', rawState: 'working', waitingOnChildren: false, contextTokens: 120_000, contextLevel: 'warn' })];
  const htmlSingle: string = h.api.renderChatItem(parent, false, null, singleKid);
  assert.match(
    htmlSingle,
    /class="card-subbar live" data-subbar-mode="single"[\s\S]*04-功能开发⚙️ · 工作中[\s\S]*<span class="card-subbar-ctx ctx-num warn">120k<\/span><span class="card-subbar-count">直达 →<\/span><\/span><\/button>/
  );

  // 6. Expanded buildHoverHierarchyHtml header shows 子任务链路 (M/N 进行中) for multi, 子任务链路 (1) for single
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [parent, ...twoInProgressKids],
  });
  const multiTreeHtml: string = h.api.buildHoverHierarchyHtml(parent);
  assert.match(multiTreeHtml, /<span class="hover-tree-head-main">子任务链路 \(2\/6 进行中\)<\/span>/);

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [parent, ...allDoneKids],
  });
  const zeroTreeHtml: string = h.api.buildHoverHierarchyHtml(parent);
  assert.match(zeroTreeHtml, /<span class="hover-tree-head-main">子任务链路 \(0\/6 进行中\)<\/span>/);

  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [parent, ...singleKid],
  });
  const singleTreeHtml: string = h.api.buildHoverHierarchyHtml(parent);
  assert.match(singleTreeHtml, /<span class="hover-tree-head-main">子任务链路 \(1\)<\/span>/);

  // Narrow-sidebar non-overflow/non-wrap CSS guard assertions
  assert.match(PANEL_HTML, /\.card-subbar\s*\{[^}]*overflow:\s*hidden;[^}]*white-space:\s*nowrap;/s);
  assert.match(PANEL_HTML, /\.card-subbar-count\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
});

test('v2.17.13 Scheduled Wait priority over passive itemStatus=waiting & explicit trigger time/countdown display', () => {
  const h = createPanelHarness();
  const now = Date.now();
  const trigger18m = now + 18 * 60_000;

  // Helper to format expected HH:mm (same-day) or date+HH:mm for deterministic local clock matching
  const pad = (n: number) => String(n).padStart(2, '0');
  const d18 = new Date(trigger18m);
  const hm18 = `${pad(d18.getHours())}:${pad(d18.getMinutes())}`;

  // 1. Promoted scheduled_wait with itemStatus === 'waiting', !waitingOnChildren, non-live rawState:
  //    MUST render teal `定时等待 HH:mm`, isWaitingParent === false, isLiveDurationEntry === false,
  //    NOT tick purple `已跑`, and classify KPI as `定时等待` (NOT `等待回流`).
  const promotedWaitEntry = {
    key: 'sub:v21713-promoted',
    workspaceId: 'folder:bot1',
    sessionId: '11111111-1111-4111-8111-111111111111',
    name: 'MacMini-01-招财',
    botName: 'MacMini-01-招财',
    project: 'Bots',
    isBot: true,
    isHome: false,
    canDirectClose: false,
    closeStrategy: 'none',
    title: '星流 Windows CI 验收',
    bucket: 'scheduled_wait',
    rawState: 'done',
    waitingOnChildren: false,
    itemStatus: 'waiting',
    hasActiveWait: true,
    hasEnabledAutomation: true,
    waitUntilAt: trigger18m,
    waitName: '验收星流 Windows CI 17:50 重跑产物上传',
    scheduledWaits: [
      {
        id: 'wait-win-ci',
        name: '验收星流 Windows CI 17:50 重跑产物上传',
        kind: 'once_wait',
        triggerAt: trigger18m,
        rrule: null,
      },
    ],
    enabledAutomations: [
      {
        id: 'wait-win-ci',
        name: '验收星流 Windows CI 17:50 重跑产物上传',
        kind: 'once_wait',
        triggerAt: trigger18m,
        rrule: null,
      },
    ],
    lastHumanPromptAt: now - 25 * 60_000,
    lastTurnCompletedAt: now - 20 * 60_000,
    lastTurnDurationMs: 5 * 60_000,
    turnCount: 2,
    updatedAt: now - 20 * 60_000,
    contextTokens: 54_000,
    contextLevel: 'ok',
  };

  assert.equal(h.api.isWaitingParent(promotedWaitEntry), false);
  assert.equal(h.api.isActivelyWorking(promotedWaitEntry), false);
  assert.equal(h.api.isLiveDurationEntry(promotedWaitEntry), false);
  assert.equal(h.api.badgeClassFor(promotedWaitEntry), 'scheduled-wait');
  assert.match(
    h.api.bucketLabel(promotedWaitEntry.bucket, promotedWaitEntry.rawState, promotedWaitEntry.waitingOnChildren, promotedWaitEntry.itemStatus, promotedWaitEntry),
    new RegExp(`^定时等待 .*${hm18}$`)
  );

  // KPI classifies promoted scheduled_wait as teal 定时等待 (NOT purple 等待回流)
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [promotedWaitEntry],
  });
  assert.equal(h.elements.get('kpiWorking')!.textContent, '1');
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '定时等待');

  // Collapsed card: teal chip + `HH:mm 触发` summary, zero `截至`, zero `等待回流`
  const collapsedHtml: string = h.api.renderChatItem(promotedWaitEntry, false, null, []);
  assert.match(collapsedHtml, /class="status-chip scheduled-wait">/);
  assert.match(collapsedHtml, new RegExp(`定时等待 .*${hm18}`));
  assert.match(collapsedHtml, new RegExp(`⏱ 验收星流 Windows CI 17:50 重跑产物上传 · .*${hm18} 触发`));
  assert.doesNotMatch(collapsedHtml, /等待回流|截至/);

  // Expanded inline detail & wide side inspector: `预计 ... 触发（约 18 分钟后）`, real past duration `耗时 5分` (NOT live purple `已跑`)
  const inlineStatusHtml: string = h.api.buildStatusInlineDetailHtml(promotedWaitEntry);
  const sideDetailHtml: string = h.api.buildEntryDetailHtml(promotedWaitEntry, 'side');
  const statsHtml: string = h.api.buildDetailStatsHtml(promotedWaitEntry);
  for (const html of [inlineStatusHtml, sideDetailHtml]) {
    assert.match(html, /class="detail-wait-box"/);
    assert.match(html, new RegExp(`预计 .*${hm18} 触发（约 18 分钟后）`));
    assert.doesNotMatch(html, /截至/);
  }
  assert.match(statsHtml, /耗时 5分/);
  assert.doesNotMatch(statsHtml, /已跑|data-live-dur-key|detail-stat-val wait/);

  // 2. itemStatus === 'waiting' + waitingOnChildren === true + activeWaits -> stays working (等待回流), NOT overwritten
  const waitingChildEntry = {
    ...promotedWaitEntry,
    key: 'sub:v21713-waiting-child',
    bucket: 'working',
    rawState: 'done',
    waitingOnChildren: true,
    itemStatus: 'waiting',
  };
  assert.equal(h.api.isWaitingParent(waitingChildEntry), true);
  assert.equal(h.api.isActivelyWorking(waitingChildEntry), false);
  assert.equal(h.api.isLiveDurationEntry(waitingChildEntry), true);
  assert.equal(h.api.badgeClassFor(waitingChildEntry), 'working waiting-parent');
  assert.equal(
    h.api.bucketLabel(waitingChildEntry.bucket, waitingChildEntry.rawState, waitingChildEntry.waitingOnChildren, waitingChildEntry.itemStatus, waitingChildEntry),
    '等待回流'
  );
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [waitingChildEntry],
  });
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '等回流');

  // 3. itemStatus === 'waiting' + rawState === 'working' + activeWaits -> stays working (工作中), NOT overwritten
  const activeTurnEntry = {
    ...promotedWaitEntry,
    key: 'sub:v21713-active-turn',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    itemStatus: 'waiting',
  };
  assert.equal(h.api.isActivelyWorking(activeTurnEntry), true);
  assert.equal(h.api.isWaitingParent(activeTurnEntry), false);
  assert.equal(h.api.isLiveDurationEntry(activeTurnEntry), true);
  assert.equal(h.api.badgeClassFor(activeTurnEntry), 'working active-working');
  assert.equal(
    h.api.bucketLabel(activeTurnEntry.bucket, activeTurnEntry.rawState, activeTurnEntry.waitingOnChildren, activeTurnEntry.itemStatus, activeTurnEntry),
    '工作中'
  );
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [activeTurnEntry],
  });
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '进行中');

  // 4. Relative countdown formatting across all time spans + zero `截至` left in panel/index.html
  assert.equal(h.api.fmtTriggerCountdown(now - 5_000, now), '');
  assert.equal(h.api.fmtTriggerCountdown(now + 30_000, now), '（不足 1 分钟后）');
  assert.equal(h.api.fmtTriggerCountdown(now + 15 * 60_000, now), '（约 15 分钟后）');
  assert.equal(h.api.fmtTriggerCountdown(now + 60 * 60_000, now), '（约 1 小时后）');
  assert.equal(h.api.fmtTriggerCountdown(now + 95 * 60_000, now), '（约 1 小时 35 分钟后）');
  assert.equal(h.api.fmtTriggerCountdown(now + 24 * 60 * 60_000, now), '（约 1 天后）');
  assert.equal(h.api.fmtTriggerCountdown(now + 27 * 60 * 60_000, now), '（约 1 天 3 小时后）');

  const metaLess1m: string = h.api.fmtScheduledTriggerMeta(now + 20_000, now);
  assert.match(metaLess1m, /^预计 .+ 触发（不足 1 分钟后）$/);
  const meta2h10m: string = h.api.fmtScheduledTriggerMeta(now + 130 * 60_000, now);
  assert.match(meta2h10m, /^预计 .+ 触发（约 2 小时 10 分钟后）$/);
  const metaPast: string = h.api.fmtScheduledTriggerMeta(now - 10_000, now);
  assert.match(metaPast, /^预计 .+ 触发$/);
  assert.doesNotMatch(metaPast, /后）/);

  // Global guard: zero `截至` wording remaining in panel/index.html
  assert.doesNotMatch(PANEL_HTML, /截至/);
});

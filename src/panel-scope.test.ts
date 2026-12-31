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
  reg('tabScopeHome', 'BUTTON', 'scope-tab', { 'data-scope': 'home', 'aria-selected': 'false' });
  reg('scopeHomeCount', 'SPAN', 'scope-tab-count');
  reg('scopeHomeDot', 'SPAN', 'scope-tab-dot hidden');
  reg('tabScopeSub', 'BUTTON', 'scope-tab active', { 'data-scope': 'sub', 'aria-selected': 'true' });
  reg('scopeSubCount', 'SPAN', 'scope-tab-count');
  reg('scopeSubDot', 'SPAN', 'scope-tab-dot hidden');
  reg('sortWrap', 'DIV', 'sort-wrap');
  const sortSelect = reg('sortSelect', 'SELECT', 'sort-select');
  sortSelect.value = 'default';
  reg('kpiAll', 'SPAN', 'kpi-num');
  reg('kpiInterrupted', 'SPAN', 'kpi-num');
  reg('kpiNeeds', 'SPAN', 'kpi-num');
  reg('kpiWorkingLabel', 'SPAN', 'kpi-label');
  reg('kpiWorking', 'SPAN', 'kpi-num');
  reg('kpiJustDone', 'SPAN', 'kpi-num');
  reg('kpiClosable', 'SPAN', 'kpi-num');
  reg('subToolbar', 'DIV', 'sub-toolbar hidden');
  reg('botFilterScroll', 'DIV', 'bot-filter-scroll');
  reg('scopeBatchOps', 'DIV', 'scope-batch-ops');
  reg('btnBatchRetry', 'BUTTON', 'batch-action-btn primary');
  reg('btnNextNeeds', 'BUTTON', 'batch-action-btn warn');
  reg('btnAckAllDone', 'BUTTON', 'batch-action-btn primary');
  reg('btnBatchClose', 'BUTTON', 'batch-action-btn danger');
  reg('treeContent', 'DIV', 'tree-content');
  reg('sideInspector', 'ASIDE', 'side-inspector');
  reg('settingsShell', 'DIV', 'settings-shell');
  reg('btnSettingsBack', 'BUTTON', 'mini-btn');
  reg('setCurrentVer', 'SPAN');
  reg('setSourceTag', 'SPAN');
  reg('updateBadge', 'SPAN');
  reg('updateSummary', 'DIV');
  reg('updateMeta', 'DIV');
  reg('approveBox', 'DIV');
  reg('approveCmd', 'CODE');
  reg('btnCheckUpdate', 'BUTTON');
  reg('btnRunUpdate', 'BUTTON');
  reg('btnSaveSettings', 'BUTTON');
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
  reg('modalHomeBotChips', 'DIV');
  reg('btnCancelBatchModal', 'BUTTON');
  reg('btnConfirmBatchModal', 'BUTTON');
  reg('hoverCard', 'DIV', 'hover-card');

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
  const windowMock: Record<string, unknown> = {
    innerWidth: 320,
    innerHeight: 720,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const arr = winListeners.get(type) || [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    orca: {
      plugin: {
        request: async (method: string, data?: unknown) => {
          rpcCalls.push({ method, data });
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
    navigator: {},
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
      showHoverForEntry: (key, anchor, part) => showHoverForEntry(key, anchor, part),
      showHoverForPart: (key, part, anchor) => showHoverForPart(key, part, anchor),
      buildHoverPopoverHtml: (entry, part) => buildHoverPopoverHtml(entry, part),
      hasStatusHoverDetail: (entry) => hasStatusHoverDetail(entry),
      canTriggerHoverPart: (entry, part, card, trigger) => canTriggerHoverPart(entry, part, card, trigger),
      handleOuterCardHover: (ev) => handleOuterCardHover(ev),
      hideHoverCard: () => hideHoverCard(),
      positionHoverCard: (anchor) => positionHoverCard(anchor),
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
    version: '2.16.10',
    updatedAt: now,
    platform: 'darwin',
    cliAvailable: true,
    settings: {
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

test('HTML/CSS layout contract: no homeDock, peer scope tabs ordered home->sub left of sort, narrow guards, version 2.16.10', () => {
  assert.equal(MANIFEST_JSON.version, '2.16.10');
  assert.match(WORKER_TS, /const PLUGIN_VERSION = '2\.16\.10';/);
  assert.match(PANEL_HTML, /id="setCurrentVer">v2\.16\.10</);
  assert.doesNotMatch(PANEL_HTML, /id="homeDock"|\.home-dock\s*\{|\.home-tile\s*\{/);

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
  // Header reflects counts cleanly
  assert.match(treeHtml, /子任务（6 项 · 1 异常 · 1 待确认 · 1 工作中 · 1 等回流）/);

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

  // 1. Outer main card (Home) with real tokens: left Bot identity + right single Context metric ONLY (NO 总/命中/timestamps/duration/turns)
  const cardHtml: string = h.api.renderChatItem(withTokens, false, null, []);
  assert.match(cardHtml, /class="meta-seg actor"[^>]*>01-招财<\/span>/);
  assert.match(cardHtml, /class="metric-ctx"[^>]*><span class="metric-k">上下文<\/span><span class="ctx-num high">179k<\/span><\/span>/);
  assert.doesNotMatch(cardHtml, /card-metrics-group|metric-slot|meta-seg tok|meta-seg cache|>总<|>命中<|182k|89%/);
  assert.doesNotMatch(cardHtml, /已跑 |耗时 |\b\d+轮\b|\b\d{2}:\d{2}\b/);

  // 2. Outer sub-session/worker card with 1.2M total tokens & 82% cache hit: outer card shows ONLY 上下文 198k (NO 总 1.2M / 命中 82% / timestamps / duration / turns)
  const workerCardHtml: string = h.api.renderChatItem(workerWithTokens, false, null, []);
  assert.match(workerCardHtml, /class="metric-ctx"[^>]*><span class="metric-k">上下文<\/span><span class="ctx-num high">198k<\/span><\/span>/);
  assert.doesNotMatch(workerCardHtml, /card-metrics-group|metric-slot|>总<|>命中<|1\.2M|82%/);
  assert.doesNotMatch(workerCardHtml, /已跑 |耗时 |\b\d+轮\b|\b\d{2}:\d{2}\b/);

  // 3. Entries with context but missing / 0 / NaN token stats render ONLY 上下文 (NEVER render NaN, undefined, 总, or 命中)
  for (const emptyEntry of [withoutTokens, nanTokens]) {
    const emptyCardHtml: string = h.api.renderChatItem(emptyEntry, false, null, []);
    assert.doesNotMatch(emptyCardHtml, /NaN|undefined|card-metrics-group|metric-slot|>总<|>命中<|meta-seg tok|meta-seg cache/);
    assert.match(emptyCardHtml, /class="metric-ctx"[^>]*><span class="metric-k">上下文<\/span><span class="ctx-num">64k<\/span><\/span>/);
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

test('Plan A UI: stale_task_blocked shows 残留任务阻断 + runId/taskId + 复制恢复命令 (NO red Close button, excluded from 可关闭 & batch close)', async () => {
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
    title: 'Bot 工作台新增 AGY Token 用量统计模块',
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
  assert.doesNotMatch(closableListHtml, /ff25de35|残留任务阻断|task_d762c0565e6a/);
  assert.match(closableListHtml, /sub:normal-closable/);

  // 3. Back in 全部, card shows 残留任务阻断, runId/taskId, 复制恢复命令 button, and NO closeOne button
  const kpiAllBtn = h.kpiButtons.find((k) => k.getAttribute('data-filter') === 'all')!;
  await h.clickEl(kpiAllBtn);
  const cardHtml: string = h.api.renderChatItem(staleBlockedEntry, false, null, []);
  assert.match(cardHtml, /class="status-chip stale-blocked"/);
  assert.match(cardHtml, />残留任务阻断<\/span>/);
  assert.match(cardHtml, /task_d762c0565e6a/);
  assert.match(cardHtml, /run_9762fe8f72a3/);
  assert.match(cardHtml, /data-action="copyRecoveryCmd"/);
  assert.match(cardHtml, />复制恢复命令<\/button>/);
  assert.doesNotMatch(cardHtml, /data-action="closeOne"|mini-btn danger/);

  // 4. Hover & side detail render .detail-stale-box with exact IDs, command, and complete timing stats
  for (const mode of ['hover', 'side'] as const) {
    const detailHtml: string = h.api.buildEntryDetailHtml(staleBlockedEntry, mode);
    assert.match(detailHtml, /class="detail-stale-box"/);
    assert.match(detailHtml, /runId: run_9762fe8f72a3/);
    assert.match(detailHtml, /taskId: task_d762c0565e6a/);
    assert.match(detailHtml, /orca orchestration run-use --id run_9762fe8f72a3/);
    assert.match(detailHtml, /detail-stats-primary/);
    assert.match(detailHtml, />3 轮<\/span>/);
  }

  // 5. Clicking 复制恢复命令 triggers reliable copy (native worker copyToClipboard fallback) & switches button to ✓ 已复制
  const copyBtn = new MockElement('', 'BUTTON', 'mini-btn primary', {
    'data-action': 'copyRecoveryCmd',
    'data-key': 'sub:ff25de35',
    'data-cmd': recoveryCmd,
  });
  await h.clickEl(copyBtn);
  const copyRpc = h.rpcCalls.find((c) => c.method === 'copyToClipboard');
  if (!copyRpc) throw new Error('must invoke copyToClipboard native fallback when browser clipboard is unavailable');
  assert.equal((copyRpc.data as { text?: string })?.text, recoveryCmd);
  assert.equal(h.api.getState().copiedCmdKey, 'sub:ff25de35');
  assert.match(h.elements.get('toast')!.textContent, /已复制终端恢复命令/);
  const copiedCardHtml: string = h.api.renderChatItem(staleBlockedEntry, false, null, []);
  assert.match(copiedCardHtml, /class="mini-btn copied"[^>]*>✓ 已复制<\/button>/);
});

test('Structured Automations UI: active one-shot Wait enters 进行中 as 定时等待 (NOT 等待回流) and blocks 可关闭; recurring enabled automation blocks 可关闭 without entering 进行中', async () => {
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

  // 1. 进行中 KPI counts scheduledWaitEntry ONLY (1), NOT recurringAutoEntry; 可关闭 KPI is 0
  assert.equal(h.elements.get('kpiWorking')!.textContent, '1');
  assert.equal(h.elements.get('kpiWorkingLabel')!.textContent, '定时等待');
  assert.equal(h.elements.get('kpiClosable')!.textContent, '0');
  assert.deepEqual(Array.from(h.api.getState().matchedClosableSideKeys), []);

  // 2. Clicking 进行中 filter shows 星流UI优化 and hides recurringAutoEntry
  const kpiWorkingBtn = h.kpiButtons.find((k) => k.getAttribute('data-filter') === 'working')!;
  await h.clickEl(kpiWorkingBtn);
  const workingHtml = h.elements.get('treeContent')!.innerHTML;
  assert.match(workingHtml, /星流UI优化/);
  assert.doesNotMatch(workingHtml, /每小时安全巡检专窗/);

  // 3. Outer card for scheduled_wait shows 定时等待 (NEVER 等待回流!), displays wait task name, NO closeOne, and collapses empty footer
  const waitCardHtml: string = h.api.renderChatItem(scheduledWaitEntry, false, null, []);
  assert.match(waitCardHtml, /class="status-chip scheduled-wait"/);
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
    assert.match(detailHtml, /截至 /);
  }

  // 5. Recurring enabled automation card shows 定时任务, NO closeOne, empty footer collapsed, and detail box shows rule
  const recurCardHtml: string = h.api.renderChatItem(recurringAutoEntry, false, null, []);
  assert.match(recurCardHtml, /class="status-chip automation-bound"/);
  assert.match(recurCardHtml, />定时任务<\/span>/);
  assert.doesNotMatch(recurCardHtml, /data-action="closeOne"|class="item-foot"/);
  const recurDetailHtml: string = h.api.buildEntryDetailHtml(recurringAutoEntry, 'hover');
  assert.match(recurDetailHtml, /class="detail-wait-box"/);
  assert.match(recurDetailHtml, /首尔安全巡检/);
  assert.match(recurDetailHtml, /FREQ=HOURLY;BYMINUTE=0/);
});

test('Hover Popover v2.16.10 component-scoped split contract & 500ms anti-regression guard: all 4 popovers stay open on hover (pointer-events: auto), title does NOT trigger hover (content .item-msg only), browse vs action feedback, 500ms open & 220/180ms hide debounce, trigger-aligned SVG beak, zero native title collisions', () => {
  // 0. Hover delay anti-regression constants (500ms open, 220ms list leave, 180ms card leave — NEVER shorten or 0ms-switch!)
  assert.match(PANEL_HTML, /const HOVER_OPEN_DELAY_MS = 500;/);
  assert.match(PANEL_HTML, /const HOVER_HIDE_LIST_LEAVE_MS = 220;/);
  assert.match(PANEL_HTML, /const HOVER_HIDE_CARD_LEAVE_MS = 180;/);
  // 1. Dedicated elevated floating shadow & seamless beak stroke tokens in BOTH light & dark themes
  assert.match(PANEL_HTML, /--popover-beak-stroke:\s*rgba\(15,\s*23,\s*42,\s*0\.14\);/);
  assert.match(PANEL_HTML, /--shadow-hover-popover:\s*0 0 0 1px rgba\(15,\s*23,\s*42,\s*0\.14\),\s*0 18px 42px/);
  const darkHoverShadowMatches = PANEL_HTML.match(/--shadow-hover-popover:\s*0 0 0 1px rgba\(255,\s*255,\s*255,\s*0\.18\),/g) || [];
  assert.equal(darkHoverShadowMatches.length, 2, 'dark --shadow-hover-popover must exist in both media-query and explicit dark theme');
  const darkBeakMatches = PANEL_HTML.match(/--popover-beak-stroke:\s*rgba\(255,\s*255,\s*255,\s*0\.18\);/g) || [];
  assert.equal(darkBeakMatches.length, 2, 'dark --popover-beak-stroke must exist in both media-query and explicit dark theme');

  // 2. Popover keeps pure --surface, elevated shadow, equal-width 3-col grid, dynamic --beak-left SVG beak (zero filter/mask)
  assert.match(PANEL_HTML, /\.hover-card\s*\{[^}]*left:\s*11px;[^}]*right:\s*11px;[^}]*background:\s*var\(--surface\);[^}]*box-shadow:\s*var\(--shadow-hover-popover\);[^}]*overflow:\s*visible;/s);
  assert.match(PANEL_HTML, /\.hover-card-scroll\s*\{[^}]*padding:\s*12px 13px;[^}]*overflow-y:\s*auto;/s);
  assert.match(PANEL_HTML, /\.hover-card-beak\s*\{[^}]*left:\s*var\(--beak-left,\s*50%\);[^}]*top:\s*-7px;/s);
  assert.match(PANEL_HTML, /\.hover-card\[data-placement="above"\]\s+\.hover-card-beak\s*\{[^}]*bottom:\s*-7px;[^}]*scaleY\(-1\);/s);
  assert.match(PANEL_HTML, /\.detail-stats\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/s);
  // All 4 split popovers stay interactive/open on hover (pointer-events: auto, NEVER pointer-events: none run-away!); browse popovers support text selection
  assert.match(PANEL_HTML, /\.hover-card\.show\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.doesNotMatch(PANEL_HTML, /\.hover-card\.show\[data-hover-part="metrics"\]/);
  assert.doesNotMatch(PANEL_HTML, /\.hover-card\.show\[data-hover-part="text"\]/);
  assert.match(PANEL_HTML, /\.hover-card\[data-hover-part="metrics"\],\s*\.hover-card\[data-hover-part="text"\]\s*\{[^}]*user-select:\s*text;/s);
  assert.doesNotMatch(PANEL_HTML, /\.hover-card-header|\.hover-card\s+\.detail-stats-primary/);

  // 3. Build rich snapshot with all 4 triggerable component types + regular non-detail status card
  const now = Date.now();
  const parentSid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const parentEntry = {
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
    title: '超长任务标题用于验证截断后才弹出完整全文轻量悬浮窗',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastMessage: '正在执行多组件分体悬浮窗改造并同步回归测试',
    updatedAt: now - 5_000,
    stateStartedAt: now - 45_000,
    sessionCreatedAt: now - 300_000,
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
  };
  const childEntry = {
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
    delegatedFromSessionId: parentSid,
    title: '分体悬浮窗样式精修',
    bucket: 'working',
    rawState: 'working',
    waitingOnChildren: false,
    lastMessage: '精修尖角定位',
    updatedAt: now - 4_000,
    contextTokens: 68_000,
    contextLevel: 'ok',
  };
  const waitEntry = {
    key: 'sub:wait-1',
    workspaceId: 'ws-bot-01',
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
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
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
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
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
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
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6',
    name: 'MacMini-05-测试',
    botName: 'MacMini-05-测试',
    project: 'Bots',
    isBot: true,
    isHome: false,
    title: '待确认项',
    bucket: 'needs_you',
    rawState: 'needs_you',
    lastMessage: '请确认是否推送生产标签 v2.16.7',
    contextTokens: 29_000,
    contextLevel: 'ok',
  };

  const h = createPanelHarness();
  h.setSnapshot({
    ...makeSampleSnapshot(),
    updatedAt: now,
    entries: [parentEntry, childEntry, waitEntry, staleEntry, interruptedEntry, needsEntry],
  });

  // 4. Outer card markup has component triggers (ONLY .metric-ctx, .card-subbar, specialized .status-chip, .item-msg; NEVER .item-title) AND zero native title="..." collisions
  const parentHtml: string = h.api.renderChatItem(parentEntry, false, null, [childEntry]);
  assert.match(parentHtml, /class="metric-ctx" data-hover-part="metrics">/);
  assert.match(parentHtml, /class="card-subbar live" data-hover-part="subtasks"/);
  assert.match(parentHtml, /class="item-title">/);
  assert.doesNotMatch(parentHtml, /class="item-title"[^>]*data-hover-part/);
  assert.match(parentHtml, /class="item-msg" data-hover-part="text">/);
  // Regular working status has NO data-hover-part="status"
  assert.doesNotMatch(parentHtml, /status-chip[^>]*data-hover-part="status"/);
  // Zero native title="..." on .metric-ctx, .card-subbar, .card-subbar-ctx, .status-chip, .item-title, .item-msg
  assert.doesNotMatch(parentHtml, /class="metric-ctx"[^>]*title=/);
  assert.doesNotMatch(parentHtml, /class="card-subbar[^"]*"[^>]*title=/);
  assert.doesNotMatch(parentHtml, /class="card-subbar-ctx[^"]*"[^>]*title=/);
  assert.doesNotMatch(parentHtml, /class="status-chip[^"]*"[^>]*title=/);
  assert.doesNotMatch(parentHtml, /class="item-title"[^>]*title=/);
  assert.doesNotMatch(parentHtml, /class="item-msg"[^>]*title=/);

  // Specialized statuses DO carry data-hover-part="status" without native title
  for (const special of [waitEntry, staleEntry, interruptedEntry, needsEntry]) {
    const sHtml: string = h.api.renderChatItem(special, false, null, []);
    assert.match(sHtml, /class="status-chip[^"]*" data-hover-part="status"/);
    assert.doesNotMatch(sHtml, /class="status-chip[^"]*"[^>]*title=/);
  }

  // 5. Runtime hover interaction tests:
  const hoverEl = h.elements.get('hoverCard')!;
  const listShellEl = h.elements.get('listShell')!;
  const cardEl = new MockElement('card-parent', 'DIV', 'tree-item', { 'data-hover-entry': 'home:parent' });
  cardEl.getBoundingClientRect = () => ({ top: 80, bottom: 162, left: 14, right: 306, width: 292, height: 82 });
  const nextSibling = new MockElement('card-next', 'DIV', 'tree-item', { 'data-hover-entry': 'sub:wait-1' });
  nextSibling.getBoundingClientRect = () => ({ top: 170, bottom: 242, left: 14, right: 306, width: 292, height: 72 });
  const prevSibling = new MockElement('card-prev', 'DIV', 'tree-item', { 'data-hover-entry': 'sub:stale-1' });
  prevSibling.getBoundingClientRect = () => ({ top: 530, bottom: 602, left: 14, right: 306, width: 292, height: 72 });
  const bottomCard = new MockElement('card-bot', 'DIV', 'tree-item', { 'data-hover-entry': 'sub:wait-1' });
  bottomCard.getBoundingClientRect = () => ({ top: 610, bottom: 690, left: 14, right: 306, width: 292, height: 80 });
  listShellEl.querySelectorAll = () => [cardEl, nextSibling, prevSibling, bottomCard];

  // (a) Hovering bare card whitespace MUST NOT open #hoverCard (cancels whole-card giant hover!)
  h.api.handleOuterCardHover({ target: cardEl, clientX: 60, clientY: 120 });
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), false);

  // (b) Hovering .metric-ctx enforces 500ms intent delay before opening metrics popover (6-tile grid, NO subtask tree, beak aligned right toward metrics!)
  const metricsEl = new MockElement('', 'SPAN', 'metric-ctx', { 'data-hover-part': 'metrics' });
  metricsEl.parent = cardEl;
  metricsEl.getBoundingClientRect = () => ({ top: 124, bottom: 142, left: 226, right: 294, width: 68, height: 18 });
  h.pendingTimers.clear();
  h.api.handleOuterCardHover({ target: metricsEl, clientX: 260, clientY: 132 });
  assert.equal(hoverEl.classList.contains('show'), false, 'initial hover MUST wait 500ms before opening');
  assert.ok(
    Array.from(h.pendingTimers.values()).some((t) => t.ms === 500),
    'initial hover MUST schedule a 500ms open timer'
  );
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), true);
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'metrics');
  assert.equal(hoverEl.getAttribute('data-placement'), 'below');
  assert.equal(hoverEl.style.left, '12px');
  assert.equal(hoverEl.style.right, '12px');
  // Beak center = (226 + 34) - 12 = 248px (pointing straight at right-side 上下文 174k!)
  assert.equal(hoverEl.style['--beak-left'], '248px');
  assert.match(hoverEl.innerHTML, /<svg class="hover-card-beak"/);
  assert.match(hoverEl.innerHTML, />会话累计<\/span>/);
  assert.match(hoverEl.innerHTML, />1\.8M<\/span>/);
  assert.match(hoverEl.innerHTML, />缓存命中<\/span>/);
  assert.match(hoverEl.innerHTML, />90%<\/span>/);
  assert.doesNotMatch(hoverEl.innerHTML, /hover-tree|detail-head|<filter|<mask|\btitle=/);

  // (b2) Moving pointer into metrics popover MUST keep it open (never vanish on hover!), and leaving hides after 180ms
  h.api.handleOuterCardHover({ target: cardEl, clientX: 250, clientY: 145 }); // stepped across card padding -> scheduled hide
  hoverEl.dispatchEvent('mouseenter', {});
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), true, 'moving pointer into metrics popover MUST keep it open');
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'metrics');
  hoverEl.dispatchEvent('mouseleave', {});
  assert.ok(
    Array.from(h.pendingTimers.values()).some((t) => t.ms === 180),
    'leaving metrics popover MUST schedule 180ms hide debounce'
  );
  h.pendingTimers.clear();

  // (c) Moving from metrics -> subtasks on same card (or across cards) MUST NOT 0ms-flash; enforces 500ms delay before switching!
  const subbarEl = new MockElement('', 'BUTTON', 'card-subbar', { 'data-hover-part': 'subtasks' });
  subbarEl.parent = cardEl;
  subbarEl.getBoundingClientRect = () => ({ top: 146, bottom: 162, left: 24, right: 296, width: 272, height: 16 });
  h.pendingTimers.clear();
  h.api.handleOuterCardHover({ target: subbarEl, clientX: 160, clientY: 154 });
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'metrics', 'MUST NOT switch at 0ms before 500ms timer fires');
  assert.ok(
    Array.from(h.pendingTimers.values()).some((t) => t.ms === 500),
    'switching to another component MUST schedule a 500ms timer'
  );
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), true);
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'subtasks');
  assert.equal(hoverEl.style['--beak-left'], '148px'); // (24 + 136) - 12 = 148
  // Sibling card top edge (170) is covered cleanly (topPx <= 168)
  assert.equal(hoverEl.style.top, '168px');
  assert.match(hoverEl.innerHTML, /class="hover-tree"/);
  assert.match(hoverEl.innerHTML, /分体悬浮窗样式精修/);
  assert.match(hoverEl.innerHTML, /data-action="focus"/);
  assert.doesNotMatch(hoverEl.innerHTML, /detail-stats|会话累计|缓存命中|\btitle=/);

  // (c2) Cross-card hover switch & leave debounce delays (500ms open, 220ms list leave, 180ms hoverCard leave)
  const crossWaitChip = new MockElement('', 'SPAN', 'status-chip', { 'data-hover-part': 'status' });
  crossWaitChip.parent = nextSibling;
  crossWaitChip.getBoundingClientRect = () => ({ top: 178, bottom: 198, left: 230, right: 296, width: 66, height: 20 });
  h.pendingTimers.clear();
  h.api.handleOuterCardHover({ target: crossWaitChip, clientX: 250, clientY: 188 });
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'subtasks', 'cross-card hover MUST NOT 0ms-flash');
  assert.ok(
    Array.from(h.pendingTimers.values()).some((t) => t.ms === 500),
    'cross-card hover MUST schedule 500ms timer'
  );
  h.pendingTimers.clear();
  listShellEl.dispatchEvent('mouseleave', {});
  assert.ok(
    Array.from(h.pendingTimers.values()).some((t) => t.ms === 220),
    'listShell mouseleave MUST use 220ms hide debounce'
  );
  h.pendingTimers.clear();
  hoverEl.dispatchEvent('mouseleave', {});
  assert.ok(
    Array.from(h.pendingTimers.values()).some((t) => t.ms === 180),
    'hoverCard mouseleave MUST use 180ms hide debounce'
  );
  h.pendingTimers.clear();

  // (d) Status pill popovers: specialized statuses open dedicated cards; regular status returns empty & does NOT open
  const statusChipRegular = new MockElement('', 'SPAN', 'status-chip', { 'data-hover-part': 'status' });
  statusChipRegular.parent = cardEl;
  assert.equal(h.api.hasStatusHoverDetail(parentEntry), false);
  assert.equal(h.api.showHoverForPart('home:parent', 'status', statusChipRegular), false);
  assert.equal(hoverEl.classList.contains('show'), false);

  const waitChip = new MockElement('', 'SPAN', 'status-chip', { 'data-hover-part': 'status' });
  waitChip.parent = bottomCard;
  waitChip.getBoundingClientRect = () => ({ top: 618, bottom: 638, left: 230, right: 296, width: 66, height: 20 });
  assert.equal(h.api.showHoverForPart('sub:wait-1', 'status', waitChip), true);
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'status');
  assert.equal(hoverEl.getAttribute('data-placement'), 'above');
  assert.match(hoverEl.innerHTML, /class="detail-wait-box"/);
  assert.match(hoverEl.innerHTML, /等待发版完成后回归/);
  assert.doesNotMatch(hoverEl.innerHTML, /detail-stats|hover-tree|\btitle=/);

  const staleHoverHtml: string = h.api.buildHoverPopoverHtml(staleEntry, 'status');
  const intHoverHtml: string = h.api.buildHoverPopoverHtml(interruptedEntry, 'status');
  const needsHoverHtml: string = h.api.buildHoverPopoverHtml(needsEntry, 'status');
  assert.match(staleHoverHtml, /class="detail-stale-box"[\s\S]*复制恢复命令[\s\S]*run_abc[\s\S]*task_xyz/);
  assert.match(intHoverHtml, /class="detail-status-box interrupted"[\s\S]*上游模型连接超时/);
  assert.match(needsHoverHtml, /class="detail-status-box needs_you"[\s\S]*请确认是否推送生产标签 v2\.16\.7/);
  // Strict zero-stacked-tooltip guard: NO native title="..." anywhere inside ANY of the 4 hover popover parts!
  for (const hHtml of [
    h.api.buildHoverPopoverHtml(parentEntry, 'metrics'),
    h.api.buildHoverPopoverHtml(parentEntry, 'subtasks'),
    h.api.buildHoverPopoverHtml(parentEntry, 'text'),
    h.api.buildHoverPopoverHtml(waitEntry, 'status'),
    staleHoverHtml,
    intHoverHtml,
    needsHoverHtml,
  ]) {
    assert.ok(hHtml.length > 0);
    assert.doesNotMatch(hHtml, /\btitle=/, 'Hover popover MUST contain ZERO native title attributes to prevent stacked browser tooltips');
  }

  // (e) Content-only fulltext popover: hovering .item-title NEVER opens popover; hovering .item-msg opens ONLY when truncated after 500ms!
  h.api.hideHoverCard();
  const titleElNoHover = new MockElement('', 'SPAN', 'item-title');
  titleElNoHover.parent = cardEl;
  titleElNoHover.textContent = parentEntry.title;
  titleElNoHover.clientWidth = 140;
  titleElNoHover.scrollWidth = 310;
  h.pendingTimers.clear();
  h.api.handleOuterCardHover({ target: titleElNoHover, clientX: 80, clientY: 96 });
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), false, 'hovering .item-title MUST NEVER open fulltext popover');
  assert.equal(h.api.canTriggerHoverPart(parentEntry, 'text', cardEl, titleElNoHover), false, 'canTriggerHoverPart(text) MUST reject .item-title');

  const shortMsgEl = new MockElement('', 'DIV', 'item-msg', { 'data-hover-part': 'text' });
  shortMsgEl.parent = cardEl;
  shortMsgEl.textContent = '已完成';
  shortMsgEl.clientWidth = 240;
  shortMsgEl.scrollWidth = 60;
  h.pendingTimers.clear();
  h.api.handleOuterCardHover({ target: shortMsgEl, clientX: 80, clientY: 112 });
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), false, 'non-truncated .item-msg MUST NOT open fulltext popover');

  const truncatedMsgEl = new MockElement('', 'DIV', 'item-msg', { 'data-hover-part': 'text' });
  truncatedMsgEl.parent = cardEl;
  truncatedMsgEl.textContent = parentEntry.lastMessage;
  truncatedMsgEl.clientWidth = 220;
  truncatedMsgEl.scrollWidth = 380;
  truncatedMsgEl.getBoundingClientRect = () => ({ top: 106, bottom: 124, left: 26, right: 246, width: 220, height: 18 });
  h.pendingTimers.clear();
  h.api.handleOuterCardHover({ target: truncatedMsgEl, clientX: 120, clientY: 114 });
  assert.equal(hoverEl.classList.contains('show'), false, 'content hover MUST wait 500ms before opening');
  assert.ok(
    Array.from(h.pendingTimers.values()).some((t) => t.ms === 500),
    'content hover MUST schedule 500ms timer'
  );
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), true, 'truncated .item-msg MUST open fulltext popover after 500ms');
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'text');
  assert.match(hoverEl.innerHTML, /class="detail-fulltext-title"[^>]*>超长任务标题用于验证截断后才弹出完整全文轻量悬浮窗<\/div>/);
  assert.match(hoverEl.innerHTML, /class="detail-fulltext-body"[^>]*>正在执行多组件分体悬浮窗改造并同步回归测试<\/div>/);
  assert.doesNotMatch(hoverEl.innerHTML, /detail-stats|hover-tree|\btitle=/);

  // Moving pointer into fulltext popover MUST keep it open for reading/copying
  h.api.handleOuterCardHover({ target: cardEl, clientX: 80, clientY: 112 });
  hoverEl.dispatchEvent('mouseenter', {});
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), true, 'moving pointer into fulltext popover MUST keep it open');
  assert.equal(hoverEl.getAttribute('data-hover-part'), 'text');
  hoverEl.dispatchEvent('mouseleave', {});
  h.flushTimers();
  assert.equal(hoverEl.classList.contains('show'), false);

  h.api.hideHoverCard();
  assert.equal(hoverEl.classList.contains('show'), false);
  assert.equal(hoverEl.getAttribute('data-placement'), null);
  assert.equal(hoverEl.getAttribute('data-hover-part'), null);
});

test('Outer card v2.16.7 single-context meta row: Bot name + Context only, no 3-col grid/dividers/2-row fallback, blank when missing context, hover popover retains all metrics', () => {
  assert.match(PANEL_HTML, /\.metric-ctx\s*\{[^}]*display:\s*inline-flex;[^}]*font-variant-numeric:\s*tabular-nums;/s);
  assert.doesNotMatch(PANEL_HTML, /\.card-metrics-group|\.metric-slot|@media\s*\(max-width:\s*304px\)/);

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
    title: '极简外层卡片与悬浮窗完整指标回归测试',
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

  // Outer card shows Bot name + Context ONLY (critical tier preserved); total token & hit rate stay hidden
  const lowHitHtml: string = h.api.renderChatItem(lowHitCritical, false, null, []);
  assert.match(lowHitHtml, /class="meta-seg actor"[^>]*>04-功能开发⚙️<\/span>/);
  assert.match(lowHitHtml, /class="metric-ctx"[^>]*><span class="metric-k">上下文<\/span><span class="ctx-num critical">262k<\/span><\/span>/);
  assert.doesNotMatch(lowHitHtml, /8\.7M|28%|27%|>总<|>命中<|card-metrics-group|metric-slot/);

  // Hover popover retains ALL detailed metrics (total token / cache hit rate / turn cost / duration / turns)
  const hoverEl = h.elements.get('hoverCard')!;
  const anchor = new MockElement('card-low', 'DIV', 'tree-item', { 'data-hover-entry': 'sub:low-hit' });
  anchor.getBoundingClientRect = () => ({ top: 80, bottom: 150, left: 14, right: 306, width: 292, height: 70 });
  h.api.showHoverForEntry('sub:low-hit', anchor);
  assert.equal(hoverEl.classList.contains('show'), true);
  assert.match(hoverEl.innerHTML, />本次耗时<\/span>/);
  assert.match(hoverEl.innerHTML, />上下文<em class="detail-stat-flag">超红线<\/em><\/span>/);
  assert.match(hoverEl.innerHTML, />262k<\/span>/);
  assert.match(hoverEl.innerHTML, />6 轮<\/span>/);
  assert.match(hoverEl.innerHTML, />本轮消耗<\/span>/);
  assert.match(hoverEl.innerHTML, />171k<\/span>/);
  assert.match(hoverEl.innerHTML, />缓存命中<\/span>/);
  assert.match(hoverEl.innerHTML, /class="detail-stat-val hit-low">27%<\/span>/);
  assert.match(hoverEl.innerHTML, />会话累计<\/span>/);
  assert.match(hoverEl.innerHTML, />8\.7M<\/span>/);
  assert.match(hoverEl.innerHTML, /总命中 28%/);
  h.api.hideHoverCard();

  // Compacted card renders 上下文 已压缩
  const compactHtml: string = h.api.renderChatItem(compactNoTok, false, null, []);
  assert.match(compactHtml, /class="meta-seg actor"[^>]*>01-招财💰<\/span>/);
  assert.match(compactHtml, /class="metric-ctx"[^>]*><span class="metric-k">上下文<\/span><span class="ctx-num compact">已压缩<\/span><\/span>/);

  // Missing / 0 / NaN / null context omits .metric-ctx cleanly (NEVER renders 0 / 0k / NaN in .item-meta-row)
  for (const emptyCtxEntry of [noCtxZero, noCtxNaN, noCtxNull]) {
    const emptyCtxHtml: string = h.api.renderChatItem(emptyCtxEntry, false, null, []);
    const metaMatch = emptyCtxHtml.match(/<div class="item-meta-row">([\s\S]*?)<\/div>/);
    assert.ok(metaMatch, `Expected .item-meta-row for ${emptyCtxEntry.key}`);
    assert.match(metaMatch[1], /class="meta-seg actor"/);
    assert.doesNotMatch(metaMatch[1], /metric-ctx|ctx-num|上下文|0k|NaN|undefined/);
  }
});

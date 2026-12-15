// 用内存控件和可控时钟执行实际 delivery.js 轮询与恢复逻辑，无浏览器、网络或真实等待。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const controls = new Map();
const noop = () => {};
function makeNode() {
  const attrs = new Map();
  const el = {
    value: '',
    textContent: '',
    hidden: false,
    disabled: false,
    checked: false,
    open: false,
    max: 1,
    value: 0,
    title: '',
    href: '',
    dataset: {},
    classList: {
      _set: new Set(),
      toggle(cls, force) {
        if (force === undefined) {
          if (this._set.has(cls)) this._set.delete(cls);
          else this._set.add(cls);
        } else if (force) this._set.add(cls);
        else this._set.delete(cls);
      },
      add(cls) { this._set.add(cls); },
      remove(cls) { this._set.delete(cls); },
      contains(cls) { return this._set.has(cls); },
    },
    contains: () => false,
    closest: () => makeNode(),
    querySelector: () => makeNode(),
    querySelectorAll: () => [],
    addEventListener: noop,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k); },
    removeAttribute(k) { attrs.delete(k); },
    append: noop,
    replaceChildren: noop,
    focus: noop,
    scrollTo: noop,
    createTHead() { return {insertRow: () => makeNode()}; },
    createTBody() { return {insertRow: () => makeNode()}; },
    insertRow() { return makeNode(); },
    insertCell() { return makeNode(); },
    showModal() { this.open = true; },
    close() { this.open = false; },
  };
  return el;
}

function $(id) {
  if (!controls.has(id)) controls.set(id, makeNode());
  return controls.get(id);
}

const project = {
  id: 'proj-1',
  name: 'Demo',
  path: '/workspace/demo',
  writable: true,
  source: {indexed_files: 10},
  analysis: {scope: 'selected'},
  pages: [
    {id: 'p1', title: '首页', path: '/', selected: true, document: '# 首页', brief_revision: 'r1'},
  ],
  artifacts: [
    {id: 'a1', page_id: 'p1', filename: 'a1.png', approved: true},
  ],
};

let clock = 0;
const ws = {
  language: 'zh',
  project,
  config: {ai_configured: true},
  implementation: undefined,
  implementationView: 'diff',
  implementationFile: 0,
  implementationBusy: false,
  implementationOperation: undefined,
  implementationReceipt: undefined,
  implementationRecoveryEnabled: false,
  implementationGenerationIssue: undefined,
  implementationLookup: undefined,
  implementationStartedAt: 0,
  longWaitKind: '',
  longWaitTimer: undefined,
};

const views = {
  workspace: {
    projectSourceState: () => 'readable',
    serverModelConfigured: () => true,
    projectAccessLabel: writable => writable ? '可写' : '只读',
    renderAvailability: noop,
    renderWorkspace: noop,
    deliveryGuide: () => '',
  },
};

const env = vm.createContext({
  $, ws, views,
  conflictErrors: new WeakMap(),
  confirmedImplementationScopes: new Map([[project.id, JSON.stringify([project.path, 'selected', undefined, ['p1']])]]),
  onImplementationReview: () => false,
  implementationOpened: new WeakMap(),
  relayReady: () => false,
  notice: (el, msg) => { el.textContent = msg; el.classList.remove('hidden'); },
  tr: zh => zh,
  enc: encodeURIComponent,
  json: (method, body) => ({method, body}),
  frontloomConfirm: async () => true,
  startLongWait: noop,
  stopLongWait: noop,
  node: (tag, text = '') => Object.assign(makeNode(), {tag, textContent: text}),
  button: (text, action) => Object.assign(makeNode(), {textContent: text, onclick: action}),
  run: async (_, action) => action(),
  briefDrafts: new Map(),
  briefKey: (pid, pageId) => `${pid}:${pageId}`,
  specPageState: () => ['ready', '已保存'],
  chooseSpecPage: noop,
  inventoryBusy: () => false,
  selectDesignTarget: noop,
  setDesignInspector: noop,
  setDesignMode: noop,
  setDesignScenario: noop,
  isCurrentApproval: () => true,
  imageURL: () => '/img',
  previewImage: noop,
  pageDesigns: () => project.artifacts,
  designVersionName: () => '第 1 版',
  renderArtifacts: noop,
  reviewBriefVersion: rev => rev || '—',
  document: {
    body: {dataset: {workspaceStage: 'write'}},
    activeElement: null,
    querySelectorAll: () => [],
  },
  location: {hash: '#implementation'},
  Date: {now: () => clock, parse: Date.parse},
  AbortSignal: {timeout: ms => ({ms})},
  DOMException,
  setInterval: () => 1,
  clearInterval: noop,
  setTimeout: (fn, ms = 0) => {
    if (ms >= 300000) return 999; // skip long-wait banner timer in unit test
    clock += ms;
    Promise.resolve().then(fn);
    return 1;
  },
  clearTimeout: noop,
  api: async () => ({status: 'idle'}),
});

const deliverySource = fs.readFileSync(`${__dirname}/../frontloom/static/delivery.js`, 'utf8')
  .replace(/^import[\s\S]*?;\s*$/gm, '')
  .replace(/^export\s*\{[\s\S]*?\};\s*$/gm, '');
vm.runInContext(deliverySource, env);

const validProposal = {
  token: 'tok-1',
  diff: '--- a/index.html\n+++ b/index.html\n@@ -1 +1 @@\n-<main>A</main>\n+<main>B</main>',
  validation: {checked: ['index.html'], skipped: []},
  coverage: [{page_id: 'p1', title: '首页', component: 'main', summary: 'ok', consistency: 'ok', files: 'index.html', conflicts: []}],
};

(async () => {
  // 1. 超过 300 次轮询（350 次 running）绝不误报 unknown，最终拿到 ready 方案
  let pollCount = 0;
  const progressEvents = [];
  env.api = async path => {
    assert.equal(path, '/implementation/proj-1/jobs');
    pollCount += 1;
    if (pollCount <= 350) {
      return {status: 'running', alive: true, completed: Math.min(7, Math.floor(pollCount / 50)), total: 8, active: 3, eta_seconds: 120};
    }
    return {status: 'ready', proposal: validProposal};
  };
  const proposalAfter350 = await vm.runInContext('waitForImplementation(ws.project, s => _events.push(s))', Object.assign(env, {_events: progressEvents}));
  assert.equal(pollCount, 351);
  assert.equal(proposalAfter350.token, 'tok-1');
  assert.equal(progressEvents.length, 350);

  // 2. 短暂网络抖动（连续 5 次失败后第 6 次恢复 running 再 ready）不中断、不误报
  let flakyStep = 0;
  const flakyStates = [];
  env.api = async () => {
    flakyStep += 1;
    if (flakyStep <= 5) throw new TypeError('Failed to fetch');
    if (flakyStep === 6) return {status: 'running', alive: true, completed: 4, total: 8, active: 2};
    return {status: 'ready', proposal: validProposal};
  };
  const recovered = await vm.runInContext('waitForImplementation(ws.project, s => _flaky.push(s.status))', Object.assign(env, {_flaky: flakyStates}));
  assert.equal(recovered.token, 'tok-1');
  assert.deepEqual(flakyStates, ['reconnecting', 'reconnecting', 'reconnecting', 'reconnecting', 'reconnecting', 'running']);

  // 3. 连续 6 次网络失联 -> 抛出 unknown，随后点击「查询后台任务」恢复 running -> ready
  let lostCount = 0;
  env.api = async () => {
    lostCount += 1;
    throw new TypeError('Network lost');
  };
  await assert.rejects(
    () => vm.runInContext('waitForImplementation(ws.project, () => {})', env),
    err => err.kind === 'unknown',
  );
  assert.equal(lostCount, 6);

  // 模拟用户处于 unknown 状态并点击「查询后台任务」无缝恢复
  ws.implementation = undefined;
  ws.implementationGenerationIssue = {id: 'proj-1', kind: 'unknown'};
  let restoreStep = 0;
  env.api = async () => {
    restoreStep += 1;
    if (restoreStep === 1) return {status: 'running', alive: true, completed: 6, total: 8, active: 2, eta_seconds: 60};
    if (restoreStep === 2) return {status: 'running', alive: true, completed: 7, total: 8, active: 1, eta_seconds: 30};
    return {status: 'ready', proposal: validProposal};
  };
  await vm.runInContext('restoreImplementation("proj-1", true)', env);
  assert.equal(ws.implementation?.token, 'tok-1');
  assert.equal(ws.implementationGenerationIssue, undefined);
  assert.equal(restoreStep, 3);

  // 4. 后台真报错（status=failed）准确携带 detail 且不误判为 unknown
  ws.implementation = undefined;
  ws.implementationGenerationIssue = undefined;
  env.api = async () => ({status: 'failed', detail: '文本模型返回 HTTP 503，上游服务不可用。'});
  await vm.runInContext('restoreImplementation("proj-1", true)', env);
  assert.equal(ws.implementationGenerationIssue?.kind, 'model');
  assert.match($('planError').textContent, /文本模型/);
  assert.equal($('planCheckJob').hidden, true);

  // 5. 停止中（stopping）平滑过渡到已停止（cancelled），不误报 service 或 unknown
  let stopStep = 0;
  env.api = async () => {
    stopStep += 1;
    if (stopStep <= 2) return {status: 'stopping'};
    return {status: 'cancelled'};
  };
  await assert.rejects(
    () => vm.runInContext('waitForImplementation(ws.project, () => {})', env),
    err => err.kind === 'cancelled',
  );
  assert.equal(stopStep, 3);

  console.log('IMPLEMENTATION_POLLING_OK');
})().catch(error => {
  console.error(error);
  process.exit(1);
});

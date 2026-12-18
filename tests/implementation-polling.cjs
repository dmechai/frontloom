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
    children: [],
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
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
  onImplementationReview: () => true,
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
  Date: class MockDate extends Date {
    static now() { return clock; }
  },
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
const core = fs.readFileSync(`${__dirname}/../frontloom/static/core.js`, 'utf8');
vm.runInContext(core.slice(core.indexOf('class UserError'), core.indexOf('async function api(')), env);
const renderSource = fs.readFileSync(`${__dirname}/../frontloom/static/render-result.js`, 'utf8')
  .replace(/^import .*;|^export .*;/gm, '');
vm.runInContext(renderSource, env);
vm.runInContext(deliverySource, env);
const passed = {status:'passed',version:'v1',proof:{protocol:4},pages:[{page_id:'p1',entry:'index.html',status:'passed',issues:[]}]};
const written = {source_state:'written',task_id:'write-task',render_check:passed};
const state = {task_id:'write-task',source_state:'written',preview_state:'unchanged'};
const nodes = el => [el,...el.children.flatMap(nodes)];
const control = (root,text) => nodes($(root)).find(n => n.textContent === text);
const draw = () => vm.runInContext('renderHandoff()',env);

const validProposal = {
  token: 'tok-1', render_check:passed,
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

  // A stale backend can keep reporting new heartbeats/stages, not extend a model call.
  const before = clock;
  let polls = 0;
  env.api = async (path, opts) => {
    assert.ok(opts.signal.ms <= 15000);
    assert.ok(++polls < 305);
    return {status:'running', alive:true, heartbeat_at:clock, stage:`phase-${polls}`,
      total:7, completed:0, model_call_id:'same', model_remaining_ms:600000};
  };
  await assert.rejects(vm.runInContext('waitForImplementation(ws.project)', env), err => err.kind === 'unknown');
  assert.equal(clock - before, 600000);
  const resumed = clock;
  env.api = async () => ({status:'running', stage:'model_request', model_call_id:'resumed', model_remaining_ms:3000});
  await assert.rejects(vm.runInContext('waitForImplementation(ws.project)', env), err => err.kind === 'unknown');
  assert.equal(clock - resumed, 5000);
  const sequential = clock;
  env.api = async () => {
    const elapsed = clock - sequential;
    if (elapsed >= 700000) return {status:'ready', proposal:validProposal};
    return {status:'running', total:2, model_call_id:elapsed < 400000 ? 'first' : 'second', model_remaining_ms:600000};
  };
  assert.equal((await vm.runInContext('waitForImplementation(ws.project)', env)).token, 'tok-1');
  env.api = async () => ({status:'unknown', reason:'result_unknown'});
  await assert.rejects(vm.runInContext('waitForImplementation(ws.project)', env), err => err.kind === 'result_unknown');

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
  env.api = async path => {
    if (path.endsWith('/delivery-state')) return {source_state:'unchanged'};
    restoreStep += 1;
    if (restoreStep === 1) return {status: 'running', alive: true, completed: 6, total: 8, active: 2, eta_seconds: 60};
    if (restoreStep === 2) return {status: 'running', alive: true, completed: 7, total: 8, active: 1, eta_seconds: 30};
    return {status: 'ready', proposal: validProposal};
  };
  await vm.runInContext('restoreImplementation("proj-1", true)', env);
  assert.equal(ws.implementation?.token, 'tok-1');
  assert.equal(ws.implementationGenerationIssue, undefined);
  assert.equal(restoreStep, 3);

  // 失败任务仅保留类别；首次轮询、自动恢复和手动查询都不得显示旧记录里的原始异常。
  ws.implementation = undefined;
  ws.implementationGenerationIssue = undefined;
  const batchState = {status:'failed', reason:'result_unknown', batch_id:'abcdef123', completed:1, total:4,
    pages:[{id:'p1',title:'首页',state:'saved'}, {id:'p2',title:'接入',state:'unknown'},
      {id:'p3',title:'设置',state:'checking'}, {id:'p4',title:'列表',state:'failed'}],
    auto_repair:true, shared_file_policy:'include_shared', uncertain:true};
  env.api = async () => batchState;
  await vm.runInContext('restoreImplementation("proj-1", true)', env);
  assert.equal(ws.implementationGenerationIssue.kind, 'result_unknown');
  assert.equal($('planCheckJob').hidden, false);
  assert.match($('planError').textContent, /已暂存 1\/4.*接入：结果未知.*设置：校验中.*列表：未通过/);
  for (const ids of [[], ['p2'], ['p3'], ['p3','p4'], ['p2','p4'], ['p4']]) {
    assert.equal(vm.runInContext(`onlyFailedPages(ws.implementationGenerationIssue.batch, ${JSON.stringify(ids)})`, env),
      ids.length === 1 && ids[0] === 'p4');
  }
  assert.doesNotMatch($('planError').textContent, /图片/);
  assert.equal(vm.runInContext("implementationFailureKind({detail:'文本模型响应超时（524）'})", env), 'result_unknown');
  ws.implementationGenerationIssue = undefined;
  env.api = async () => ({status: 'failed', detail: '文本模型返回 HTTP 503，上游服务不可用。'});
  await vm.runInContext('restoreImplementation("proj-1", true)', env);
  assert.equal(ws.implementationGenerationIssue?.kind, 'model');
  assert.match($('planError').textContent, /文本模型/);
  assert.equal($('planCheckJob').hidden, true);
  const leak = /HTTP|503|upstream|endpoint|https:|FastAPI|\.layout-error/i;
  for (const [cause, kind] of [['The upstream relay rejected the complete source context', 'model'], ['校验失败', 'validation']]) {
    const detail = `${cause}: HTTP 503 FastAPI .layout-error endpoint https://example.invalid\ntrace`;
    env.api = async () => ({status: 'failed', detail});
    await assert.rejects(vm.runInContext('waitForImplementation(ws.project, () => {})', env),
      err => err.kind === kind && !leak.test(err.message));
    for (const manual of [false, true]) {
      ws.implementationGenerationIssue = undefined;
      await vm.runInContext(`restoreImplementation('proj-1', ${manual})`, env);
      assert.equal(ws.implementationGenerationIssue.kind, kind);
      assert.doesNotMatch(JSON.stringify(ws.implementationGenerationIssue), leak);
      assert.match($('planError').textContent, /模型|校验/);
      assert.doesNotMatch($('planError').textContent + $('implementationFeedback').textContent, leak);
    }
    env.api = async () => { throw new Error(detail); };
    ws.implementationRecoveryEnabled = true;
    await $('restoreWriteBack').onclick();
    assert.match($('implementationFeedback').textContent, /恢复写回失败/);
    assert.doesNotMatch($('implementationFeedback').textContent, leak);
    ws.implementationRecoveryEnabled = false;
  }

  for (const [reason, expected] of [['side_track', /首页：副列.*窄屏/], ['local_visibility', /首页：无法确认局部显隐/], ['unsafe_presentation', /首页：布局/], [undefined, /布局/]]) {
    env.api = async () => ({status:'failed', reason, page_id:'p1', detail:'发现高风险布局、越界样式或功能锚点变更。HTTP 503'});
    await assert.rejects(vm.runInContext('waitForImplementation(ws.project, () => {})', env),
      err => err.kind === (reason || 'unsafe_presentation') && err.pageId === 'p1');
    for (const manual of [true, false]) {
      await vm.runInContext(`restoreImplementation('proj-1', ${manual})`, env);
      assert.match($('planError').textContent, expected);
      assert.doesNotMatch($('planError').textContent, /服务连接|HTTP|503/);
    }
  }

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

  // 6. 后台恢复带完整 basis 且服务端验证通过 -> 解锁「写入项目源码…」主按钮且展示依据
  const verifiedBasis = {
    basis: 'hash-1',
    project_path: project.path,
    scope: 'selected',
    target_page: null,
    shared_revision: '',
    source_version: 'src-v1',
    page_ids: ['p1'],
    designs: ['a1'],
    pages: [{id: 'p1', title: '首页', path: '/', brief_revision: 'r1', artifact_id: 'a1'}],
  };
  ws.implementation = undefined;
  ws.implementationGenerationIssue = undefined;
  env.api = async () => ({
    status: 'ready',
    proposal: {...validProposal, token: 'tok-verified', basis: verifiedBasis, verification: {valid: true, reason: null}},
  });
  await vm.runInContext('restoreImplementation("proj-1", false)', env);
  assert.equal(ws.implementation?.token, 'tok-verified');
  assert.equal(ws.implementation?.invalid, undefined);
  assert.equal($('applyImplementation').disabled, false);
  assert.equal($('applyImplementation').textContent, '写入项目源码…');
  assert.equal($('planResultState').textContent, '已生成');
  assert.match($('implementationReviewTarget').textContent, /首页/);

  // 7. 恢复放行后，若前端再改动简报版本 -> 立即拦截并禁用写回按钮
  project.pages[0].brief_revision = 'r2';
  vm.runInContext('renderHandoff()', env);
  assert.equal(ws.implementation?.invalid, 'designs');
  assert.equal($('applyImplementation').disabled, true);
  assert.match($('implementationFreshness').textContent, /功能文档或确认稿已变更/);
  project.pages[0].brief_revision = 'r1';

  // 8. 后台恢复真正过期的方案（scope / designs / source / unverified）-> 准确拦截并禁用写回按钮
  for (const [reason, pattern] of [
    ['scope', /改动范围已变更/],
    ['designs', /功能文档或确认稿已变更/],
    ['source', /项目源码在方案生成后已变化/],
    ['unverified', /无法核实它所依据的确认稿/],
  ]) {
    ws.implementation = undefined;
    env.api = async () => ({
      status: 'ready',
      proposal: {...validProposal, token: `tok-${reason}`, basis: reason === 'unverified' ? undefined : verifiedBasis, verification: {valid: false, reason}},
    });
    await vm.runInContext('restoreImplementation("proj-1", false)', env);
    assert.equal(ws.implementation?.invalid, reason);
    assert.equal($('applyImplementation').disabled, true);
    assert.match($('implementationFreshness').textContent, pattern);
  }

  // 9. 部署引导状态：环境未启用（8795）vs 部署服务未就绪 vs 已启用写回前 vs 已启用写回后
  ws.implementation = undefined;
  ws.deliveryOwner = undefined;
  ws.implementationReceipt = undefined;
  project.deployment = {enabled: false, configured: false, worker_ready: false, reason: 'disabled'};
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  assert.equal($('implementationDeployStatus').dataset.state, 'disabled');
  assert.match($('implementationDeployStatus').textContent, /当前环境未启用在线部署/);

  // 即使历史回执残留旧 token，未启用部署环境下也不得露出部署按钮
  ws.implementationReceipt = {at: '2026-12-15T12:00:00Z', files: ['index.html'], pages: [{title: '首页'}], deployment_token: 'stale-tok'};
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  assert.match($('implementationDeployStatus').textContent, /当前环境未启用在线部署/);

  // 半开状态（队列目录未就绪）
  project.deployment = {enabled: false, configured: true, worker_ready: false, reason: 'worker_unavailable'};
  draw();
  assert($('deployImplementation').disabled, '旧回执不能直接部署');
  Object.assign(ws.implementationReceipt,written);
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), false);
  assert.match($('implementationDeployStatus').textContent, /部署服务未就绪/);

  // 已启用部署（如 8794）：写回前明确告知写回完成后出现部署按钮
  ws.implementationReceipt = undefined;
  project.deployment = {enabled: true, configured: true, worker_ready: true, reason: 'ready'};
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  assert.equal($('implementationDeployStatus').dataset.state, 'pending');
  assert.match($('implementationDeployStatus').textContent, /写回源码后即可部署/);

  // 已启用部署：写回成功后展示部署按钮与就绪提示
  ws.implementationReceipt = {...written, at:'2026-12-15T12:00:00Z', files: ['index.html'], pages: [{title: '首页'}], deployment_token: 'live-tok'};
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), false);
  assert.equal($('deployImplementation').disabled, false);
  assert.equal($('implementationDeployStatus').dataset.state, 'ready');
  assert.match($('implementationDeployStatus').textContent, /目标服务器/);
  assert.equal($('deployImplementation').textContent, '部署到目标服务器');
  project.source_mode = 'scratch';
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  assert.match($('implementationDeployStatus').textContent, /分析/);
  project.source_mode = 'server';

  ws.implementationReceipt.render_check = {...passed, status:'minor', version:'minor-v1',
    pages:[{page_id:'p1',status:'minor',issues:[{status:'minor',code:'weight'}]}]};
  project.deployment = {target:'8795-static', preview_url:'/preview/static123456/', worker_ready:true, enabled:true};
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), false, 'minor visual differences must not block deployment');
  assert.match($('implementationDeployStatus').textContent, /独立静态项目的预览/);

  ws.implementationReceipt.render_check = passed;
  project.deployment = {target: '8795', worker_ready: true, enabled: false};
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  assert.match($('implementationDeployStatus').textContent, /旧回执/);
  ws.implementationReceipt.preview_hashes = {'frontloom/static/style.css': 'hash'};
  project.deployment.status = 'failed';
  vm.runInContext('renderHandoff()', env);
  assert.match($('implementationDeployStatus').textContent, /未切换版本/);
  assert.equal($('deployImplementation').textContent, '重试部署');
  project.deployment.status = 'succeeded';
  vm.runInContext('renderHandoff()', env);
  assert.equal($('openDeployment').classList.contains('hidden'), false);
  assert.match($('implementationDeployStatus').textContent, /部署完成/);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  project.deployment = {target: '8795', worker_ready: true, enabled: false,
    review: {fingerprint: 'approved', hashes: {'frontloom/static/style.css': 'verified'}}};
  vm.runInContext('renderHandoff()', env);
  assert.equal($('deployImplementation').textContent, '部署并刷新');
  assert($('deployImplementation').disabled, '历史复核不能绕过体检');
  project.deployment = {target:'8795',worker_ready:true,enabled:true};
  ws.implementationReceipt.deployment_token = 'signed';
  draw();
  const calls = [];
  env.api = async (path, options) => {
    calls.push(path);
    if (path.endsWith('/deploy')) {
      assert.equal(options.body.token, 'signed');
      return {job: 'release'};
    }
    if (path === '/deployments/release') return {status: 'succeeded'};
    if (path.endsWith('/delivery-state')) return state;
    throw Error('不应请求额外授权');
  };
  const pending = $('deployImplementation').onclick();
  assert.equal($('deployImplementation').disabled, true);
  assert.equal($('deployImplementation').textContent, '正在部署…');
  await $('deployImplementation').onclick();
  await pending;
  assert.deepEqual(calls, [`/implementation/${project.id}/deploy`, '/deployments/release',`/implementation/${project.id}/delivery-state`]);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  assert.equal($('openDeployment').classList.contains('hidden'), false);
  $('openDeployment').onclick();
  assert.equal(env.location.href, '/');
  assert.equal(ws.implementationReceipt.deployment_token, 'signed');

  project.deployment.status = undefined;
  vm.runInContext('renderHandoff()', env);
  env.api = async path => path.endsWith('/delivery-state') ? state : path.endsWith('/deploy') ? {job:'retry'} : {status:'failed',error:'integrity'};
  await $('deployImplementation').onclick();
  assert.equal($('deployImplementation').textContent, '重试部署');
  assert.match($('implementationDeployStatus').textContent, /静态文件/);
  env.api = async path => path.endsWith('/delivery-state') ? state : path.endsWith('/deploy') ? {job:'retry'} : {status:'succeeded'};
  Object.defineProperty(env.location, 'href', {set() {throw Error('blocked');}, configurable:true});
  await $('deployImplementation').onclick();
  assert.equal($('openDeployment').classList.contains('hidden'), false);
  assert.equal($('deployImplementation').classList.contains('hidden'), true);
  delete env.location.href;
  project.deployment = {enabled:true, preview_url:'https://example.org/preview'};
  vm.runInContext('renderHandoff()', env);
  await $('deployImplementation').onclick();
  assert.equal(env.location.href, project.deployment.preview_url);
  const fixtures = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2],'utf8')) : {};
  const proposal = {...validProposal,projectId:project.id,basis:verifiedBasis,verification:{valid:true}};
  const images = {approved:'approved',current:{390:'mobile',1440:'wide'},before:{390:'original'}};
  for (const [status, code, label] of [['layout','narrow_primary','布局检查未通过'],['unverified','render','未验证'],['passed',null,'检查通过']]) {
    const page = {page_id:'p1',entry:'index.html',status,images,issues:code ? [{code,width:390,status,message:'HTTP 502 /root/private'}] : []};
    const report = fixtures[status] || {version:'this-version',proof:{protocol:4},status,pages:[page]};
    ws.implementation = {...proposal,render_check:report};
    draw();
    const shown = nodes($('renderResult')).map(n=>n.textContent).join(' ');
    assert(shown.includes(label),shown);
    assert.doesNotMatch(shown,/HTTP|private/);
    assert($('deployImplementation').disabled);
    if (['design','layout','unverified'].includes(status)) {
      assert($('applyImplementation').hidden && $('applyImplementation').disabled);
      $('applyImplementation').onclick(); assert(!$('implementationConfirm').open);
      assert(nodes($('renderResult')).find(n=>n.tag==='details').open);
      assert(!control('renderResult','接受差异并继续'));
    }
    if (status === 'unverified') {
      assert.match(shown,/隔离浏览器/); assert.doesNotMatch(shown,/看图|走样/);
      env.api = async path => {assert(path.endsWith('/jobs/cancel'));return {status:'cancelled'};};
      await control('renderResult','保留原版').onclick();
      assert.equal(ws.implementation,undefined);
      ws.implementationGenerationIssue = undefined;
    }
  }
  for (const report of [null,{}, {...passed,pages:[]},{...passed,pages:[null]}]) {
    ws.implementation = {...proposal,render_check:report}; draw(); assert($('applyImplementation').disabled);
  }
  ws.implementation = undefined;
  env.api = async path => {assert(path.endsWith('/jobs/cancel'));return {status:'cancelled'};};
  await assert.rejects(env.withImplementationProgress('检查',async update=>{
    update({stage:'repairing',rounds:1,completed:1,total:2,pages:passed.pages});
    assert.match($('implementationProgressText').textContent,/1\/2 页.*第 1\/2 轮/);
    assert(!$('stopImplementationPlan').hidden);
    await $('stopImplementationPlan').onclick();
    return proposal;
  }),e=>e.kind==='cancelled');
  const actions = [];
  Object.assign(state,{can_restore_source:true,can_restore_preview:true,active:'preview-id',preview_state:'switched'});
  project.deployment = {target:'8795',enabled:true};
  env.api = async (path,options) => {
    if (path.endsWith('/delivery-state')) return {...state};
    actions.push([path.split('/').pop(),options.body.token]);
    if (path.endsWith('/restore-source')) Object.assign(state,{source_state:'restored',can_restore_source:false});
    else Object.assign(state,{preview_state:'restored',can_restore_preview:false});
    return {};
  };
  await env.refreshDelivery(project);
  await $('restoreSource').onclick();
  assert.match($('sourceResult').textContent,/已恢复/); assert.match($('previewResult').textContent,/已切换/);
  assert($('deployImplementation').disabled);
  await $('restorePreview').onclick();
  assert.match($('previewResult').textContent,/已回滚/);
  assert.deepEqual(actions,[['restore-source','write-task'],['restore-preview','preview-id']]);
  console.log('IMPLEMENTATION_POLLING_OK');
})().catch(error => {
  console.error(error);
  process.exit(1);
});

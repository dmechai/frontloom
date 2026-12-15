// 验证页面简报批量与单页重新生成的全场景前端交互（入口去重、弹窗保护、无源码、互斥与恢复）。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const controls = new Map();
const noop = () => {};
function makeNode(tag = 'div', text = '', cls = '') {
  const el = {
    tagName: String(tag).toUpperCase(),
    localName: String(tag).toLowerCase(),
    className: cls,
    value: '',
    textContent: text,
    title: '',
    hidden: false,
    disabled: false,
    readOnly: false,
    checked: false,
    children: [],
    dataset: {},
    attributes: {},
    classList: {
      set: new Set(cls.split(/\s+/).filter(Boolean)),
      toggle(name, force) { force === undefined ? (this.set.has(name) ? this.set.delete(name) : this.set.add(name)) : (force ? this.set.add(name) : this.set.delete(name)); },
      add(name) { this.set.add(name); },
      remove(name) { this.set.delete(name); },
      contains(name) { return this.set.has(name); },
    },
    contains: () => false,
    closest: () => makeNode(),
    querySelector: () => null,
    querySelectorAll(selector) {
      const out = [];
      const walk = item => {
        for (const child of item.children || []) {
          if ((selector === 'button' && child.localName === 'button')
            || (selector === 'input' && child.localName === 'input')
            || (selector === '[data-brief-control]' && child.dataset?.briefControl)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    addEventListener: noop,
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k]; },
    append(...items) { this.children.push(...items.filter(Boolean)); },
    prepend(...items) { this.children.unshift(...items.filter(Boolean)); },
    replaceChildren(...items) { this.children = items.filter(Boolean); },
    focus: noop,
    setSelectionRange: noop,
    get firstElementChild() { return this.children[0]; },
  };
  return el;
}
function $(id) {
  if (!controls.has(id)) {
    const el = makeNode('div');
    el.id = id;
    controls.set(id, el);
  }
  return controls.get(id);
}
const node = (tag, text = '', cls = '') => makeNode(tag, text, cls);

const ws = {
  language: 'zh',
  project: null,
  config: {ai_configured: true},
  sharedBriefDrafts: new Map(),
  pageBriefBatchBusy: false,
  pageBriefBatchMode: '',
  pageBriefBatchOptions: undefined,
  pageBriefBatchProgress: '',
  pageBriefBatchCompleted: 0,
  pageBriefBatchTotal: 0,
  implementationBusy: false,
  generating: false,
};

let sourceState = 'readable';
let dialogCalls = [];
let dialogResponse = {confirmed: true, mode: 'rewrite', checked: false};
let confirmCalls = [];
let confirmResponse = true;
const apiCalls = [];

const views = {
  workspace: {
    renderAvailability: () => run(`$('briefsEditor').firstElementChild?.refreshBrief?.(); renderPageBriefBatch();`),
    renderWorkspace: noop,
    openProject: data => { ws.project = data; },
    projectSourceState: () => sourceState,
    projectAccessLabel: writable => writable ? '可写' : '只读',
    scratchProject: () => ws.project?.source_mode === 'scratch',
    noSourceLabel: () => '无源码',
    updateBriefsNavigation: noop,
  },
  delivery: {
    implementationText: (id, text) => { $(id).textContent = text; },
    renderHandoff: noop,
    handoffApproval: () => false,
  },
  design: {
    pageDesigns: id => (ws.project?.artifacts || []).filter(item => item.page_id === id),
    isCurrentApproval: item => Boolean(item?.approved),
    hasCurrentDesign: () => false,
    renderDesignTargets: noop,
    selectDesignTarget: noop,
  },
};

const storage = new Map();
const env = vm.createContext({
  $, ws, views, node,
  window: makeNode(),
  document: {
    body: makeNode(),
    activeElement: null,
    createElement: tag => makeNode(tag),
  },
  location: {hash: '#spec'},
  sessionStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  },
  AbortController,
  requestAnimationFrame: fn => fn(),
  crypto: require('node:crypto').webcrypto,
  notice: (el, msg) => { el.textContent = msg; },
  frontloomConfirm: async msg => { confirmCalls.push(msg); return confirmResponse; },
  frontloomChoiceDialog: async opts => { dialogCalls.push(opts); return typeof dialogResponse === 'function' ? dialogResponse(opts) : dialogResponse; },
  relayReady: () => false,
  tr: zh => zh,
  enc: encodeURIComponent,
  json: (method, body) => ({method, body}),
  api: async (path, options) => {
    apiCalls.push({path, options});
    return apiHandler(path, options);
  },
  Date,
  setInterval: noop,
  clearInterval: noop,
  setTimeout: fn => fn(),
  AbortSignal: {timeout: ms => ({ms})},
});
let apiHandler = async () => ({});
const run = code => vm.runInContext(code, env);
const core = fs.readFileSync(`${__dirname}/../frontloom/static/core.js`, 'utf8');
run(core.slice(core.indexOf('class UserError'), core.indexOf('async function api(')));

for (const name of ['inventory', 'briefs']) {
  run(fs.readFileSync(`${__dirname}/../frontloom/static/${name}.js`, 'utf8')
    .replace(/^import [^;]+;/gm, '').replace(/^export [^;]+;/gm, ''));
}
run('renderInventoryNext = () => {}; renderInventoryStatus = () => {};');

function findByControl(root, prefix) {
  return root.querySelectorAll('[data-brief-control]').find(el => el.dataset.briefControl.startsWith(prefix));
}

(async () => {
  // 1. O1: 仅入选 1 页 -> 隐藏批量区，右侧放开单页重生成
  ws.project = {
    id: 'p1', source_mode: 'server',
    analysis: {on_demand: true, inventory_confirmed: true, design_brief: '共享方向', design_brief_stale: true},
    pages: [{id: 'a', title: '首页', path: '/a', selected: true, analysis_status: 'ready', document: '旧稿', document_origin: 'manual'}],
    artifacts: [{id: 'd1', page_id: 'a', approved: true}],
  };
  run(`briefFocus.set('p1', 'a'); renderPages();`);
  assert.equal($('specBatchActions').hidden, true);
  const editor1 = $('briefsEditor').firstElementChild;
  const draft1 = findByControl(editor1, 'draft:');
  assert.equal(draft1.hidden, false);
  assert.equal(draft1.textContent, '重新生成本页简报');
  assert.equal(draft1.disabled, false);

  // 2. O2 & O3: 入选 >= 2 页，全缺稿 vs 部分有稿 vs 全部有稿的按钮显隐与防重复
  ws.project.pages = [
    {id: 'a', title: '首页', path: '/a', selected: true, analysis_status: 'ready', document: ''},
    {id: 'b', title: '列表', path: '/b', selected: true, analysis_status: 'ready', document: ''},
  ];
  run('renderPageBriefBatch()');
  assert.equal($('specBatchActions').hidden, false);
  assert.equal($('draftMissingPageBriefs').hidden, false);
  assert.equal($('regenerateAllPageBriefs').hidden, true);

  ws.project.pages[0].document = '已有简报';
  ws.project.pages[0].document_origin = 'ai';
  run('renderPageBriefBatch()');
  assert.equal($('draftMissingPageBriefs').hidden, false);
  assert.equal($('draftMissingPageBriefs').textContent, '批量生成 1 份缺失简报');
  assert.equal($('regenerateAllPageBriefs').hidden, false);
  assert.equal($('regenerateAllPageBriefs').textContent, '批量重新生成全部（2 页）');

  ws.project.pages[1].document = '第二页人工编辑';
  // 历史老稿（无 document_origin）也应按人工编辑保护
  run('renderPageBriefBatch()');
  assert.equal($('draftMissingPageBriefs').hidden, true); // O3: 全部有稿后自动隐藏补缺按钮
  assert.equal($('regenerateAllPageBriefs').hidden, false);
  assert.match($('pageBriefCoverage').textContent, /重新生成会先核对并重读最新代码/);

  // 3. 批量重生成：弹窗勾选跳过人工编辑、自动跳过未保存草稿、仅调 1 次 /source-index/refresh 并共享 batch_id
  ws.project.pages.push({id: 'c', title: '详情', path: '/c', selected: true, analysis_status: 'ready', document: 'AI旧稿', document_origin: 'ai'});
  run(`briefDrafts.set(briefKey('p1', 'c'), '未保存手稿'); renderPageBriefBatch();`);
  dialogCalls = [];
  apiCalls.length = 0;
  dialogResponse = {confirmed: true, mode: 'rewrite', checked: true}; // 勾选跳过人工编辑页
  apiHandler = async (path, opts) => {
    if (path.endsWith('/source-index/refresh')) return {refreshed: true, indexed_files: 5, batch_id: 'batch-xyz'};
    return {document: '新版简报', document_origin: 'ai', previous_document: '已有简报', source_refreshed: true, changed_files: ['a.js']};
  };
  await $('regenerateAllPageBriefs').onclick({currentTarget: $('regenerateAllPageBriefs')});
  assert.equal(dialogCalls.length, 1);
  assert.equal(dialogCalls[0].defaultMode, 'rewrite');
  assert.ok(dialogCalls[0].warnings.some(w => w.text.includes('1 个页面有未保存草稿')));
  assert.ok(dialogCalls[0].warnings.some(w => w.text.includes('1 个页面含人工编辑内容')));
  assert.ok(dialogCalls[0].warnings.some(w => w.text.includes('共享方向'))); // design_brief_stale 轻量提醒不阻断
  assert.ok(dialogCalls[0].checkbox.label.includes('跳过这 1 个已人工编辑的页面'));

  const refreshCalls = apiCalls.filter(c => c.path.endsWith('/source-index/refresh'));
  const docCalls = apiCalls.filter(c => c.path.endsWith('/document'));
  assert.equal(refreshCalls.length, 1);
  assert.equal(docCalls.length, 1); // 仅 a 页执行（b 按勾选跳过，c 有未保存草稿自动跳过）
  assert.equal(docCalls[0].path, '/pages/p1/a/document');
  assert.equal(docCalls[0].options.body.skip_structure_scan, true);
  assert.equal(docCalls[0].options.body.batch_id, 'batch-xyz');
  assert.equal(ws.project.pages[0].document, '新版简报');
  assert.equal(ws.project.pages[1].document, '第二页人工编辑');
  assert.equal(run(`briefDrafts.get(briefKey('p1', 'c'))`), '未保存手稿');

  // 4. 单页有未保存草稿时仍可点击重生成 -> 弹窗红色警示；取消保留草稿，确认覆盖并清空草稿
  run(`briefFocus.set('p1', 'c'); renderPages();`);
  const editorC = $('briefsEditor').firstElementChild;
  const draftC = findByControl(editorC, 'draft:');
  assert.equal(draftC.disabled, false);
  dialogCalls = [];
  dialogResponse = {confirmed: false, mode: 'rewrite', checked: false};
  await draftC.onclick();
  assert.ok(dialogCalls[0].warnings.some(w => w.tone === 'danger' && w.text.includes('丢弃这些未保存内容')));
  assert.equal(run(`briefDrafts.get(briefKey('p1', 'c'))`), '未保存手稿');

  dialogResponse = {confirmed: true, mode: 'refine', checked: false};
  apiCalls.length = 0;
  apiHandler = async () => ({document: '精修后新稿', document_origin: 'ai', previous_document: 'AI旧稿', source_refreshed: false, changed_files: []});
  await draftC.onclick();
  assert.equal(apiCalls[0].options.body.mode, 'refine');
  assert.equal(run(`briefDrafts.has(briefKey('p1', 'c'))`), false);
  assert.equal(ws.project.pages[2].document, '精修后新稿');
  assert.equal(ws.project.pages[2].previous_document, 'AI旧稿');

  // 5. 恢复上一版：有未保存修改时也可点击（需确认），载入编辑框并提示点击保存生效
  run(`renderPages();`);
  const editorC2 = $('briefsEditor').firstElementChild;
  const textareaC = findByControl(editorC2, 'text:');
  const restoreC = findByControl(editorC2, 'restore:');
  assert.equal(restoreC.hidden, false);
  assert.equal(restoreC.textContent, '恢复上一版');
  textareaC.value = '临时未保存改动';
  textareaC.oninput();
  assert.equal(restoreC.disabled, false);
  confirmCalls = [];
  confirmResponse = true;
  await restoreC.onclick();
  assert.equal(confirmCalls.length, 1);
  assert.match(confirmCalls[0], /丢弃未保存修改/);
  assert.equal(textareaC.value, 'AI旧稿');
  assert.match(run(`inventoryBriefNotices.get(briefKey('p1', 'c'))`), /已载入上一版，请点击「保存本页简报」生效/);

  // 6. 并发互斥（D4a 批量出图 / D4b 实现方案 / S3a 目录不可读）
  ws.project.plan_run = {status: 'generating'};
  run('renderPages(); renderPageBriefBatch();');
  assert.equal($('regenerateAllPageBriefs').disabled, true);
  assert.match($('pageBriefCoverage').textContent, /批量出图运行中/);
  assert.equal(findByControl($('briefsEditor').firstElementChild, 'draft:').disabled, true);
  assert.equal(findByControl($('briefsEditor').firstElementChild, 'save:').disabled, true);

  ws.project.plan_run = null;
  ws.implementationBusy = true;
  run('renderPages(); renderPageBriefBatch();');
  assert.equal($('regenerateAllPageBriefs').disabled, true);
  assert.match($('pageBriefCoverage').textContent, /实现方案生成或写入进行中/);

  ws.implementationBusy = false;
  sourceState = 'unreadable';
  run('renderPages(); renderPageBriefBatch();');
  assert.equal($('regenerateAllPageBriefs').disabled, true);
  assert.equal($('specSourceRecoveryLink').hidden, false);
  assert.match($('pageBriefCoverage').textContent, /项目源码目录当前不可读/);

  // 7. S4 无源码模式：全程不出现"重读最新代码"字样，含人工编辑默认选中 refine
  sourceState = 'scratch';
  ws.project = {
    id: 'p-scratch', source_mode: 'scratch',
    analysis: {inventory_confirmed: true, design_brief: '无源码共享方向'},
    pages: [
      {id: 's1', title: '页面1', selected: true, document: '手写稿', document_origin: 'manual'},
      {id: 's2', title: '页面2', selected: true, document: '手写稿2', document_origin: 'manual'},
    ],
    artifacts: [],
  };
  run(`briefFocus.set('p-scratch', 's1'); renderPages(); renderPageBriefBatch();`);
  assert.doesNotMatch($('pageBriefCoverage').textContent, /代码/);
  dialogCalls = [];
  dialogResponse = {confirmed: false};
  await $('regenerateAllPageBriefs').onclick({currentTarget: $('regenerateAllPageBriefs')});
  assert.equal(dialogCalls[0].defaultMode, 'refine');
  assert.doesNotMatch(dialogCalls[0].message, /代码/);
  for (const mode of dialogCalls[0].modes) {
    assert.doesNotMatch(mode.label + mode.description, /代码/);
  }

  // 8. 入口零重复（右侧编辑区仅有 3 个动作）+ 批量部分失败与「仅重试 K 份失败项」续跑
  const editorS = $('briefsEditor').firstElementChild;
  const actionControls = editorS.querySelectorAll('[data-brief-control]')
    .map(el => el.dataset.briefControl.split(':')[0])
    .filter(kind => ['draft', 'restore', 'save'].includes(kind));
  assert.deepEqual(actionControls, ['draft', 'restore', 'save']);

  dialogResponse = {confirmed: true, mode: 'rewrite', checked: false};
  apiCalls.length = 0;
  let failOnce = true;
  apiHandler = async path => {
    if (path.includes('/s2/') && failOnce) {
      failOnce = false;
      throw new Error('模拟单页失败');
    }
    return {document: '批量成功新稿', document_origin: 'ai', previous_document: '手写稿', source_refreshed: false, changed_files: []};
  };
  await $('regenerateAllPageBriefs').onclick({currentTarget: $('regenerateAllPageBriefs')});
  assert.equal($('specRetryBatch').hidden, false);
  assert.equal($('specRetryBatch').textContent, '仅重试 1 份失败项');
  apiCalls.length = 0;
  await $('specRetryBatch').onclick({currentTarget: $('specRetryBatch')});
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].path, '/pages/p-scratch/s2/document');
  assert.equal($('specRetryBatch').hidden, true);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

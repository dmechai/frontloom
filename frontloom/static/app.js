const $ = id => document.getElementById(id);
let language = localStorage.getItem('frontloom-lang') === 'en' ? 'en' : 'zh';
let project, config, folderStack = [], selectedFolder;
let projectConnecting = false;
let projectRequest;
let savedProjects;
let designQueuePageIds = new Set();
let designQueueKnownPageIds = new Set();
let referenceId;
let designMode = 'create';
let reviewedDesignId;
let singleDesign = false;
let approvalBusy = false;
let designFailure;
const designFailures = new Map();
let designJob;
let designInspectorReturn;
let designPreviewReturn;
let designPreviewNext;
let designPreviewId;
let designImportJob;
let generating = false;
let overview = false;
let overviewPageCount = 0;
let implementation;
let implementationView = 'diff';
let implementationFile = 0;
let implementationBusy = false;
let implementationOperation;
let implementationReceipt;
let deploymentJob;
const designCanvas = window.mountDesignCanvas($('canvasViewport'), $('artifactGrid'), $('canvasZoom'), {grid: true});
const relayFields = {relayTextBase: 'textBase', relayTextKey: 'textKey', relayImageBase: 'imageBase', relayImageKey: 'imageKey', relayTextProtocol: 'textProtocol', relayImageProtocol: 'imageProtocol'};
const relay = {};
const relayStorageKey = 'frontloom-relay';
let relayStorageAvailable = true;
try {
  const stored = localStorage.getItem(relayStorageKey);
  const previous = JSON.parse(stored ?? sessionStorage.getItem(relayStorageKey) ?? '{}');
  if (previous.base && previous.key) {
    previous.textBase = previous.imageBase = previous.base;
    previous.textKey = previous.imageKey = previous.key;
  }
  for (const key of Object.values(relayFields)) relay[key] = previous[key] || '';
  if (relay.textProtocol === 'responses') relay.textProtocol = 'openai';
  relay.imageIndependent = previous.imageIndependent === true || Boolean(previous.imageBase && previous.imageKey && (previous.imageBase !== previous.textBase || previous.imageKey !== previous.textKey));
  for (const kind of ['text', 'image']) {
    relay[`${kind}Model`] = typeof previous[`${kind}Model`] === 'string' ? previous[`${kind}Model`] : '';
    const models = previous[`${kind}Models`];
    relay[`${kind}Models`] = Array.isArray(models) ? models : [relay[`${kind}Model`]].filter(Boolean);
    const shortlist = previous[`${kind}Shortlist`];
    relay[`${kind}Shortlist`] = Array.isArray(shortlist) ? shortlist : [relay[`${kind}Model`]].filter(Boolean);
  }
  $('relayImageIndependent').checked = relay.imageIndependent;
  $('relayImageIndependentFields').classList.toggle('hidden', !relay.imageIndependent);
  if (stored === null && sessionStorage.getItem(relayStorageKey)) {
    localStorage.setItem(relayStorageKey, JSON.stringify(relay));
    sessionStorage.removeItem(relayStorageKey);
  }
} catch { /* users can still enter settings */ }
for (const [id, key] of Object.entries(relayFields)) {
  const field = $(id);
  if (relay[key]) field.value = relay[key];
  relay[key] = field.value;
}
function relayConnected(kind) {
  if (!config?.channel_configurable) return false;
  if (kind === 'image' && !relay.imageIndependent) return Boolean(relay.textBase && relay.textKey);
  return Boolean(relay[`${kind}Base`] && relay[`${kind}Key`]);
}
function relayReady(kind) {
  return relayConnected(kind) && Boolean(relay[`${kind}Model`]);
}
function relayHeaders(kind) {
  if (!kind || !relayConnected(kind)) return {};
  const prefix = `X-Frontloom-${kind}`;
  const sharedImage = kind === 'image' && !relay.imageIndependent;
  const endpointKind = sharedImage ? 'text' : kind;
  const protocol = sharedImage ? (relay.textProtocol === 'gemini' ? 'gemini' : 'openai') : relay[`${kind}Protocol`];
  const headers = {
    [`${prefix}-Base-Url`]: relay[`${endpointKind}Base`],
    [`${prefix}-Key`]: relay[`${endpointKind}Key`],
    [`${prefix}-Protocol`]: protocol,
  };
  if (relay[`${kind}Model`]) headers[`${prefix}-Model`] = relay[`${kind}Model`];
  return headers;
}
$('canvasZoomIn').onclick = designCanvas.zoomIn;
$('canvasZoomOut').onclick = designCanvas.zoomOut;
$('canvasFit').onclick = designCanvas.fit;
$('canvasFitCurrent').onclick = () => designCanvas.fitCurrent($('artifactGrid').querySelector('.selected-artifact')?.dataset.canvasId || `page:${$('designTarget').value}`);
$('canvasPan').onclick = () => $('canvasViewport').focus({preventScroll: true});
function notice(area, text) {
  area.textContent = text;
  area.classList.remove('hidden');
}
const tr = (zh, en) => language === 'zh' ? zh : en;
const enc = encodeURIComponent;

// Shared visual foundation for the workspace: calm surfaces, clear hierarchy,
// and consistent focus and status treatments across the existing workflow.
const workspaceStyles = document.createElement('style');
workspaceStyles.textContent = `
  :root {
    color-scheme: light;
    --fl-ink: #172b3d;
    --fl-muted: #63758a;
    --fl-green: #159b68;
    --fl-green-soft: #eaf7f0;
    --fl-line: #e2eaf0;
    --fl-surface: #fff;
    --fl-canvas: #f5f8fb;
    --fl-radius: 14px;
    --fl-shadow: 0 5px 20px rgba(32, 63, 83, .055);
  }
  body { color: var(--fl-ink); background: var(--fl-canvas); }
  button, input, select, textarea { font: inherit; }
  button { transition: background-color .16s ease, border-color .16s ease, box-shadow .16s ease, transform .16s ease; }
  button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible {
    outline: 3px solid rgba(21, 155, 104, .32); outline-offset: 2px;
  }
  button:not(:disabled):hover { transform: translateY(-1px); }
  :is(.page-card, .artifact, .handoff-card, .brief-editor, #pageList, #handoffGrid, #implementationReview, #implementationReceipt, #analysisSummary, #sourceStatus, #designTools, #implementationFeedback) {
    border-color: var(--fl-line); border-radius: var(--fl-radius); box-shadow: var(--fl-shadow);
  }
  .page-card, .artifact, .handoff-card, #designTools, #implementationReview, #implementationReceipt {
    background: var(--fl-surface);
  }
  .page-card { padding: 18px; margin-block: 12px; }
  .page-card > div > strong, .handoff-heading h4 { color: var(--fl-ink); }
  .page-card small, .muted, .small { color: var(--fl-muted); line-height: 1.6; }
  .current-tag { color: #08784f; background: var(--fl-green-soft); border-radius: 999px; padding: 4px 9px; }
  .review-tag { border-radius: 999px; padding: 4px 9px; }
  #sourceStatus { padding: 12px 16px; background: var(--fl-green-soft); color: #176548; }
  #analysisSummary { padding: 16px; background: var(--fl-surface); white-space: pre-wrap; line-height: 1.7; }
  textarea, input:not([type=checkbox]):not([type=radio]), select {
    border: 1px solid var(--fl-line); border-radius: 9px; background: #fff; color: var(--fl-ink);
  }
  textarea { line-height: 1.65; }
  img { max-width: 100%; }
  @media (max-width: 720px) {
    .page-card { padding: 14px; }
    #pageList, #handoffGrid { min-width: 0; }
    textarea { max-width: 100%; }
  }
`;
document.head.append(workspaceStyles);
const json = (method, data) => ({method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});

async function api(path, options = {}, relayKind) {
  const request = {...options};
  if (relayKind && (path.startsWith('/models/') || relayReady(relayKind))) request.headers = {...request.headers, ...relayHeaders(relayKind)};
  const response = await fetch(`/api${path}`, request);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof result.detail === 'string' ? result.detail : Array.isArray(result.detail) ? result.detail.map(item => item.msg).join(' ') : '';
    const errors = {
      403: detail === 'Project is outside WRITABLE_PROJECT_ROOTS or read-only.' ? tr('该项目目录未开放写入。可取消勾选后以只读方式连接。', 'This project directory is not writable. Uncheck write access to connect read-only.') : detail,
      413: tr('请选择不超过 10 MiB、2000 万像素的图片。', 'Choose an image up to 10 MiB and 20 megapixels.'),
      409: detail,
      422: tr(`无法完成操作：${detail}`, `The request was rejected: ${detail}`),
      503: detail || tr('请在页面顶部的「模型设置」填写对应渠道。', 'Configure the corresponding channel in Model settings at the top of the page.'),
    };
    const error = new Error(errors[response.status] || detail || `${response.status} ${response.statusText}` || tr('服务器返回了空错误响应。', 'The server returned an empty error response.'));
    error.status = response.status;
    throw error;
  }
  return result;
}

function node(tag, text, className) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  return el;
}
function button(text, action, className = 'quiet') {
  const el = node('button', text, className);
  el.type = 'button';
  el.onclick = () => run(el, action);
  return el;
}
async function run(control, action, errorArea = $('feedback')) {
  if (control) control.disabled = true;
  errorArea.textContent = '';
  errorArea.classList.add('hidden');
  try {
    await action();
  } catch (error) {
    errorArea.textContent = error.message;
    errorArea.classList.remove('hidden');
  } finally {
    if (control) control.disabled = false;
    renderAvailability();
  }
}
let modelSettingsReturn;
function openModelSettings(event) {
  modelSettingsReturn = event.currentTarget;
  $('modelSettings').showModal();
  $('modelSettingsClose').focus();
}
$('modelSettingsBtn').onclick = $('inventoryModelSettings').onclick = openModelSettings;
$('modelSettings').addEventListener('close', () => {
  const trigger = modelSettingsReturn;
  modelSettingsReturn = undefined;
  (trigger?.getClientRects().length ? trigger : $('modelSettingsBtn')).focus({preventScroll: true});
});
const translateModelLists = [];
const briefDrafts = new Map();
const briefFocus = new Map();
let analysisRun;
let analysisOutcome;
let briefWrite;
let sharedBriefBusy = false;
let pageBriefBatchBusy = false;
let pageBriefBatchProgress = '';
let pageBriefBatchCompleted = 0;
let pageBriefBatchTotal = 0;
const pageBriefGenerating = new Set();
let pageBriefBatchResult = '';
let pageBriefBatchOwner;
let pageSelectionBusy = false;
let sharedBriefDrafts = new Map();
let analysisAdding = false;
const briefKey = (projectId, pageId) => JSON.stringify([projectId, pageId]);
const currentAnalysisScope = () => $('analysisScope').value;
let briefsSelectedOnly = false;
let inventoryExpanded = false;
const inventoryInitialLimit = 4;
let briefsDocumentView = 'shared';
let briefsSharedEditing = true;
const inventoryEvidenceOpen = new Set();
const inventoryBriefErrors = new Map();
const lastInventoryProjectKey = 'frontloom-last-project';
function showConnectedInventory(moveFocus = false) {
  $('project').dataset.inventoryFirst = 'true';
  if (moveFocus) {
    location.hash = 'briefs';
    $('briefs').focus();
  } else updateBriefsNavigation();
}
function openInventoryBrief(pageId) {
  briefFocus.set(project.id, pageId);
  updateBriefsDocumentView('page');
  renderPages();
  renderAvailability();
  $('briefsMarkdown')?.focus();
}
function showInventoryDraft(pageId) {
  const page = project?.pages.find(item => item.id === pageId);
  const latest = page && pageDesigns(pageId).at(-1);
  if (!latest) return;
  if (page.selected && page.document?.trim()) {
    selectDesignTarget(pageId);
    previewReviewVersion(latest);
  } else previewImage(latest, `${page.title} · ${designVersionName(latest)}`);
}
function renderInventoryOverview() {
  const pages = project?.pages || [];
  const selected = pages.filter(page => page.selected);
  const picked = selected.length;
  const counts = {
    inventoryProjectName: project?.name || '—', inventoryProjectPath: project?.path || '',
    inventoryConnection: $('headerProjectState').textContent,
    inventoryFileCount: $('connectedProjectCount').textContent,
    inventoryTypeCount: project ? String(pages.length) : '—',
    inventorySelectedCount: project ? String(picked) : '—',
    inventoryProgressTypes: project?.analysis ? String(pages.length) : '—',
    inventoryProgressSelected: project ? String(picked) : '—',
    inventoryProgressBriefs: picked ? `${selected.filter(page => page.document?.trim()).length}/${picked}` : '—',
    inventoryProgressDrafts: picked ? `${selected.filter(hasCurrentDesign).length}/${picked}` : '—',
    inventoryProgressApproved: picked ? `${selected.filter(handoffApproval).length}/${picked}` : '—',
  };
  for (const [id, value] of Object.entries(counts)) if ($(id).textContent !== value) $(id).textContent = value;
  const list = $('inventoryDocumentList');
  const documents = selected.map(page => {
    const key = briefKey(project.id, page.id);
    return [page.id, page.title, inventoryBriefErrors.has(key) ? 'error' : briefDrafts.has(key) ? 'dirty' : page.document?.trim() ? 'saved' : 'empty'];
  });
  const signature = JSON.stringify([project?.id, language, documents]);
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  const labels = {error: tr('保存失败', 'Save failed'), dirty: tr('未保存', 'Unsaved'), saved: tr('已保存', 'Saved'), empty: tr('未编写', 'Not written')};
  list.replaceChildren(...documents.map(([id, title, state]) => {
    const row = node('li', '');
    const badge = node('span', labels[state], 'briefs-tally');
    badge.dataset.state = state;
    const open = node('button', tr('打开文档', 'Open brief'), 'quiet');
    open.type = 'button';
    open.setAttribute('aria-label', tr(`打开文档：${title}`, `Open brief: ${title}`));
    open.onclick = () => openInventoryBrief(id);
    row.append(node('span', title), badge, open);
    return row;
  }));
  $('inventoryDocumentsEmpty').hidden = Boolean(documents.length);
}
let briefsPreviewValue;
function updateBriefsInventoryFilter() {
  const pages = project?.pages || [];
  const selected = pages.filter(page => page.selected).length;
  $('briefsAllPages').textContent = tr(`发现的代表页面 (${pages.length})`, `Representative pages (${pages.length})`);
  $('briefsSelectedPages').textContent = tr(`已选出图页面 (${selected})`, `Selected for design (${selected})`);
  $('briefsAllPages').setAttribute('aria-pressed', String(!briefsSelectedOnly));
  $('briefsSelectedPages').setAttribute('aria-pressed', String(briefsSelectedOnly));
  const empty = briefsSelectedOnly && !selected && pages.length > 0;
  $('pageList').classList.toggle('hidden', empty);
  $('briefsFilteredEmpty').classList.toggle('hidden', !empty);
  let matches = 0;
  for (const row of $('pageList').querySelectorAll('.inventory-type')) {
    const included = !briefsSelectedOnly || row.dataset.selected === 'true';
    row.hidden = !included || (++matches > inventoryInitialLimit && !inventoryExpanded);
  }
  const more = $('inventoryMore');
  more.hidden = matches <= inventoryInitialLimit;
  more.setAttribute('aria-expanded', String(inventoryExpanded));
  more.textContent = inventoryExpanded ? tr('收起更多类型', 'Show fewer types')
    : tr(`展开更多（${matches - inventoryInitialLimit} 种类型）`, `Show more (${matches - inventoryInitialLimit} types)`);
}
$('inventoryMore').onclick = () => {
  inventoryExpanded = !inventoryExpanded;
  updateBriefsInventoryFilter();
  if (inventoryExpanded) {
    const rows = [...$('pageList').querySelectorAll('.inventory-type:not([hidden])')];
    rows[inventoryInitialLimit]?.querySelector('input:not(:disabled),button:not(:disabled)')?.focus();
  }
};
$('briefsAllPages').onclick = () => { briefsSelectedOnly = false; updateBriefsInventoryFilter(); };
$('briefsSelectedPages').onclick = () => { briefsSelectedOnly = true; updateBriefsInventoryFilter(); };
function updateBriefsDocumentView(view = briefsDocumentView, edit = briefsSharedEditing) {
  briefsDocumentView = view;
  briefsSharedEditing = edit;
  const shared = view === 'shared';
  $('briefsSharedView').setAttribute('aria-pressed', String(shared));
  $('briefsPageView').setAttribute('aria-pressed', String(!shared));
  $('briefsSharedPanel').classList.toggle('hidden', !shared);
  $('briefsPagePanel').classList.toggle('hidden', shared);
  $('briefsSharedModes').classList.toggle('hidden', !shared);
  $('briefsPreviewMode').setAttribute('aria-pressed', String(!edit));
  $('briefsEditMode').setAttribute('aria-pressed', String(edit));
  $('briefsSharedPreview').classList.toggle('hidden', edit);
  $('briefsSharedEdit').classList.toggle('hidden', !edit);
}
$('briefsSharedView').onclick = () => updateBriefsDocumentView('shared');
$('briefsPageView').onclick = () => updateBriefsDocumentView('page');
$('briefsPreviewMode').onclick = () => { updateBriefsDocumentView('shared', false); renderSharedDesignBrief(); };
$('briefsEditMode').onclick = () => { updateBriefsDocumentView('shared', true); $('sharedDesignBrief').focus(); };
function renderBriefsPreview(value) {
  const key = JSON.stringify([language, value]);
  if (key === briefsPreviewValue) return;
  briefsPreviewValue = key;
  const preview = $('briefsSharedPreview');
  preview.replaceChildren();
  if (!value.trim()) {
    preview.append(node('h4', tr('全站设计总纲', 'Shared design brief')), node('p', tr('尚无总纲。完成盘点后，可手写或让文本模型起草共同设计约束。', 'No shared brief yet. After inventory, write the common design requirements or draft them with a text model.')));
    return;
  }
  let list;
  let paragraph = [];
  let fence = '';
  let code = [];
  const flush = () => {
    if (paragraph.length) preview.append(node('p', paragraph.join('\n')));
    paragraph = [];
  };
  const appendCode = () => {
    const block = node('pre', '');
    block.append(node('code', code.join('\n')));
    preview.append(block);
    code = [];
  };
  for (const line of value.split(/\r?\n/)) {
    const marker = line.trim().match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        appendCode();
        fence = '';
      } else code.push(line);
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
    const item = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.+)$/);
    if (item) {
      flush();
      const tag = item[2] ? 'ol' : 'ul';
      if (list?.localName !== tag) {
        list = node(tag, '');
        if (item[2]) list.start = Number(item[2]);
        preview.append(list);
      }
      list.append(node('li', item[3]));
      continue;
    }
    list = undefined;
    if (marker || heading || !line.trim()) {
      flush();
      if (marker) fence = marker[1];
      if (heading) preview.append(node(heading[1].length === 1 ? 'h4' : 'h5', heading[2]));
    } else paragraph.push(line);
  }
  if (fence) appendCode();
  flush();
  const grouped = document.createDocumentFragment();
  let group;
  for (const child of [...preview.childNodes]) {
    if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'H4') {
      group = node('details', '', 'briefs-summary-group');
      group.open = false;
      const summary = node('summary', child.textContent);
      group.append(summary);
      grouped.append(group);
    } else if (group) group.append(child);
    else grouped.append(child);
  }
  preview.replaceChildren(grouped);
}
function renderBriefsNext() {
  const selected = project?.pages.filter(page => page.selected) || [];
  const ready = selected.filter(page => page.document?.trim() && !briefDrafts.has(briefKey(project.id, page.id))).length;
  const shared = Boolean(project?.analysis?.design_brief?.trim() && !sharedBriefDrafts.has(project.id));
  const hasPages = Boolean(project?.pages.length);
  const help = !project ? tr('先接入项目，再选择盘点范围。', 'Connect a project, then choose the inventory scope.')
    : !hasPages ? tr('先盘点源码，或手动补充页面。', 'Inventory the source or add a page manually.')
    : !selected.length ? tr('核对源码证据，并勾选需要设计的页面。', 'Review the source evidence and select pages for design.')
    : !shared ? tr('先保存共享设计总纲及其修改，再准备入选页面的功能文档。', 'Save the shared design brief and any edits before preparing selected page briefs.')
    : ready < selected.length ? tr(`${ready}/${selected.length} 份入选页面文档已保存，请补齐后进入设计队列。`, `${ready}/${selected.length} selected page briefs saved. Complete them before continuing to the design queue.`)
    : tr('已选页面的功能文档与全站总纲已保存，可进入设计阶段。', 'The selected page briefs and shared design brief are saved. Continue to design.');
  if ($('briefsNextHelp').textContent !== help) $('briefsNextHelp').textContent = help;
  const next = $('briefsContinue');
  if (shared && selected.length && ready === selected.length) {
    next.href = '#design';
    next.removeAttribute('aria-disabled');
  } else {
    next.removeAttribute('href');
    next.setAttribute('aria-disabled', 'true');
  }
}
const inventoryBusy = () => analysisRun?.id === project?.id && Boolean(analysisRun);
function updateAnalysisScope() {
  const single = currentAnalysisScope() === 'single';
  $('targetPage').disabled = !single;
  $('targetPage').required = single;
  $('inventoryTargetFields').hidden = !single;
  $('briefsTargetHelp').textContent = single
    ? tr('填写路径或页面名称；其他页面仅供一致性参考。', 'Enter a route or page name. Other pages are references for consistency.')
    : tr('切换到单页模式后填写。', 'Switch to single-page mode to enter a target.');
  $('analysisNotes').required = single;
  $('analysisNotesLabel').textContent = single ? tr('目标描述（必填）', 'Redesign goal (required)') : tr('分析要求（可选）', 'Analysis instructions (optional)');
  $('analysisNotesHelp').textContent = single ? tr('写明这一个页面的专属目标、要改的组件或状态；AI 会以此作为修改要求，并参考其他页面保持整体一致。', 'Describe the goals, components, or states specific to this page. AI will treat this as the requested change and use other pages only for consistency.') : tr('描述希望 AI 在查找代表性页面时考虑的用户目标或流程。', 'Describe a user goal or journey for AI to consider when finding representative pages.');
  $('analysisNotes').placeholder = single ? tr('例如：只调整商品详情页；突出价格和规格选择，把加入购物车按钮固定在移动端底部。', 'Example: Change only product details; emphasize price and options, and pin Add to cart to the bottom on mobile.') : tr('例如：检查用户能否跨页面完成查找商品、加入购物车，并从错误状态恢复。', 'For example: Check whether users can find a product, add it to a cart, and recover from errors across multiple pages.');
}
$('analysisScope').onchange = () => {
  updateAnalysisScope();
  if (currentAnalysisScope() === 'single') $('analysisNotes').closest('details').open = true;
  renderAvailability();
};
$('targetPage').oninput = $('analysisNotes').oninput = renderAvailability;
updateAnalysisScope();
function updateBriefsNavigation() {
  const navs = ['inventoryNav', 'specNav', 'designNav', 'reviewNav', 'implementationNav'];
  for (const id of navs) $(id).removeAttribute('aria-current');
  const hash = location.hash;
  const stage = ['#project', '#connectPanel', '#projectHistory'].includes(hash) || (!project && !hash) ? 'setup'
    : ['#briefsSharedPanel', '#briefsPagePanel'].includes(hash) ? 'spec'
      : ['#design-review', '#designPageReview', '#orphanDesignArchive'].includes(hash) ? 'review'
        : ['#design', '#designPanel', '#canvasViewport'].includes(hash) ? 'design'
          : ['#implementation', '#handoff', '#implementationReview'].includes(hash) ? 'write' : 'inventory';
  document.body.dataset.workspaceStage = stage;
  const reviewStage = location.hash === '#design-review' || location.hash === '#designPageReview' || location.hash === '#orphanDesignArchive';
  $('designTitle').textContent = reviewStage ? tr('审阅设计稿', 'Review designs') : tr('设计稿画布', 'Design canvas');
  $('designTitle').dataset.en = reviewStage ? 'Review designs' : 'Design canvas';
  $('designNextTitle').textContent = reviewStage ? tr('下一步：生成代码', 'Next: Generate code') : tr('下一步：审阅设计稿', 'Next: Review designs');
  $('designNextHelp').textContent = reviewStage ? tr('确认所选页面的最新版后，即可进入代码方案生成。', 'Approve the latest design for each selected page before generating code.') : tr('逐页查看设计稿并确认最新版，确认后进入审阅阶段。', 'Review each draft and approve the latest version to continue.');
  $('designNextLink').href = reviewStage ? '#implementation' : '#design-review';
  $('designNextLink').lastChild.textContent = reviewStage ? tr('前往生成代码 ', 'Generate code ') : tr('前往审阅 ', 'Go to review ');
  const navId = {inventory: 'inventoryNav', spec: 'specNav', design: 'designNav', review: 'reviewNav', write: 'implementationNav'}[stage];
  if (navId) $(navId).setAttribute('aria-current', 'location');
  const pages = project?.pages || [];
  const selected = pages.filter(page => page.selected);
  const readyBriefs = selected.filter(page => page.document?.trim()).length;
  const designs = selected.filter(hasCurrentDesign).length;
  const approved = selected.filter(page => project?.artifacts?.some(item => item.page_id === page.id && isCurrentApproval(item))).length;
  const states = {
    inventoryStageStatus: !project ? tr('未开始', 'Not started') : project.analysis ? tr('完成', 'Complete') : tr('进行中', 'In progress'),
    specStageStatus: !project || !selected.length ? tr('未开始', 'Not started') : project.analysis?.design_brief?.trim() && readyBriefs === selected.length ? tr('完成', 'Complete') : tr('进行中', 'In progress'),
    designStageStatus: designs === selected.length && selected.length ? tr('完成', 'Complete') : designs || project?.artifacts?.length ? tr('进行中', 'In progress') : tr('未开始', 'Not started'),
    reviewStageStatus: approved === selected.length && selected.length ? tr('完成', 'Complete') : designs ? tr('待审阅', 'Awaiting review') : tr('未开始', 'Not started'),
    writeStageStatus: implementationReceipt ? tr('完成', 'Complete') : implementation ? tr('待审阅', 'Awaiting review') : tr('未开始', 'Not started'),
  };
  for (const [id, text] of Object.entries(states)) if ($(id).textContent !== text) $(id).textContent = text;
}
window.addEventListener('hashchange', updateBriefsNavigation);
updateBriefsNavigation();

function renderAvailability() {
  const textOk = Boolean(config?.ai_configured) || relayReady('text');
  const imageAvailable = Boolean(config?.ai_configured) || relayReady('image');
  const nextHelp = !project
    ? tr('连接仓库后，可进入「盘点与文档」。', 'Connect a repository to continue to Inventory & Docs.')
    : !textOk
      ? tr('文本模型未就绪，暂不能自动盘点；仍可进入下一步手动补充页面。', 'The text model is not ready for automated inventory. You can still continue and add pages manually.')
      : !imageAvailable
        ? tr('可继续盘点与编写文档。图片模型未就绪，请前往模型设置配置后再生成；导入已有图片是可选操作。', 'Continue inventory and briefs. Configure an image model in Model settings before generating; importing existing images is optional.')
        : tr('进入「盘点与文档」，选择盘点范围并核对源码证据。', 'Open Inventory & Docs to choose a scope and review source evidence.');
  $('projectNextHelp').textContent = nextHelp;
  $('activeTextModel').parentElement.classList.toggle('hidden', !project || !relayReady('text'));
  $('activeImageModel').parentElement.classList.toggle('hidden', !relayReady('image'));
  const imageOk = Boolean(config?.ai_configured) || relayReady('image');
  for (const [kind, title, ready] of [['text', tr('文本', 'Text'), textOk], ['image', tr('图片', 'Image'), imageOk]]) {
    const state = !config ? tr('状态未知', 'Status unknown') : ready ? tr('已就绪', 'Ready') : !relayConnected(kind) ? tr('缺少渠道', 'Channel missing') : tr('未选模型', 'No model selected');
    const model = relayReady(kind) ? relay[`${kind}Model`] : config?.ai_configured ? tr('服务端配置', 'Server configuration') : '';
    const header = $(`${kind}HeaderStatus`);
    const symbol = $(`${kind}StateSymbol`);
    const pill = $(`${kind}ModelPill`);
    const headerText = tr(`${title}：${state}`, `${title}: ${state}`);
    if (header.textContent !== headerText) header.textContent = headerText;
    if ($(`${kind}State`).textContent !== state) $(`${kind}State`).textContent = state;
    if (pill.textContent !== model) pill.textContent = model;
    pill.classList.toggle('hidden', !model);
    header.dataset.ready = symbol.dataset.ready = String(ready);
    const mark = ready ? '✓' : config ? '!' : '…';
    if (symbol.textContent !== mark) symbol.textContent = mark;
  }
  $('modelEditable').classList.toggle('hidden', !config?.channel_configurable);
  const source = !config
    ? tr('尚未确认配置来源。请关闭对话框并检查工作台连接。', 'The configuration source is not yet known. Close this dialog and check the workspace connection.')
    : !config.channel_configurable
      ? tr('当前使用服务端配置。此部署不允许在浏览器中编辑渠道或获取模型列表；需要启用功能、切换模型或恢复连接时，请联系管理员。', 'This deployment uses server configuration. Browser editing and model discovery are disabled. Contact your administrator to enable a capability, switch models, or restore access.')
      : config.ai_configured
        ? tr('此部署允许在浏览器中配置渠道。未就绪的浏览器渠道将使用服务端配置。', 'This deployment allows browser configuration. Channels that are not ready in the browser fall back to server settings.')
        : tr('此部署允许在浏览器中配置渠道。设置会自动保存；图片可复用文本渠道并使用不同的模型。', 'This deployment allows browser configuration. Changes save automatically, and images can reuse the text channel with a different model.');
  if ($('modelConfigSource').textContent !== source) $('modelConfigSource').textContent = source;
  const textHint = $('textModelHint');
  textHint.classList.toggle('hidden', !project || textOk);
  $('inventoryModelSettings').classList.toggle('hidden', !project || textOk);
  $('inventorySharedModelHelp').textContent = project && !textOk ? tr('生成总纲需要文本模型；可在页头的模型设置中配置。', 'Generating the shared brief requires a text model. Configure it in Model settings.') : '';
  textHint.dataset.ready = String(textOk);
  const textMessage = textOk ? tr('文本模型可用，可进行源码盘点与文档起草。', 'Text model ready for source inventory and brief drafting.') : config?.channel_configurable
    ? tr('文本模型未就绪。请检查模型设置；仍可手写、编辑和保存文档。', 'The text model is not ready. Check Model settings. You can still write, edit, and save briefs.')
    : tr('文本模型未就绪。请联系管理员；仍可手写、编辑和保存文档。', 'The text model is not ready. Contact your administrator. You can still write, edit, and save briefs.');
  if (textHint.textContent !== textMessage) textHint.textContent = textMessage;
  const designScopeCount = project?.pages.filter(page => page.selected).length || 0;
  const projectScope = project?.analysis?.scope === 'single' ? tr('单页修改', 'Single-page change') : project?.analysis?.scope === 'full' ? tr('全量重设计', 'Whole frontend') : '';
  $('designProjectContext').textContent = project ? [tr(`当前项目：${project.name}`, `Project: ${project.name}`), projectScope, tr(`已选 ${designScopeCount} 页`, `${designScopeCount} selected`)].filter(Boolean).join(' · ') : tr('尚未连接项目', 'No project connected');
  $('designQuickActions').classList.toggle('hidden', !project);
  $('designTextState').textContent = textOk ? tr('文本：可用', 'Text: ready') : tr('文本：未就绪', 'Text: unavailable');
  $('designModelState').textContent = imageOk ? tr('✓ 图片模型已就绪', '✓ Image model ready') : tr('图片生成未就绪', 'Image generation unavailable');
  $('designModelState').dataset.ready = String(imageOk);
  $('imageModelHint').classList.toggle('hidden', !project || imageOk);
  $('imageModelHint').textContent = config?.channel_configurable
    ? tr('生图暂不可用。请在「模型设置」配置图片渠道和模型后再生成；导入已有图片是可选操作。', 'Generation is unavailable. Configure the image channel and model in Model settings; importing existing images is optional.')
    : tr('生图暂不可用，请联系管理员配置图片模型；导入已有图片是可选操作。', 'Generation is unavailable. Contact your administrator to configure an image model; importing existing images is optional.');
  $('relayStatus').classList.toggle('hidden', !config?.channel_configurable);
  const storage = relayStorageAvailable
    ? tr('配置已保存在此浏览器。清空输入框可删除对应配置。', 'Settings are saved in this browser. Clear a field to remove its saved value.')
    : tr('浏览器无法保存配置，当前页面仍可使用。', 'This browser could not save your settings. They still work on this page.');
  if ($('relayStatus').textContent !== storage) $('relayStatus').textContent = storage;
  if (!designScopeCount) $('canvasEmpty').textContent = tr('尚未选择设计页面。请在「页面与文档」勾选页面。', 'No design pages selected. Choose pages in Pages and briefs.');
  for (const draft of $('briefsEditor').querySelectorAll('[data-draft-brief]')) draft.disabled = !textOk || !project?.analysis?.design_brief?.trim() || inventoryBusy() || Boolean(briefWrite) || sharedBriefBusy || pageBriefBatchBusy;
  renderPageBriefBatch();
  renderPageSelectionActions();
  const hasSharedBrief = Boolean(project?.analysis?.design_brief?.trim());
  const canGenerate = imageOk && hasSharedBrief;
  const pageNotes = $('designNotes').value.trim();
  const selectedPage = project?.pages.find(page => page.id === $('designTarget').value);
  const missingNotes = designMode === 'refine' && !referenceId && !$('designNotes').value.trim();
  const sharedStyleText = project?.analysis?.design_system?.mood || project?.analysis?.design_brief || '';
  const styleTokens = sharedStyleText.toLowerCase().match(/#[0-9a-f]{3,8}|\b(?:minimal|playful|formal|warm|冷淡|简约|活泼|正式|温暖|克制|渐变|圆角)\b/g) || [];
  const conflictTokens = pageNotes.toLowerCase().match(/#[0-9a-f]{3,8}|\b(?:minimal|playful|formal|warm|冷淡|简约|活泼|正式|温暖|克制|渐变|圆角)\b/g) || [];
  const conflicts = conflictTokens.filter(token => styleTokens.includes(token));
  $('designStyleSummary').textContent = hasSharedBrief ? tr(`全局总纲生效；本页补充仅影响「${selectedPage?.title || ''}」，旧稿不会自动重绘。`, `The shared brief applies globally; these notes affect only “${selectedPage?.title || ''}”. Existing drafts are not redrawn.`) : tr('先保存全局总纲；本页说明仅作为当前页面补充。', 'Save the shared brief first; these notes are limited to this page.');
  $('designStyleConflict').classList.toggle('hidden', !conflicts.length);
  $('designStyleConflict').textContent = conflicts.length ? tr(`可能与总纲中的风格关键词冲突：${[...new Set(conflicts)].join('、')}。请明确本页是否作为例外继续。`, `Possible style conflict with shared brief: ${[...new Set(conflicts)].join(', ')}. Explicitly treat this page as an exception before continuing.`) : '';
  $('generateBtn').disabled = !project || !canGenerate || generating || missingNotes || (designMode === 'refine' && !referenceId) || !Boolean(selectedPage?.selected && selectedPage.document?.trim()) || Boolean(conflicts.length);
  $('sharedBriefDesignHint').textContent = hasSharedBrief
    ? tr('使用已保存的共享总纲和逐页功能文档。缺少功能文档时，先调用文本模型起草。', 'Uses the saved shared brief and each page’s brief. A text model drafts missing page briefs first.')
    : tr('请先在「页面与功能文档」生成或保存共享设计总纲，再开始生图。', 'Draft or save the shared design brief in Pages and briefs before generating images.');
  $('sharedBriefDesignHint').classList.toggle('warning', !hasSharedBrief);
  const singleScope = currentAnalysisScope() === 'single';
  const targetNeeded = singleScope && (!$('targetPage').value.trim() || !$('analysisNotes').value.trim());
  const operationBusy = Boolean(analysisRun || briefWrite || sharedBriefBusy || pageBriefBatchBusy || pageSelectionBusy || analysisAdding);
  $('analyzeBtn').disabled = !project || projectConnecting || !textOk || targetNeeded || operationBusy;
  $('analyzeBtn').setAttribute('aria-busy', String(inventoryBusy()));
  $('analysisScope').disabled = inventoryBusy();
  $('targetPage').disabled = !singleScope || inventoryBusy();
  $('analysisNotes').readOnly = inventoryBusy();
  const blocker = !project ? tr('连接项目后可盘点。', 'Connect a project to start an inventory.')
    : projectConnecting || operationBusy ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
      : targetNeeded ? tr('单页模式需要目标页面及改版描述。', 'Single-page mode requires a target and a redesign goal.') : '';
  if ($('inventoryBlocker').textContent !== blocker) $('inventoryBlocker').textContent = blocker;
  renderInventoryOverview();
  renderBriefsNext();
  const retry = designFailure?.projectId === project?.id && designFailure?.pageId === selectedPage?.id && designFailure?.baseId === referenceId;
  $('generateBtn').textContent = generating ? tr('正在生成…', 'Generating…') : retry ? tr('重试生图', 'Retry generation') : designMode === 'refine' ? tr('按参考图细修', 'Refine reference') : tr('生成设计稿', 'Generate design');
  $('saveDesignNotes').disabled = !selectedPage || $('designNotes').value === (selectedPage.design_notes || '');
  const hasTarget = Boolean(selectedPage?.selected && selectedPage.document?.trim());
  $('generateBtn').disabled = !project || !canGenerate || generating || missingNotes || (designMode === 'refine' && !referenceId) || !Boolean(selectedPage?.selected && selectedPage.document?.trim());
  const importing = Boolean(designImportJob);
  $('importDesign').disabled = !hasTarget || importing;
  $('designInspectorImport').disabled = !hasTarget || importing;
  const importScope = importing ? tr(`正在导入：${designImportJob.title}`, `Importing: ${designImportJob.title}`)
    : hasTarget ? tr(`导入目标：${selectedPage.title} · 将新增版本，无需图片模型。`, `Import into ${selectedPage.title} as a new version. No image model needed.`)
      : selectedPage ? tr(`导入前请保存「${selectedPage.title}」的功能文档。`, `Save the functional brief for “${selectedPage.title}” before importing.`)
        : tr('请先选择要导入图片的页面。', 'Select a page to import an image into.');
  for (const id of ['designImportScope', 'designInspectorImportHelp']) {
    if ($(id).textContent !== importScope) $(id).textContent = importScope;
  }
  $('regenerateCurrentDesign').classList.toggle('hidden', !selectedPage || !pageDesigns(selectedPage.id).length);
  $('regenerateCurrentDesign').disabled = generating || !canGenerate || !hasTarget;
  const pending = pendingDesignPages();
  $('batchDesign').disabled = generating || pageSelectionBusy || !canGenerate || !pending.length || (!textOk && pending.some(page => !page.document?.trim()));
  $('designQueueCount').textContent = tr(`${pending.length} 页待补稿`, `${pending.length} ${pending.length === 1 ? 'page' : 'pages'} to fill`);
  $('batchDesign').textContent = tr(`为队列生图（${pending.length} 页）`, `Generate queued designs (${pending.length})`);
  $('designBatchHelp').textContent = !imageOk ? $('imageModelHint').textContent
    : !textOk && pending.some(page => !page.document?.trim()) ? tr('部分队列页面缺少文档。请手动补齐或配置文本模型。', 'Some queued pages lack a brief. Save them manually or configure a text model.')
      : generating ? tr('已有生图任务，请等待完成。', 'Wait for the current design task to finish.')
        : pending.length ? pending.map(page => page.title).join(tr('、', ', ')) : tr('当前队列没有缺少当前稿的页面。', 'No queued pages need a current draft.');
  $('designProviderNotice').textContent = designProviderNotice();
  $('designModeHelp').textContent = designMode === 'create'
    ? tr('从零生成：不会发送底稿标识。', 'Create from scratch: no reference ID will be sent.')
    : referenceId ? tr('细修模式已选择底稿。', 'Refinement mode has a reference selected.')
      : tr('细修模式需要先选择或导入底稿。', 'Choose or import a reference before refining.');
  $('designGenerateHelp').textContent = !hasTarget ? tr('请先保存所选页面的功能文档。', 'Save the selected page’s functional brief first.')
    : !imageOk ? $('imageModelHint').textContent : !hasSharedBrief ? $('sharedBriefDesignHint').textContent
      : generating ? tr('已有生图任务，请等待完成。', 'Wait for the current design task to finish.')
        : missingNotes ? tr('请输入细修要求。', 'Enter revision instructions.') : '';
  $('editDesignRequirements').disabled = !hasTarget;
  $('designPageSettings').disabled = !hasTarget;
  $('openDesignRevision').disabled = !hasTarget;
  $('designSidebarBase').disabled = !hasTarget;
  $('designRevisionModelHelp').textContent = hasTarget && !imageOk ? $('imageModelHint').textContent : '';
  const reviewed = project && findArtifact(reviewedDesignId);
  $('designPreviewBtn').disabled = !reviewed;
  const staleTarget = hasStaleDesign(selectedPage);
  renderDesignRevisionAction(reviewed);
  $('openDesignRevision').title = staleTarget
    ? tr('在页面设置中选择细修或按最新文档重新生成；也可核对旧稿后直接重新确认。', 'Use page settings to refine or regenerate from the latest briefs, or review and reapprove the existing draft.')
    : '';
  updateReviewApproval($('approveDesignVersion'), reviewed);
  const previewed = project && findArtifact(designPreviewId);
  updateReviewApproval($('imageReviewApprove'), previewed);
  $('imageReviewRefine').disabled = !previewed || !hasTarget || previewed.page_id !== selectedPage?.id;
  $('imageReviewModel').textContent = !previewed ? '' : !hasTarget ? $('designGenerateHelp').textContent : imageOk
    ? tr(`图片模型：${designProvider('image')}`, `Image model: ${designProvider('image')}`) : $('imageModelHint').textContent;
  const previewState = previewed ? designApprovalHelp(previewed) : '';
  if ($('imageReviewState').textContent !== previewState) $('imageReviewState').textContent = previewState;
  renderDesignTask();
  $('addPageBtn').disabled = !project || inventoryBusy() || analysisAdding || sharedBriefBusy || pageSelectionBusy;
  renderSharedDesignBrief();
  updateImplementationControls();
  const canExportApproved = Boolean(project?.artifacts.some(isCurrentApproval));
  $('exportBtn').disabled = !canExportApproved;
  $('exportAllBtn').disabled = !project;
  implementationText('implementationExportHelp', !project ? tr('先连接项目。', 'Connect a project first.') : canExportApproved
    ? tr('独立下载确认稿与功能文档的 ZIP 包，无需写入权限。', 'Download a ZIP of approved designs and briefs without write access.')
    : tr('暂无可导出的确认稿。可在更多选项中导出全部版本。', 'No approved designs to export yet. Use More export options for all versions.'));
}
function translate() {
  document.documentElement.lang = tr('zh-CN', 'en');
  document.title = tr('Front Loom — 前端设计工作台', 'Front Loom — Frontend design workspace');
  for (const el of document.querySelectorAll('[data-en]')) {
    el.dataset.zh ??= el.textContent;
    el.textContent = tr(el.dataset.zh, el.dataset.en);
  }
  for (const el of document.querySelectorAll('[data-placeholder-en]')) {
    el.dataset.placeholderZh ??= el.placeholder;
    el.placeholder = tr(el.dataset.placeholderZh, el.dataset.placeholderEn);
  }
  updateAnalysisScope();
  renderInventoryStatus();
  if (!project) {
    renderPages();
    renderHandoff();
  }
  $('languageBtn').textContent = tr('EN', '中文');
  $('languageBtn').setAttribute('aria-label', tr('Switch to English', '切换到简体中文'));
  $('modelSettingsClose').setAttribute('aria-label', tr('关闭模型设置', 'Close model settings'));
  $('folderBreadcrumbs').setAttribute('aria-label', tr('目录路径', 'Directory path'));
  $('workspaceStages').setAttribute('aria-label', tr('工作区阶段', 'Workspace stages'));
  $('briefsSharedModes').setAttribute('aria-label', tr('总纲显示方式', 'Shared brief display mode'));
  updateBriefsDocumentView();
  renderProjectForm();
  renderProjectHistory();
  for (const update of translateModelLists) update();
  renderAvailability();
}

const projectAccessLabel = writable => writable ? tr('已授权写入', 'Write access granted') : tr('只读', 'Read-only');

async function listProjects() {
  savedProjects = await api('/projects');
  renderProjectHistory();
}

function renderProjectHistory() {
  const list = $('projectHistoryList');
  const focused = document.activeElement?.dataset.savedProject;
  $('projectHistoryEmpty').hidden = !savedProjects || Boolean(savedProjects.length);
  list.replaceChildren(...(savedProjects || []).map(item => {
    const row = node('li', '');
    const icon = node('span', '▰', 'project-heading-icon');
    icon.setAttribute('aria-hidden', 'true');
    const details = node('div', '');
    const current = project?.id === item.id ? project : undefined;
    const path = current?.path || item.path;
    details.append(node('strong', item.name));
    if (typeof path === 'string' && path) details.append(node('code', path));
    details.append(node('small', projectAccessLabel(current?.writable ?? item.writable)));
    const open = node('button', tr('打开', 'Open'), 'quiet');
    open.type = 'button';
    open.dataset.savedProject = item.id;
    open.setAttribute('aria-label', tr(`打开项目：${item.name}`, `Open project: ${item.name}`));
    open.disabled = projectConnecting;
    open.onclick = () => connectProject({saved: item}, open);
    row.append(icon, details, open);
    return row;
  }));
  if (focused && !projectConnecting) [...list.querySelectorAll('button')].find(control => control.dataset.savedProject === focused)?.focus({preventScroll: true});
}

function tickProjectElapsed() {
  const elapsed = $('projectElapsed');
  elapsed.hidden = !projectConnecting;
  if (!projectConnecting) return;
  const seconds = Math.floor((Date.now() - projectRequest.started) / 1000);
  elapsed.textContent = tr(`已等待 ${seconds} 秒`, `${seconds}s elapsed`);
}

function renderProjectForm() {
  for (const id of ['projectPath', 'projectWritable', 'chooseProjectFolder', 'submitProject', 'reconnectProject']) $(id).disabled = projectConnecting;
  for (const control of $('projectHistoryList').querySelectorAll('button')) control.disabled = projectConnecting;
  const state = projectRequest?.state;
  $('submitProjectLabel').textContent = projectConnecting && !projectRequest.saved
    ? tr('正在连接并扫描…', 'Connecting and scanning…') : tr('连接仓库', 'Connect Repository');
  const connectionState = projectConnecting ? 'busy' : project ? 'connected' : 'idle';
  $('repositoryStatus').dataset.state = connectionState;
  $('repositoryStatusMark').textContent = projectConnecting ? '…' : project ? '✓' : '○';
  $('projectEmpty').hidden = Boolean(project) || projectConnecting;
  $('reconnectProject').classList.toggle('hidden', !project);
  const currentName = project?.name || (project ? project.path : '') || '—';
  $('connectedProjectName').textContent = currentName;
  $('connectedProjectPath').textContent = project?.path || '';
  const headerName = $('headerProjectName');
  if (headerName.textContent !== currentName) headerName.textContent = currentName;
  const headerState = $('headerProjectState');
  headerState.dataset.state = connectionState;
  const headerLabel = projectConnecting
    ? (project ? tr('正在尝试连接 · 原项目仍可用', 'Connecting · current project remains available') : tr('连接中', 'Connecting'))
    : project ? tr('已连接', 'Connected') : tr('未连接', 'Not connected');
  if (headerState.textContent !== headerLabel) headerState.textContent = headerLabel;
  const count = project?.source?.indexed_files;
  $('connectedProjectCount').textContent = Number.isFinite(count)
    ? count >= 5000 ? tr('5,000+（达到扫描上限）', '5,000+ (scan limit reached)') : tr(`${count.toLocaleString('zh-CN')} 个文件`, `${count.toLocaleString('en')} ${count === 1 ? 'file' : 'files'}`)
    : '—';
  const access = $('connectedProjectAccess');
  access.dataset.writable = String(Boolean(project?.writable));
  access.textContent = project ? projectAccessLabel(project.writable) : '—';
  const warning = $('projectSourceWarning');
  warning.hidden = count !== 0;
  warning.textContent = count === 0 ? tr('未扫描到源码文件。请核对目录后重新连接，或继续手动补充页面。', 'No source files were found. Check the directory and reconnect, or continue to add pages manually.') : '';
  const next = $('projectNext');
  if (project && !projectConnecting) {
    next.href = '#pagesPanel';
    next.removeAttribute('aria-disabled');
  } else {
    next.removeAttribute('href');
    next.setAttribute('aria-disabled', 'true');
  }

  const feedback = $('projectFeedback');
  feedback.dataset.state = state === 'validation' ? 'error' : state || '';
  let message = state === 'validation' ? tr('请输入仓库路径，或点击「浏览」选择服务器目录。', 'Enter a repository path or use Browse to choose a server directory.') : '';
  if (state === 'busy') message = projectRequest.saved
    ? tr(`正在打开已保存的项目：${projectRequest.saved.name}`, `Opening saved project: ${projectRequest.saved.name}`)
    : tr(`正在检查目录权限并扫描源码：${projectRequest.path}`, `Checking directory permissions and scanning source files: ${projectRequest.path}`);
  if (state === 'success' && project) message = tr(`已连接 ${currentName}。${projectAccessLabel(project.writable)}。`, `Connected to ${currentName}. ${projectAccessLabel(project.writable)}.`);
  if (state === 'error') {
    const action = projectRequest.saved ? tr('请重试或打开其他项目。', 'Retry or open another project.')
      : tr('请检查路径与权限后重试，或浏览其他服务器目录。', 'Check the path and permissions and retry, or browse for another server directory.');
    const current = project ? tr(` 当前仍连接到 ${currentName}。`, ` Still connected to ${currentName}.`) : '';
    message = `${tr('无法连接项目。', 'Could not connect to the project.')} ${projectRequest.error} ${action}${current}`;
  }
  if (feedback.textContent !== message) feedback.textContent = message;
  const projectLink = $('inventoryProjectLink');
  projectLink.textContent = project ? tr('切换项目', 'Change project') : tr('连接或打开项目', 'Connect or open project');
  renderInventoryOverview();
  tickProjectElapsed();
}

$('projectPath').oninput = () => {
  projectRequest = undefined;
  $('projectPath').removeAttribute('aria-invalid');
  $('projectWritable').checked = false;
  renderProjectForm();
};
$('chooseProjectFolder').onclick = () => {
  folderStack = [];
  selectedFolder = undefined;
  $('connectFolder').disabled = true;
  $('folderBreadcrumbs').replaceChildren();
  $('folderItems').replaceChildren();
  $('folderSelection').textContent = tr('正在读取服务器目录…', 'Loading server directories…');
  $('folderDialog').showModal();
  run(null, async () => {
    try {
      await renderFolderColumns();
    } finally {
      if ($('folderDialog').open && !selectedFolder) {
        $('folderSelection').textContent = tr('尚未选择目录', 'No directory selected');
      }
    }
  }, $('folderError'));
};
async function renderFolderColumns() {
  const host = $('folderItems');
  const path = folderStack.at(-1)?.path;
  const items = await api(`/directories${path ? `?path=${enc(path)}` : ''}`);
  if (!$('folderDialog').open || path !== folderStack.at(-1)?.path) return;
  const crumbs = $('folderBreadcrumbs');
  crumbs.replaceChildren();
  const root = button(tr('服务器根目录', 'Server root'), () => run(null, async () => {
    folderStack = [];
    selectedFolder = undefined;
    $('connectFolder').disabled = true;
    $('folderSelection').textContent = tr('尚未选择目录', 'No directory selected');
    await renderFolderColumns();
    if ($('folderDialog').open) $('folderBreadcrumbs').querySelector('button')?.focus();
  }, $('folderError')), 'breadcrumb');
  crumbs.append(root);
  folderStack.forEach((item, index) => {
    crumbs.append(node('span', '›', 'breadcrumb-separator'));
    crumbs.append(button(item.name, () => run(null, async () => {
      folderStack = folderStack.slice(0, index + 1);
      selectedFolder = item.path;
      $('connectFolder').disabled = false;
      $('folderSelection').textContent = tr(`当前项目：${selectedFolder}`, `Selected project: ${selectedFolder}`);
      await renderFolderColumns();
      if ($('folderDialog').open) $('folderBreadcrumbs').querySelector('button:last-child')?.focus();
    }, $('folderError')), 'breadcrumb'));
  });
  host.replaceChildren(...items.map(item => {
    const row = node('div', '', 'folder-item');
    row.setAttribute('role', 'listitem');
    const open = button('', () => run(null, async () => {
      folderStack.push(item);
      selectedFolder = item.path;
      $('connectFolder').disabled = false;
      $('folderSelection').textContent = tr(`当前项目：${selectedFolder}`, `Selected project: ${selectedFolder}`);
      await renderFolderColumns();
      if ($('folderDialog').open) (host.querySelector('button') || $('connectFolder')).focus();
    }, $('folderError')), 'folder-open');
    open.append(node('span', '📁', 'folder-item-icon'), node('span', item.name, 'folder-item-name'));
    open.setAttribute('aria-label', tr(`打开 ${item.name}`, `Open ${item.name}`));
    const select = button(tr('选择', 'Select'), () => {
      selectedFolder = item.path;
      $('connectFolder').disabled = false;
      $('folderSelection').textContent = tr(`当前项目：${selectedFolder}`, `Selected project: ${selectedFolder}`);
      for (const entry of host.querySelectorAll('.folder-item')) entry.classList.remove('selected');
      row.classList.add('selected');
    }, 'folder-select');
    select.setAttribute('aria-label', tr(`选择 ${item.name}`, `Select ${item.name}`));
    row.append(open, select);
    return row;
  }));
  if (!items.length) host.append(node('p', path ? tr('此处没有子文件夹', 'No subfolders here') : tr('没有可浏览的文件夹', 'No folders available'), 'folder-empty'));
}

$('connectFolder').onclick = () => {
  if (!selectedFolder) return;
  $('projectPath').value = selectedFolder;
  $('projectPath').oninput();
  $('folderDialog').close();
};
$('folderDialog').addEventListener('close', () => {
  selectedFolder = undefined;
  folderStack = [];
  $('connectFolder').disabled = true;
  $('chooseProjectFolder').focus({preventScroll: true});
});

$('projectConnectForm').onsubmit = event => {
  event.preventDefault();
  if (projectConnecting) return;
  const path = $('projectPath').value.trim();
  if (!path) {
    $('projectPath').setAttribute('aria-invalid', 'true');
    projectRequest = {state: 'validation'};
    renderProjectForm();
    $('projectPath').focus();
    return;
  }
  $('projectPath').removeAttribute('aria-invalid');
  connectProject({path, writable: $('projectWritable').checked}, $('submitProject'));
};

async function connectProject({saved, path, writable}, trigger) {
  if (projectConnecting) return;
  projectRequest = {saved, path, state: 'busy', started: Date.now()};
  projectConnecting = true;
  renderProjectForm();
  renderAvailability();
  const timer = setInterval(tickProjectElapsed, 1000);
  try {
    if (saved) await loadProject(saved.id);
    else openProject(await api('/projects', json('POST', {path, writable})));
    projectRequest.state = 'success';
    try { localStorage.setItem(lastInventoryProjectKey, String(project.id)); } catch { /* The project remains available in this session. */ }
    $('projectPath').value = '';
    $('projectPath').removeAttribute('aria-invalid');
    $('projectWritable').checked = false;
    if (!saved) listProjects().catch(() => { /* Keep the successful connection and the current list. */ });
  } catch (error) {
    projectRequest.state = 'error';
    projectRequest.error = error.message;
  } finally {
    clearInterval(timer);
    projectConnecting = false;
    renderProjectForm();
    renderAvailability();
    if (projectRequest.state === 'success') showConnectedInventory(true);
    else if (document.activeElement === document.body) {
      const restored = trigger.isConnected ? trigger : [...$('projectHistoryList').querySelectorAll('button')].find(control => control.dataset.savedProject === saved?.id);
      (restored || $('projectHistory').querySelector('summary')).focus({preventScroll: true});
    }
  }
}
$('reconnectProject').onclick = () => {
  $('projectPath').value = project?.path || '';
  $('projectPath').oninput();
  $('projectPath').focus();
};

async function loadProject(id) { openProject(await api(`/projects/${enc(id)}`)); }
function openProject(data) {
  if (project?.id !== data.id) {
    updateBriefsDocumentView('shared', true);
    briefsSelectedOnly = false;
    inventoryExpanded = false;
    $('analysisScope').value = data.analysis?.scope === 'single' ? 'single' : 'full';
    $('targetPage').value = data.analysis?.target_page || '';
    $('analysisNotes').value = typeof data.analysis?.instructions === 'string' ? data.analysis.instructions : '';
    $('analysisNotes').closest('details').open = currentAnalysisScope() === 'single';
    $('sharedDesignBriefError').textContent = '';
    $('sharedDesignBriefError').classList.add('hidden');
    updateAnalysisScope();
    overviewPageCount = (data.pages || []).filter(page => page.selected).length;
    overview = overviewPageCount > 1;
    designQueuePageIds = new Set((data.pages || []).filter(page => page.selected).map(page => page.id));
    designQueueKnownPageIds = new Set(designQueuePageIds);
    implementation = undefined;
    implementationView = 'diff';
    implementationFile = 0;
    $('implementationInputs').open = $('implementationReceiptDetails').open = false;
    implementationReceipt = data.write_receipt;
    deploymentJob = undefined;
    try { implementationReceipt ??= JSON.parse(localStorage.getItem(`frontloom-write:${data.id}`)); }
    catch { /* The receipt stays available during this session. */ }
    $('implementationFeedback').classList.add('hidden');
    referenceId = undefined;
    reviewedDesignId = undefined;
    singleDesign = false;
    designFailure = undefined;
    designFailures.clear();
    designJob = undefined;
    $('designFeedback').classList.add('hidden');
    $('generationProgress').classList.add('hidden');
    setDesignInspector(false);
    $('designTarget').value = '';
    $('designNotes').value = '';
    clearPrompt();
  }
  project = data;
  renderWorkspace();
  if (!implementationBusy && project.writable && !implementation) restoreImplementation(data.id);
}
function renderWorkspace() {
  if (!project) return;
  const selectedPageCount = project.pages.filter(page => page.selected).length;
  if (selectedPageCount > overviewPageCount) overview = selectedPageCount > 1;
  overviewPageCount = selectedPageCount;
  renderProjectForm();
  const journeyDetails = Array.isArray(project.analysis?.journeys) ? project.analysis.journeys.map(journey => `${journey.title || ''}: ${Array.isArray(journey.steps) ? journey.steps.map(step => `${step.page || ''} — ${step.action || ''}`).join(' → ') : ''}`).filter(Boolean).join('\n') : '';
  const productBrief = typeof project.analysis?.product_brief === 'string' ? project.analysis.product_brief : project.analysis?.product_brief ? JSON.stringify(project.analysis.product_brief, null, 2) : '';
  const scopeNote = project.analysis?.scope === 'single'
    ? tr(`本次局部设计目标：${project.analysis.target_page || ''}`, `Focused redesign target: ${project.analysis.target_page || ''}`)
    : project.analysis?.scope === 'full' ? tr('本次分析范围：整个前端', 'Analysis scope: full frontend') : '';
  const summary = project.analysis?.summary || '';
  const designRecommendation = project.analysis?.scope === 'full' && project.analysis?.design_recommendation ? tr(`系统首轮设计建议：${project.analysis.design_recommendation}`, `System recommendation for the first design pass: ${project.analysis.design_recommendation}`) : '';
  $('analysisSummary').textContent = [scopeNote, designRecommendation, productBrief ? tr(`全局产品说明:\n${productBrief}`, `Product-wide brief:\n${productBrief}`) : '', summary, journeyDetails ? tr(`跨页面流程:\n${journeyDetails}`, `Cross-page journeys:\n${journeyDetails}`) : ''].filter(Boolean).join('\n\n');
  $('briefsAnalysisResult').classList.toggle('hidden', !$('analysisSummary').textContent);
  renderInventoryStatus();
  renderSharedDesignBrief();
  $('designLocked').classList.add('hidden');
  $('designTools').classList.remove('hidden');
  renderPages();
  renderDesignTargets();
  renderHandoff();
  renderAvailability();
  updateBriefsNavigation();
}
function renderInventoryStatus() {
  $('briefsSidebarStatus').textContent = project ? tr('✓ 已接入', '✓ Connected') : tr('尚未连接项目', 'No project connected');
  $('briefsSidebarDetails').classList.toggle('hidden', !project);
  $('briefsSidebarPath').textContent = project?.path || '—';
  const indexed = project?.source?.indexed_files;
  $('briefsSidebarFiles').textContent = Number.isFinite(indexed) ? indexed >= 5000 ? '5,000+' : indexed.toLocaleString(tr('zh-CN', 'en')) : '—';
  $('briefsSidebarAccess').textContent = project ? projectAccessLabel(project.writable) : '—';
  const context = project ? tr(`当前项目：${project.name} · 源码盘点`, `Project: ${project.name} · source inventory`) : tr('尚未连接项目', 'No project connected');
  if ($('briefsProjectContext').textContent !== context) $('briefsProjectContext').textContent = context;
  const task = inventoryBusy() ? analysisRun : analysisOutcome?.owner === project ? analysisOutcome : null;
  const state = task?.state || (project?.analysis ? 'ready' : 'idle');
  $('analysisProgress').dataset.state = state;
  const resultState = $('inventoryResultState');
  resultState.hidden = state !== 'ready';
  resultState.textContent = tr('已完成', 'Inventory complete');
  $('briefsAnalysisMeter').classList.toggle('hidden', !['running', 'ready'].includes(state));
  $('briefsAnalysisMeter').max = 100;
  if (state === 'ready') $('briefsAnalysisMeter').value = 100;
  else $('briefsAnalysisMeter').removeAttribute('value');
  $('briefsAnalysisMeter').setAttribute('aria-valuetext', state === 'ready' ? '100%' : tr('盘点进行中', 'Inventory in progress'));
  $('briefsAnalysisMeter').setAttribute('aria-label', tr('源码盘点进度', 'Source inventory progress'));
  const scope = task?.scope === 'single' ? tr(`单页：${task.target}`, `Single page: ${task.target}`) : tr('全量重设计', 'Whole frontend');
  const message = state === 'running' ? tr(`正在盘点 · ${scope}`, `Analyzing · ${scope}`)
    : state === 'error' ? tr('盘点未完成', 'Inventory did not complete')
    : state === 'ready' ? tr(`✓ 盘点完成 · 100% · 已整理 ${project?.pages.length || 0} 种代表性页面类型。请核对源码证据与勾选范围。`, `✓ Inventory complete · 100% · ${project?.pages.length || 0} representative page types. Review evidence and scope.`)
    : project ? tr('尚未盘点。请选择分析范围并启动。', 'Not yet analyzed. Choose a scope and start the inventory.')
    : tr('连接项目后，选择分析范围并启动盘点。', 'Connect a project, choose an analysis scope, and start the inventory.');
  const error = state === 'error' ? tr(`${task.error} 可检查后重试；现有编辑内容仍保留。`, `${task.error} Check the issue and retry. Existing edits are still available.`) : '';
  if ($('analysisProgressText').textContent !== message) $('analysisProgressText').textContent = message;
  if ($('briefsAnalysisError').textContent !== error) $('briefsAnalysisError').textContent = error;
  $('briefsElapsed').textContent = state === 'running' ? tr(`已等待 ${Math.floor((Date.now() - task.started) / 1000)} 秒`, `${Math.floor((Date.now() - task.started) / 1000)}s elapsed`) : '';
  $('briefsAnalyzeLabel').textContent = state === 'running' ? tr('正在盘点…', 'Inventory in progress…') : state === 'error' ? tr('重试盘点', 'Retry inventory') : tr('开始盘点', 'Start inventory');
}
function renderPageSelectionActions() {
  const button = $('selectAllPageTypes');
  if (!button) return;
  const pages = project?.pages || [];
  const selected = pages.filter(page => page.selected).length;
  const selectAll = selected < pages.length;
  button.textContent = pageSelectionBusy ? tr('正在更新选择…', 'Updating selection…')
    : selectAll ? tr(`选择全部页面类型（${pages.length}）`, `Select all page types (${pages.length})`)
      : tr('取消全选', 'Clear all selections');
  button.disabled = !pages.length || pageSelectionBusy || inventoryBusy() || analysisAdding || sharedBriefBusy;
}
$('selectAllPageTypes').onclick = async () => {
  if (!project || pageSelectionBusy || inventoryBusy() || sharedBriefBusy) return;
  const id = project.id;
  const select = project.pages.some(page => !page.selected);
  const targets = project.pages.filter(page => Boolean(page.selected) !== select);
  if (!targets.length) return;
  pageSelectionBusy = true;
  $('briefsSelectionError').textContent = '';
  renderPages();
  renderAvailability();
  try {
    for (const page of targets) {
      const saved = await api(`/pages/${enc(id)}/${enc(page.id)}`, json('PATCH', {selected: select}));
      if (project?.id !== id) return;
      const current = project.pages.find(item => item.id === page.id);
      if (!current) continue;
      current.selected = Boolean(saved.selected);
      if (current.selected) designQueuePageIds.add(page.id);
      else designQueuePageIds.delete(page.id);
      designQueueKnownPageIds.add(page.id);
    }
  } catch (error) {
    if (project?.id === id) $('briefsSelectionError').textContent = tr(`未能更新全部页面选择：${error.message}`, `Could not update all page selections: ${error.message}`);
  } finally {
    pageSelectionBusy = false;
    if (project?.id === id) {
      overviewPageCount = project.pages.filter(page => page.selected).length;
      overview = overviewPageCount > 1;
    }
    renderPages();
    renderDesignTargets();
    renderHandoff();
    renderAvailability();
  }
};
function updateBriefsSelection() {
  const count = project?.pages.filter(page => page.selected).length || 0;
  const total = project?.pages.length || 0;
  const text = tr(`${total} 种代表性页面类型 · ${count} 种已入选`, `${total} representative page types · ${count} selected`);
  if ($('briefsSelectedCount').textContent !== text) $('briefsSelectedCount').textContent = text;
  updateBriefsInventoryFilter();
}
function renderPageBriefBatch() {
  const button = $('draftMissingPageBriefs');
  if (!button) return;
  const pages = project?.pages || [];
  const saved = pages.filter(page => page.document?.trim()).length;
  const missing = pages.filter(page => !page.document?.trim());
  const dirty = pages.some(page => briefDrafts.has(briefKey(project.id, page.id)));
  const textReady = Boolean(config?.ai_configured || relayReady('text'));
  const sharedReady = Boolean(project?.analysis?.design_brief?.trim() && !sharedBriefDrafts.has(project.id));
  $('inventoryBatchHelp').textContent = project && !textReady
    ? tr('批量起草需要文本模型。请查看页头的模型设置，或手写入选页面的文档。', 'Batch drafting needs a text model. Open Model settings in the header or write the selected briefs manually.') : '';
  button.textContent = pageBriefBatchBusy ? tr(`正在生成文档（${pageBriefBatchCompleted}/${pageBriefBatchTotal}）`, `Generating briefs (${pageBriefBatchCompleted}/${pageBriefBatchTotal})`)
    : tr(`为所有缺少文档的页面生成（${missing.length}）`, `Generate briefs for pages missing them (${missing.length})`);
  button.disabled = !project || !missing.length || !textReady || !sharedReady || dirty || pageBriefBatchBusy || Boolean(briefWrite) || inventoryBusy() || sharedBriefBusy;
  const coverage = pageBriefBatchBusy ? pageBriefBatchProgress
    : !sharedReady ? tr('先在上方起草并保存全站设计总纲；随后再逐页起草功能文档。', 'Draft and save the shared design brief above before drafting page-specific briefs.')
      : pageBriefBatchOwner === project?.id && pageBriefBatchResult ? pageBriefBatchResult : pages.length
        ? missing.length ? tr(`功能文档已保存 ${saved}/${pages.length}；还缺 ${missing.length} 页。`, `${saved}/${pages.length} page briefs saved; ${missing.length} still missing.`)
          : tr(`✓ 所有页面文档已齐全：${saved}/${pages.length}。`, `✓ All page briefs are saved: ${saved}/${pages.length}.`)
        : tr('尚无页面。', 'No pages yet.');
  $('pageBriefCoverage').textContent = dirty && !pageBriefBatchBusy
    ? tr('请先保存当前未提交的文档修改，再批量起草。', 'Save the current unsaved brief edits before drafting missing pages.')
    : coverage;
}
$('draftMissingPageBriefs').onclick = async () => {
  const id = project?.id;
  if (!id || pageBriefBatchBusy || briefWrite || sharedBriefBusy || inventoryBusy()) return;
  const missing = project.pages.filter(page => !page.document?.trim());
  if ($('draftMissingPageBriefs').disabled || !missing.length) return;
  if (!confirm(tr(`将为 ${missing.length} 个缺少文档的页面逐页生成并保存文档；已有文档不会覆盖。是否继续？`, `Generate and save briefs for ${missing.length} pages missing them? Existing briefs will not be overwritten. Continue?`))) return;
  pageBriefBatchBusy = true;
  pageBriefBatchCompleted = 0;
  pageBriefBatchTotal = missing.length;
  for (const page of missing) pageBriefGenerating.add(page.id);
  pageBriefBatchOwner = id;
  pageBriefBatchResult = '';
  const failures = [];
  renderPageBriefBatch();
  renderPages();
  renderAvailability();
  try {
    for (let index = 0; index < missing.length; index++) {
      if (project?.id !== id) break;
      const page = missing[index];
      pageBriefBatchProgress = tr(`正在起草 ${index + 1}/${missing.length}：${page.title}`, `Drafting ${index + 1}/${missing.length}: ${page.title}`);
      renderPageBriefBatch();
      try {
        const result = await api(`/pages/${enc(id)}/${enc(page.id)}/document`, json('POST', {language}), 'text');
        if (project?.id !== id) break;
        const current = project.pages.find(item => item.id === page.id);
        if (current) Object.assign(current, result);
        briefDrafts.delete(briefKey(id, page.id));
        pageBriefBatchCompleted++;
        renderPages();
        renderDesignTargets();
        renderHandoff();
      } catch (failure) {
        failures.push(`${page.title}: ${failure.message}`);
      }
    }
    pageBriefBatchResult = failures.length
      ? tr(`已完成；${failures.length} 页未成功：${failures.join('；')}`, `Finished with ${failures.length} failure(s): ${failures.join('; ')}`)
      : tr(`✓ 已逐页处理 ${missing.length} 份文档；请逐页检查草稿。`, `✓ Drafted ${missing.length} briefs page by page. Review each draft.`);
  } finally {
    pageBriefBatchBusy = false;
    pageBriefBatchProgress = '';
    for (const page of missing) pageBriefGenerating.delete(page.id);
    renderPages();
    renderAvailability();
  }
};
function renderPages() {
  const area = $('pageList');
  const editor = $('briefsEditor');
  const previous = document.activeElement?.dataset.briefControl;
  const pages = project?.pages || [];
  updateBriefsSelection();
  if (!pages.length) {
    area.replaceChildren(node('p', project ? tr('暂无页面类型。启动盘点，或手动补充页面。', 'No page types yet. Start an inventory or add a missing page.') : tr('连接项目后即可核对页面类型和源码证据。', 'Connect a project to check page types and source evidence.'), 'briefs-empty'));
    editor.replaceChildren(node('p', tr('有页面类型后，即可在此编写或编辑 Markdown 功能文档。', 'Once there are page types, write or edit their Markdown briefs here.'), 'briefs-empty'));
    renderPageBriefBatch();
    return;
  }
  const id = project.id;
  let active = pages.find(page => page.id === briefFocus.get(id)) || pages.find(page => page.selected) || pages[0];
  briefFocus.set(id, active.id);
  const body = node('ul', '', 'briefs-column-list');
  for (const page of pages) {
    const row = node('li', '', 'inventory-type');
    body.append(row);
    row.dataset.selected = String(Boolean(page.selected));
    row.dataset.open = String(page === active && briefsDocumentView === 'page');
    const type = node('div', '', 'inventory-type-body');
    const title = node('h4', page.title);
    title.id = `inventory-type-title-${body.children.length}`;
    type.append(title);
    if (page.path) type.append(node('code', page.path, 'briefs-route'));
    if (project.analysis?.scope === 'single') type.append(node('small', page.selected ? tr('设计目标', 'Design target') : tr('参考页面', 'Reference page'), 'briefs-page-role'));
    if (page.recommended) type.append(node('small', tr('★ 系统推荐', '★ System recommendation'), 'briefs-recommendation'));
    type.append(node('small', page.purpose || tr('未提供用途', 'No purpose provided')));
    const flows = Array.isArray(page.flows) ? page.flows.filter(flow => typeof flow === 'string') : [];
    if (flows.length) type.append(node('small', tr(`主要功能：${flows.join(' · ')}`, `Key functions: ${flows.join(' · ')}`)));
    const actions = node('div', '', 'inventory-type-actions');
    const hasBrief = Boolean(page.document?.trim());
    const versions = pageDesigns(page.id);
    const latest = versions.at(-1);
    const approved = Boolean(latest && isCurrentApproval(latest));
    const primaryAction = node('button', !hasBrief ? (pageBriefGenerating.has(page.id) ? tr('生成中…', 'Generating…') : tr('生成此页文档', 'Create page brief'))
      : !versions.length ? tr('生成设计稿', 'Generate design')
        : approved ? tr('查看已确认稿', 'View approved design') : tr('审阅设计', 'Review design'), 'quiet');
    primaryAction.type = 'button';
    primaryAction.dataset.briefControl = `primary:${page.id}`;
    primaryAction.onclick = () => {
      if (!hasBrief) {
        pageBriefGenerating.add(page.id);
        renderPages();
        openInventoryBrief(page.id);
        const generation = $('inventoryAiDraft');
        if (generation?.disabled) {
          pageBriefGenerating.delete(page.id);
          $('briefsMarkdown')?.focus({preventScroll: true});
          renderPages();
        } else generation?.click();
      } else if (!versions.length) openDesignRevision(page.id);
      else reviewLatestDesign(page.id);
    };
    actions.append(primaryAction);
    if (hasBrief) {
      const edit = node('button', tr('编辑文档', 'Edit brief'), 'quiet');
      edit.type = 'button';
      edit.dataset.briefControl = `open:${page.id}`;
      edit.setAttribute('aria-controls', 'briefsEditor');
      edit.onclick = () => openInventoryBrief(page.id);
      actions.append(edit);
    }
    type.append(actions);
    const evidenceCell = node('details', '');
    const evidenceKey = briefKey(id, page.id);
    const disclosure = node('summary', tr('源码证据', 'Source evidence'));
    disclosure.dataset.briefControl = `evidence:${page.id}`;
    evidenceCell.append(disclosure);
    evidenceCell.open = inventoryEvidenceOpen.has(evidenceKey);
    evidenceCell.ontoggle = () => {
      if (evidenceCell.open) inventoryEvidenceOpen.add(evidenceKey);
      else inventoryEvidenceOpen.delete(evidenceKey);
    };
    type.append(evidenceCell);
    const files = Array.isArray(page.evidence) ? page.evidence.filter(item => typeof item === 'string' && item.trim()) : [];
    if (files.length) {
      const list = node('ul', '', 'briefs-evidence');
      for (const entry of files) {
        const item = node('li', '');
        item.append(node('code', entry));
        list.append(item);
      }
      evidenceCell.append(list);
    } else evidenceCell.append(node('small', tr('无源码证据', 'No source evidence')));
    const choice = document.createElement('input');
    choice.type = 'checkbox';
    choice.checked = Boolean(page.selected);
    choice.disabled = inventoryBusy() || pageSelectionBusy;
    choice.dataset.briefControl = `select:${page.id}`;
    choice.setAttribute('aria-labelledby', title.id);
    const choiceLabel = node('label', '');
    choiceLabel.append(choice);
    type.classList.add('inventory-type-clickable');
    type.addEventListener('click', event => {
      if (event.target.closest('button, input, label, summary, a, textarea, select')) return;
      if (!page.document?.trim()) {
        if (!pageBriefGenerating.has(page.id)) primaryAction.click();
      } else if (pageDesigns(page.id).length) reviewLatestDesign(page.id);
      else openInventoryBrief(page.id);
    });
    row.append(choiceLabel, type);
    choice.onchange = async () => {
      const owner = project;
      const selected = choice.checked;
      const error = $('briefsSelectionError');
      error.textContent = '';
      choice.setAttribute('aria-busy', 'true');
      pageSelectionBusy = true;
      for (const input of area.querySelectorAll('input[type="checkbox"]')) input.disabled = true;
      renderAvailability();
      choice.disabled = true;
      try {
        // Selection responses may also include document fields; do not overwrite a concurrent brief edit.
        const saved = await api(`/pages/${enc(id)}/${enc(page.id)}`, json('PATCH', {selected}));
        if (project?.id !== id) return;
        const current = project.pages.find(item => item.id === page.id);
        if (!current) return;
        current.selected = Boolean(saved.selected);
        if (current.selected) designQueuePageIds.add(page.id);
        else designQueuePageIds.delete(page.id);
        designQueueKnownPageIds.add(page.id);
        const liveChoice = [...area.querySelectorAll('input')].find(input => input.dataset.briefControl === choice.dataset.briefControl);
        if (liveChoice) {
          liveChoice.checked = current.selected;
          const liveRow = liveChoice.closest('.inventory-type');
          liveRow.dataset.selected = String(current.selected);
          const role = liveRow.querySelector('.briefs-page-role');
          if (role) role.textContent = current.selected ? tr('设计目标', 'Design target') : tr('参考页面', 'Reference page');
        }
        updateBriefsSelection();
        renderInventoryOverview();
        const count = project.pages.filter(item => item.selected).length;
        if (count > overviewPageCount) overview = count > 1;
        overviewPageCount = count;
        renderDesignTargets();
        renderHandoff();
      } catch (failure) {
        if (project === owner) error.textContent = tr(`未能保存页面选择：${failure.message}`, `Could not save the selection: ${failure.message}`);
        choice.checked = Boolean(page.selected);
      } finally {
        choice.removeAttribute('aria-busy');
        pageSelectionBusy = false;
        for (const input of area.querySelectorAll('input[type="checkbox"]')) input.disabled = inventoryBusy();
        renderAvailability();
        if (choice.isConnected && !choice.disabled && document.activeElement === document.body) {
          (choice.closest('.inventory-type').hidden ? $('briefsSelectedPages') : choice).focus({preventScroll: true});
        }
      }
    };
  }
  area.replaceChildren(body);
  updateBriefsInventoryFilter();
  editor.replaceChildren(briefEditor(active));
  renderPageBriefBatch();
  if (previous) [...$('pagesPanel').querySelectorAll('[data-brief-control]')].find(control => control.dataset.briefControl === previous && !control.disabled)?.focus({preventScroll: true});
}
function briefEditor(page) {
  const id = project.id;
  const key = briefKey(id, page.id);
  const editor = node('div', '');
  const toolbar = node('div', '', 'briefs-editor-toolbar');
  const actions = node('div', '', 'briefs-editor-actions');
  const label = node('label', tr('Markdown 功能文档', 'Markdown functional brief'), 'briefs-editor-label');
  label.htmlFor = 'briefsMarkdown';
  const text = node('textarea', '', 'briefs-text');
  text.id = 'briefsMarkdown';
  text.dataset.briefControl = `text:${page.id}`;
  text.rows = 12;
  text.value = briefDrafts.get(key) ?? page.document ?? '';
  text.setAttribute('aria-describedby', 'briefsEditorStatus');
  const footer = node('div', '', 'briefs-editor-footer');
  const status = node('p', '', 'briefs-meta briefs-editor-status');
  status.id = 'briefsEditorStatus';
  status.setAttribute('role', 'status');
  const error = node('p', inventoryBriefErrors.get(key) || '', 'briefs-error');
  error.id = 'inventoryBriefError';
  error.setAttribute('role', 'alert');
  const draftHelp = node('p', '', 'briefs-meta');
  draftHelp.id = 'inventoryPageModelHelp';
  const save = node('button', tr('保存', 'Save'), 'primary briefs-primary');
  save.type = 'button';
  const draft = node('button', tr('生成此页文档', 'Create page brief'), 'quiet');
  draft.type = 'button';
  draft.id = 'inventoryAiDraft';
  draft.dataset.briefControl = `draft:${page.id}`;
  draft.dataset.draftBrief = 'true';
  draft.setAttribute('aria-describedby', 'briefsEditorStatus inventoryPageModelHelp');
  save.setAttribute('aria-describedby', 'briefsEditorStatus inventoryBriefError');
  const openDesign = node('button', tr('打开该页设计', 'Open this page in design'), 'quiet');
  openDesign.id = 'briefsOpenDesign';
  openDesign.dataset.pageId = page.id;
  openDesign.type = 'button';
  const busy = () => briefWrite?.key === key;
  function update(message) {
    const dirty = text.value !== (page.document || '');
    const locked = inventoryBusy() || sharedBriefBusy || pageBriefBatchBusy;
    const sharedReady = Boolean(project?.analysis?.design_brief?.trim());
    save.disabled = !dirty || !sharedReady || locked || Boolean(briefWrite);
    const textReady = Boolean(config?.ai_configured || relayReady('text'));
    draft.hidden = Boolean(page.document?.trim());
    draft.disabled = locked || Boolean(briefWrite) || !sharedReady || !textReady;
    draftHelp.textContent = !textReady ? tr('生成文档需要文本模型。可在页头打开模型设置，或手动编写。', 'Generating a brief requires a text model. Open Model settings or write it manually.') : '';
    text.readOnly = busy() || locked || (!sharedReady && !page.document?.trim());
    openDesign.hidden = !pageDesigns(page.id).length;
    openDesign.setAttribute('aria-haspopup', 'dialog');
    status.textContent = message || (busy() ? tr('正在处理文档…', 'Working on the brief…')
      : locked ? tr('盘点或批量起草中，完成后可继续编辑。', 'Inventory or batch drafting is in progress. Editing resumes when it ends.')
      : inventoryBriefErrors.has(key) ? tr('保存失败；可重试。', 'Save failed; you can retry.')
      : !sharedReady ? tr('先保存共享设计总纲，再保存本页功能文档。', 'Save the shared design brief before saving this page’s brief.')
        : dirty ? tr('有未保存的修改', 'Unsaved changes')
      : page.document?.trim() ? tr('✓ 文档已保存', '✓ Brief saved') : tr('文档缺失。可手写或生成文档。', 'No brief yet. Write one manually or generate it.'));
  }
  text.oninput = () => {
    if (text.value === (page.document || '')) briefDrafts.delete(key);
    else briefDrafts.set(key, text.value);
    inventoryBriefErrors.delete(key);
    error.textContent = '';
    update();
    renderInventoryOverview();
    renderBriefsNext();
    renderPageBriefBatch();
  };
  async function write(asDraft, control) {
    if (briefWrite || sharedBriefBusy || pageBriefBatchBusy || inventoryBusy() || project?.id !== id) return;
    if (!project?.analysis?.design_brief?.trim()) {
      error.textContent = tr('请先保存全站设计总纲，再起草页面文档。', 'Save the shared design brief before drafting a page brief.');
      return;
    }
    if (asDraft && !confirm(text.value.trim()
      ? tr('向配置的文本模型发送此页面的相关输入，替换当前内容并保存 AI 草稿？', 'Send relevant page inputs to the configured text model, replace the current content, and save the AI draft?')
      : tr('向配置的文本模型发送此页面的相关输入，并保存 AI 草稿？', 'Send relevant page inputs to the configured text model and save the AI draft?'))) return;
    briefWrite = {key};
    error.textContent = '';
    update(asDraft ? tr('正在起草…', 'Drafting…') : tr('正在保存…', 'Saving…'));
    renderAvailability();
    let message;
    try {
      const url = `/pages/${enc(id)}/${enc(page.id)}`;
      const result = asDraft ? await api(`${url}/document`, json('POST', {language}), 'text')
        : await api(url, json('PATCH', {document: text.value}));
      briefDrafts.delete(key);
      inventoryBriefErrors.delete(key);
      if (project?.id !== id) return;
      const current = project.pages.find(item => item.id === page.id);
      if (!current) return;
      // A brief write must not revert a selection that completed while it was pending.
      const selected = current.selected;
      Object.assign(current, result, {selected});
      text.value = current.document || '';
      renderDesignTargets();
      renderHandoff();
      const needsReview = project.artifacts.some(item => item.page_id === page.id && item.approved && !isCurrentApproval(item));
      message = needsReview ? tr('✓ 文档已保存，对应设计稿需要复审。', '✓ Brief saved. The corresponding design needs another review.')
        : asDraft ? tr('✓ AI 草稿已保存，请核查内容。', '✓ AI draft saved. Review the content.')
        : tr('✓ 文档已保存', '✓ Brief saved');
    } catch (failure) {
      const failureText = tr(`文档未保存：${failure.message}。请检查后重试。`, `Brief not saved: ${failure.message}. Check the issue and retry.`);
      inventoryBriefErrors.set(key, failureText);
      error.textContent = failureText;
    } finally {
      if (asDraft) pageBriefGenerating.delete(page.id);
      briefWrite = undefined;
      if (project?.id === id) renderPages();
      renderAvailability();
      if (control.isConnected && document.activeElement === document.body) (control.disabled ? text : control).focus({preventScroll: true});
    }
  }
  save.onclick = () => write(false, save);
  draft.onclick = () => write(true, draft);
  openDesign.textContent = tr('审阅设计', 'Review design');
  openDesign.onclick = () => reviewLatestDesign(page.id);
  actions.append(draft, save);
  toolbar.append(node('strong', page.title), actions);
  footer.append(status, openDesign);
  editor.append(toolbar, draftHelp, label, text, footer, error);
  update();
  return editor;
}
function reviewLatestDesign(pageId) {
  const page = project?.pages.find(item => item.id === pageId);
  const latest = pageDesigns(pageId).at(-1);
  if (!page || !latest) return;
  location.hash = 'design';
  selectDesignTarget(pageId);
  selectReviewVersion(latest);
  setDesignPageMode(true);
  $('designHint').focus({preventScroll: true});
}
function openDesignRevision(pageId) {
  const page = project?.pages.find(item => item.id === pageId);
  if (!page?.selected || !page.document?.trim()) return;
  location.hash = 'design';
  selectDesignTarget(pageId);
  setDesignInspector(true);
  $('designNotes').focus({preventScroll: true});
  $('designNotes').scrollIntoView({block: 'center'});
}
function inferSharedStyleChoices() {
  const recommendation = project?.analysis?.design_recommendation || '';
  const normalized = recommendation.toLocaleLowerCase();
  const terms = {
    '品牌气质': /品牌|brand|professional|trust|playful|温暖|稳重|活泼/,
    '色彩倾向': /色彩|颜色|配色|color|palette|暖色|冷色|中性/,
    '留白感': /留白|间距|密度|whitespace|spacing|airy|compact/,
    '圆角质感': /圆角|边角|质感|radius|rounded|soft/,
  };
  for (const input of document.querySelectorAll('input[name="sharedStyle"]')) {
    input.checked = Boolean(normalized && terms[input.value]?.test(normalized));
  }
  $('sharedStyleControls').dataset.projectId = String(project?.id || '');
}
function renderSharedDesignBrief() {
  const textarea = $('sharedDesignBrief');
  if (!textarea) return;
  const id = project?.id;
  if ($('sharedStyleControls').dataset.projectId !== String(id || '')) inferSharedStyleChoices();
  const saved = project?.analysis?.design_brief || '';
  const value = id ? sharedBriefDrafts.get(id) ?? saved : '';
  if ((textarea.dataset.projectId !== String(id ?? '') || document.activeElement !== textarea) && textarea.value !== value) textarea.value = value;
  textarea.dataset.projectId = String(id ?? '');
  const dirty = Boolean(id && textarea.value !== saved);
  textarea.readOnly = !project || inventoryBusy() || sharedBriefBusy || pageBriefBatchBusy;
  $('sharedDesignBriefStatus').parentElement.dataset.state = $('sharedDesignBriefError').textContent && !$('sharedDesignBriefError').classList.contains('hidden') ? 'error' : dirty ? 'dirty' : saved ? 'saved' : 'empty';
  if (!briefsSharedEditing) renderBriefsPreview(value);
  const affected = (project?.pages || []).filter(page => project.artifacts.some(item => item.page_id === page.id && (item.approved ? !isCurrentApproval(item) : item.brief_revision != null && item.brief_revision !== page.brief_revision)));
  $('briefsReviewNotice').classList.toggle('hidden', !affected.length);
  const review = tr(`${affected.length} 个页面需复审：共享总纲或逐页文档已更新，不必自动重新生成。`, `${affected.length} pages need review: the shared or page brief changed. Regeneration is not required.`);
  if ($('briefsReviewSummary').textContent !== review) $('briefsReviewSummary').textContent = review;
  const reviewList = $('briefsReviewPages');
  const reviewKey = JSON.stringify([id, language, affected.map(page => [page.id, page.title, page.selected, Boolean(page.document?.trim()), page.brief_revision, pageDesigns(page.id).map(item => [item.id, designNeedsReview(item)])])]);
  if (reviewList.dataset.pages !== reviewKey) {
    reviewList.dataset.pages = reviewKey;
    reviewList.replaceChildren(...affected.map(page => {
      const item = node('li', '', 'briefs-review-item');
      item.append(node('span', page.title));
      const versions = pageDesigns(page.id);
      const names = versions.filter(designNeedsReview).map(version => designVersionName(version, versions));
      item.append(node('small', names.join(tr('、', ', '))));
      const reviewButton = node('button', tr('打开本页最新版', 'Open latest for this page'), 'quiet');
      reviewButton.type = 'button';
      reviewButton.setAttribute('aria-haspopup', 'dialog');
      reviewButton.onclick = () => showInventoryDraft(page.id);
      item.append(reviewButton);
      if (!page.selected || !page.document?.trim()) item.append(node('small', tr('可以预览。确认前须将页面纳入范围并保存文档。', 'Preview is available. To approve, include the page in scope and save its brief.')));
      return item;
    }));
  }
$('draftSharedDesignBrief').disabled = !id || !project.analysis || !project.pages.length || sharedBriefBusy || pageBriefBatchBusy || pageSelectionBusy || inventoryBusy() || !(config?.ai_configured || relayReady('text'));
  $('saveSharedDesignBrief').disabled = !id || !project.pages.length || !dirty || sharedBriefBusy || pageBriefBatchBusy || pageSelectionBusy || inventoryBusy();
  $('sharedDesignBriefStatus').textContent = !project ? tr('连接并盘点项目后，可起草共享总纲。', 'Connect and inventory a project to draft a shared brief.')
    : !$('sharedDesignBriefError').classList.contains('hidden') && $('sharedDesignBriefError').textContent ? tr('保存失败，可检查后重试。', 'Save failed. Check the issue and retry.')
    : !project.pages.length ? tr('先盘点或手动补充页面，再保存共享总纲。', 'Inventory the source or add a page manually before saving the shared brief.')
      : sharedBriefBusy ? tr('正在处理共享总纲…', 'Working on the shared brief…')
        : dirty ? tr('有未保存的修改。保存后，现有设计稿会标记为需要复审。', 'Unsaved changes. Saving will mark existing designs for review.')
          : saved ? tr('✓ 全站总纲已保存，并会随每页功能文档一起用于生图。', '✓ Shared brief saved and included with each page brief for design generation.')
            : tr('尚未起草。建议先生成并核对全站总纲，再起草各页面功能文档。', 'Not drafted yet. Draft and review the shared brief before page-specific briefs.');
  $('sharedDesignBriefError').textContent ||= '';
}
$('sharedDesignBrief').oninput = () => {
  if (!project) return;
  if ($('sharedDesignBrief').value === (project.analysis?.design_brief || '')) sharedBriefDrafts.delete(project.id);
  else sharedBriefDrafts.set(project.id, $('sharedDesignBrief').value);
  $('sharedDesignBriefError').textContent = '';
  $('sharedDesignBriefError').classList.add('hidden');
  renderAvailability();
};
async function saveSharedDesignBrief(value) {
  const id = project?.id;
  if (!id) return;
  await api(`/projects/${enc(id)}/design-brief`, json('PATCH', {design_brief: value}));
  if (project?.id !== id) return;
  const data = await api(`/projects/${enc(id)}`);
  if (project?.id !== id) return;
  sharedBriefDrafts.delete(id);
  openProject(data);
}
$('saveSharedDesignBrief').onclick = async () => {
  if ($('saveSharedDesignBrief').disabled || sharedBriefBusy) return;
  const id = project.id;
  const errorArea = $('sharedDesignBriefError');
  errorArea.textContent = '';
  errorArea.classList.add('hidden');
  sharedBriefBusy = true;
  renderAvailability();
  try {
    await saveSharedDesignBrief($('sharedDesignBrief').value);
  } catch (error) {
    if (project?.id === id) notice(errorArea, tr(`无法确认总纲已保存：${error.message}。请检查后重试。`, `Could not verify the shared brief was saved: ${error.message}. Check the issue and retry.`));
  } finally {
    sharedBriefBusy = false;
    renderAvailability();
    if (project?.id === id && document.activeElement === document.body && briefsDocumentView === 'shared' && briefsSharedEditing) {
      ($('saveSharedDesignBrief').disabled ? $('sharedDesignBrief') : $('saveSharedDesignBrief')).focus({preventScroll: true});
    }
  }
};
$('draftSharedDesignBrief').onclick = async () => {
  if ($('draftSharedDesignBrief').disabled || sharedBriefBusy) return;
  const existing = Boolean(project?.analysis?.design_brief?.trim());
  if (existing && !confirm(tr('重新生成会替换当前总纲；页面功能文档不会被覆盖，但会标记为需要复核。继续吗？', 'Regenerating replaces the current shared brief. Page briefs will not be overwritten, but will be marked for review. Continue?'))) return;
  const id = project.id;
  const preferences = [...document.querySelectorAll('input[name="sharedStyle"]:checked')].map(input => input.value);
  const notes = $('sharedStyleNotes').value.trim();
  const addition = [preferences.length ? `- 设计倾向：结合盘点建议重点体现${preferences.join('、')}。` : '', notes ? `- 风格或禁忌：${notes}` : ''].filter(Boolean);
  sharedBriefBusy = true;
  $('draftSharedDesignBrief').textContent = tr('正在生成设计总纲…', 'Generating shared design brief…');
  notice($('sharedDesignBriefStatus'), tr('正在结合源码盘点生成总纲；完成后可编辑和保存。', 'Generating the shared brief from the inventory. You can edit it after generation.'));
  renderSharedDesignBrief();
  renderAvailability();
  try {
    const result = await api(`/projects/${enc(id)}/design-brief`, json('POST', {language, style_preferences: preferences, style_notes: notes}), 'text');
    if (project?.id !== id) return;
    const content = [result.design_brief, addition.length ? `\n\n## 用户补充的风格与禁忌\n${addition.join('\n')}` : ''].join('');
    await api(`/projects/${enc(id)}/design-brief`, json('PATCH', {design_brief: content}));
    if (project?.id !== id) return;
    const data = await api(`/projects/${enc(id)}`);
    if (project?.id !== id) return;
    sharedBriefDrafts.delete(id);
    $('sharedStyleNotes').value = '';
    openProject(data);
    briefsSharedEditing = false;
    updateBriefsDocumentView('shared');
    notice($('sharedDesignBriefStatus'), tr('✓ 设计总纲已生成并保存；页面功能文档未覆盖。', '✓ Shared brief generated and saved; page briefs were not overwritten.'));
  } catch (error) {
    if (project?.id === id) notice($('sharedDesignBriefError'), tr(`总纲生成或保存失败：${error.message}。可检查后重试。`, `Could not generate or save the brief: ${error.message}. Check and retry.`));
  } finally {
    sharedBriefBusy = false;
    $('draftSharedDesignBrief').textContent = tr('生成设计总纲', 'Generate design brief');
    renderSharedDesignBrief();
    renderAvailability();
  }
};async function savePage(page, changes) {
  Object.assign(page, await api(`/pages/${enc(project.id)}/${enc(page.id)}`, json('PATCH', changes)));
}
$('analyzeBtn').onclick = async () => {
  if (!project || $('analyzeBtn').disabled || analysisRun || briefWrite || analysisAdding) return;
  const scope = currentAnalysisScope();
  const target = scope === 'single' ? $('targetPage').value.trim() : '';
  const showError = error => {
    analysisOutcome = {owner: project, state: 'error', error};
    renderInventoryStatus();
  };
  if (scope === 'single' && (!target || !$('analysisNotes').value.trim())) {
    showError(tr('请填写目标页面及改版描述。', 'Enter both the target page and the redesign goal.'));
    $('analysisNotes').closest('details').open = true;
    $(target ? 'analysisNotes' : 'targetPage').focus();
    return;
  }
  if (sharedBriefDrafts.has(project.id) || project.pages.some(page => briefDrafts.has(briefKey(project.id, page.id)))) {
    showError(tr('请先保存未完成的文档修改，再启动盘点。', 'Save your unsaved brief changes before starting the inventory.'));
    return;
  }
  if ($('pageList').querySelector('[aria-busy="true"]')) {
    showError(tr('请等待页面选择保存。', 'Wait for the page selection to finish saving.'));
    return;
  }
  if (!confirm(tr('将筛选出的源码路径、代码片段与本次分析要求发送给已配置的文本模型？', 'Send selected source paths, code excerpts, and your instructions to the configured text provider?'))) return;
  const id = project.id;
  const task = {id, scope, target, state: 'running', started: Date.now()};
  analysisRun = task;
  analysisOutcome = undefined;
  renderPages();
  renderAvailability();
  renderInventoryStatus();
  const timer = setInterval(() => {
    if (inventoryBusy()) $('briefsElapsed').textContent = tr(`已等待 ${Math.floor((Date.now() - task.started) / 1000)} 秒`, `${Math.floor((Date.now() - task.started) / 1000)}s elapsed`);
  }, 1000);
  try {
    await api('/analyze/jobs', json('POST', {project_id: id, scope, target_page: target, instructions: $('analysisNotes').value, language}), 'text');
    let ready = false;
    for (let attempt = 0; attempt < 300; attempt++) {
      const job = await api(`/analyze/jobs/${enc(id)}`, {cache: 'no-store'});
      if (job.status === 'ready') { ready = true; break; }
      if (job.status === 'failed') throw new Error(job.detail || tr('服务端未提供失败原因。', 'The server did not give a reason.'));
      if (job.status === 'idle') throw new Error(tr('分析任务已中断。', 'The analysis task was interrupted.'));
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (!ready) throw new Error(tr('等待超时。任务可能仍在运行，可稍后重新打开项目检查。', 'Timed out. The job may still be running; reopen the project later to check.'));
    if (project?.id === id) {
      const data = await api(`/projects/${enc(id)}`);
      if (project?.id === id) {
        analysisOutcome = {owner: data, state: 'ready'};
        openProject(data);
      }
    }
  } catch (error) {
    if (project?.id === id) analysisOutcome = {owner: project, state: 'error', error: error.message};
  } finally {
    clearInterval(timer);
    analysisRun = undefined;
    if (project?.id === id) {
      renderPages();
      renderInventoryStatus();
    }
    renderAvailability();
    if (!$('analyzeBtn').disabled && project?.id === id && document.activeElement === document.body) $('analyzeBtn').focus({preventScroll: true});
  }
};
$('addPageBtn').onclick = () => $('pageDialog').showModal();
$('pageDialog').addEventListener('close', () => {
  if (!$('addPageBtn').disabled && document.activeElement === document.body) $('addPageBtn').focus();
});
$('addPageForm').onsubmit = event => {
  event.preventDefault();
  if (!project || inventoryBusy() || analysisAdding) return;
  const owner = project;
  analysisAdding = true;
  renderAvailability();
  run(event.submitter, async () => {
    try {
      const page = await api('/pages', json('POST', {project_id: owner.id, title: $('pageTitle').value.trim(), path: $('pagePath').value, description: $('pagePurpose').value}));
      if (project?.id !== owner.id) return;
      project.pages.push(page);
      if (page.selected) designQueuePageIds.add(page.id);
      designQueueKnownPageIds.add(page.id);
      briefFocus.set(owner.id, page.id);
      $('pageDialog').close();
      $('addPageForm').reset();
      updateBriefsDocumentView('page');
      renderWorkspace();
      $('briefsMarkdown')?.focus();
    } finally {
      analysisAdding = false;
    }
  }, $('pageError'));
};

function renderDesignTargets() {
  const picker = $('designTarget');
  const previous = picker.value;
  picker.replaceChildren();
  for (const page of project.pages) {
    if (page.selected) picker.add(new Option(page.title, page.id));
  }
  if (!picker.options.length) picker.add(new Option(tr('尚未选择页面', 'No pages selected'), ''));
  if ([...picker.options].some(option => option.value === previous)) picker.value = previous;
  else {
    const ready = project.pages.find(page => page.selected && page.document?.trim());
    if (ready) picker.value = ready.id;
  }
  picker.disabled = !picker.value;
  if (previous !== picker.value) $('designNotes').value = project.pages.find(page => page.id === picker.value)?.design_notes || '';
  const queue = $('designQueueTargets');
  queue.replaceChildren();
  for (const page of project.pages.filter(item => item.selected)) {
    if (!designQueueKnownPageIds.has(page.id)) {
      designQueueKnownPageIds.add(page.id);
      designQueuePageIds.add(page.id);
    }
    const label = node('label', '', 'design-queue-option');
    const checkbox = node('input', '');
    checkbox.type = 'checkbox';
    checkbox.checked = designQueuePageIds.has(page.id);
    checkbox.onchange = () => {
      if (checkbox.checked) designQueuePageIds.add(page.id);
      else designQueuePageIds.delete(page.id);
      renderAvailability();
    };
    label.append(checkbox, node('span', page.title));
    queue.append(label);
  }
  if (!queue.children.length) queue.append(node('span', tr('请先在 02 勾选设计页面。', 'Select design pages in step 02 first.'), 'muted small'));
  if (findArtifact(referenceId)?.page_id !== picker.value) referenceId = undefined;
  if (!picker.value) setDesignInspector(false);
  clearPrompt();
  renderArtifacts();
}
function selectDesignTarget(id, preserveOverview = false) {
  if (!preserveOverview) overview = false;
  if ($('designNotes').dataset.pageId !== id) setDesignPageMode(false);
  $('designTarget').value = id;
  if ($('designNotes').dataset.pageId !== id) {
    $('designNotes').value = project.pages.find(page => page.id === id)?.design_notes || '';
    referenceId = undefined;
    reviewedDesignId = undefined;
  }
  $('designFeedback').classList.add('hidden');
  clearPrompt();
  renderArtifacts();
  renderAvailability();
}
function restoreDesignFocus(trigger, fallback = $('designHint')) {
  const key = trigger?.dataset.designFocus;
  const replacement = key && [...$('designPanel').querySelectorAll('[data-design-focus]')].find(item => item.dataset.designFocus === key);
  const control = trigger?.isConnected ? trigger : replacement;
  (control && !control.disabled && control.getClientRects().length ? control : fallback)?.focus({preventScroll: true});
}
function setDesignInspector(open, trigger = document.activeElement) {
  const dialog = $('canvasInspector');
  if (!open) {
    if (dialog.open) dialog.close();
    return;
  }
  if (!dialog.open) {
    designInspectorReturn = trigger;
    $('designInspectorFeedback').classList.add('hidden');
    dialog.showModal();
  }
  $('designNotes').focus();
}
$('canvasInspector').addEventListener('close', () => {
  const trigger = designInspectorReturn;
  designInspectorReturn = undefined;
  if (document.activeElement === document.body || $('canvasInspector').contains(document.activeElement)) restoreDesignFocus(trigger);
});
function openCanvasSettings(id, preserveOverview = false) {
  const trigger = document.activeElement;
  if (![...$('designTarget').options].some(option => option.value === id)) return;
  selectDesignTarget(id, preserveOverview);
  setDesignInspector(true, trigger);
}
function setDesignMode(mode) {
  designMode = mode === 'refine' ? 'refine' : 'create';
  if (designMode === 'create') referenceId = undefined;
  $('designModeCreate').checked = designMode === 'create';
  $('designModeRefine').checked = designMode === 'refine';
  renderAvailability();
}
$('designModeCreate').onchange = () => setDesignMode('create');
$('designModeRefine').onchange = () => setDesignMode('refine');

function designPayload() {
  return {project_id: project.id, page_id: $('designTarget').value, prompt: $('designNotes').value, ...(designMode === 'refine' && referenceId ? {base_artifact_id: referenceId} : {})};
}
function findArtifact(id) {
  return project.artifacts.find(item => item.id === id);
}
function designPage(artifact) {
  return project.pages.find(page => page.id === artifact.page_id);
}
function hasCurrentDesign(page) {
  return Boolean(page && pageDesigns(page.id).some(item => item.brief_revision === page.brief_revision));
}
function hasStaleDesign(page) {
  return Boolean(page && pageDesigns(page.id).length && !hasCurrentDesign(page));
}
function isCurrentApproval(artifact) {
  if (!artifact.approved) return false;
  const page = designPage(artifact);
  return Boolean(page?.document?.trim() && (artifact.reviewed_revision ?? artifact.brief_revision) === page.brief_revision);
}
function imageURL(artifact) {
  return `/api/artifacts/${enc(project.id)}/${enc(artifact.filename)}`;
}
function previewImage(artifact, title, review = false) {
  $('imageTitle').textContent = title;
  $('largeImage').src = imageURL(artifact);
  $('largeImage').alt = title;
  $('openImage').href = imageURL(artifact);
  designPreviewReturn = document.activeElement;
  designPreviewId = review ? artifact.id : undefined;
  $('imageReviewActions').classList.toggle('hidden', !review);
  $('imageReviewFeedback').classList.add('hidden');
  if (review) renderAvailability();
  $('imageDialog').showModal();
  $('imageDialog').querySelector('[data-close]').focus();
}
function previewReviewVersion(item) {
  if (!item) return;
  previewImage(item, `${designPage(item).title} · ${designVersionName(item)}`, true);
}
$('imageDialog').addEventListener('close', () => {
  const trigger = designPreviewReturn;
  const next = designPreviewNext;
  designPreviewReturn = designPreviewNext = designPreviewId = undefined;
  if (next && project?.id === next.projectId && findArtifact(next.itemId)) chooseReference(next.itemId, trigger);
  else restoreDesignFocus(trigger, $('designTools').classList.contains('hidden') ? null : $('designHint'));
});
$('imageReviewRefine').onclick = () => {
  if (!project || !designPreviewId || $('imageReviewRefine').disabled) return;
  designPreviewNext = {projectId: project.id, itemId: designPreviewId};
  $('imageDialog').close();
};
function imageButton(artifact, title, select) {
  const preview = node('button', '', 'image-button');
  preview.type = 'button';
  preview.onclick = select || (() => {
    if (designPage(artifact)) openCanvasSettings(artifact.page_id, true);
    else previewImage(artifact, title);
  });
  preview.setAttribute('aria-label', select ? tr(`审阅 ${title}`, `Review ${title}`) : tr(`打开 ${title} 的画布设置`, `Open canvas settings for ${title}`));
  if (select) preview.dataset.designFocus = `image:${artifact.id}`;
  const img = node('img', '');
  img.loading = 'lazy';
  img.alt = '';
  img.src = imageURL(artifact);
  preview.append(img);
  return preview;
}
function chooseReference(id, trigger = document.activeElement) {
  const artifact = findArtifact(id);
  if (artifact && !project.pages.some(page => page.id === artifact.page_id && page.selected && page.document?.trim())) return;
  if (artifact && $('designTarget').value !== artifact.page_id) selectDesignTarget(artifact.page_id, true);
  designMode = 'refine';
  $('designModeRefine').checked = true;
  referenceId = id;
  if (artifact) reviewedDesignId = artifact.id;
  renderArtifacts();
  renderAvailability();
  if (artifact || $('canvasInspector').open) setDesignInspector(true, trigger);
}
async function confirmDesign(artifact) {
  const id = project.id;
  const page = designPage(artifact);
  const reviewRevision = page?.brief_revision;
  const comparedRevision = artifact.reviewed_revision ?? artifact.brief_revision;
  if (!designCanApprove(artifact)) return false;
  const version = designVersionName(artifact);
  if (reviewRevision !== comparedRevision && !confirm(tr(`「${page.title}」的共享总纲或逐页文档已更新。确认 ${version} 符合当前要求？`, `The shared or page brief for “${page.title}” changed. Does ${version} meet the current requirements?`))) return false;
  const result = await api(`/artifacts/${enc(id)}/${enc(artifact.id)}/approve`, json('POST', {brief_revision: reviewRevision}));
  if (project?.id !== id) return false;
  for (const item of pageDesigns(artifact.page_id)) item.approved = item.id === artifact.id;
  Object.assign(findArtifact(artifact.id) || artifact, result);
  clearPrompt();
  renderArtifacts();
  renderHandoff();
  notice($('designFeedback'), tr(`已确认「${page.title}」· ${version}。没有写入源码或部署。`, `Approved “${page.title}” · ${version}. No source was written or deployed.`));
  return true;
}
const pageDesigns = id => project.artifacts.filter(item => item.page_id === id);
const designVersionName = (item, items = pageDesigns(item.page_id)) => tr(`第 ${items.indexOf(item) + 1} 版`, `Version ${items.indexOf(item) + 1}`);
const designNeedsReview = item => Boolean(item && !isCurrentApproval(item) && (item.approved || (item.brief_revision != null && item.brief_revision !== designPage(item)?.brief_revision)));
const designVersionState = item => isCurrentApproval(item) ? tr('已确认', 'Approved')
  : designNeedsReview(item) ? tr('文档已更新 · 需重审', 'Brief updated · review again') : tr('待确认', 'Needs approval');
function designCanApprove(item) {
  if (!item || item.page_id !== $('designTarget').value) return false;
  const page = designPage(item);
  return Boolean(page?.selected && page.document?.trim() && pageDesigns(page.id).at(-1)?.id === item.id && !isCurrentApproval(item));
}
function updateReviewApproval(control, item) {
  const approved = item && pageDesigns(item.page_id).at(-1)?.id === item.id && isCurrentApproval(item);
  control.disabled = approvalBusy || !designCanApprove(item);
  control.textContent = approved ? tr('✓ 本页最新版已确认', '✓ Latest version approved') : tr('确认本页最新版', 'Approve latest for this page');
}
function designApprovalHelp(item) {
  const page = item ? designPage(item) : project?.pages.find(entry => entry.id === $('designTarget').value);
  if (!page) return tr('请先选择已保存功能文档的页面。', 'Choose a page with a saved functional brief first.');
  if (!item && !page.document?.trim()) return tr(`「${page.title}」缺少功能文档。请先保存文档，再生成或导入。`, `“${page.title}” needs a functional brief before you can generate or import a draft.`);
  if (!item) return tr(`「${page.title}」暂无设计稿。可生成或导入图片。`, `“${page.title}” has no draft. Generate one or import an image.`);
  const label = `${page.title} · ${designVersionName(item)}`;
  if (!page.document?.trim()) return tr(`${label} 可预览。请先保存本页功能文档，再细修或确认。`, `${label} can be previewed. Save this page’s brief before refining or approving.`);
  if (item.id !== pageDesigns(page.id).at(-1)?.id) return tr(`${label} 不是最新版。请切换到该页最新版再确认。`, `${label} is not the latest version. Switch to the latest to approve it.`);
  if (designNeedsReview(item)) return tr(`${label} 依据的共享总纲或逐页文档已更新。请核对最新要求后重新确认。`, `${label}: the shared or page brief changed. Check the latest requirements before approving again.`);
  return isCurrentApproval(item) ? tr(`${label} 已确认。`, `${label} is approved.`)
    : tr(`确认仅适用于 ${label}（本页当前最新版），不会写入源码或部署。`, `Approval applies only to ${label}, this page’s latest version. It does not write or deploy source.`);
}
function designChoice(label, state, action, key, active, icon) {
  const li = node('li', '');
  const control = node('button', '', 'design-choice');
  control.type = 'button';
  control.dataset.designFocus = key;
  if (active) control.setAttribute('aria-current', 'true');
  if (icon) control.append(icon);
  control.append(node('strong', label), node('small', state));
  control.onclick = action;
  li.append(control);
  return li;
}
function selectReviewVersion(item) {
  if ($('designTarget').value !== item.page_id) selectDesignTarget(item.page_id, true);
  reviewedDesignId = item.id;
  renderArtifacts();
  renderAvailability();
}
function locateDesignPage(page, preserveOverview = false) {
  if (page?.selected && (page.document?.trim() || pageDesigns(page.id).length)) {
    selectDesignTarget(page.id, preserveOverview);
    if (!preserveOverview) $('designHint').focus();
    return;
  }
  if (!page) return;
  briefFocus.set(project.id, page.id);
  renderPages();
  renderAvailability();
  location.hash = 'briefs';
  updateBriefsDocumentView('page');
  $('briefsMarkdown')?.focus();
}
function setDesignPageMode(review) {
  $('designPagePreviewMode').setAttribute('aria-pressed', String(!review));
  $('designPageReviewMode').setAttribute('aria-pressed', String(review));
  $('designCurrentPreview').hidden = review;
  $('designPageReview').hidden = !review;
}
$('designPagePreviewMode').onclick = () => setDesignPageMode(false);
$('designPageReviewMode').onclick = () => setDesignPageMode(true);
function renderDesignRevisionAction(selected) {
  $('openDesignRevision').textContent = selected && $('designSidebarBase').value
    ? tr('细修设计', 'Refine design') : tr('生成设计稿', 'Generate design');
}
$('designSidebarBase').onchange = () => renderDesignRevisionAction(findArtifact(reviewedDesignId));
function renderDesignSidebar(pages, page, versions, selected) {
  const list = $('designPageList');
  list.replaceChildren();
  $('designPageCount').textContent = tr(`共 ${pages.length} 个页面`, `${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`);
  if (!pages.length) list.append(node('li', tr('请先在 02 勾选设计页面。', 'Select pages in step 02 first.'), 'design-help'));
  for (const entry of pages) {
    const items = pageDesigns(entry.id);
    const hasBrief = Boolean(entry.document?.trim());
    const state = !hasBrief ? tr('缺少文档', 'Brief needed') : items.length ? designVersionState(items.at(-1)) : tr('无设计稿', 'No designs');
    const icon = node('span', '▤', 'design-page-icon');
    icon.setAttribute('aria-hidden', 'true');
    list.append(designChoice(entry.title, state, () => locateDesignPage(entry, true), `page:${entry.id}`, entry === page, icon));
  }
  const choices = $('designVersionList');
  choices.replaceChildren();
  if (!versions.length) choices.append(node('li', tr('当前页面暂无设计稿。', 'No designs for the current page.'), 'design-help'));
  for (const item of [...versions].reverse()) {
    const name = designVersionName(item, versions);
    const thumb = node('img', '');
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.src = imageURL(item);
    const state = [item === selected ? tr('当前选中', 'Selected') : '', item.id === referenceId ? tr('细修底稿', 'Revision base') : '', designVersionState(item)].filter(Boolean).join(' · ');
    choices.append(designChoice(name, state, () => selectReviewVersion(item), `version:${item.id}`, item === selected, thumb));
  }
  const latest = versions.at(-1);
  const base = $('designSidebarBase');
  const baseContext = JSON.stringify([project.id, page?.id, selected?.id]);
  const baseOptions = JSON.stringify([language, versions.map(item => item.id)]);
  if (base.dataset.options !== baseOptions || base.dataset.context !== baseContext) {
    const previousBase = base.dataset.context === baseContext ? base.value : selected?.id;
    base.replaceChildren(new Option(tr('不使用底稿', 'No revision base'), ''), ...[...versions].reverse().map(item => new Option(
      `${designVersionName(item, versions)}${item === latest ? tr(' · 最新版', ' · Latest') : ''}`, item.id,
    )));
    base.value = versions.some(item => item.id === previousBase) ? previousBase : '';
    base.dataset.options = baseOptions;
    base.dataset.context = baseContext;
  }
  $('designBaseField').hidden = !versions.length;
  const approval = $('designApprovalSummary');
  approval.replaceChildren(node('span', selected ? `${designVersionName(selected, versions)} · ${selected === latest ? tr('本页最新版', 'Latest for this page') : tr('历史版本', 'Earlier version')}` : tr('暂无版本', 'No version yet')));
  approval.dataset.approved = String(Boolean(selected && isCurrentApproval(selected)));
  if (latest && selected !== latest) {
    const open = node('button', tr('切换到最新版', 'Select latest'), 'quiet');
    open.type = 'button';
    open.dataset.designFocus = 'latest';
    open.onclick = () => { selectReviewVersion(latest); $('designPreviewBtn').focus({preventScroll: true}); };
    approval.append(open);
  }
  $('designCurrentTitle').textContent = page ? tr(`当前页面：${page.title}`, `Current page: ${page.title}`) : tr('当前页面', 'Current page');
  const state = $('designCurrentState');
  state.textContent = selected ? designVersionState(selected) : tr('无稿件', 'No draft');
  state.className = selected && isCurrentApproval(selected) ? 'current-tag' : selected && designNeedsReview(selected) ? 'review-tag' : 'design-draft-tag';
  const preview = $('designCurrentPreview');
  if (selected) {
    const title = `${page.title} · ${designVersionName(selected, versions)}`;
    const control = imageButton(selected, title, () => previewReviewVersion(selected));
    control.setAttribute('aria-label', tr(`预览 ${title}`, `Preview ${title}`));
    control.setAttribute('aria-haspopup', 'dialog');
    control.dataset.designFocus = 'current-preview';
    preview.replaceChildren(control);
  } else preview.replaceChildren(node('p', page ? tr('为本页生成或导入第一张设计稿。', 'Generate or import the first draft for this page.') : tr('选择页面后在这里审阅设计稿。', 'Select a page to review its drafts here.')));
}
function renderOrphanDesignArchive() {
  const orphans = project.artifacts.filter(item => !project.pages.some(page => page.id === item.page_id));
  const archive = $('orphanDesignArchive');
  archive.classList.toggle('hidden', !orphans.length);
  $('orphanDesignTitle').textContent = tr(`未关联的历史设计稿（${orphans.length}）`, `Unlinked legacy designs (${orphans.length})`);
  const targets = project.pages.filter(page => page.selected && page.document?.trim());
  $('orphanDesignList').replaceChildren(...orphans.map(item => {
    const row = node('li', '', 'orphan-design-item');
    const title = item.prompt?.match(/^Design a frontend visual for (.+?)\./m)?.[1] || tr(`旧页面稿件 ${item.id}`, `Legacy page design ${item.id}`);
    row.append(node('strong', `${title} · ${designVersionName(item)}`));
    row.append(button(tr('预览', 'Preview'), () => previewImage(item, `${title} · ${item.id}`)));
    const select = document.createElement('select');
    select.setAttribute('aria-label', tr(`将「${title}」关联到页面`, `Link “${title}” to a page`));
    select.append(new Option(tr('选择已保存文档的页面…', 'Choose a page with a saved brief…'), ''));
    for (const page of targets) select.append(new Option(page.title, page.id));
    const link = node('button', tr('关联到此页', 'Link to this page'), 'quiet');
    link.type = 'button';
    link.disabled = !targets.length;
    link.onclick = () => run(link, async () => {
      if (!select.value) throw new Error(tr('请先选择要关联的页面。', 'Choose a target page first.'));
      const saved = await api(`/artifacts/${enc(project.id)}/${enc(item.id)}/link`, json('POST', {page_id: select.value}));
      Object.assign(item, saved);
      renderArtifacts();
      notice($('designFeedback'), tr('旧稿已关联到所选页面，仍需按当前文档重新审阅。', 'Legacy design linked to the selected page; it still requires review against the current brief.'));
    }, $('designFeedback'));
    row.append(select, link);
    return row;
  }));
}
function renderArtifacts() {
  const focusKey = document.activeElement?.dataset.designFocus;
  const pages = project.pages.filter(page => page.selected);
  const page = pages.find(item => item.id === $('designTarget').value);
  const versions = page ? pageDesigns(page.id) : [];
  const selected = versions.find(item => item.id === reviewedDesignId) || versions.at(-1);
  reviewedDesignId = selected?.id;
  const reference = versions.find(item => item.id === referenceId);
  if (pages.length < 2) overview = false;
  $('designNotes').dataset.pageId = page?.id || '';
  $('canvasInspectorTitle').textContent = page ? tr(`本页设置：${page.title}`, `Page settings: ${page.title}`) : tr('当前页面设置', 'Current page settings');
  const onCanvas = overview ? pages.map(entry => ({entry, artifact: pageDesigns(entry.id).at(-1)}))
    : page && !versions.length ? [{entry: page}]
      : (singleDesign ? [selected].filter(Boolean) : versions).map(artifact => ({entry: page, artifact}));
  $('canvasOverview').classList.toggle('hidden', pages.length < 2);
  for (const [id, active] of [['canvasCompare', !overview && !singleDesign], ['canvasSingle', !overview && singleDesign], ['canvasOverview', overview]]) {
    $(id).setAttribute('aria-pressed', String(Boolean(active && (page || overview))));
    $(id).disabled = id === 'canvasOverview' ? pages.length < 2 : !page;
  }
  for (const id of ['canvasPan', 'canvasZoomOut', 'canvasZoomIn', 'canvasFit', 'canvasFitCurrent']) $(id).disabled = !onCanvas.length;
  $('canvasEmpty').classList.toggle('hidden', Boolean(onCanvas.length));
  if (pages.length) $('canvasEmpty').textContent = page
    ? designApprovalHelp(undefined)
    : tr('所选页面缺少功能文档。请在设计范围中选择页面，补齐文档。', 'Selected pages lack briefs. Choose a page under Design scope to complete its brief.');
  const count = onCanvas.filter(item => item.artifact).length;
  const hint = overview ? tr(`多页画布 · ${count}/${pages.length} 个页面有设计稿`, `Multi-page canvas · ${count}/${pages.length} pages have designs`)
    : page ? tr(`${page.title} · ${versions.length} 个版本`, `${page.title} · ${versions.length} ${versions.length === 1 ? 'version' : 'versions'}`)
      : tr('请先选择已保存功能文档的页面。', 'Choose a page with a saved brief first.');
  if ($('designHint').textContent !== hint) $('designHint').textContent = hint;
  const selection = selected && designNeedsReview(selected)
    ? tr(`${designVersionName(selected, versions)} · 基于旧文档，需复核后再确认。`, `${designVersionName(selected, versions)} · Based on older briefs; review before approving.`)
    : designApprovalHelp(selected);
  if ($('designSelection').textContent !== selection) $('designSelection').textContent = selection;
  renderDesignSidebar(pages, page, versions, selected);
  renderOrphanDesignArchive();
  $('revisionBase').classList.toggle('hidden', !reference);
  if (reference) $('revisionBase').replaceChildren(
    node('span', tr(`细修底稿：${designVersionName(reference, versions)}`, `Revision base: ${designVersionName(reference, versions)}`)),
    button(tr('取消底稿', 'Clear base'), () => chooseReference(undefined)),
  );
  const cards = onCanvas.map(({entry, artifact}) => {
    const name = artifact ? designVersionName(artifact) : '';
    const title = overview || !artifact ? entry.title : name;
    const active = entry === page && (overview || !artifact || artifact === selected);
    const card = node('article', '', artifact ? 'artifact' : 'artifact design-placeholder');
    card.classList.toggle('design-overview-card', overview || !artifact);
    card.dataset.canvasId = overview || !artifact ? `page:${entry.id}` : artifact.id;
    card.dataset.reviewPage = entry.id;
    card.dataset.reviewState = !artifact ? 'empty' : isCurrentApproval(artifact) ? 'approved' : designNeedsReview(artifact) ? 'stale' : 'pending';
    card.classList.toggle('selected-artifact', active);
    const status = node('div', '', 'version-status');
    status.dataset.cardHandle = '';
    status.dataset.designFocus = `handle:${card.dataset.canvasId}`;
    status.tabIndex = 0;
    status.setAttribute('role', 'group');
    status.setAttribute('aria-label', tr(`移动 ${title}，使用方向键`, `Move ${title} with arrow keys`));
    const cardTitle = node('strong', title, overview || !artifact ? 'design-card-title' : undefined);
    if (active) {
      status.setAttribute('aria-current', 'true');
      cardTitle.append(node('span', tr('（当前）', ' (current)'), 'briefs-sr'));
    }
    status.append(cardTitle);
    const taskState = node('span', '', 'design-working');
    taskState.hidden = true;
    status.append(taskState);
    if (overview || !artifact) {
      let surface;
      if (artifact) {
        surface = imageButton(artifact, `${title} · ${name}`, () => selectReviewVersion(artifact));
        surface.setAttribute('aria-label', tr(`选中 ${title} · ${name}`, `Select ${title} · ${name}`));
        surface.dataset.designFocus = `draft:${entry.id}`;
      } else {
        surface = node('button', '', 'design-placeholder-control');
        surface.type = 'button';
        surface.dataset.designFocus = `draft:${entry.id}`;
        const ready = Boolean(entry.document?.trim());
        const icon = node('span', '+', 'design-placeholder-icon');
        icon.setAttribute('aria-hidden', 'true');
        surface.append(icon, node('strong', ready ? tr('打开页面设置', 'Open page settings') : tr('补齐功能文档', 'Complete functional brief')), node('small', ready ? tr('为本页生成或导入设计稿', 'Generate or import a draft for this page') : tr('打开本页文档', 'Open this page’s brief')));
        if (ready) surface.setAttribute('aria-haspopup', 'dialog');
        surface.onclick = () => ready ? openCanvasSettings(entry.id, true) : locateDesignPage(entry, true);
      }
      const footer = node('div', '', 'design-card-footer');
      if (name) footer.append(node('strong', name));
      footer.append(node('span', artifact ? designVersionState(artifact) : tr('无稿件', 'No draft'), artifact && isCurrentApproval(artifact) ? 'current-tag' : artifact && designNeedsReview(artifact) ? 'review-tag' : 'design-draft-tag'));
      if (artifact) {
        const open = node('button', tr('审阅', 'Review'), 'quiet design-card-link');
        open.type = 'button';
        open.dataset.designFocus = `overview-review:${entry.id}`;
        open.setAttribute('aria-haspopup', 'dialog');
        open.setAttribute('aria-label', tr(`审阅 ${title} · ${name}`, `Review ${title} · ${name}`));
        open.onclick = () => {
          selectReviewVersion(artifact);
          previewReviewVersion(artifact);
        };
        footer.append(open);
      }
      const failureLink = node('button', tr('查看失败详情', 'View failure'), 'quiet design-card-link');
      failureLink.type = 'button';
      failureLink.dataset.designFocus = `overview-failure:${entry.id}`;
      failureLink.dataset.cardFailure = '';
      failureLink.hidden = true;
      failureLink.onclick = () => {
        const target = [...$('designFailureList').children].find(row => row.dataset.failedPage === entry.id);
        target?.focus();
      };
      footer.append(failureLink);
      card.append(status, surface, footer);
      return card;
    }
    if (artifact.source === 'import') status.append(node('span', tr('导入', 'Imported')));
    if (artifact === reference) status.append(node('span', tr('细修底稿', 'Revision base')));
    if (artifact.base_artifact_id) {
      const base = findArtifact(artifact.base_artifact_id);
      if (base?.page_id === artifact.page_id) status.append(node('span', tr(`细修自${designVersionName(base)}`, `Refined from ${designVersionName(base)}`)));
    }
    status.append(node('span', designVersionState(artifact), isCurrentApproval(artifact) ? 'current-tag' : designNeedsReview(artifact) ? 'review-tag' : 'design-draft-tag'));
    const meta = node('div', '', 'artifact-meta');
    const preview = node('button', tr('放大预览', 'Preview'), 'quiet');
    preview.type = 'button';
    preview.dataset.designFocus = `preview:${artifact.id}`;
    preview.onclick = () => previewReviewVersion(artifact);
    const base = node('button', tr('选作细修底稿', 'Set revision base'), 'quiet');
    base.type = 'button';
    base.dataset.designFocus = `base:${artifact.id}`;
    base.setAttribute('aria-pressed', String(artifact === reference));
    base.disabled = !page.document?.trim();
    base.onclick = () => chooseReference(artifact === reference ? undefined : artifact.id);
    meta.append(preview, base);
    if (artifact.prompt) meta.append(button(tr('查看生成说明', 'View generation prompt'), () => showPrompt(artifact.prompt)));
    card.append(status, imageButton(artifact, title, () => selectReviewVersion(artifact)), meta);
    return card;
  });
  if (overview) {
    const tile = node('div', '', 'artifact design-placeholder design-scope-tile');
    tile.dataset.canvasId = 'scope-link';
    const link = node('a', '', 'design-placeholder-control');
    link.href = '#briefs';
    link.dataset.designFocus = 'scope-link';
    const icon = node('span', '+', 'design-placeholder-icon');
    icon.setAttribute('aria-hidden', 'true');
    link.append(icon, node('strong', tr('补选设计页面', 'Add pages to the design scope')), node('small', tr('前往盘点与文档', 'Go to Inventory & Docs')));
    link.onclick = () => $('briefs').focus({preventScroll: true});
    tile.append(link);
    cards.push(tile);
  }
  designCanvas.render(JSON.stringify([project.id, overview ? 'overview' : singleDesign ? 'single' : 'compare', overview ? null : page?.id, singleDesign && !overview ? selected?.id : null]), cards, {overview});
  markWorkingDesignPage();
  if (focusKey) {
    const control = [...$('designTools').querySelectorAll('[data-design-focus]')].find(item => item.dataset.designFocus === focusKey);
    (control || $('designHint')).focus({preventScroll: true});
  }
}
const handoffPages = () => project?.pages.filter(page => page.selected) || [];
const handoffApproval = page => {
  const latest = project?.artifacts.filter(item => item.page_id === page.id).at(-1);
  return latest && isCurrentApproval(latest) ? latest : undefined;
};
function implementationInputs() {
  return {scope: JSON.stringify([project?.analysis?.scope, project?.analysis?.target_page, handoffPages().map(page => page.id).sort()]), designs: JSON.stringify(handoffPages().map(page => [page.id, page.brief_revision, handoffApproval(page)?.id]).sort((a, b) => a[0].localeCompare(b[0])))};
}
function implementationText(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}
function implementationCondition(id, state, text) {
  $(id).dataset.state = state;
  implementationText(id, text);
}
function updateImplementationControls() {
  const selected = handoffPages();
  const remaining = selected.filter(page => !handoffApproval(page));
  const proposal = project && implementation?.projectId === project.id ? implementation : undefined;
  const inputs = implementationInputs();
  if (proposal?.inputs && !proposal.invalid) {
    if (proposal.inputs.scope !== inputs.scope) proposal.invalid = 'scope';
    else if (proposal.inputs.designs !== inputs.designs) proposal.invalid = 'designs';
  }
  const stale = Boolean(proposal?.invalid || (proposal && remaining.length));
  const textOk = Boolean(config?.ai_configured || relayReady('text'));
  const writable = Boolean(project?.writable);
  const ready = Boolean(proposal && !stale);
  const state = implementationBusy ? ['busy', implementationOperation === 'write' ? tr('复查与写入中', 'Rechecking and writing') : tr('方案生成中', 'Generating proposal')] : stale ? ['stale', tr('方案已失效 · 需要重新生成', 'Proposal stale · regenerate')]
    : ready ? ['ready', tr('方案已就绪 · 可审阅', 'Proposal ready for review')]
      : implementationReceipt ? ['written', tr('已写入项目', 'Written to project')]
        : writable && selected.length && !remaining.length && textOk ? ['idle', tr('待生成', 'Ready to generate')] : ['blocked', tr('未满足生成条件', 'Generation requirements not met')];
  $('implementationState').dataset.state = state[0];
  implementationText('implementationState', state[1]);
  $('planImplementation').setAttribute('aria-busy', String(implementationBusy && implementationOperation === 'generate'));
  $('applyImplementation').setAttribute('aria-busy', String(implementationBusy && implementationOperation === 'write'));
  $('implementationStaleReview').classList.toggle('hidden', !stale);
  implementationCondition('implementationApproval', selected.length && !remaining.length ? 'ready' : 'warning', !selected.length
    ? tr('待选择 · 请在页面盘点中勾选目标页面。', 'Pages needed · select target pages in inventory.') : remaining.length
      ? tr(`待确认 · ${remaining.map(page => page.title).join('、')}`, `Approval needed · ${remaining.map(page => page.title).join(', ')}`)
      : tr(`✓ 已确认 ${selected.length}/${selected.length} 个页面的最新版`, `✓ Latest designs approved for ${selected.length}/${selected.length} pages`));
  const link = $('implementationPrerequisiteLink');
  link.classList.toggle('hidden', Boolean(selected.length && !remaining.length));
  link.href = !project ? '#project' : selected.length ? '#design' : '#briefs';
  implementationText('implementationPrerequisiteLink', !project ? tr('连接或打开项目', 'Connect or open a project') : selected.length ? tr('前往设计审稿', 'Go to design review') : tr('前往页面盘点', 'Go to page inventory'));
  implementationCondition('implementationModel', textOk ? 'ready' : 'warning', textOk ? tr('✓ 已配置文本模型。生成需要模型支持图片输入。', '✓ Text model configured. Generation requires image input support.') : tr('未就绪 · 请在模型设置中检查文本模型。', 'Not ready · check the text model in Model settings.'));
  const fresh = proposal?.invalid === 'scope' ? tr('改动范围已变更，请重新生成。', 'The scope changed. Generate a new proposal.')
    : proposal?.invalid === 'designs' || (proposal && remaining.length) ? tr('功能文档或确认稿已变更，请核对后重新生成。', 'Briefs or approved designs changed. Review them and regenerate.')
      : proposal?.invalid === 'conflict' ? tr('写入时发现冲突，方案已停用。请核对源码和确认稿后重新生成。', 'A write conflict disabled this proposal. Check the source and approvals, then regenerate.')
        : tr('写入前由服务器复查源文件及方案是否仍有效。', 'The server rechecks the source and proposal before writing.');
  implementationCondition('implementationFreshness', stale ? 'warning' : 'neutral', fresh);
  $('planImplementation').disabled = implementationBusy || !writable || !selected.length || Boolean(remaining.length) || !textOk;
  implementationText('planImplementation', stale || ready ? tr('重新生成方案', 'Regenerate proposal') : implementationReceipt ? tr('生成下一次改动', 'Generate another change') : tr('生成改动方案', 'Generate proposal'));
  implementationText('implementationStatusNote', stale ? fresh : ready ? tr('请核对差异与检查范围。', 'Review the diff and check coverage.') : '');
  implementationText('implementationJobHelp', implementationBusy ? (implementationOperation === 'write' ? tr('服务器正在复查并写入，完成后请查看写入记录。', 'The server is rechecking and writing files. See the write record when it finishes.') : tr('后台生成中。重新打开同一项目可继续查询。', 'Generation continues in the background. Reopen this project to check its status.'))
    : !project ? tr('请先连接项目。', 'Connect a project first.')
      : !writable ? tr('当前项目为只读，无法生成改动方案；仍可导出可用设计稿。', 'This project is read-only and cannot generate a proposal. Available designs can still be exported.')
        : !selected.length ? tr('请先选择目标页面。', 'Select target pages first.')
          : remaining.length ? tr('请先确认所选页面的最新版设计。', 'Approve the latest design for each selected page first.')
            : !textOk ? tr('请先配置支持图片输入的文本模型。', 'Configure a text model that supports image input first.')
              : ready ? tr('方案生成完成。可审阅，或重新生成。', 'Proposal generated. Review it or generate again.')
                : tr('生成不会修改源文件。可稍后返回同一项目查询任务。', 'Generation does not modify source files. Reopen this project later to check the job.'));
  $('applyImplementation').disabled = implementationBusy || !ready || !writable || !selected.length;
  implementationText('applyImplementation', tr('写入项目', 'Write to project'));
  const writeHelp = !project ? tr('请先连接项目。', 'Connect a project first.')
    : !writable ? tr('当前项目为只读；已有项目会保留原权限。请按目录重新连接并勾选写入授权。', 'This project is read-only. Existing projects keep their access; reconnect by directory and enable write access.')
      : implementationBusy ? tr('后台仍在处理，请等待任务结束。', 'A background task is still running. Wait for it to finish.')
        : !selected.length ? tr('没有选中的页面；请在页面盘点中勾选目标页面。', 'No pages are selected. Select target pages in inventory.')
          : remaining.length ? tr(`还有页面未确认最新版设计：${remaining.map(page => page.title).join('、')}。`, `Approve the latest designs for: ${remaining.map(page => page.title).join(', ')}.`)
            : stale ? tr('方案已过期；请检查状态说明并重新生成。', 'The proposal is stale. Check the status and regenerate it.')
              : !proposal ? tr('尚无待写入方案；先生成并审阅代码差异。', 'There is no proposal to apply. Generate and review a code diff first.')
                : tr('确认后会修改项目中的源文件。', 'Confirmation will modify source files in the project.');
  implementationText('implementationWriteHelp', writeHelp);
  $('implementationWriteHelp').dataset.state = $('applyImplementation').disabled ? 'blocked' : 'ready';
  $('applyImplementation').title = writeHelp;
  return proposal;
}
const implementationHunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
function implementationDiffPath(line) {
  return line.slice(4).split('\t')[0];
}
function splitImplementationDiff(diff) {
  const lines = diff.split(/\r?\n/);
  const git = lines.some(line => line.startsWith('diff --git '));
  const sections = [];
  let before = 0, after = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (git && line.startsWith('diff --git ')) {
      sections.push({index, name: line.slice(11).replace(/^a\/.*? b\//, '')});
      before = after = 0;
      continue;
    }
    if (!git && (before || after)) {
      if (line[0] === ' ' || line[0] === '-') before--;
      if (line[0] === ' ' || line[0] === '+') after--;
      if (before < 0 || after < 0 || ![' ', '-', '+', '\\'].includes(line[0])) return [];
      continue;
    }
    if (line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')) {
      const next = implementationDiffPath(lines[index + 1]);
      const name = next === '/dev/null' ? implementationDiffPath(line) : next;
      if (!git) sections.push({index, name});
      else if (sections.length) sections.at(-1).name = name.replace(/^[ab]\//, '');
    } else if (!git) {
      const hunk = line.match(implementationHunk);
      if (hunk) { before = Number(hunk[2] ?? 1); after = Number(hunk[4] ?? 1); }
    }
  }
  return sections.map((entry, index) => ({...entry, text: lines.slice(index ? entry.index : 0, sections[index + 1]?.index ?? lines.length).join('\n')}));
}
function implementationComparison(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length > 2000) return;
  const hunks = [];
  let active, before, after, left, right, added = 0, removed = 0;
  let deletions = [], insertions = [];
  const flush = () => {
    for (let i = 0; i < Math.max(deletions.length, insertions.length); i++) active.rows.push([deletions[i], insertions[i]]);
    deletions = []; insertions = [];
  };
  for (const [index, line] of lines.entries()) {
    const header = line.match(implementationHunk);
    if (header) {
      if (active && (before || after)) return;
      if (active) flush();
      left = Number(header[1]); right = Number(header[3]);
      before = Number(header[2] ?? 1); after = Number(header[4] ?? 1);
      active = {heading: line, rows: []};
      hunks.push(active);
    } else if (active) {
      if (line === '\\ No newline at end of file' || (!line && index === lines.length - 1)) continue;
      if (line[0] === ' ' && before > 0 && after > 0) {
        flush(); before--; after--;
        active.rows.push([{number: left++, text: line.slice(1)}, {number: right++, text: line.slice(1)}]);
      } else if (line[0] === '-' && before > 0) {
        before--; removed++;
        deletions.push({number: left++, text: line.slice(1), kind: 'remove'});
      } else if (line[0] === '+' && after > 0) {
        after--; added++;
        insertions.push({number: right++, text: line.slice(1), kind: 'add'});
      } else return;
    }
  }
  if (!active || before || after) return;
  flush();
  return {hunks, added, removed};
}
function renderImplementationComparison(text) {
  const table = node('table', '', 'impl-unified');
  table.setAttribute('aria-labelledby', 'implementationDiffTitle');
  const labels = table.createTHead().insertRow();
  for (const label of [tr('原行', 'Old'), tr('新行', 'New'), tr('代码（− 删除，+ 添加）', 'Code (− removed, + added)')]) {
    const heading = node('th', label);
    heading.scope = 'col';
    labels.append(heading);
  }
  const body = table.createTBody();
  let oldLine = 0, newLine = 0, inHunk = false;
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(implementationHunk);
    if (!line) continue;
    const row = body.insertRow();
    if (header || !inHunk || line[0] === '\\') {
      if (header) {
        inHunk = true;
        oldLine = Number(header[1]);
        newLine = Number(header[3]);
      }
      const meta = row.insertCell();
      meta.colSpan = 3;
      meta.className = 'impl-diff-meta';
      meta.textContent = line;
      continue;
    }
    const removed = line[0] === '-';
    const added = line[0] === '+';
    if (removed || added) row.className = removed ? 'impl-remove' : 'impl-add';
    row.insertCell().textContent = added ? '' : oldLine++;
    row.insertCell().textContent = removed ? '' : newLine++;
    row.insertCell().append(node('code', line));
  }
  return table;
}
function implementationList(id, entries, paths = false) {
  $(id).replaceChildren(...entries.map(entry => {
    const item = node('li', paths ? '' : entry);
    if (paths) item.append(node('code', entry));
    return item;
  }));
}
function renderImplementationReview(proposal) {
  const {checked = [], skipped = []} = proposal?.validation ?? {};
  const coverage = proposal?.coverage ?? [];
  const diff = proposal?.diff || '';
  const files = diff ? splitImplementationDiff(diff) : [];
  $('implementationReviewEmpty').classList.toggle('hidden', Boolean(proposal));
  $('implementationReviewControls').classList.toggle('hidden', !proposal);
  $('implementationOpenChecks').classList.toggle('hidden', !proposal);
  $('implementationDiffCount').textContent = files.length ? `(${files.length})` : '';
  $('implementationCheckedCount').textContent = proposal?.validation ? `(${checked.length})` : '';
  $('implementationSkippedCount').textContent = proposal?.validation ? `(${skipped.length})` : '';
  for (const control of $('implementationReviewControls').querySelectorAll('button')) {
    const active = implementationView === control.dataset.implView;
    control.setAttribute('aria-pressed', String(active));
    $(control.getAttribute('aria-controls')).classList.toggle('hidden', !proposal || !active);
  }
  const checkText = checked.length ? tr(`${checked.length} 个文件通过语法检查。`, `${checked.length} files passed syntax checks.`) : proposal?.validation
    ? tr('报告中没有通过语法检查的文件。', 'The report lists no files as having passed syntax checks.')
    : tr('暂无自动检查结果。', 'No automated check results are available.');
  implementationText('implementationValidation', checkText);
  implementationText('implementationCheckSummary', checkText);
  implementationText('implementationReviewSummary', !proposal ? tr('尚无可审阅方案。', 'No proposal to review yet.') : files.length
    ? tr(`差异涉及 ${files.length} 个文件。${checkText}`, `Diff covers ${files.length} files. ${checkText}`)
    : checkText);
  implementationText('implementationSkippedSummary', skipped.length ? tr(`${skipped.length} 个文件未自动检查，建议手动验证。`, `${skipped.length} files were not checked automatically. Verify them manually.`)
    : proposal?.validation ? tr('报告未列出跳过的文件；语法检查不运行项目构建，也不代表已完成全面验证。', 'The report lists no skipped files. Syntax checks do not run the project build or imply full validation.')
      : tr('服务端未提供检查覆盖范围。', 'The server did not report check coverage.'));
  implementationList('implementationCheckedFiles', checked, true);
  implementationList('implementationSkippedFiles', skipped, true);
  implementationList('implementationCoverageList', coverage.map(page => `${page.title} (${page.component}): ${page.summary} · ${tr('模型的一致性说明（需人工核对）', 'Model consistency note (verify manually)')}: ${page.consistency} · ${page.files}`));
  $('implementationCoverage').classList.toggle('hidden', !coverage.length);
  const list = $('implementationFileList');
  const focusIndex = document.activeElement?.dataset.implFile;
  $('implementationFiles').classList.toggle('hidden', !files.length);
  function showFile(index, resetScroll = false) {
    implementationFile = files[index] ? index : 0;
    const file = files[implementationFile];
    for (const control of list.querySelectorAll('button')) control.setAttribute('aria-pressed', String(Number(control.dataset.implFile) === implementationFile));
    implementationText('implementationDiffTitle', file?.name || tr('代码差异', 'Code diff'));
    const text = file?.text || diff || (proposal ? tr('方案未返回代码差异。', 'No diff was returned for this proposal.') : '');
    const panel = $('implementationComparison');
    const code = $('implementationDiffCode');
    // Only align hunks when the file boundary and line counts are known.
    if (code.dataset.text !== text || code.dataset.language !== language || code.dataset.framed !== String(Boolean(file))) {
      const comparison = file && implementationComparison(text);
      panel.replaceChildren(...(comparison ? [renderImplementationComparison(text)] : []));
      panel.classList.toggle('hidden', !comparison);
      $('implementationRawDiff').classList.toggle('hidden', Boolean(comparison));
      $('implementationRawDisclosure').classList.toggle('hidden', !comparison);
      $('implementationRawDisclosure').open = false;
      $('implementationRawText').textContent = comparison ? text : '';
      implementationText('implementationDiffStats', comparison ? `+${comparison.added}  −${comparison.removed}` : '');
      code.textContent = comparison ? '' : text;
      code.dataset.text = text;
      code.dataset.language = language;
      code.dataset.framed = String(Boolean(file));
    }
    if (resetScroll) {
      $('implementationDiff').closest('details').open = true;
      $('implementationDiff').scrollTo(0, 0);
    }
  }
  list.replaceChildren(...files.map((file, index) => {
    const item = node('li', '');
    const control = node('button', '', 'quiet');
    control.type = 'button';
    const path = node('code', file.name);
    control.append(path);
    const normalized = value => String(value).replace(/^\.\//, '');
    if (skipped.some(path => normalized(path) === normalized(file.name))) {
      control.append(node('span', tr('未自动检查', 'Not checked'), 'impl-file-status'));
    } else if (checked.some(path => normalized(path) === normalized(file.name))) {
      control.append(node('span', tr('语法检查通过', 'Syntax check passed'), 'impl-file-status'));
    }
    control.dataset.implFile = index;
    control.setAttribute('aria-controls', 'implementationDiff');
    control.onclick = () => showFile(index, true);
    item.append(control);
    return item;
  }));
  showFile(implementationFile);
  if (focusIndex !== undefined && implementationView === 'diff') (list.querySelectorAll('button')[Number(focusIndex)] || $('implementationState')).focus({preventScroll: true});
}
for (const control of $('implementationReviewControls').querySelectorAll('button')) control.onclick = () => {
  implementationView = control.dataset.implView;
  renderImplementationReview(updateImplementationControls());
};
$('implementationOpenChecks').onclick = () => {
  const proposal = updateImplementationControls();
  if (!proposal) return;
  implementationView = 'checks';
  renderImplementationReview(proposal);
  $('implementationReviewControls').querySelector('[data-impl-view="checks"]').focus();
};
function renderHandoff() {
  const proposal = updateImplementationControls();
  const selected = handoffPages();
  const approved = selected.filter(handoffApproval).length;
  implementationText('implementationRailProject', project?.name || tr('尚未连接项目', 'No project connected'));
  implementationText('implementationRailAccess', project ? [project.path, projectAccessLabel(project.writable)].filter(Boolean).join(' · ') : '');
  implementationText('implementationProject', project?.name || project?.path || '—');
  implementationText('implementationFound', project ? String(project.pages.length) : '—');
  implementationText('implementationSelected', project ? String(selected.length) : '—');
  implementationText('implementationApproved', selected.length ? `${approved}/${selected.length}` : '—');
  const meter = $('implementationApprovalMeter');
  meter.classList.toggle('hidden', !selected.length);
  meter.max = selected.length || 1;
  meter.value = approved;
  $('implementationStageNav').setAttribute('aria-label', tr('工作区阶段', 'Workspace stages'));
  implementationText('implementationScope', project?.analysis?.scope === 'single' ? tr('单页修改', 'Single-page change') : project?.analysis?.scope === 'full' ? tr('全量重设计', 'Whole frontend') : selected.length ? tr('所选页面', 'Selected pages') : '—');
  implementationText('implementationTargets', selected.length ? selected.map(page => page.path ? `${page.title} · ${page.path}` : page.title).join(tr('、', ', ')) : project?.analysis?.target_page || '—');
  implementationText('handoffIntro', project ? tr(`已确认 ${approved}/${selected.length} 个所选页面。方案使用已确认设计稿、功能文档和相关源码片段。生成不会写入项目。`, `${approved}/${selected.length} selected pages approved. The proposal uses approved designs, briefs, and relevant source excerpts. Generating does not write to the project.`) : tr('连接项目并确认所选页面的设计稿后，即可在此交接审阅。', 'Connect a project and approve the selected designs to start handoff.'));
  const inputs = $('implementationInputTags');
  inputs.setAttribute('aria-label', tr('方案输入', 'Proposal inputs'));
  const tags = project ? [[project.name || project.path, '▰']] : [];
  if (approved === 1) {
    const artifact = selected.map(handoffApproval).find(Boolean);
    tags.push([`${designPage(artifact).title} · ${designVersionName(artifact)}`, '◇']);
  } else if (approved > 1) {
    tags.push([tr(`${approved} 份已确认的最新版设计稿`, `${approved} approved latest designs`), '◇']);
  }
  inputs.replaceChildren(...tags.map(([label, symbol]) => {
    const item = node('li', '', 'impl-input-tag');
    const icon = node('span', symbol);
    icon.setAttribute('aria-hidden', 'true');
    item.append(icon, node('span', label));
    return item;
  }));
  renderImplementationReview(proposal);
  $('deployImplementation').classList.toggle('hidden', !implementationReceipt?.deployment_token);
  $('deployImplementation').disabled = Boolean(deploymentJob);
  $('implementationReceiptDetails').classList.toggle('hidden', !implementationReceipt);
  const {at, files = [], pages = []} = implementationReceipt ?? {};
  const date = at ? new Date(at).toLocaleString(tr('zh-CN', 'en')) : '';
  implementationText('implementationReceipt', implementationReceipt
    ? tr(`写入成功${date ? ` · ${date}` : ''} · ${files.length} 个文件`, `Write succeeded${date ? ` · ${date}` : ''} · ${files.length} files`)
    : tr('暂无项目写入记录。', 'No project writes recorded.'));
  implementationText('implementationReceiptPages', pages.length ? tr(`页面：${pages.map(page => page.title).join('、')}`, `Pages: ${pages.map(page => page.title).join(', ')}`) : '');
  implementationList('implementationReceiptFiles', files, true);
  $('implementationInputs').classList.toggle('hidden', !selected.length);
  const area = $('handoffGrid');
  area.replaceChildren();
  for (const page of selected) {
    const artifact = handoffApproval(page);
    const card = node('article', '', 'handoff-card');
    const heading = node('div', '', 'handoff-heading');
    heading.append(node('h4', page.title), node('strong', artifact ? tr('✓ 已确认', '✓ Approved') : tr('待确认', 'Approval needed'), artifact ? 'current-tag' : 'review-tag'));
    if (artifact) {
      const preview = node('button', tr('预览确认稿', 'Preview approved design'), 'quiet');
      preview.type = 'button';
      preview.setAttribute('aria-label', tr(`预览「${page.title}」确认稿`, `Preview approved design for ${page.title}`));
      preview.onclick = () => previewImage(artifact, `${page.title} · ${designVersionName(artifact)}`);
      heading.append(preview);
    }
    card.append(heading);
    if (page.document) {
      const brief = node('details', '', 'handoff-brief');
      brief.append(node('summary', tr('当前功能文档', 'Current functional brief')), node('pre', page.document, 'prompt'));
      card.append(brief);
    }
    area.append(card);
  }
}
for (const [id, mode] of [['canvasOverview', 'overview'], ['canvasCompare', 'compare'], ['canvasSingle', 'single']]) {
  $(id).onclick = () => {
    overview = mode === 'overview';
    singleDesign = mode === 'single';
    renderArtifacts();
    renderAvailability();
  };
}
$('designTarget').onchange = () => selectDesignTarget($('designTarget').value, true);
$('editDesignRequirements').onclick = $('designPageSettings').onclick = event => setDesignInspector(true, event.currentTarget);
$('openDesignRevision').onclick = event => {
  if (!project) return;
  const id = $('designSidebarBase').value;
  if (id) chooseReference(id, event.currentTarget);
  else {
    chooseReference(undefined);
    setDesignInspector(true, event.currentTarget);
  }
};
$('designInspectorImport').onclick = () => {
  if (!$('importDesign').disabled) $('importDesign').click();
};
$('designPreviewBtn').onclick = () => previewReviewVersion(findArtifact(reviewedDesignId));
async function approveReviewedVersion(item, control, inPreview = false) {
  if (approvalBusy || !designCanApprove(item)) return;
  approvalBusy = true;
  await run(control, async () => {
    if (await confirmDesign(item)) {
      if (inPreview && $('imageDialog').open) $('imageDialog').close();
    }
  }, $(inPreview ? 'imageReviewFeedback' : 'designFeedback'));
  approvalBusy = false;
  renderAvailability();
  if (document.activeElement === document.body) {
    if (inPreview && $('imageDialog').open) $('imageDialog').querySelector('[data-close]').focus();
    else if (!inPreview) (control.disabled ? $('designPreviewBtn') : control).focus({preventScroll: true});
  }
}
$('approveDesignVersion').onclick = () => approveReviewedVersion(findArtifact(reviewedDesignId), $('approveDesignVersion'));
$('imageReviewApprove').onclick = () => approveReviewedVersion(findArtifact(designPreviewId), $('imageReviewApprove'), true);
$('designNotes').oninput = () => { clearPrompt(); renderAvailability(); };
$('saveDesignNotes').onclick = () => run($('saveDesignNotes'), async () => {
  const page = project.pages.find(item => item.id === $('designTarget').value);
  if (!page) return;
  await savePage(page, {design_notes: $('designNotes').value});
  notice($('designInspectorFeedback'), tr('本页设计要求已保存。', 'Page design notes saved.'));
  renderArtifacts();
  renderAvailability();
}, $('designInspectorFeedback'));
function clearPrompt() {
  // Prompt preview UI was removed; keep legacy design event handlers safe.
}
function showPrompt(text) {
  if (typeof text === 'string' && text.trim()) window.alert(text);
}
function saveRelay() {
  for (const [id, key] of Object.entries(relayFields)) relay[key] = $(id).value.trim();
  relay.imageIndependent = $('relayImageIndependent').checked;
  $('relayImageIndependentFields').classList.toggle('hidden', !relay.imageIndependent);
  try {
    localStorage.setItem(relayStorageKey, JSON.stringify(relay));
    relayStorageAvailable = true;
  } catch {
    relayStorageAvailable = false;
  }
  renderAvailability();
}
for (const id of Object.keys(relayFields)) $(id).oninput = saveRelay;
$('relayImageIndependent').onchange = saveRelay;

for (const [kind, title] of [['text', 'Text'], ['image', 'Image']]) {
  const prefix = `relay${title}`;
  const lookup = $(`${prefix}Lookup`);
  const shortlistPanel = $(`${prefix}Candidates`);
  const checklist = $(`${prefix}Models`);
  const selectors = [$(`active${title}Model`), $(`settings${title}Model`), $(`list${title}Model`)];
  const shortlistOutput = $(`${prefix}Shortlist`);
  const currentOutput = $(`${prefix}Current`);
  const fetchButton = $(`fetch${title}Models`);
  const connectionFields = [$(`${prefix}Base`), $(`${prefix}Key`)];
  const lookupFields = [...connectionFields, $(`${prefix}Protocol`)];
  const modelKey = `${kind}Model`;
  const listKey = `${kind}Models`;
  const shortlistKey = `${kind}Shortlist`;
  let lookupRevision = 0;
  let lookupState = 'idle';
  let lookupError = '';
  let lookupTime;
  function renderLookup() {
    const count = (relay[listKey] || []).length;
    const reason = lookupError instanceof TypeError ? tr('无法连接服务，请检查网络', 'network connection failed') : lookupError?.message || tr('服务未返回详细原因', 'the service gave no details');
    const states = {
      idle: tr('按需获取上游模型列表。', 'Fetch the upstream list when needed.'),
      missing: tr('请先填写对应渠道的接口地址和 API Key。', 'Enter the channel endpoint and API key first.'),
      loading: tr('正在获取模型…', 'Fetching models…'),
      success: tr(`获取成功 · 共 ${count} 个模型。勾选以加入候选。`, `List fetched · ${count} models. Check models to add them to your shortlist.`),
      empty: tr('上游未返回模型。请检查渠道和权限后重试。', 'The provider returned no models. Check the channel and permissions, then retry.'),
      error: tr(`获取失败：${reason}。请检查渠道后重试；已有候选和选择未变更。`, `Could not fetch the list: ${reason}. Check the channel and retry. Your shortlist and selection are unchanged.`),
    };
    lookup.dataset.state = lookupState;
    const lastUpdate = lookupState === 'success' && lookupTime ? lookupTime.toLocaleString(tr('zh-CN', 'en')) : '';
    lookup.textContent = states[lookupState] + (lastUpdate ? tr(` 上次更新：${lastUpdate}`, ` Last updated: ${lastUpdate}`) : '');
    const retry = ['error', 'empty'].includes(lookupState);
    const fetchLabel = kind === 'text' ? tr('↻ 获取文本列表', '↻ Fetch text list') : tr('↻ 获取图片列表', '↻ Fetch image list');
    fetchButton.textContent = retry ? tr('↻ 重试', '↻ Retry') : fetchLabel;
    fetchButton.setAttribute('aria-label', retry ? (kind === 'text' ? tr('重新获取文本模型列表', 'Retry fetching text models') : tr('重新获取图片模型列表', 'Retry fetching image models')) : fetchLabel);
  }
  function renderSelection() {
    currentOutput.textContent = relay[modelKey] || tr('未选择', 'None selected');
  }
  function renderSelectors() {
    const shortlist = relay[shortlistKey] || [];
    if (!shortlist.includes(relay[modelKey])) relay[modelKey] = shortlist[0] || '';
    for (const select of selectors) {
      select.replaceChildren(...(shortlist.length ? shortlist.map(model => new Option(model, model)) : [new Option(tr('暂无候选模型', 'No candidate models'), '')]));
      select.value = relay[modelKey];
      select.disabled = !shortlist.length;
    }
    renderSelection();
  }
  function renderShortlist() {
    const shortlist = relay[shortlistKey] || [];
    $(`${prefix}ShortlistCount`).textContent = `(${shortlist.length})`;
    shortlistOutput.replaceChildren(...(shortlist.length ? shortlist : [tr('暂无候选模型', 'No candidate models')]).map(model => node('li', model)));
  }
  function renderChecklist() {
    const models = relay[listKey] || [];
    const shortlist = new Set(relay[shortlistKey] || []);
    shortlistPanel.classList.toggle('hidden', !models.length);
    $(`${prefix}Count`).textContent = `(${models.length})`;
    checklist.replaceChildren(...models.map(model => {
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = model;
      checkbox.checked = shortlist.has(model);
      label.append(checkbox, node('span', model));
      return label;
    }));
  }
  renderSelectors();
  renderChecklist();
  renderShortlist();
  renderLookup();
  translateModelLists.push(() => { renderSelectors(); renderShortlist(); renderLookup(); });
  checklist.onchange = () => {
    relay[shortlistKey] = Array.from(checklist.querySelectorAll('input:checked'), input => input.value);
    renderSelectors();
    renderShortlist();
    saveRelay();
  };
  for (const select of selectors) select.onchange = () => {
    relay[modelKey] = select.value;
    for (const other of selectors) other.value = select.value;
    renderSelection();
    saveRelay();
  };
  function invalidateLookup(clearModels) {
    lookupRevision++;
    lookupState = 'idle';
    renderLookup();
    if (clearModels) {
      relay[listKey] = [];
      relay[shortlistKey] = [];
      renderSelectors();
      renderChecklist();
      renderShortlist();
      saveRelay();
    }
  }
  for (const field of lookupFields) field.addEventListener('input', () => invalidateLookup(connectionFields.includes(field)));
  if (kind === 'image') {
    for (const part of ['Base', 'Key', 'Protocol']) $(`relayText${part}`).addEventListener('input', () => {
      if (!relay.imageIndependent) invalidateLookup(part !== 'Protocol');
    });
    $('relayImageIndependent').addEventListener('change', () => invalidateLookup(true));
  }
  fetchButton.onclick = async () => {
    if (!relayConnected(kind)) {
      lookupState = 'missing';
      renderLookup();
      return;
    }
    const revision = lookupRevision;
    fetchButton.disabled = true;
    lookupState = 'loading';
    renderLookup();
    try {
      const {models} = await api(`/models/${kind}`, {method: 'POST'}, kind);
      if (revision !== lookupRevision) return;
      relay[listKey] = models;
      const available = new Set(models);
      relay[shortlistKey] = (relay[shortlistKey] || []).filter(model => available.has(model));
      renderSelectors();
      renderChecklist();
      renderShortlist();
      if (models.length) shortlistPanel.open = true;
      saveRelay();
      lookupTime = new Date();
      lookupState = models.length ? 'success' : 'empty';
    } catch (error) {
      if (revision === lookupRevision) {
        lookupState = 'error';
        lookupError = error;
      }
    } finally {
      fetchButton.disabled = false;
      renderLookup();
    }
  };
}
$('regenerateCurrentDesign').onclick = () => run($('regenerateCurrentDesign'), () => {
  const page = project?.pages.find(item => item.id === $('designTarget').value);
  if (!page || !pageDesigns(page.id).length) return;
  const payload = {project_id: project.id, page_id: page.id, prompt: $('designNotes').value};
  referenceId = undefined;
  renderAvailability();
  return generateDesign(payload);
}, $('designFeedback'));
$('generateBtn').onclick = () => run($('generateBtn'), () => generateDesign(), $('designFeedback'));
function designProvider(kind) {
  if (relayReady(kind)) {
    const base = kind === 'image' && !relay.imageIndependent ? relay.textBase : relay[`${kind}Base`];
    let host;
    try { host = new URL(base).hostname; } catch { /* Do not display raw endpoints or credentials. */ }
    return [host || tr('浏览器配置的服务商', 'Browser-configured provider'), relay[`${kind}Model`]].filter(Boolean).join(' · ');
  }
  return config?.ai_configured ? tr('服务端配置的服务商（未公开名称）', 'Server-configured provider (name not exposed)') : tr('尚未配置', 'Not configured');
}
function designProviderNotice() {
  const provider = designProvider('image');
  return tr(`将向 ${provider} 发送所选源码片段、提示词及相关设计输入，不发送整个仓库。细修还会发送所选底稿。服务商可能收费。`, `Selected source excerpts, prompts, and related design inputs go to ${provider}, not the entire repository. Refinements also send the selected base image. Provider charges may apply.`);
}
function markWorkingDesignPage() {
  const current = designJob?.id === project?.id && generating ? designJob?.current : undefined;
  for (const card of $('artifactGrid').querySelectorAll('[data-review-page]')) {
    const badge = card.querySelector('.design-working');
    const pageId = card.dataset.reviewPage;
    const running = pageId === current;
    const failed = !running && designFailures.has(pageId);
    badge.hidden = !(running || failed);
    badge.dataset.state = failed ? 'failed' : 'running';
    badge.textContent = running ? tr('生成中', 'Generating') : failed ? tr('生成失败', 'Generation failed') : '';
    const failureLink = card.querySelector('[data-card-failure]');
    if (failureLink) failureLink.hidden = !failed;
  }
}
function renderDesignTask() {
  $('designFailureList').setAttribute('aria-label', tr('失败页面', 'Failed pages'));
  if (!project) return;
  const pages = project.pages.filter(page => page.selected);
  const job = designJob?.id === project.id ? designJob : undefined;
  const currentDrafts = pages.filter(hasCurrentDesign).length;
  const coverage = pages.length ? tr(`已有当前稿 ${currentDrafts}/${pages.length} 页`, `Current drafts: ${currentDrafts}/${pages.length} selected pages`) : tr('尚未选入设计页面', 'No pages selected for design');
  if ($('designDraftCoverage').textContent !== coverage) $('designDraftCoverage').textContent = coverage;
  const counts = {approved: 0, pending: 0, stale: 0, empty: 0};
  for (const page of pages) {
    const item = pageDesigns(page.id).at(-1);
    counts[!item ? 'empty' : isCurrentApproval(item) ? 'approved' : designNeedsReview(item) ? 'stale' : 'pending']++;
  }
  const failures = pages.flatMap(page => designFailures.has(page.id) ? [{page, failure: designFailures.get(page.id)}] : []);
  const metrics = [
    ['approved', '✓', tr('已确认', 'Approved'), counts.approved],
    ['pending', '◷', tr('待确认', 'Needs approval'), counts.pending],
    ['stale', '!', tr('需重审', 'Review again'), counts.stale],
    ['empty', '○', tr('无稿件', 'No draft'), counts.empty],
    ['failed', '×', tr('生成失败', 'Generation failed'), failures.length],
  ];
  const totals = $('designTotals');
  const key = JSON.stringify(metrics);
  if (totals.dataset.metrics !== key) {
    totals.dataset.metrics = key;
    totals.replaceChildren(...metrics.map(([state, symbol, label, count]) => {
      const item = node('li', '', 'design-total');
      item.dataset.state = state;
      const marker = node('span', symbol, 'design-total-mark');
      marker.setAttribute('aria-hidden', 'true');
      item.append(marker, node('span', `${label} ${count}`));
      return item;
    }));
  }
  const scope = job ? tr(`涉及页面：${job.pages.join('、')}`, `Task pages: ${job.pages.join(', ')}`) : tr('暂无生成任务。补稿与细修均需手动启动。', 'No generation task. Start batch fill or refinement manually.');
  if ($('designTaskScope').textContent !== scope) $('designTaskScope').textContent = scope;
  const list = $('designFailureList');
  const focus = document.activeElement?.dataset.failureControl;
  const focusedRow = document.activeElement?.dataset.failedPage;
  list.replaceChildren(...failures.map(({page, failure}) => {
    const row = node('li', '');
    row.dataset.failedPage = page.id;
    row.tabIndex = -1;
    row.append(node('span', tr(`${page.title}：${failure.reason}`, `${page.title}: ${failure.reason}`)));
    const locate = node('button', tr('定位页面', 'Locate page'), 'quiet');
    locate.type = 'button';
    locate.dataset.failureControl = `locate:${page.id}`;
    locate.onclick = () => locateDesignPage(page);
    const retry = node('button', tr('单页重试', 'Retry this page'), 'quiet');
    retry.type = 'button';
    retry.dataset.failureControl = `retry:${page.id}`;
    const imageReady = Boolean(config?.ai_configured || relayReady('image'));
    const textReady = Boolean(config?.ai_configured || relayReady('text'));
    const blocked = !imageReady ? $('imageModelHint').textContent
      : !project.analysis?.design_brief?.trim() ? $('sharedBriefDesignHint').textContent
        : !page.document?.trim() && (!failure.batch || !textReady) ? tr('请先补齐此页功能文档。', 'Complete this page’s functional brief first.') : '';
    retry.disabled = generating || pageSelectionBusy || Boolean(blocked);
    retry.onclick = () => {
      if (failure.batch) run(retry, () => runDesignBatch([page]), $('designFeedback'));
      else run(retry, () => generateDesign(failure.payload), $('designFeedback'));
    };
    row.append(locate, retry);
    if (blocked) row.append(node('small', blocked));
    return row;
  }));
  if (focus) {
    const control = [...list.querySelectorAll('button')].find(item => item.dataset.failureControl === focus && !item.disabled);
    (control || $('designTaskTitle')).focus({preventScroll: true});
  } else if (focusedRow) {
    ([...list.children].find(row => row.dataset.failedPage === focusedRow) || $('designTaskTitle')).focus({preventScroll: true});
  }
  markWorkingDesignPage();
}
function startDesignJob(id, pages) {
  designFailure = undefined;
  generating = true;
  designJob = {id, pages: pages.map(page => page.title), current: pages[0].id};
  $('generationProgress').classList.remove('hidden', 'complete');
  const meter = $('generationProgress').querySelector('progress');
  meter.max = pages.length;
  if (pages.length > 1) meter.value = 0;
  else meter.removeAttribute('value');
  const started = Date.now();
  const tick = () => {
    if (project?.id !== id) return;
    const seconds = Math.floor((Date.now() - started) / 1000);
    $('generationElapsed').textContent = tr(`已等待 ${seconds} 秒`, `${seconds}s elapsed`);
  };
  tick();
  renderAvailability();
  return setInterval(tick, 1000);
}
function finishDesignJob(id, timer, message, failed) {
  clearInterval(timer);
  generating = false;
  if (project?.id === id) {
    $('generationProgress').classList.add('complete');
    $('generationProgressText').textContent = message;
    if (designJob?.id === id) designJob.current = undefined;
  }
  renderAvailability();
}
async function generateDesign(payload = project && designPayload()) {
  if (!project || !payload || payload.project_id !== project.id || generating || !(config?.ai_configured || relayReady('image')) || !project.analysis?.design_brief?.trim()) return;
  const selectedPage = project.pages.find(page => page.id === payload.page_id && page.selected);
  if (!selectedPage?.document?.trim() || (payload.base_artifact_id && !payload.prompt.trim())) return;
  const base = payload.base_artifact_id && findArtifact(payload.base_artifact_id);
  if (payload.base_artifact_id && base?.page_id !== selectedPage.id) return;
  const message = base ? tr(`细修「${selectedPage.title}」的${designVersionName(base)}？`, `Refine ${designVersionName(base)} for “${selectedPage.title}”?`)
    : tr(`为「${selectedPage.title}」生成一张图？`, `Generate one image for “${selectedPage.title}”?`);
  if (!confirm(`${message}\n\n${designProviderNotice()}`)) return;
  const id = payload.project_id;
  setDesignInspector(false);
  $('generationProgressText').textContent = tr(`正在生成：${selectedPage.title}`, `Generating: ${selectedPage.title}`);
  const timer = startDesignJob(id, [selectedPage]);
  let failed = false;
  try {
    if (selectedPage.design_notes !== payload.prompt) await savePage(selectedPage, {design_notes: payload.prompt});
    if (project?.id !== id) return;
    const artifact = await api('/designs/generate', json('POST', payload), 'image');
    if (project?.id === id) designFailures.delete(payload.page_id);
    addDesignVersion(payload, artifact);
  } catch (error) {
    failed = true;
    if (project?.id === id) {
      designFailure = {projectId: id, pageId: payload.page_id, baseId: payload.base_artifact_id};
      designFailures.set(payload.page_id, {payload, reason: error.message});
    }
  } finally {
    finishDesignJob(id, timer, failed ? tr(`生图未完成：${selectedPage.title}`, `Generation did not complete: ${selectedPage.title}`) : tr(`生成完成：${selectedPage.title}`, `Generation complete: ${selectedPage.title}`), failed);
    if (project?.id === id && document.activeElement === document.body) $('designTaskTitle').focus({preventScroll: true});
  }
}
$('importDesign').onchange = async () => {
  const file = $('importDesign').files[0];
  $('importDesign').value = '';
  if (!file || !project || designImportJob) return;
  const payload = designPayload();
  const page = project.pages.find(item => item.id === payload.page_id && item.selected);
  if (!page?.document?.trim()) return;
  const inInspector = $('canvasInspector').open;
  const feedback = () => inInspector && $('canvasInspector').open && $('designTarget').value === payload.page_id
    ? $('designInspectorFeedback') : $('designFeedback');
  feedback().classList.add('hidden');
  designImportJob = {title: page.title};
  renderAvailability();
  try {
    const query = new URLSearchParams({notes: payload.prompt});
    if (payload.base_artifact_id) query.set('base_artifact_id', payload.base_artifact_id);
    const artifact = await api(`/designs/import/${enc(payload.project_id)}/${enc(payload.page_id)}?${query}`, {method: 'POST', body: file});
    if (project?.id !== payload.project_id) return;
    addDesignVersion(payload, artifact);
    notice(feedback(), tr(`图片已导入「${page.title}」：${designVersionName(artifact)}，仍需审阅。`, `Image imported into “${page.title}” as ${designVersionName(artifact)}. Review is still needed.`));
  } catch (error) {
    if (project?.id === payload.project_id) notice(feedback(), tr(`未能导入「${page.title}」的图片：${error.message}`, `Could not import the image for “${page.title}”: ${error.message}`));
  } finally {
    designImportJob = undefined;
    renderAvailability();
    if (project?.id === payload.project_id && (document.activeElement === document.body || document.activeElement === $('canvasInspector'))) {
      const trigger = inInspector && $('canvasInspector').open ? $('designInspectorImport') : $('importDesign');
      restoreDesignFocus(trigger, $('designTaskTitle'));
    }
  }
};
function addDesignVersion(payload, artifact) {
  if (project.id !== payload.project_id) return;
  project.artifacts.push(artifact);
  if ($('designTarget').value === payload.page_id) reviewedDesignId = artifact.id;
  renderArtifacts();
  renderHandoff();
  renderPages();
  renderInventoryOverview();
  if (!generating) notice($('designFeedback'), tr('新版本已加入，可以放大预览或确认。', 'New version added. You can preview or approve it.'));
}
function pendingDesignPages() {
  return project?.pages.filter(page => page.selected && designQueuePageIds.has(page.id) && !project.artifacts.some(item => item.page_id === page.id && item.brief_revision === page.brief_revision)) ?? [];
}
$('batchDesign').onclick = () => run($('batchDesign'), () => runDesignBatch(pendingDesignPages()), $('designFeedback'));
async function runDesignBatch(pages) {
  if (!project || generating || pageSelectionBusy || !pages.length || !project.analysis?.design_brief?.trim() || !(config?.ai_configured || relayReady('image'))) return;
  const missingBrief = pages.some(page => !page.document?.trim());
  if (missingBrief && !(config?.ai_configured || relayReady('text'))) return;
  const names = pages.map(page => page.title).join(tr('、', ', '));
  const textNotice = missingBrief ? tr(`缺失的功能文档将先由 ${designProvider('text')} 起草。`, `Missing briefs will first be drafted by ${designProvider('text')}.`) : '';
  if (!confirm([tr(`为以下页面补稿：${names}？`, `Generate designs for: ${names}?`), textNotice, designProviderNotice()].filter(Boolean).join('\n\n'))) return;
  const id = project.id;
  const notesByPage = new Map(pages.map(page => [page.id, page.id === $('designTarget').value ? $('designNotes').value : (page.design_notes || '')]));
  if (pages.length > 1) overview = true;
  renderArtifacts();
  let completed = 0;
  const failures = [];
  let title = pages[0].title;
  const update = () => {
    $('generationProgressText').textContent = tr(`批量生图 · 已处理 ${completed}/${pages.length} · 正在处理：${title}`, `Batch generation · ${completed}/${pages.length} processed · Working on: ${title}`);
  };
  update();
  const timer = startDesignJob(id, pages);
  try {
    for (const page of pages) {
      if (project?.id !== id || designJob?.id !== id) break;
      title = page.title;
      designJob.current = page.id;
      const notes = notesByPage.get(page.id);
      if (pages.length > 1) $('generationProgress').querySelector('progress').value = completed;
      update();
      markWorkingDesignPage();
      try {
        if (!page.document?.trim()) Object.assign(page, await api(`/pages/${enc(id)}/${enc(page.id)}/document`, json('POST', {language}), 'text'));
        if (project?.id !== id) break;
        if (page.design_notes !== notes) await savePage(page, {design_notes: notes});
        if (project?.id !== id || designJob?.id !== id) break;
        const payload = {project_id: id, page_id: page.id, prompt: notes};
        const artifact = await api('/designs/generate', json('POST', payload), 'image');
        if (project?.id === id) designFailures.delete(page.id);
        addDesignVersion(payload, artifact);
      } catch (error) {
        failures.push(page.title);
        if (project?.id === id) designFailures.set(page.id, {batch: true, reason: error.message, payload: {project_id: id, page_id: page.id, prompt: notes}});
      }
      completed++;
    }
  } finally {
    const succeeded = completed - failures.length;
    finishDesignJob(id, timer, tr(`补稿结束 · 成功 ${succeeded}/${pages.length} 页 · 失败 ${failures.length} 页`, `Fill finished · ${succeeded}/${pages.length} succeeded · ${failures.length} failed`), Boolean(failures.length));
    if (project?.id === id) {
      renderWorkspace();
      if (document.activeElement === document.body) $('designTaskTitle').focus({preventScroll: true});
    }
  }
}

async function withImplementationProgress(message, action, operation = 'generate') {
  const progress = $('implementationProgress');
  const meter = progress.querySelector('progress');
  const id = project.id;
  const started = Date.now();
  const update = state => {
    if (project?.id !== id) {
      progress.classList.add('hidden');
      return;
    }
    progress.classList.remove('hidden');
    const seconds = Math.floor((Date.now() - started) / 1000);
    implementationText('implementationElapsed', tr(`本次已等待 ${seconds} 秒`, `${seconds}s elapsed since this check started`));
    const stage = state?.stage || (operation === 'write' ? 'reviewing' : 'generating');
    for (const item of progress.querySelectorAll('[data-step]')) {
      item.dataset.state = item.dataset.step === stage ? 'active' : ['reviewing', 'writing'].includes(stage) && item.dataset.step === 'generating' ? 'complete' : stage === 'writing' && item.dataset.step === 'reviewing' ? 'complete' : '';
    }
    if (state?.stage === 'reviewing') implementationText('implementationProgressText', tr('正在复核方案与源文件…', 'Reviewing the proposal and source files…'));
    else if (state?.stage === 'writing') implementationText('implementationProgressText', tr(`正在逐文件写入 ${state.completed || 0}/${state.total || 0}${state.file ? ` · ${state.file}` : ''}`, `Writing files ${state.completed || 0}/${state.total || 0}${state.file ? ` · ${state.file}` : ''}`));
    else if (state?.stage === 'complete') implementationText('implementationProgressText', tr('文件写入完成。', 'File write complete.'));
    else if (state && Number.isFinite(state.total) && state.total > 0 && Number.isFinite(state.completed) && state.completed >= 0 && state.completed <= state.total) {
      meter.max = state.total;
      meter.value = state.completed;
      const page = state.page ? ` · ${state.page}` : '';
      implementationText('implementationProgressText', tr(`${message} 已处理 ${state.completed}/${state.total} 页${page}`, `${message} ${state.completed}/${state.total} pages processed${page}`));
    }
  };
  implementationOperation = operation;
  implementationBusy = true;
  meter.removeAttribute('value');
  implementationText('implementationProgressText', message);
  renderHandoff();
  update();
  const timer = setInterval(() => update(), 1000);
  let pollBusy = false;
  const pollTimer = operation === 'write' ? setInterval(async () => {
    if (pollBusy || project?.id !== id) return;
    pollBusy = true;
    try {
      const state = await api(`/implementation/${enc(id)}/jobs`, {cache: 'no-store'});
      if (state?.status === 'writing' || state?.status === 'complete') update(state);
    } catch { /* the write request remains the source of truth */ }
    finally { pollBusy = false; }
  }, 600) : undefined;
  try {
    return await action(update);
  } finally {
    clearInterval(timer);
    if (pollTimer) clearInterval(pollTimer);
    progress.classList.add('hidden');
    implementationBusy = false;
    implementationOperation = undefined;
    renderHandoff();
    if (project && project.id !== id && project.writable && !implementation) restoreImplementation(project.id);
  }
}

async function waitForImplementation(id, onProgress) {
  const endpoint = `/implementation/${enc(id)}/jobs`;
  while (project?.id === id) {
    const result = await api(endpoint, {cache: 'no-store'}).catch(() => null);
    if (result?.status === 'ready') return result.proposal;
    if (result?.status === 'failed') throw new Error(result.detail);
    if (result?.status === 'idle') throw new Error(tr('生成任务已中断，请重新生成。', 'The generation job was interrupted. Start a new one.'));
    if (result?.status === 'running') onProgress?.(result);
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

async function restoreImplementation(id) {
  try {
    const result = await api(`/implementation/${enc(id)}/jobs`, {cache: 'no-store'});
    if (project?.id !== id || implementationBusy) return;
    if (result.status === 'failed') {
      notice($('implementationFeedback'), result.detail);
      return;
    }
    if (!['ready', 'running'].includes(result.status)) return;
    const inputs = implementationInputs();
    const proposal = result.proposal ?? await withImplementationProgress(
      tr('正在查询后台生成任务…', 'Checking the background generation job…'), update => waitForImplementation(id, update),
    );
    if (project?.id !== id || !proposal) return;
    implementation = {...proposal, projectId: id, inputs};
    implementationView = 'diff';
    implementationFile = 0;
    renderHandoff();
  } catch (error) {
    if (project?.id === id) notice($('implementationFeedback'), error.message);
  }
}

$('planImplementation').onclick = () => run($('planImplementation'), async () => {
  if (!project?.writable || implementationBusy || !handoffPages().length || handoffPages().some(page => !handoffApproval(page)) || !(config?.ai_configured || relayReady('text'))) return;
  const send = tr('将所选页面的确认稿、功能文档和相关源码片段发送给当前文本模型以生成差异？不会发送整个仓库或写入项目。服务商可能收费。', 'Send the selected pages’ approved designs, briefs, and relevant source excerpts to the current text model to generate a diff? This does not send the whole repository or write to the project. Provider charges may apply.');
  const replace = implementation?.projectId === project.id ? tr('生成成功后，新方案将替换当前审阅方案。', 'If generation succeeds, the new proposal will replace the one under review.') : '';
  if (!confirm([send, replace].filter(Boolean).join('\n\n'))) return;
  const id = project.id;
  const inputs = implementationInputs();
  const result = await withImplementationProgress(
    tr('正在逐页生成并检查代码方案…', 'Generating and checking changes page by page…'),
    async update => {
      await api(`/implementation/${enc(id)}/jobs`, {method: 'POST'}, 'text');
      return waitForImplementation(id, update);
    },
  );
  if (project?.id !== id || !result) return;
  implementation = {...result, projectId: id, inputs};
  implementationView = 'diff';
  implementationFile = 0;
  renderHandoff();
  if (document.activeElement === document.body) $('implementationState').focus({preventScroll: true});
}, $('implementationFeedback'));
$('applyImplementation').onclick = () => run($('applyImplementation'), async () => {
  const proposal = updateImplementationControls();
  if (!proposal || proposal.invalid || !project?.writable || implementationBusy || !handoffPages().length || handoffPages().some(page => !handoffApproval(page))) return;
  const {projectId, token} = proposal;
  if (!confirm(tr(`将此方案写入 ${project.path}？这会修改项目中的源文件，不会自动部署。`, `Write this proposal to ${project.path}? This modifies source files and does not deploy automatically.`))) return;
  let receipt;
  try {
    receipt = await withImplementationProgress(
      tr('正在复查并写入项目文件…', 'Rechecking and writing project files…'),
      () => api(`/implementation/${enc(projectId)}/apply`, json('POST', {token})),
      'write',
    );
  } catch (error) {
    if (project?.id !== projectId) return;
    if (error.status === 409) {
      proposal.invalid = 'conflict';
      renderHandoff();
      if (document.activeElement === document.body) $('implementationState').focus({preventScroll: true});
    }
    throw error;
  }
  try { localStorage.setItem(`frontloom-write:${projectId}`, JSON.stringify(receipt)); }
  catch { /* The receipt stays available during this session. */ }
  if (project?.id !== projectId) return;
  implementation = undefined;
  implementationReceipt = receipt;
  renderHandoff();
  const message = receipt.deployment_token
    ? tr('写入成功。源码已更新，点击「重新部署当前项目」即可让新版生效。', 'Write succeeded. Redeploy the current project to put the changes live.')
    : tr('写入成功。源码已更新。', 'Write succeeded. The source files were updated.');
  const feedback = $('implementationFeedback');
  notice(feedback, message);
  feedback.focus({preventScroll: true});
}, $('implementationFeedback'));
$('deployImplementation').onclick = () => run($('deployImplementation'), async () => {
  if (deploymentJob || !confirm(tr(`重新部署当前项目「${project.name}」？`, `Redeploy the current project “${project.name}”?`))) return;
  const id = project.id;
  const {job} = await api(`/implementation/${enc(id)}/deploy`, json('POST', {token: implementationReceipt.deployment_token}));
  deploymentJob = job;
  const feedback = $('implementationFeedback');
  try {
    for (let attempt = 0; attempt < 300 && project?.id === id; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const result = await api(`/deployments/${enc(job)}`).catch(() => null);
      if (project?.id !== id) return;
      if (result?.status === 'succeeded') {
        notice(feedback, tr('当前项目部署成功。请刷新该项目的访问页面验证效果。', 'Project deployment succeeded. Refresh the project site to verify the result.'));
        return;
      }
      if (result?.status === 'failed') throw new Error(tr('部署失败。请查看部署服务日志。', 'Deployment failed. Check the deployment service logs.'));
      notice(feedback, result?.status === 'building'
        ? tr('正在构建新版…', 'Building the new version…')
        : tr('部署处理中，服务重启时可能短暂断开…', 'Deploying. The service may briefly disconnect during restart…'));
    }
    if (project?.id === id) notice(feedback, tr('部署仍未返回结果，请查看部署服务日志。', 'Deployment status timed out. Check the deployment service logs.'));
  } finally {
    if (deploymentJob === job) deploymentJob = undefined;
  }
}, $('implementationFeedback'));
function downloadExport(approvedOnly) {
  if (project) location.href = `/api/export/${enc(project.id)}?approved_only=${approvedOnly}`;
}
$('exportBtn').onclick = () => downloadExport(true);
$('exportAllBtn').onclick = () => downloadExport(false);
for (const close of document.querySelectorAll('[data-close]')) close.onclick = () => $(close.dataset.close).close();
$('languageBtn').onclick = () => run(null, async () => {
  language = tr('en', 'zh');
  localStorage.setItem('frontloom-lang', language);
  translate();
  renderWorkspace();
  await listProjects();
});
async function initializeWorkspace() {
  $('startupStatus').classList.remove('hidden');
  $('startupStatus').textContent = tr('正在连接工作区…', 'Connecting to the workspace…');
  $('retryStartup').classList.add('hidden');
  try {
    translate();
    config = await api('/config');
    renderAvailability();
    await listProjects();
    $('startupStatus').classList.add('hidden');
    let lastId;
    try { lastId = localStorage.getItem(lastInventoryProjectKey); } catch { /* Storage is optional. */ }
    const last = savedProjects.find(item => String(item.id) === lastId);
    if (!project && !projectConnecting && ['', '#workspace'].includes(location.hash) && last) {
      await connectProject({saved: last}, $('projectHistory').querySelector('summary'));
      if (!project) $('projectHistory').open = true;
    }
  } catch (error) {
    notice($('startupStatus'), `${tr('工作区连接失败。', 'Could not connect to the workspace.')} ${error.message}`);
    $('retryStartup').classList.remove('hidden');
    $('projectHistory').open = true;
  }
}
$('retryStartup').onclick = initializeWorkspace;
initializeWorkspace();

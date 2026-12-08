const $ = id => document.getElementById(id);
let language = 'zh';
try { if (localStorage.getItem('frontloom-lang') === 'en') language = 'en'; }
catch { /* Browser storage is optional. */ }
let project, config, folderStack = [], selectedFolder;
let projectConnecting = false;
let projectRequest;
let savedProjects;
let designQueuePageIds = new Set();
let designQueueKnownPageIds = new Set();
let referenceId;
let designMode = 'create';
let reviewedDesignId;
let singleDesign = true;
let compareDesignId;
let approvalBusy = false;
let designFailure;
const designFailures = new Map();
let initialVersion = null;
let versionNoticeDismissed = false;
async function pollVersion() {
  try {
    const {version} = await api('/version');
    if (initialVersion === null) initialVersion = version;
    else if (version && version !== 'unavailable' && version !== initialVersion && !versionNoticeDismissed) $('versionNotice').hidden = false;
  } catch { /* The update check is optional; existing work remains available. */ }
}
$('versionNotice').querySelector('button').onclick = () => { versionNoticeDismissed = true; $('versionNotice').hidden = true; };
$('versionNotice').querySelector('button').onkeydown = event => { if (event.key === 'Escape') { versionNoticeDismissed = true; $('versionNotice').hidden = true; } };
$('versionNotice').querySelector('span').onclick = () => location.reload();
$('versionNotice').querySelector('span').onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); location.reload(); } };
setInterval(pollVersion, 5 * 60 * 1000);
pollVersion();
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
let implementationConfirmation;
let implementationWriteIssue;
let implementationGenerationIssue;
const implementationOpened = new WeakMap();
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
      503: detail || tr('请在工作区顶部的「模型设置」填写对应渠道。', 'Configure the corresponding channel in Model settings at the top of the workspace.'),
    };
    const error = new Error(errors[response.status] || detail || `${response.status} ${response.statusText}` || tr('服务器返回了空错误响应。', 'The server returned an empty error response.'));
    error.status = response.status;
    error.writeOutcome = response.headers.get('X-Frontloom-Write-Outcome');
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
$('modelSettingsBtn').onclick = $('inventoryModelSettings').onclick = $('implementationModelSettings').onclick = openModelSettings;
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
function setAnalysisScope(scope) {
  $('analysisScope').value = scope === 'single' ? 'single' : 'full';
  $('scopeFull').setAttribute('aria-pressed', String(scope !== 'single'));
  $('scopeSingle').setAttribute('aria-pressed', String(scope === 'single'));
  updateAnalysisScope();
  renderAvailability();
}
$('scopeFull').onclick = () => setAnalysisScope('full');
$('scopeSingle').onclick = () => setAnalysisScope('single');
let briefsSelectedOnly = false;
let inventoryExpanded = false;
const panelGroupSelection = new Set();
let pendingScopeSelection = new Set();
function renderContentScopeChoices() {
  const list = $('contentScopeChoices');
  if (!list || !project) return;
  const query = $('contentScopeSearch').value.trim().toLowerCase();
  const groups = new Map();
  for (const page of project.pages.filter(item => item.id)) {
    const group = page.panelId || tr('其他内容单元', 'Other content units');
    groups.set(group, [...(groups.get(group) || []), page]);
  }
  const content = [];
  for (const [group, pages] of groups) {
    const matching = pages.filter(page => `${page.title} ${page.path}`.toLowerCase().includes(query));
    if (!matching.length) continue;
    content.push(node('h4', group, 'scope-modal-group'));
    content.push(...matching.map(page => {
      const label = node('label', '', 'content-scope-choice');
      const check = document.createElement('input'); check.type = 'checkbox'; check.value = page.id; check.checked = pendingScopeSelection.has(page.id);
      check.onchange = () => { check.checked ? pendingScopeSelection.add(page.id) : pendingScopeSelection.delete(page.id); renderContentScopeCount(); };
      label.append(check, node('span', page.title), node('small', page.path || ''));
      return label;
    }));
  }
  list.replaceChildren(...content);
  renderContentScopeCount();
}
function renderContentScopeCount() {
  $('contentScopeCount').textContent = tr(`已选 ${pendingScopeSelection.size} 项`, `${pendingScopeSelection.size} selected`);
  const singleInvalid = currentAnalysisScope() === 'single' && pendingScopeSelection.size !== 1;
  $('applyContentScope').disabled = pageSelectionBusy || !pendingScopeSelection.size || singleInvalid;
  $('contentScopeCount').classList.toggle('scope-error', singleInvalid);
  if (singleInvalid) $('contentScopeCount').textContent = tr('单内容单元模式必须且只能选择 1 项', 'Single-unit scope requires exactly one selection');
}
$('editContentScope').onclick = () => {
  if (!project) return;
  pendingScopeSelection = new Set(project.pages.filter(page => page.id && page.selected).map(page => page.id));
  $('contentScopeSearch').value = '';
  renderContentScopeChoices();
  $('contentScopeDialog').showModal();
  $('contentScopeSearch').focus();
};
$('contentScopeSearch').oninput = renderContentScopeChoices;
$('selectAllScope').onclick = () => { for (const page of project?.pages || []) if (page.id) pendingScopeSelection.add(page.id); renderContentScopeChoices(); };
$('clearScope').onclick = () => { pendingScopeSelection.clear(); renderContentScopeChoices(); };
$('cancelContentScope').onclick = () => $('contentScopeDialog').close();
$('applyContentScope').onclick = async () => {
  if (!project || $('applyContentScope').disabled) return;
  const id = project.id;
  const desired = pendingScopeSelection;
  $('applyContentScope').disabled = true; pageSelectionBusy = true;
  try {
    for (const page of project.pages.filter(item => item.id)) {
      const selected = desired.has(page.id);
      if (Boolean(page.selected) === selected) continue;
      const saved = await api(`/pages/${enc(id)}/${enc(page.id)}`, json('PATCH', {selected}));
      if (project?.id !== id) return;
      page.selected = Boolean(saved.selected);
      if (page.selected) designQueuePageIds.add(page.id); else designQueuePageIds.delete(page.id);
    }
    $('contentScopeDialog').close();
  } catch (error) {
    $('contentScopeCount').textContent = tr(`未能保存范围：${error.message}`, `Could not save scope: ${error.message}`);
  } finally {
    pageSelectionBusy = false;
    if (project?.id === id) { renderPages(); renderDesignTargets(); renderInventoryNext(); renderAvailability(); }
  }
};
const inventoryInitialLimit = 4;
let briefsDocumentView = 'shared';
let briefsSharedEditing = false;
let specStartup = 'loading';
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
    inventoryAccess: project ? projectAccessLabel(project.writable) : '—',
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
  $('inventoryPathLine').hidden = !project?.path;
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
  $('briefsAllPages').textContent = tr(`发现的代表性内容单元 (${pages.length})`, `Representative content units (${pages.length})`);
  $('briefsSelectedPages').textContent = tr(`已选模板 (${selected})`, `Selected templates (${selected})`);
  $('briefsAllPages').setAttribute('aria-pressed', String(!briefsSelectedOnly));
  $('briefsSelectedPages').setAttribute('aria-pressed', String(briefsSelectedOnly));
  const empty = briefsSelectedOnly && !selected && pages.length > 0;
  const recommendedCount = pages.filter(page => page.recommended).length;
  $('briefsFilteredEmpty').textContent = empty ? tr(`还未选择任何模板，AI 推荐了 ${recommendedCount} 个，点击下方按钮全部选入。`, `No templates selected. AI recommended ${recommendedCount}; select all below.`) : tr('尚未选择内容单元。请从盘点清单勾选。', 'No content units selected. Choose units from the inventory.');
  $('selectRecommendedPages').classList.toggle('hidden', !recommendedCount);
  $('selectRecommendedPages').textContent = tr(`将 AI 推荐的 ${recommendedCount} 个内容单元全部选入`, `Select all ${recommendedCount} AI-recommended units`);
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
$('selectRecommendedPages').onclick = async () => {
  if (!project || pageSelectionBusy) return;
  const id = project.id;
  const targets = project.pages.filter(page => page.recommended && !page.selected && page.id);
  pageSelectionBusy = true;
  try {
    for (const page of targets) {
      const saved = await api(`/pages/${enc(id)}/${enc(page.id)}`, json('PATCH', {selected: true}));
      if (project?.id !== id) return;
      const current = project.pages.find(item => item.id === page.id);
      if (current) current.selected = Boolean(saved.selected);
    }
  } catch (error) {
    $('briefsSelectionError').textContent = tr(`未能全部选入推荐内容单元：${error.message}`, `Could not select all recommendations: ${error.message}`);
  } finally {
    pageSelectionBusy = false;
    renderPages(); renderDesignTargets(); renderHandoff(); renderAvailability();
  }
};
function updateBriefsDocumentView(view = briefsDocumentView, edit = briefsSharedEditing) {
  briefsDocumentView = view;
  briefsSharedEditing = edit;
  $('briefsPreviewMode').setAttribute('aria-pressed', String(!edit));
  $('briefsEditMode').setAttribute('aria-pressed', String(edit));
  $('briefsSharedPreview').classList.toggle('hidden', edit);
  $('briefsSharedEdit').classList.toggle('hidden', !edit);
}
for (const id of ['specPageToolsToggle']) {
  const toggle = $(id);
  toggle.onclick = () => {
    const panel = $(toggle.getAttribute('aria-controls'));
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
  };
}
$('briefsPreviewMode').onclick = () => { updateBriefsDocumentView('shared', false); renderSharedDesignBrief(); };
$('briefsEditMode').onclick = () => { updateBriefsDocumentView('shared', true); $('sharedDesignBrief').focus(); };
function renderBriefsPreview(value, preview = $('briefsSharedPreview')) {
  const shared = preview === $('briefsSharedPreview');
  const key = JSON.stringify([language, value]);
  if (shared && key === briefsPreviewValue) return;
  if (shared) briefsPreviewValue = key;
  preview.replaceChildren();
  if (!value.trim()) {
    if (!shared) preview.append(node('p', tr('尚无可预览的内容。', 'Nothing to preview yet.')));
    return;
  }
  let list;
  let paragraph = [];
  let fence = '';
  let code = [];
  const inline = (tag, value) => {
    const element = node(tag, '');
    const pattern = /(`)([^`\n]+)\1|(\*\*)([^*\n]+)\3|(\*)([^*\n]+)\5/g;
    let end = 0;
    for (const match of value.matchAll(pattern)) {
      element.append(value.slice(end, match.index), node(match[1] ? 'code' : match[3] ? 'strong' : 'em', match[2] ?? match[4] ?? match[6]));
      end = match.index + match[0].length;
    }
    element.append(value.slice(end));
    return element;
  };
  const flush = () => {
    if (paragraph.length) preview.append(inline('p', paragraph.join('\n')));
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
      list.append(inline('li', item[3]));
      continue;
    }
    list = undefined;
    if (/^\s*>\s?/.test(line)) {
      flush();
      preview.append(inline('blockquote', line.replace(/^\s*>\s?/, '')));
      continue;
    }
    if (marker || heading || !line.trim()) {
      flush();
      if (marker) fence = marker[1];
      if (heading) preview.append(node(heading[1].length === 1 ? 'h4' : 'h5', heading[2]));
    } else paragraph.push(line);
  }
  if (fence) appendCode();
  flush();
  if (!shared) return;
  const grouped = document.createDocumentFragment();
  let group;
  for (const child of [...preview.childNodes]) {
    if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'H4') {
      const summary = node('button', child.textContent, 'quiet spec-disclosure');
      summary.type = 'button';
      const contents = node('div', '');
      contents.id = `specDirectionGroup-${grouped.childNodes.length}`;
      const componentSpecs = /组件规格|component specifications?/i.test(child.textContent);
      contents.hidden = !componentSpecs;
      summary.setAttribute('aria-controls', contents.id);
      summary.setAttribute('aria-expanded', String(componentSpecs));
      summary.onclick = () => {
        contents.hidden = !contents.hidden;
        summary.setAttribute('aria-expanded', String(!contents.hidden));
      };
      group = contents;
      const section = node('div', '');
      section.append(summary, contents);
      grouped.append(section);
    } else if (group) group.append(child);
    else grouped.append(child);
  }
  preview.replaceChildren(grouped);
}
function renderInventoryNext() {
  const count = project?.pages.filter(page => page.id && page.selected).length || 0;
  const scopePages = project?.pages.filter(page => page.id && page.selected) || [];
  const scopeGroups = project ? groupDesignPages(scopePages) : [];
  const imageCount = scopeGroups.length;
  const overrides = panelGroupOverrides();
  const groupPreview = scopeGroups.map((group, i) => `${i + 1}. ${designGroupLabel(group, overrides)}: ${group.map(page => page.title).join(tr('、', ', '))}`).join('；');
  const restoreGroups = $('restorePanelGroups');
  restoreGroups.hidden = !Object.keys(overrides).length;
  restoreGroups.textContent = tr('恢复 AI 建议分组', 'Restore AI-suggested groups');
  const busy = pageSelectionBusy || inventoryBusy() || projectConnecting;
  const tally = tr(`已选择 ${count} 个模板`, `${count} ${count === 1 ? 'template' : 'templates'} selected`);
  if ($('inventoryCandidateTally').textContent !== tally) $('inventoryCandidateTally').textContent = tally;
  const confirmed = project?.analysis?.scope ? project.analysis.inventory_confirmed === true : true;
  const summary = tr(`${project?.analysis?.scope === 'single' ? '单内容单元' : '全站'} · 已选 ${count} 个内容单元 · ${scopeGroups.length} 组 · 预计 ${imageCount} 张图`, `${project?.analysis?.scope === 'single' ? 'Single content unit' : 'Whole site'} · ${count} units · ${scopeGroups.length} groups · ${imageCount} images estimated`);
  $('inventoryHandoffTitle').textContent = tr('设计范围摘要', 'Design scope summary');
  $('inventoryHandoffHelp').textContent = `${summary}${groupPreview ? `。分组预览：${groupPreview}` : ''}`;
  $('confirmInventoryScope').hidden = !project?.analysis?.scope || confirmed;
  $('confirmInventoryScope').disabled = !count || busy;
  $('confirmInventoryScope').textContent = tr('确认设计范围', 'Confirm design scope');
  $('inventoryContinue').disabled = !count || busy || !confirmed;
  $('adjustInventoryScope').hidden = !project?.analysis?.scope;
  const choices = $('panelGroupChoices');
  const destinations = $('panelGroupDestinations');
  if (choices && destinations) {
    choices.replaceChildren(...scopePages.map(page => {
      const label = node('label', '', 'panel-group-choice');
      const check = document.createElement('input'); check.type = 'checkbox'; check.checked = panelGroupSelection.has(page.id); check.disabled = busy;
      check.onchange = () => { check.checked ? panelGroupSelection.add(page.id) : panelGroupSelection.delete(page.id); $('applyPanelGroup').disabled = !panelGroupSelection.size; };
      label.append(check, node('span', page.title)); return label;
    }));
    const groupIds = [...new Set(scopePages.map(page => Object.hasOwn(overrides, page.id) ? overrides[page.id] : page.panelId).filter(Boolean))];
    destinations.replaceChildren(node('legend', tr('指定目标组', 'Choose a destination group')),
      ...groupIds.map(id => { const label = node('label', '', 'panel-group-destination'); const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'panelGroupDestination'; radio.value = id; label.append(radio, node('span', id)); return label; }));
    const newGroup = node('label', '', 'panel-group-destination'); const newGroupRadio = document.createElement('input'); newGroupRadio.type = 'radio'; newGroupRadio.name = 'panelGroupDestination'; newGroupRadio.value = '__new_group__'; newGroup.append(newGroupRadio, node('span', tr('新建分组', 'Create a group'))); destinations.append(newGroup);
    $('applyPanelGroup').disabled = !panelGroupSelection.size || busy;
  }
  const help = busy ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
    : !project ? tr('请先接入项目。', 'Connect a project first.')
      : !count ? tr('请先核对源码证据并勾选至少一个代表模板。', 'Review the source evidence and select at least one representative template.')
        : `${summary}${groupPreview ? tr(`。分组预览：${groupPreview}`, `. Groups: ${groupPreview}`) : ''}${tr('。确认后再继续编写文档，不会自动生成设计稿。', '. Confirm to continue to briefs; no designs will be generated automatically.')}`;
  $('inventoryHandoffHelp').textContent = help;
}
$('restorePanelGroups').onclick = restoreSuggestedPanelGroups;
$('applyPanelGroup').onclick = () => {
  const chosen = $('panelGroupDestinations').querySelector('input:checked')?.value;
  const target = chosen === '__new_group__' ? $('panelGroupName').value.trim() : chosen;
  if (!target || !panelGroupSelection.size || !project) return;
  for (const id of panelGroupSelection) savePanelGroup(id, target);
  panelGroupSelection.clear();
  renderPages(); renderInventoryNext(); renderAvailability();
};
$('confirmInventoryScope').onclick = async () => {
  if (!project || $('confirmInventoryScope').disabled) return;
  const owner = project;
  const selectedPageIds = owner.pages.filter(page => page.id && page.selected).map(page => page.id);
  $('confirmInventoryScope').disabled = true;
  $('inventoryHandoffHelp').textContent = tr('正在保存已确认的设计范围…', 'Saving the confirmed design scope…');
  try {
    await api(`/projects/${enc(owner.id)}/inventory-scope`, json('POST', {selected_page_ids: selectedPageIds}));
    const latest = await api(`/projects/${enc(owner.id)}`);
    if (project?.id === owner.id) openProject(latest);
  } catch (error) {
    if (project?.id === owner.id) {
      $('inventoryHandoffHelp').textContent = tr(`设计范围未能确认：${error.message}`, `Could not confirm design scope: ${error.message}`);
      $('confirmInventoryScope').disabled = false;
    }
  }
};
$('inventoryContinue').onclick = () => {
  if ($('inventoryContinue').disabled || !project) return;
  const first = project.pages.find(page => page.id && page.selected);
  if (!first) return;
  briefFocus.set(project.id, first.id);
  updateBriefsDocumentView('page');
  renderPages();
  location.hash = 'specHeading';
  updateBriefsNavigation();
  renderBriefsNext();
  $('specHeading').focus();
};
function specPageState(page) {
  const key = briefKey(project.id, page.id);
  if (briefWrite?.key === key || pageBriefGenerating.has(page.id)) return ['busy', tr('◷ 处理中', '◷ Working')];
  if (inventoryBriefErrors.has(key)) return ['error', tr('! 保存失败', '! Save failed')];
  if (briefDrafts.has(key)) return ['dirty', tr('● 未保存', '● Unsaved')];
  return page.document?.trim() ? ['saved', tr('✓ 草稿', '✓ Draft')] : ['empty', tr('○ 尚无文档', '○ No brief')];
}
function chooseSpecPage(id) {
  const current = briefFocus.get(project.id);
  if (id === current) return true;
  if (briefDrafts.has(briefKey(project.id, current)) && !confirm(tr('当前文档尚未保存。切换会在本次会话中保留修改；取消可返回保存。继续切换？', 'This brief has unsaved changes. Switch and keep the draft in this session, or cancel to save it now?'))) return false;
  briefFocus.set(project.id, id);
  updateBriefsDocumentView('page');
  renderPages();
  renderAvailability();
  return true;
}
function renderSpecPages() {
  const pages = project?.pages.filter(page => page.id) || [];
  const reading = projectConnecting || (!project && specStartup === 'loading');
  const failed = !project && (specStartup === 'error' || projectRequest?.state === 'error');
  const analysisFailed = project && analysisOutcome?.owner === project && analysisOutcome.state === 'error';
  const current = project && briefFocus.get(project.id);
  const access = $('specAccess');
  access.hidden = !project;
  implementationText('specAccess', project ? tr(`源码权限：${projectAccessLabel(project.writable)}`, `Source access: ${projectAccessLabel(project.writable)}`) : '');
  implementationText('specPageCount', project && (!reading || pages.length) ? tr(`共 ${pages.length} 个内容单元`, `${pages.length} ${pages.length === 1 ? 'content unit' : 'content units'}`) : '');
  implementationText('specPageMessage', reading ? tr('正在读取项目文档…', 'Loading project briefs…')
    : pages.length ? '' : failed ? tr('无法读取项目，请返回接入后重试。', 'Could not load the project. Return to Setup to retry.')
      : !project ? tr('尚未连接项目。', 'No project connected.')
        : inventoryBusy() ? tr('正在等待盘点结果…', 'Waiting for the inventory…')
          : analysisFailed ? tr('盘点未完成，请返回盘点查看错误并重试。', 'Inventory did not finish. Return to Inventory to see the error and retry.')
            : tr('尚无代表性内容单元。', 'No representative content units yet.'));
  const recovery = $('specPageRecovery');
  recovery.hidden = Boolean(pages.length || reading || inventoryBusy());
  recovery.href = project ? '#briefs' : '#project';
  implementationText('specPageRecovery', project ? tr('返回盘点', 'Back to Inventory') : tr('前往接入', 'Go to Setup'));
  const choices = $('specPageChoices');
  const rows = pages.map(page => [page.id, page.title, inventorySourceEvidence(page)[0] || page.path || '', specPageState(page)]);
  const signature = JSON.stringify([project?.id, language, rows]);
  if (choices.dataset.signature !== signature) {
    const focused = choices.contains(document.activeElement) && document.activeElement.value;
    choices.dataset.signature = signature;
    choices.replaceChildren(...rows.map(([id, title, source, [state, status]]) => {
      const row = node('label', '', 'spec-page-choice');
      const radio = node('input', '');
      radio.type = 'radio';
      radio.name = 'specPage';
      radio.value = id;
      radio.checked = id === current;
      radio.setAttribute('aria-controls', 'briefsPagePanel');
      radio.onchange = () => {
        if (!chooseSpecPage(id)) {
          const previous = [...choices.querySelectorAll('input')].find(input => input.value === current);
          if (previous) { previous.checked = true; previous.focus(); }
        }
      };
      const copy = node('span', '');
      const titleNode = node('strong', title);
      const sourceNode = node('span', source ? (source.length > 136 ? `${source.slice(0, 135)}…` : source) : tr('无源码证据', 'No source evidence'), 'spec-source-detail');
      const badge = node('span', status, 'spec-badge');
      badge.dataset.state = state;
      const sourceInfo = node('span', 'ⓘ', 'spec-source-info');
      sourceInfo.tabIndex = 0;
      sourceInfo.setAttribute('role', 'button');
      sourceInfo.setAttribute('aria-expanded', 'false');
      sourceInfo.onclick = () => sourceInfo.setAttribute('aria-expanded', sourceInfo.getAttribute('aria-expanded') !== 'true' ? 'true' : 'false');
      sourceInfo.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); sourceInfo.click(); } else if (event.key === 'Escape') sourceInfo.setAttribute('aria-expanded', 'false'); };
      sourceInfo.setAttribute('aria-label', tr('查看源码证据', 'View source evidence'));
      sourceInfo.append(sourceNode);
      copy.append(titleNode, sourceInfo);
      row.append(radio, copy, badge);
      return row;
    }));
    if (focused) [...choices.querySelectorAll('input')].find(input => input.value === focused)?.focus({preventScroll: true});
  }
  for (const radio of choices.querySelectorAll('input')) radio.checked = radio.value === current;
}
function renderBriefsNext() {
  renderInventoryNext();
  renderSpecPages();
  const selected = project?.pages.filter(page => page.id && page.selected) || [];
  const missing = selected.filter(page => !page.document?.trim() || briefDrafts.has(briefKey(project.id, page.id)));
  const shared = Boolean(project?.analysis?.design_brief?.trim() && !sharedBriefDrafts.has(project.id));
  const busy = projectConnecting || pageSelectionBusy || inventoryBusy() || Boolean(briefWrite) || sharedBriefBusy || pageBriefBatchBusy || analysisAdding;
  const ready = Boolean(!busy && shared && selected.length && !missing.length);
  implementationText('specRequestScope', selected.length ? tr(`入选内容单元：${selected.map(page => page.title).join('、')}`, `Selected content units: ${selected.map(page => page.title).join(', ')}`) : tr('尚无入选内容单元。', 'No content units selected for design.'));
  implementationText('specRequestDirection', shared ? tr('✓ 使用已保存的共享设计方向', '✓ Uses the saved shared design direction') : tr('○ 共享设计方向尚未就绪', '○ Shared design direction not ready'));
  implementationText('briefsNextHelp', busy ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
    : !project ? tr('请先接入项目。', 'Connect a project first.')
      : !selected.length ? tr('请在盘点中选入代表性内容单元。', 'Select representative content units in Inventory.')
        : ready ? tr('提交后进入设计阶段，不会生成或确认稿件。', 'Submitting opens Design without generating or approving any drafts.')
          : [missing.length ? tr(`需补齐或保存：${missing.map(page => page.title).join('、')}。`, `Complete or save content-unit briefs for: ${missing.map(page => page.title).join(', ')}.`) : '', !shared ? tr('请填写并保存共享方向。', 'Write and save the shared direction.') : ''].filter(Boolean).join(tr('', ' ')));
  $('specScopeLink').hidden = !project || busy;
  $('specFixBrief').hidden = busy || !missing.length;
  $('specFixBrief').onclick = () => { if (missing.length && chooseSpecPage(missing[0].id)) $('briefsMarkdown')?.focus(); };
  $('specFixDirection').hidden = busy || !selected.length || shared;
  $('specFixDirection').onclick = () => $('briefsEditMode').click();
  $('briefsContinue').disabled = !ready;
  implementationText('specAddHelp', !project ? tr('接入项目后可补充内容单元。', 'Connect a project before adding a content unit.') : $('addPageBtn').disabled ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.') : '');
}
$('briefsContinue').onclick = () => {
  renderBriefsNext();
  if ($('briefsContinue').disabled) return;
  location.hash = 'design';
  updateBriefsNavigation();
  notice($('designFeedback'), tr('已进入设计阶段。尚未启动设计稿生成。', 'Design stage opened. Draft generation has not started.'));
  $('design').focus();
};
const inventoryBusy = () => analysisRun?.id === project?.id && Boolean(analysisRun);
function updateAnalysisScope() {
  const single = currentAnalysisScope() === 'single';
  $('targetPage').disabled = !single;
  $('targetPage').required = single;
  $('inventoryTargetFields').hidden = !single;
  $('briefsTargetHelp').textContent = single
    ? tr('填写路径或内容单元名称；其他内容单元仅供一致性参考。', 'Enter a route or content-unit name. Other units are references for consistency.')
    : tr('切换到单内容单元模式后填写。', 'Switch to single-unit mode to enter a target.');
  $('analysisNotes').required = single;
  $('analysisNotesLabel').textContent = single ? tr('目标描述（必填）', 'Redesign goal (required)') : tr('分析要求（可选）', 'Analysis instructions (optional)');
  if (single) $('analysisNotes').closest('details').open = true;
  else $('analysisNotes').closest('details').open = false;
  $('scopeFull').setAttribute('aria-pressed', String(!single));
  $('scopeSingle').setAttribute('aria-pressed', String(single));
  $('analysisNotesHelp').textContent = single ? tr('写明这一个内容单元的专属目标、要改的组件或状态；AI 会以此作为修改要求，并参考其他内容单元保持整体一致。', 'Describe the goals, components, or states specific to this content unit. AI will treat this as the requested change and use other units only for consistency.') : tr('描述希望 AI 在查找代表性内容单元时考虑的用户目标或流程。', 'Describe a user goal or journey for AI to consider when finding representative content units.');
  $('analysisNotes').placeholder = single ? tr('例如：只调整商品详情页；突出价格和规格选择，把加入购物车按钮固定在移动端底部。', 'Example: Change only product details; emphasize price and options, and pin Add to cart to the bottom on mobile.') : tr('例如：检查用户能否跨内容单元完成查找商品、加入购物车，并从错误状态恢复。', 'For example: Check whether users can find a product, add it to a cart, and recover from errors across multiple content units.');
}
$('analysisScope').onchange = () => setAnalysisScope(currentAnalysisScope());
$('targetPage').oninput = $('analysisNotes').oninput = renderAvailability;
updateAnalysisScope();
function updateBriefsNavigation() {
  const navs = ['setupNav', 'inventoryNav', 'specNav', 'designNav', 'implementationNav'];
  for (const id of navs) $(id).removeAttribute('aria-current');
  const hash = location.hash;
  const stage = ['#project', '#connectPanel', '#projectHistory'].includes(hash) || (!project && ['', '#workspace'].includes(hash)) ? 'setup'
    : ['#specHeading', '#briefsSharedPanel', '#briefsPagePanel'].includes(hash) ? 'spec'
      : ['#design-review', '#designPageReview', '#orphanDesignArchive'].includes(hash) ? 'design'
        : ['#design', '#designPanel', '#canvasViewport'].includes(hash) ? 'design'
          : ['#implementation', '#handoff', '#implementationReview'].includes(hash) ? 'write' : 'inventory';
  document.body.dataset.workspaceStage = stage;
  document.body.dataset.projectConnected = String(Boolean(project));
  if (!project && stage !== 'setup') {
    const labels = {
      inventory: tr('盘点源码', 'Inventory source files'), spec: tr('编写文档', 'Write briefs'),
      design: tr('查看设计稿', 'View designs'), review: tr('审阅设计稿', 'Review designs'),
      write: tr('写回源码', 'Write source files'),
    };
    $('disconnectedStageTitle').textContent = labels[stage];
  }
  const previousStage = document.body.dataset.visibleDesignStage;
  if (stage === 'design' || stage === 'review') {
    document.body.dataset.visibleDesignStage = 'design';
    if (project && previousStage !== stage && stage === 'review' && overview) {
      overview = false;
      singleDesign = true;
      renderArtifacts();
    }
  } else delete document.body.dataset.visibleDesignStage;
  renderDesignHandoff(stage);
  if (project && previousStage !== document.body.dataset.visibleDesignStage) renderAvailability();
  const navId = {setup: 'setupNav', inventory: 'inventoryNav', spec: 'specNav', design: 'designNav', review: 'designNav', write: 'implementationNav'}[stage];
  if (navId) $(navId).setAttribute('aria-current', 'location');
  const pages = project?.pages || [];
  const selected = pages.filter(page => page.selected);
  const readyBriefs = selected.filter(page => page.document?.trim()).length;
  const designs = selected.filter(hasCurrentDesign).length;
  const approved = selected.filter(page => project?.artifacts?.some(item => item.page_id === page.id && isCurrentApproval(item))).length;
  const states = {
    inventoryStageStatus: !project ? tr('未开始', 'Not started') : project.analysis ? tr('完成', 'Complete') : tr('进行中', 'In progress'),
    specStageStatus: !project || !selected.length ? tr('未开始', 'Not started') : project.analysis?.design_brief?.trim() && readyBriefs === selected.length ? tr('完成', 'Complete') : tr('进行中', 'In progress'),
    designStageStatus: (approved === selected.length && selected.length) ? tr('完成', 'Complete') : designs ? tr('待审阅', 'Awaiting review') : project?.artifacts?.length ? tr('进行中', 'In progress') : tr('未开始', 'Not started'),
    writeStageStatus: implementationStageLabel(),
  };
  const currentStatus = {inventory: 'inventoryStageStatus', spec: 'specStageStatus', design: 'designStageStatus', review: 'designStageStatus', write: 'writeStageStatus'}[stage];
  for (const [id, text] of Object.entries(states)) {
    const label = id === currentStatus ? tr('当前', 'Current') : text;
    if ($(id).textContent !== label) $(id).textContent = label;
  }
  $('setupNav').dataset.current = String(stage === 'setup');
}
window.addEventListener('hashchange', () => {
  updateBriefsNavigation();
  if (project) return;
  if (document.body.dataset.workspaceStage !== 'setup') $('disconnectedStageTitle').focus();
  else if (location.hash === '#project') $('projectTitle').focus();
});

function renderAvailability() {
  const textOk = Boolean(config?.ai_configured) || relayReady('text');
  const imageAvailable = Boolean(config?.ai_configured) || relayReady('image');
  const nextHelp = !project
    ? tr('连接仓库后，可进入「盘点与文档」。', 'Connect a repository to continue to Inventory & Docs.')
    : !textOk
      ? tr('文本模型未就绪，暂不能自动盘点；仍可进入下一步手动补充内容单元。', 'The text model is not ready for automated inventory. You can still continue and add content units manually.')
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
  const textHint = $('textModelHint');
  textHint.classList.toggle('hidden', !project || textOk);
  $('inventoryModelSettings').classList.toggle('hidden', !project || textOk);
  $('inventorySharedModelHelp').textContent = project && !textOk ? tr('生成总纲需要文本模型；可在工作区顶部的模型设置中配置。', 'Generating the shared brief requires a text model. Configure it in Model settings.') : '';
  textHint.dataset.ready = String(textOk);
  const textMessage = textOk ? tr('文本模型可用，可进行源码盘点与文档起草。', 'Text model ready for source inventory and brief drafting.') : config?.channel_configurable
    ? tr('文本模型未就绪。请检查模型设置；仍可手写、编辑和保存文档。', 'The text model is not ready. Check Model settings. You can still write, edit, and save briefs.')
    : tr('文本模型未就绪。请联系管理员；仍可手写、编辑和保存文档。', 'The text model is not ready. Contact your administrator. You can still write, edit, and save briefs.');
  if (textHint.textContent !== textMessage) textHint.textContent = textMessage;
  const designScopeCount = project?.pages.filter(page => page.selected).length || 0;
  const projectScope = project?.analysis?.scope === 'single' ? tr('单内容单元修改', 'Single-content-unit change') : project?.analysis?.scope === 'full' ? tr('全量重设计', 'Whole frontend') : '';
  const stageLabel = document.body.dataset.workspaceStage === 'review' ? tr('阶段：审阅', 'Stage: Review') : tr('阶段：设计', 'Stage: Design');
  implementationText('designProjectContext', [stageLabel, project ? tr(`源码权限：${project.writable ? '✓ ' : 'ⓘ '}${projectAccessLabel(project.writable)}`, `Source access: ${project.writable ? '✓ ' : 'ⓘ '}${projectAccessLabel(project.writable)}`) : tr('尚未连接项目', 'No project connected'), projectScope, project && tr(`已选 ${designScopeCount} 个内容单元`, `${designScopeCount} content units selected`)].filter(Boolean).join(' · '));
  renderDesignHandoff();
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
    : tr('浏览器无法保存配置，当前工作区仍可使用。', 'This browser could not save your settings. The workspace remains usable.');
  if ($('relayStatus').textContent !== storage) $('relayStatus').textContent = storage;
  if (!designScopeCount) $('canvasEmpty').textContent = tr('尚未选择设计内容单元。请在「内容单元与文档」勾选内容单元。', 'No design content units selected. Choose units in Inventory and briefs.');
  $('briefsEditor').firstElementChild?.refreshBrief?.();
  renderPageBriefBatch();
  renderPageSelectionActions();
  const hasSharedBrief = Boolean(project?.analysis?.design_brief?.trim());
  const canGenerate = imageOk && hasSharedBrief;
  const pageNotes = $('designNotes').value.trim();
  const selectedPage = project?.pages.find(page => page.id === $('designTarget').value);
  const missingNotes = designMode === 'refine' && !pageNotes;
  const sharedStyleText = project?.analysis?.design_system?.mood || project?.analysis?.design_brief || '';
  const styleTokens = sharedStyleText.toLowerCase().match(/#[0-9a-f]{3,8}|\b(?:minimal|playful|formal|warm|冷淡|简约|活泼|正式|温暖|克制|渐变|圆角)\b/g) || [];
  const conflictTokens = pageNotes.toLowerCase().match(/#[0-9a-f]{3,8}|\b(?:minimal|playful|formal|warm|冷淡|简约|活泼|正式|温暖|克制|渐变|圆角)\b/g) || [];
  const conflicts = conflictTokens.filter(token => styleTokens.includes(token));
  $('designStyleSummary').textContent = hasSharedBrief ? tr(`全局总纲生效；当前内容单元补充仅影响「${selectedPage?.title || ''}」，旧稿不会自动重绘。`, `The shared brief applies globally; these notes affect only “${selectedPage?.title || ''}”. Existing drafts are not redrawn.`) : tr('先保存全局总纲；当前内容单元说明仅作为当前内容单元补充。', 'Save the shared brief first; these notes are limited to this content unit.');
  $('designStyleConflict').classList.toggle('hidden', !conflicts.length);
  $('designStyleConflict').textContent = conflicts.length ? tr(`可能与总纲中的风格关键词冲突：${[...new Set(conflicts)].join('、')}。请明确当前内容单元是否作为例外继续。`, `Possible style conflict with shared brief: ${[...new Set(conflicts)].join(', ')}. Explicitly treat this content unit as an exception before continuing.`) : '';

  $('sharedBriefDesignHint').textContent = hasSharedBrief
    ? tr('使用已保存的共享总纲和各内容单元的功能文档。缺少功能文档时，先调用文本模型起草。', 'Uses the saved shared brief and each content unit’s brief. A text model drafts missing content-unit briefs first.')
    : tr('请先在「内容单元与功能文档」生成或保存共享设计总纲，再开始生图。', 'Draft or save the shared design brief in Content units and briefs before generating images.');
  $('sharedBriefDesignHint').classList.toggle('warning', !hasSharedBrief);
  const singleScope = currentAnalysisScope() === 'single';
  const targetNeeded = singleScope && (!$('targetPage').value.trim() || !$('analysisNotes').value.trim());
  const operationBusy = Boolean(analysisRun || briefWrite || sharedBriefBusy || pageBriefBatchBusy || pageSelectionBusy || analysisAdding);
  $('analyzeBtn').disabled = !project || projectConnecting || !textOk || targetNeeded || operationBusy;
  $('analyzeBtn').setAttribute('aria-busy', String(inventoryBusy()));
  $('analysisScope').disabled = inventoryBusy();
  $('scopeFull').disabled = inventoryBusy();
  $('scopeSingle').disabled = inventoryBusy();
  $('targetPage').disabled = !singleScope || inventoryBusy();
  $('analysisNotes').readOnly = inventoryBusy();
  const blocker = !project ? tr('连接项目后可盘点。', 'Connect a project to start an inventory.')
    : projectConnecting || operationBusy ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
      : targetNeeded ? tr('单内容单元模式需要目标内容单元及改版描述。', 'Single-unit mode requires a target and a redesign goal.') : '';
  if ($('inventoryBlocker').textContent !== blocker) $('inventoryBlocker').textContent = blocker;
  renderInventoryOverview();
  $('generateBtn').textContent = designMode === 'refine' ? tr('按参考图细修', 'Refine reference') : tr('生成设计稿', 'Generate design');
  $('generateBtn').setAttribute('aria-busy', String(generating));
  $('saveDesignNotes').disabled = !selectedPage || $('designNotes').value === (selectedPage.design_notes || '');
  const hasTarget = Boolean(selectedPage?.selected && selectedPage.document?.trim());
  $('generateBtn').disabled = !project || !canGenerate || generating || missingNotes || (designMode === 'refine' && !referenceId) || !Boolean(selectedPage?.selected && selectedPage.document?.trim());
  const importing = Boolean(designImportJob);
  $('importDesign').disabled = !hasTarget || importing;
  $('designInspectorImport').disabled = !hasTarget || importing;
  const importScope = importing ? tr(`正在导入：${designImportJob.title}`, `Importing: ${designImportJob.title}`)
    : hasTarget ? tr(`导入目标：${selectedPage.title} · 将新增版本，无需图片模型。`, `Import into ${selectedPage.title} as a new version. No image model needed.`)
      : selectedPage ? tr(`导入前请保存「${selectedPage.title}」的功能文档。`, `Save the functional brief for “${selectedPage.title}” before importing.`)
        : tr('请先选择要导入图片的内容单元。', 'Select a content unit to import an image into.');
  for (const id of ['designImportScope', 'designInspectorImportHelp']) {
    if ($(id).textContent !== importScope) $(id).textContent = importScope;
  }
  $('regenerateCurrentDesign').classList.toggle('hidden', !selectedPage || !pageDesigns(selectedPage.id).length);
  $('regenerateCurrentDesign').disabled = generating || !canGenerate || !hasTarget;
  const pending = pendingDesignPages();
  $('batchDesign').disabled = generating || pageSelectionBusy || !canGenerate || !pending.length || (!textOk && pending.some(page => !page.document?.trim()));
  $('designQueueCount').textContent = tr(`${pending.length} 个内容单元待补设计稿`, `${pending.length} ${pending.length === 1 ? 'content unit' : 'content units'} to fill`);
  $('batchDesign').textContent = tr(`为队列生图（${pending.length} 个内容单元）`, `Generate queued designs for ${pending.length} content units`);
  $('designBatchHelp').textContent = !imageOk ? $('imageModelHint').textContent
    : !textOk && pending.some(page => !page.document?.trim()) ? tr('部分队列内容单元缺少文档。请手动补齐或配置文本模型。', 'Some queued content units lack a brief. Save them manually or configure a text model.')
      : generating ? tr('已有生图任务，请等待完成。', 'Wait for the current design task to finish.')
        : pending.length ? pending.map(page => page.title).join(tr('、', ', ')) : tr('当前队列没有缺少当前稿的内容单元。', 'No queued content units need a current draft.');
  $('designProviderNotice').textContent = designProviderNotice();
  $('designModeHelp').textContent = designMode === 'create'
    ? tr('从零生成：不会发送底稿标识。', 'Create from scratch: no reference ID will be sent.')
    : referenceId ? tr('细修模式已选择底稿。', 'Refinement mode has a reference selected.')
      : tr('细修模式需要先选择或导入底稿。', 'Choose or import a reference before refining.');
  $('designGenerateHelp').textContent = !hasTarget ? tr('请先保存所选内容单元的功能文档。', 'Save the selected content unit’s functional brief first.')
    : !imageOk ? $('imageModelHint').textContent : !hasSharedBrief ? $('sharedBriefDesignHint').textContent
      : generating ? tr('已有生图任务，请等待完成。', 'Wait for the current design task to finish.')
        : missingNotes ? tr('请输入细修要求。', 'Enter revision instructions.') : '';
  $('editDesignRequirements').disabled = !hasTarget;
  $('openDesignRevision').disabled = !hasTarget || generating;
  $('openDesignRevision').setAttribute('aria-busy', String(generating));
  $('designSidebarBase').disabled = !hasTarget;
  const reviewed = project && findArtifact(reviewedDesignId);
  $('designRefineCurrent').hidden = !reviewed;
  $('designRefineCurrent').disabled = !reviewed || !hasTarget || generating;
  implementationText('designRevisionModelHelp', !hasTarget ? $('designGenerateHelp').textContent
    : generating ? tr('◷ 请等待当前生成或细修任务完成。', '◷ Wait for the current generation or refinement task.')
      : !hasSharedBrief || !imageOk ? $('designGenerateHelp').textContent : '');
  $('designPreviewBtn').disabled = !reviewed;
  const staleTarget = hasStaleDesign(selectedPage);
  const approvalInReview = document.body.dataset.workspaceStage === 'review' && designCanApprove(reviewed);
  $('openDesignRevision').classList.toggle('primary', !approvalInReview);
  $('openDesignRevision').classList.toggle('quiet', approvalInReview);
  $('approveDesignVersion').classList.toggle('primary', approvalInReview);
  $('approveDesignVersion').classList.toggle('quiet', !approvalInReview);
  $('approveDesignVersion').hidden = !reviewed;
  $('openDesignRevision').title = staleTarget
    ? tr('在内容单元设置中选择细修或按最新文档重新生成；也可核对旧稿后直接重新确认。', 'Use content-unit settings to refine or regenerate from the latest briefs, or review and reapprove the existing draft.')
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
  $('addPageBtn').disabled = !project || projectConnecting || inventoryBusy() || analysisAdding || sharedBriefBusy || pageSelectionBusy || Boolean(briefWrite) || pageBriefBatchBusy;
  renderSharedDesignBrief();
  renderBriefsNext();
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
  $('versionNotice').querySelector('button').setAttribute('aria-label', tr('关闭更新提示', 'Dismiss update notice'));
  $('versionNotice').querySelector('span').textContent = tr('有新版本，点击刷新即可使用', 'A new version is available. Click to refresh.');
  $('languageBtn').textContent = tr('EN', '中文');
  $('languageBtn').setAttribute('aria-label', tr('Switch to English', '切换到简体中文'));
  $('modelSettingsClose').setAttribute('aria-label', tr('关闭模型设置', 'Close model settings'));
  $('folderBreadcrumbs').setAttribute('aria-label', tr('目录路径', 'Directory path'));
  $('workspaceStages').setAttribute('aria-label', tr('工作区阶段', 'Workspace stages'));
  updateBriefsNavigation();
  $('briefsSharedModes').setAttribute('aria-label', tr('共享设计方向显示方式', 'Shared direction display mode'));
  $('sharedStyleNotes').previousElementSibling.textContent = tr('希望 AI 结合哪些想法精修现有总纲（可选）', 'Ideas for refining the existing brief (optional)');
  $('sharedStyleNotes').placeholder = tr('例如：保持品牌稳重感，减少渐变；在现有总纲基础上修改', 'For example: keep the brand restrained and reduce gradients; refine the existing brief.');
  $('draftSharedDesignBrief').textContent = tr('AI 精修设计总纲', 'Refine design brief with AI');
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
  warning.textContent = count === 0 ? tr('未扫描到源码文件。请核对目录后重新连接，或继续手动补充内容单元。', 'No source files were found. Check the directory and reconnect, or continue to add content units manually.') : '';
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
    panelGroupSelection.clear();
    pendingScopeSelection.clear();
    updateBriefsDocumentView('shared', false);
    for (const id of ['specPageToolsToggle']) {
      const toggle = $(id);
      $(toggle.getAttribute('aria-controls')).hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
    }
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
    overview = false;
    compareDesignId = undefined;
    for (const id of ['designImportFeedback', 'designApprovalFeedback', 'designLinkFeedback', 'designLinkResult']) implementationText(id, '');
    designQueuePageIds = new Set((data.pages || []).filter(page => page.selected).map(page => page.id));
    designQueueKnownPageIds = new Set(designQueuePageIds);
    implementation = undefined;
    implementationView = 'diff';
    implementationFile = 0;
    $('implementationInputs').hidden = true;
    $('implementationInputToggle').setAttribute('aria-expanded', 'false');
    if ($('implementationConfirm').open) $('implementationConfirm').close();
    $('implementationDeployFeedback').classList.add('hidden');
    implementationReceipt = data.write_receipt;
    deploymentJob = undefined;
    try { implementationReceipt ??= JSON.parse(localStorage.getItem(`frontloom-write:${data.id}`)); }
    catch { /* The receipt stays available during this session. */ }
    $('implementationFeedback').classList.add('hidden');
    $('implementationProgress').classList.add('hidden');
    referenceId = undefined;
    reviewedDesignId = undefined;
    singleDesign = true;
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
  if (!implementationBusy && !implementation) restoreImplementation(data.id);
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
  $('analysisSummary').textContent = [scopeNote, designRecommendation, productBrief ? tr(`全局产品说明:\n${productBrief}`, `Product-wide brief:\n${productBrief}`) : '', summary, journeyDetails ? tr(`跨内容单元流程:\n${journeyDetails}`, `Cross-page journeys:\n${journeyDetails}`) : ''].filter(Boolean).join('\n\n');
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
function toggleInventorySummary(open) {
  const details = $('briefsAnalysisResult');
  details.hidden = !open;
  details.classList.toggle('hidden', !open);
  $('inventorySummaryToggle').setAttribute('aria-expanded', String(open));
}
$('inventorySummaryToggle').onclick = () => toggleInventorySummary($('briefsAnalysisResult').hidden);
const inventorySourceEvidence = page => Array.isArray(page.evidence) ? page.evidence.filter(item => typeof item === 'string' && item.trim()) : [];
function inventoryEmptyMessage() {
  if (!project) return tr('请先接入项目，盘点后可在这里核对代表模板及源码证据。', 'Connect a project first. Its representative templates and source evidence will appear here after analysis.');
  if (inventoryBusy()) return tr('正在从源码归纳代表模板，结果将在这里显示。', 'Identifying representative templates from source. Results will appear here.');
  const outcome = analysisOutcome?.owner === project ? analysisOutcome.state : '';
  if (outcome === 'error') return tr('本次分析未完成。请检查上方提示并重试。', 'Analysis did not complete. Check the message above and retry.');
  if (outcome === 'ready' || project.analysis) return tr('分析未返回可用候选。可重新分析，或返回「接入」检查服务器目录和读取权限。', 'Analysis returned no usable candidates. Run it again, or return to Setup to check the server directory and read access.');
  return tr('尚无盘点结果。点击「开始分析」，从源码归纳代表模板。', 'No results yet. Start analysis to identify representative templates from source.');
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
  const scope = task?.scope === 'single' ? tr(`单内容单元：${task.target}`, `Single content unit: ${task.target}`) : tr('全量重设计', 'Whole frontend');
  const message = state === 'running' ? tr(`正在盘点 · ${scope}`, `Analyzing · ${scope}`)
    : state === 'error' ? tr('盘点未完成', 'Inventory did not complete')
    : state === 'ready' ? tr('✓ 分析完成', '✓ Analysis complete')
    : project ? tr('尚未盘点。请选择分析范围并启动。', 'Not yet analyzed. Choose a scope and start the inventory.')
    : tr('连接项目后，选择分析范围并启动盘点。', 'Connect a project, choose an analysis scope, and start the inventory.');
  const briefFailed = state === 'ready' && project?.analysis?.design_brief_status === 'failed';
  const error = state === 'error' ? tr(`${task.error} 可检查后重试；现有编辑内容仍保留。`, `${task.error} Check the issue and retry. Existing edits are still available.`)
    : briefFailed ? tr('分析已完成，设计总纲未更新。', 'Analysis complete; the shared design brief was not updated.') : '';
  if ($('analysisProgressText').textContent !== message) $('analysisProgressText').textContent = message;
  if ($('briefsAnalysisError').textContent !== error) $('briefsAnalysisError').textContent = error;
  $('retryDesignBriefFromInventory').classList.toggle('hidden', !briefFailed);
  $('briefsElapsed').textContent = state === 'running' ? tr(`已等待 ${Math.floor((Date.now() - task.started) / 1000)} 秒`, `${Math.floor((Date.now() - task.started) / 1000)}s elapsed`) : '';
  $('briefsAnalyzeLabel').textContent = state === 'running' ? tr('开始分析 · 进行中', 'Start analysis · In progress') : state === 'error' ? tr('重试分析', 'Retry analysis') : state === 'ready' ? tr('重新分析', 'Run analysis again') : tr('开始分析', 'Start analysis');
  const hasResults = Boolean(project?.analysis || state === 'ready');
  const pages = project?.pages || [];
  const missing = pages.filter(page => !inventorySourceEvidence(page).length).length;
  const summaryPanel = $('inventorySummaryPanel');
  summaryPanel.hidden = !hasResults;
  summaryPanel.dataset.state = pages.length && !missing && state === 'ready' ? 'ready' : 'review';
  $('inventorySummaryMark').textContent = summaryPanel.dataset.state === 'ready' ? '✓' : 'ⓘ';
  const scanCoverage = Number(project?.analysis?.scanned_snippet_count || 0);
  const lead = !pages.length ? tr(`没有可用候选。本次扫描覆盖 ${scanCoverage} 个文件片段。可重新分析或检查项目接入。`, `No usable candidates. This scan covered ${scanCoverage} file excerpts. Run analysis again or check project setup.`)
    : [state !== 'ready' ? tr('以下为已保存的候选；本次分析尚未更新结果。', 'Showing saved candidates; this analysis has not updated the results.') : '',
      tr(`本次扫描覆盖 ${scanCoverage} 个文件片段，共发现 ${pages.length} 个候选内容单元。`, `This scan covered ${scanCoverage} file excerpts and found ${pages.length} candidate content units.`),
      missing ? tr(`其中 ${missing} 条未提供可核查的源码证据。`, `${missing} ${missing === 1 ? 'candidate has' : 'candidates have'} no verifiable source evidence.`) : '',
      tr('归组仅以分析结果中的说明为准。', 'Use the analysis findings for any reported template grouping.')].filter(Boolean).join(tr('', ' '));
  if ($('inventorySummaryLead').textContent !== lead) $('inventorySummaryLead').textContent = lead;
  const hasDetails = hasResults && Boolean($('analysisSummary').textContent.trim());
  $('inventorySummaryToggle').classList.toggle('hidden', !hasDetails);
  if (!hasDetails) toggleInventorySummary(false);
}
function renderPageSelectionActions() {
  const button = $('selectAllPageTypes');
  if (!button) return;
  const pages = project?.pages || [];
  const selectable = pages.filter(page => page.id);
  const selectAll = selectable.some(page => !page.selected);
  button.textContent = pageSelectionBusy ? tr('正在更新选择…', 'Updating selection…')
    : selectAll ? tr(`选择全部可用模板（${selectable.length}）`, `Select all available templates (${selectable.length})`)
      : tr('取消全选', 'Clear all selections');
  button.disabled = !selectable.length || pageSelectionBusy || inventoryBusy() || analysisAdding || sharedBriefBusy;
}
$('selectAllPageTypes').onclick = async () => {
  if (!project || pageSelectionBusy || inventoryBusy() || sharedBriefBusy) return;
  const id = project.id;
  const selectable = project.pages.filter(page => page.id);
  const select = selectable.some(page => !page.selected);
  const targets = selectable.filter(page => Boolean(page.selected) !== select);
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
    if (project?.id === id) $('briefsSelectionError').textContent = tr(`未能更新全部内容单元选择：${error.message}`, `Could not update all content-unit selections: ${error.message}`);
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
  const recommended = project?.pages.filter(page => page.recommended) || [];
  const imageEstimate = project ? groupDesignPages(project.pages.filter(page => page.id && page.selected)).length : 0;
  const recommendedImages = groupDesignPages(recommended).length;
  const text = tr(`${total} 种内容单元类型 · 已选 ${count} 个 → 预计 ${imageEstimate} 张图 · AI 推荐 ${recommended.length} 个 / 预计 ${recommendedImages} 张图`, `${total} content-unit types · ${count} selected → ${imageEstimate} images estimated · AI recommends ${recommended.length} / ${recommendedImages} images estimated`);
  if ($('briefsSelectedCount').textContent !== text) $('briefsSelectedCount').textContent = text;
  renderInventoryNext();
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
    ? tr('批量起草需要文本模型。请查看工作区顶部的模型设置，或手写入选内容单元的文档。', 'Batch drafting needs a text model. Open Model settings in the header or write the selected briefs manually.') : '';
  button.textContent = pageBriefBatchBusy ? tr(`正在生成文档（${pageBriefBatchCompleted}/${pageBriefBatchTotal}）`, `Generating briefs (${pageBriefBatchCompleted}/${pageBriefBatchTotal})`)
    : tr(`为所有缺少文档的内容单元生成（${missing.length}）`, `Generate briefs for content units missing them (${missing.length})`);
  button.disabled = !project || !missing.length || !textReady || !sharedReady || dirty || pageBriefBatchBusy || Boolean(briefWrite) || inventoryBusy() || sharedBriefBusy;
  const coverage = pageBriefBatchBusy ? pageBriefBatchProgress
    : !sharedReady ? tr('先在上方起草并保存全站设计总纲；随后再逐个内容单元起草功能文档。', 'Draft and save the shared design brief above before drafting content-unit-specific briefs.')
      : pageBriefBatchOwner === project?.id && pageBriefBatchResult ? pageBriefBatchResult : pages.length
        ? missing.length ? tr(`功能文档已保存 ${saved}/${pages.length}；还缺 ${missing.length} 个内容单元。`, `${saved}/${pages.length} content-unit briefs saved; ${missing.length} still missing.`)
          : tr(`✓ 所有内容单元文档已齐全：${saved}/${pages.length}。`, `✓ All content-unit briefs are saved: ${saved}/${pages.length}.`)
        : tr('尚无内容单元。', 'No content units yet.');
  $('pageBriefCoverage').textContent = dirty && !pageBriefBatchBusy
    ? tr('请先保存当前未提交的文档修改，再批量起草。', 'Save the current unsaved brief edits before drafting missing pages.')
    : coverage;
}
$('draftMissingPageBriefs').onclick = async () => {
  const id = project?.id;
  if (!id || pageBriefBatchBusy || briefWrite || sharedBriefBusy || inventoryBusy()) return;
  const missing = project.pages.filter(page => !page.document?.trim());
  if ($('draftMissingPageBriefs').disabled || !missing.length) return;
  if (!confirm(tr(`将为 ${missing.length} 个缺少文档的内容单元逐个生成并保存文档；已有文档不会覆盖。是否继续？`, `Generate and save briefs for ${missing.length} content units missing them? Existing briefs will not be overwritten. Continue?`))) return;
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
      ? tr(`已完成；${failures.length} 个内容单元未成功：${failures.join('；')}`, `Finished with ${failures.length} failure(s): ${failures.join('; ')}`)
      : tr(`✓ 已逐个内容单元处理 ${missing.length} 份文档；请逐个内容单元检查草稿。`, `✓ Drafted ${missing.length} briefs one content unit at a time. Review each draft.`);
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
  const editable = pages.filter(page => page.id);
  updateBriefsSelection();
  if (!pages.length) {
    area.replaceChildren(node('p', inventoryEmptyMessage(), 'briefs-empty inventory-only'), node('p', tr('暂无内容单元类型。可返回盘点分析源码，或手动补充内容单元。', 'No content-unit types yet. Return to Inventory to analyze the source, or add content units manually.'), 'briefs-empty docs-only'));
    editor.replaceChildren(node('p', tr('有内容单元类型后，即可在此编写或编辑 Markdown 功能文档。', 'Once there are content-unit types, write or edit their Markdown briefs here.'), 'briefs-empty'));
    renderPageBriefBatch();
    return;
  }
  const id = project.id;
  const active = editable.find(page => page.id === briefFocus.get(id)) || editable.find(page => page.selected) || editable[0];
  if (active) briefFocus.set(id, active.id);
  else briefFocus.delete(id);
  const body = node('ul', '', 'briefs-column-list');
  for (const page of pages) {
    const row = node('li', '', 'inventory-type');
    body.append(row);
    row.dataset.selected = String(Boolean(page.selected));
    row.dataset.open = String(page === active && briefsDocumentView === 'page');
    const type = node('div', '', 'inventory-type-body');
    const title = node('h4', page.title);
    title.id = `inventory-type-title-${body.children.length}`;
    const identity = node('div', '', 'inventory-identity');
    identity.append(title);
    if (page.path) identity.append(node('code', page.path, 'briefs-route'));
    identity.append(node('span', tr('✓ 已入选', '✓ Selected'), 'inventory-choice-state inventory-only'));
    type.append(identity);
    if (project.analysis?.scope === 'single') type.append(node('small', page.selected ? tr('设计目标', 'Design target') : tr('参考内容单元', 'Reference page'), 'briefs-page-role'));
    if (page.recommended) type.append(node('small', tr('★ AI 推荐', '★ AI recommendation'), 'briefs-recommendation'));
    if (!page.panelId) type.append(node('small', tr('暂按单独一图（缺少面板标识）', 'Separate image for now (missing panel ID)'), 'briefs-warning'));
    if (!Array.isArray(page.evidence) || !page.evidence.length || Number(page.confidence) < 0.6) type.append(node('small', tr('推断 · 需核实', 'Inference · verify'), 'briefs-warning'));
    if (page.document_stale) type.append(node('small', tr('源码已更新。可重新生成文档，或手动检查并更新内容。', 'Source updated. Regenerate the brief or manually review and update it.'), 'briefs-warning'));
    if (page.purpose) type.append(node('small', page.purpose, 'docs-only'));
    const flows = Array.isArray(page.flows) ? page.flows.filter(flow => typeof flow === 'string') : [];
    if (flows.length) type.append(node('small', tr(`主要功能：${flows.join(' · ')}`, `Key functions: ${flows.join(' · ')}`)));
    const actions = node('div', '', 'inventory-type-actions');
    const hasBrief = Boolean(page.document?.trim());
    const versions = pageDesigns(page.id);
    const latest = versions.at(-1);
    const approved = Boolean(latest && isCurrentApproval(latest));
    const primaryAction = node('button', !hasBrief ? (pageBriefGenerating.has(page.id) ? tr('生成中…', 'Generating…') : tr('生成当前内容单元文档', 'Create content-unit brief'))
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
    const evidenceCell = node('details', '', 'docs-only');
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
    const files = inventorySourceEvidence(page);
    const rationale = node('div', '', 'inventory-fact inventory-only');
    if (page.purpose) rationale.append(node('strong', tr(`用途：${page.purpose}`, `Purpose: ${page.purpose}`)));
    const evidence = node('div', '', 'inventory-fact inventory-only');
    evidence.append(node('strong', tr('源码证据', 'Source evidence')));
    type.append(rationale, evidence);
    if (files.length) {
      const list = node('ul', '', 'briefs-evidence');
      for (const entry of files) {
        const item = node('li', '');
        item.append(node('code', entry));
        list.append(item);
      }
      evidenceCell.append(list);
      evidence.append(list.cloneNode(true));
    } else {
      evidenceCell.append(node('small', tr('无源码证据', 'No source evidence')));
      evidence.append(node('p', tr('依据不足：暂无可核查的源码证据。', 'Insufficient evidence: no verifiable source evidence is available.')));
    }
    const choice = document.createElement('input');
    choice.type = 'checkbox';
    choice.checked = Boolean(page.selected);
    choice.disabled = !page.id || inventoryBusy() || pageSelectionBusy;
    if (!page.id) {
      const unavailable = node('small', tr('此候选缺少可保存的内容单元记录，暂不可选择。', 'This candidate cannot be selected because it has no saved content-unit record.'));
      unavailable.id = `${title.id}-unavailable`;
      identity.append(unavailable);
      choice.setAttribute('aria-describedby', unavailable.id);
    }
    choice.dataset.briefControl = `select:${page.id}`;
    choice.dataset.selectable = String(Boolean(page.id));
    choice.setAttribute('aria-labelledby', title.id);
    const choiceLabel = node('label', '');
    choiceLabel.append(choice);
    type.classList.add('inventory-type-clickable');
    type.addEventListener('click', event => {
      if (event.target.closest('button, input, label, summary, a, textarea, select')) return;
      if (document.body.dataset.workspaceStage === 'inventory') {
        if (!choice.disabled && !window.getSelection()?.toString()) choice.click();
        return;
      }
      if (!page.document?.trim()) {
        if (!pageBriefGenerating.has(page.id)) primaryAction.click();
      } else if (pageDesigns(page.id).length) reviewLatestDesign(page.id);
      else openInventoryBrief(page.id);
    });
    if (page.id && document.body.dataset.workspaceStage === 'inventory') {
      type.append(node('small', page.panelId ? tr(`AI 分组：${page.panelId}`, `AI group: ${page.panelId}`) : tr('AI 分组：单独成组（无面板标识）', 'AI group: separate (no panel ID)'), 'inventory-help'));
    }
    row.append(choiceLabel, type);
    choice.onchange = async () => {
      const owner = project;
      const selected = choice.checked;
      const error = $('briefsSelectionError');
      error.textContent = '';
      choice.setAttribute('aria-busy', 'true');
      pageSelectionBusy = true;
      const previousSelection = page.selected;
      const optimistic = document.body.dataset.workspaceStage === 'inventory';
      if (optimistic) {
        page.selected = selected;
        row.dataset.selected = String(selected);
        updateBriefsSelection();
      }
      for (const input of area.querySelectorAll('input[type="checkbox"]')) input.disabled = true;
      renderAvailability();
      try {
        // Selection responses may also include document fields; do not overwrite a concurrent brief edit.
        const saved = await api(`/pages/${enc(id)}/${enc(page.id)}`, json('PATCH', {selected}));
        if (project?.id !== id) return;
        const current = project.pages.find(item => item.id === page.id);
        if (!current) return;
        current.selected = Boolean(saved.selected);
        if (project.analysis?.scope) {
          project.analysis.inventory_confirmed = false;
          delete project.analysis.confirmed_page_ids;
        }
        if (current.selected) designQueuePageIds.add(page.id);
        else designQueuePageIds.delete(page.id);
        designQueueKnownPageIds.add(page.id);
        const liveChoice = [...area.querySelectorAll('input')].find(input => input.dataset.briefControl === choice.dataset.briefControl);
        if (liveChoice) {
          liveChoice.checked = current.selected;
          const liveRow = liveChoice.closest('.inventory-type');
          liveRow.dataset.selected = String(current.selected);
          const role = liveRow.querySelector('.briefs-page-role');
          if (role) role.textContent = current.selected ? tr('设计目标', 'Design target') : tr('参考内容单元', 'Reference page');
        }
        updateBriefsSelection();
        renderInventoryOverview();
        const count = project.pages.filter(item => item.selected).length;
        if (count > overviewPageCount) overview = count > 1;
        overviewPageCount = count;
        renderDesignTargets();
        renderHandoff();
      } catch (failure) {
        if (project === owner) error.textContent = tr(`未能保存内容单元选择：${failure.message}`, `Could not save the selection: ${failure.message}`);
        if (optimistic && project === owner) {
          page.selected = previousSelection;
          const liveChoice = [...area.querySelectorAll('input')].find(input => input.dataset.briefControl === choice.dataset.briefControl);
          if (liveChoice) {
            liveChoice.checked = Boolean(previousSelection);
            liveChoice.closest('.inventory-type').dataset.selected = String(Boolean(previousSelection));
          }
          updateBriefsSelection();
        }
        choice.checked = Boolean(page.selected);
      } finally {
        choice.removeAttribute('aria-busy');
        pageSelectionBusy = false;
        for (const input of area.querySelectorAll('input[type="checkbox"]')) input.disabled = input.dataset.selectable !== 'true' || inventoryBusy();
        renderAvailability();
        if (choice.isConnected && !choice.disabled && document.activeElement === document.body) {
          (choice.closest('.inventory-type').hidden ? $('briefsSelectedPages') : choice).focus({preventScroll: true});
        }
      }
    };
  }
  area.replaceChildren(body);
  updateBriefsInventoryFilter();
  editor.replaceChildren(active ? briefEditor(active) : node('p', tr('没有可编辑的内容单元记录。请返回盘点。', 'No editable content-unit records. Return to Inventory.'), 'briefs-empty'));
  renderPageBriefBatch();
  if (previous) [...$('pagesPanel').querySelectorAll('[data-brief-control]')].find(control => control.dataset.briefControl === previous && !control.disabled)?.focus({preventScroll: true});
}
function briefEditor(page) {
  const id = project.id;
  const key = briefKey(id, page.id);
  const editor = node('div', '');
  const toolbar = node('div', '', 'spec-line');
  const heading = node('div', '', 'spec-editor-heading');
  const title = node('h3', page.title);
  const label = node('label', tr('内容单元文档（Markdown）', 'Content-unit brief (Markdown)'), 'briefs-editor-label');
  label.id = 'specMarkdownLabel';
  label.htmlFor = 'briefsMarkdown';
  heading.append(title, label);
  const text = node('textarea', '', 'briefs-text');
  text.id = 'briefsMarkdown';
  text.dataset.briefControl = `text:${page.id}`;
  text.rows = 12;
  text.value = briefDrafts.get(key) ?? page.document ?? '';
  text.setAttribute('aria-describedby', 'specMarkdownHelp briefsEditorStatus inventoryBriefError');
  const help = node('p', tr('建议记录用途、目标用户、内容顺序、交互与状态。', 'Suggested topics: purpose, audience, content order, interactions, and states.'), 'spec-meta');
  help.id = 'specMarkdownHelp';
  const frame = node('div', '', 'spec-edit-frame');
  const tools = node('div', '', 'spec-editor-tools');
  tools.setAttribute('role', 'group');
  tools.setAttribute('aria-label', tr('Markdown 格式', 'Markdown formatting'));
  const previewArea = node('div', '', 'briefs-preview');
  previewArea.id = 'specPagePreview';
  previewArea.hidden = true;
  previewArea.tabIndex = 0;
  previewArea.setAttribute('role', 'region');
  previewArea.setAttribute('aria-labelledby', label.id);
  const preview = node('button', tr('预览', 'Preview'), 'quiet');
  preview.type = 'button';
  preview.dataset.briefControl = `preview:${page.id}`;
  preview.setAttribute('aria-controls', previewArea.id);
  preview.setAttribute('aria-pressed', 'false');
  preview.onclick = () => {
    const open = previewArea.hidden;
    if (open) renderBriefsPreview(text.value, previewArea);
    previewArea.hidden = !open;
    tools.hidden = text.hidden = open;
    preview.setAttribute('aria-pressed', String(open));
    preview.textContent = open ? tr('返回编辑', 'Back to editor') : tr('预览', 'Preview');
  };
  for (const [icon, name, prefix, suffix, line] of [
    ['B', tr('加粗', 'Bold'), '**', '**'], ['𝑰', tr('斜体', 'Italic'), '*', '*'], ['‹/›', tr('行内代码', 'Inline code'), '`', '`'],
    ['≡', tr('无序列表', 'Bulleted list'), '- ', '', true], ['❝', tr('引用', 'Quote'), '> ', '', true],
  ]) {
    const format = node('button', icon);
    format.type = 'button';
    format.title = name;
    format.setAttribute('aria-label', name);
    format.onclick = () => {
      if (text.readOnly) return;
      const end = text.selectionEnd;
      const start = line ? text.value.lastIndexOf('\n', text.selectionStart - 1) + 1 : text.selectionStart;
      const selected = text.value.slice(start, end);
      const replacement = line ? selected.split('\n').map(entry => prefix + entry).join('\n') : prefix + selected + suffix;
      text.focus({preventScroll: true});
      text.setRangeText(replacement, start, end, 'end');
      if (!selected) text.setSelectionRange(start + prefix.length, start + prefix.length);
      text.oninput();
    };
    tools.append(format);
  }
  frame.append(tools, text, previewArea);
  const footer = node('div', '', 'briefs-editor-footer');
  const status = node('p', '', 'spec-state');
  status.id = 'briefsEditorStatus';
  status.setAttribute('role', 'status');
  const error = node('p', inventoryBriefErrors.get(key) || '', 'briefs-error');
  error.id = 'inventoryBriefError';
  error.setAttribute('role', 'alert');
  const draftHelp = node('p', '', 'briefs-meta');
  draftHelp.id = 'inventoryPageModelHelp';
  const save = node('button', tr('保存草稿', 'Save draft'), 'quiet');
  save.type = 'button';
  save.dataset.briefControl = `save:${page.id}`;
  const draft = node('button', tr('生成当前内容单元文档', 'Create content-unit brief'), 'quiet');
  draft.type = 'button';
  draft.id = 'inventoryAiDraft';
  draft.dataset.briefControl = `draft:${page.id}`;
  draft.dataset.draftBrief = 'true';
  draft.setAttribute('aria-describedby', 'briefsEditorStatus inventoryPageModelHelp');
  save.setAttribute('aria-describedby', 'briefsEditorStatus inventoryBriefError');
  const busy = () => briefWrite?.key === key;
  function update() {
    const dirty = text.value !== (page.document || '');
    const locked = inventoryBusy() || sharedBriefBusy || pageBriefBatchBusy || projectConnecting;
    const sharedReady = Boolean(project?.analysis?.design_brief?.trim());
    save.disabled = !dirty || locked || Boolean(briefWrite);
    save.textContent = busy() && !briefWrite.asDraft ? tr('保存草稿 · 保存中', 'Save draft · Saving') : tr('保存草稿', 'Save draft');
    save.setAttribute('aria-busy', String(busy() && !briefWrite.asDraft));
    const textReady = Boolean(config?.ai_configured || relayReady('text'));
    const hasSavedBrief = Boolean(page.document?.trim());
    draft.hidden = false;
    draft.textContent = hasSavedBrief ? tr('重新生成文档', 'Regenerate brief') : tr('生成当前内容单元文档', 'Create content-unit brief');
    draft.disabled = locked || Boolean(briefWrite) || !sharedReady || !textReady;
    draftHelp.textContent = !sharedReady ? tr('自动起草需先保存共享方向；手写和保存不受影响。', 'AI drafting needs a saved shared direction. Manual editing and saving are available.') : !textReady ? tr('文本模型未就绪，仍可手写。', 'The text model is not ready. You can still write manually.') : hasSavedBrief ? tr('重新生成会用 AI 草稿替换当前文档；未保存的编辑也会被替换。', 'Regeneration replaces the current brief with an AI draft, including any unsaved edits.') : '';
    text.readOnly = busy() || locked;
    for (const control of tools.children) control.disabled = text.readOnly;
    status.dataset.state = busy() || locked ? 'busy' : inventoryBriefErrors.has(key) ? 'error' : dirty ? 'dirty' : page.document?.trim() ? 'saved' : 'empty';
    const message = busy() ? (briefWrite.asDraft ? tr('◷ 正在起草…', '◷ Drafting…') : tr('◷ 正在保存…', '◷ Saving…'))
      : locked ? tr('◷ 请等待当前操作完成。', '◷ Wait for the current operation to finish.')
        : inventoryBriefErrors.has(key) ? tr('! 保存失败；内容已保留，可重试。', '! Save failed. Your text is kept; retry when ready.')
          : dirty ? tr('● 有未保存的修改', '● Unsaved changes')
            : page.document?.trim() ? tr('✓ 文档已保存', '✓ Brief saved') : tr('○ 尚无文档', '○ No brief yet');
    if (status.textContent !== message) status.textContent = message;
    save.title = save.disabled ? (dirty && !busy() ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.') : message) : '';
  }
  editor.refreshBrief = update;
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
    if (asDraft && !project?.analysis?.design_brief?.trim()) {
      error.textContent = tr('请先保存共享设计方向，再自动起草内容单元文档。', 'Save the shared direction before drafting a content-unit brief with AI.');
      return;
    }
    if (asDraft && !confirm(text.value.trim()
      ? tr('向配置的文本模型发送此内容单元的相关输入，替换当前内容并保存 AI 草稿？', 'Send relevant content-unit inputs to the configured text model, replace the current content, and save the AI draft?')
      : tr('向配置的文本模型发送此内容单元的相关输入，并保存 AI 草稿？', 'Send relevant content-unit inputs to the configured text model and save the AI draft?'))) return;
    briefWrite = {key, asDraft};
    error.textContent = '';
    update();
    renderAvailability();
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
      updateBriefsNavigation();
    } catch (failure) {
      const failureText = tr(`文档未保存：${failure.message}。请检查后重试。`, `Brief not saved: ${failure.message}. Check the issue and retry.`);
      inventoryBriefErrors.set(key, failureText);
      error.textContent = failureText;
    } finally {
      if (asDraft) pageBriefGenerating.delete(page.id);
      briefWrite = undefined;
      if (project?.id === id) renderPages();
      renderAvailability();
      if (project?.id === id && briefFocus.get(id) === page.id && document.body.dataset.workspaceStage === 'spec' && document.activeElement === document.body) {
        const replacement = [...$('briefsEditor').querySelectorAll('button')].find(item => item.dataset.briefControl === control.dataset.briefControl && !item.disabled && !item.hidden);
        (replacement || $('briefsMarkdown'))?.focus({preventScroll: true});
      }
    }
  }
  save.onclick = () => write(false, save);
  draft.onclick = () => write(true, draft);
  const actions = node('div', '', 'button-row');
  actions.append(draft, save);
  toolbar.append(heading, preview);
  footer.append(status, actions);
  editor.append(toolbar, help, frame, footer, error, draftHelp);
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
function renderSharedDesignBrief() {
  const textarea = $('sharedDesignBrief');
  if (!textarea) return;
  const id = project?.id;
  const saved = project?.analysis?.design_brief || '';
  const value = id ? sharedBriefDrafts.get(id) ?? saved : '';
  if ((textarea.dataset.projectId !== String(id ?? '') || document.activeElement !== textarea) && textarea.value !== value) textarea.value = value;
  textarea.dataset.projectId = String(id ?? '');
  const dirty = Boolean(id && textarea.value !== saved);
  const locked = projectConnecting || inventoryBusy() || pageBriefBatchBusy || pageSelectionBusy || Boolean(briefWrite) || analysisAdding;
  const failed = Boolean($('sharedDesignBriefError').textContent && !$('sharedDesignBriefError').classList.contains('hidden'));
  textarea.readOnly = !project || sharedBriefBusy || locked;
  $('briefsEditMode').disabled = !project || projectConnecting;
  $('sharedDesignBriefStatus').dataset.state = sharedBriefBusy ? 'busy' : failed ? 'error' : dirty ? 'dirty' : saved.trim() ? 'saved' : 'empty';
  if (!briefsSharedEditing) renderBriefsPreview(value);
  const affected = (project?.pages || []).filter(page => project.artifacts.some(item => item.page_id === page.id && (item.approved ? !isCurrentApproval(item) : item.brief_revision != null && item.brief_revision !== page.brief_revision)));
  $('briefsReviewNotice').classList.toggle('hidden', !affected.length);
  const review = tr(`${affected.length} 个内容单元需复审：共享总纲或逐个内容单元文档已更新，不必自动重新生成。`, `${affected.length} content units need review: the shared or content-unit brief changed. Regeneration is not required.`);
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
      const reviewButton = node('button', tr('打开当前内容单元最新版', 'Open latest for this content unit'), 'quiet');
      reviewButton.type = 'button';
      reviewButton.setAttribute('aria-haspopup', 'dialog');
      reviewButton.onclick = () => showInventoryDraft(page.id);
      item.append(reviewButton);
      if (!page.selected || !page.document?.trim()) item.append(node('small', tr('可以预览。确认前须将内容单元纳入范围并保存文档。', 'Preview is available. To approve, include the content unit in scope and save its brief.')));
      return item;
    }));
  }
  $('draftSharedDesignBrief').disabled = !id || !project.analysis || !project.pages.length || locked || sharedBriefBusy || !(config?.ai_configured || relayReady('text'));
  const briefAutoFailed = project?.analysis?.design_brief_status === 'failed';
  const failureNotice = $('sharedBriefAutoFailure');
  failureNotice.hidden = !briefAutoFailed;
  if (briefAutoFailed) {
    $('sharedBriefAutoFailureText').textContent = saved.trim()
      ? tr('盘点已完成，但新版设计总纲自动生成失败。当前旧总纲仍会继续用于设计与生图；重试可按最新盘点结果更新。', 'Inventory completed, but automatic brief generation failed. The existing brief remains active for design and image generation; retry to update it from the latest inventory.')
      : tr('盘点已完成，但设计总纲自动生成失败。目前没有可供设计与生图使用的总纲；请重试生成。', 'Inventory completed, but automatic brief generation failed. No shared brief is available for design or image generation; retry to generate one.');
    $('retrySharedBriefAutoFailure').disabled = locked || sharedBriefBusy || !(config?.ai_configured || relayReady('text'));
  }
  $('draftSharedDesignBrief').textContent = tr(saved.trim() ? 'AI 精修设计总纲' : '生成设计总纲', saved.trim() ? 'Refine design brief with AI' : 'Generate design brief');
  $('saveSharedDesignBrief').disabled = !id || !project.pages.length || !dirty || locked || sharedBriefBusy;
  $('saveSharedDesignBrief').textContent = sharedBriefBusy === 'save' ? tr('保存共享方向 · 保存中', 'Save shared direction · Saving') : tr('保存共享方向', 'Save shared direction');
  $('saveSharedDesignBrief').setAttribute('aria-busy', String(sharedBriefBusy === 'save'));
  implementationText('sharedDesignBriefStatus', !project ? tr('○ 连接项目后可编辑共享方向。', '○ Connect a project to edit the shared direction.')
    : sharedBriefBusy ? (sharedBriefBusy === 'save' ? tr('◷ 正在保存共享方向…', '◷ Saving shared direction…') : tr('◷ 正在起草共享方向…', '◷ Drafting shared direction…'))
      : failed ? tr('! 未能确认保存；内容已保留，可重试。', '! Save not verified. Your text is kept; you can retry.')
        : !project.pages.length ? tr('○ 盘点或补充内容单元后可保存共享方向。', '○ Inventory or add content units before saving a shared direction.')
          : locked ? tr('◷ 请等待当前操作完成。', '◷ Wait for the current operation to finish.')
            : dirty ? tr('● 有未保存的修改', '● Unsaved changes')
              : saved.trim() ? (project.analysis?.design_brief_stale ? tr('⚠ 源码已更新；新总纲生成失败，可结合当前盘点结果重试精修。', '⚠ Source updated; the new brief could not be generated. Retry using the latest inventory.') : tr('✓ 已保存 · 将与内容单元文档共同用于设计', '✓ Saved · Used with content-unit briefs for design'))
                : tr('○ 尚未建立 · 编辑后可与内容单元文档一同提交', '○ Not set up · Edit to include it alongside content-unit briefs'));
  if (project && (!project.analysis || !project.pages.length)) implementationText('inventorySharedModelHelp', tr('自动起草需要可用的盘点结果。', 'AI drafting requires inventory results.'));
  else if (locked || sharedBriefBusy) implementationText('inventorySharedModelHelp', tr('请等待当前操作完成。', 'Wait for the current operation to finish.'));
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
  sharedBriefBusy = 'save';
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
  const dirty = sharedBriefDrafts.has(project.id);
  const send = tr('将把最新盘点结果、现有总纲及你的修改想法发送给文本模型，生成并保存新版总纲。', 'Send the latest inventory, existing brief, and your refinement ideas to the text model.');
  const replacement = existing || dirty ? tr('AI 将结合最新盘点结果与现有总纲进行重写；成功后替换当前总纲，不覆盖内容单元文档。', 'AI will use the latest inventory and existing brief; success replaces the shared brief, not content-unit briefs.') : '';
  if (!confirm([send, replacement].filter(Boolean).join('\n\n'))) return;
  const id = project.id;
  const notes = $('sharedStyleNotes').value.trim();
  sharedBriefBusy = 'draft';
  $('sharedDesignBriefError').textContent = '';
  $('sharedDesignBriefError').classList.add('hidden');
  $('draftSharedDesignBrief').textContent = tr('正在生成设计总纲…', 'Generating shared design brief…');
  notice($('sharedDesignBriefStatus'), tr('正在结合源码盘点生成总纲；完成后可编辑和保存。', 'Generating the shared brief from the inventory. You can edit it after generation.'));
  renderSharedDesignBrief();
  renderAvailability();
  try {
    const result = await api(`/projects/${enc(id)}/design-brief`, json('POST', {language, style_notes: notes}), 'text');
    if (project?.id !== id) return;
    const content = result.design_brief;
    await api(`/projects/${enc(id)}/design-brief`, json('PATCH', {design_brief: content}));
    if (project?.id !== id) return;
    const data = await api(`/projects/${enc(id)}`);
    if (project?.id !== id) return;
    sharedBriefDrafts.delete(id);
    $('sharedStyleNotes').value = '';
    openProject(data);
    briefsSharedEditing = false;
    updateBriefsDocumentView('shared');
    notice($('sharedDesignBriefStatus'), tr('✓ 设计总纲已生成并保存；内容单元功能文档未覆盖。', '✓ Shared brief generated and saved; content-unit briefs were not overwritten.'));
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
  if (Object.hasOwn(changes, 'selected') && project?.analysis?.scope) {
    project.analysis.inventory_confirmed = false;
    delete project.analysis.confirmed_page_ids;
  }
}
$('retrySharedBriefAutoFailure').onclick = () => $('draftSharedDesignBrief').click();
$('retryDesignBriefFromInventory').onclick = () => {
  location.hash = '#briefsSharedPanel';
  updateBriefsDocumentView('shared', true);
  renderSharedDesignBrief();
  $('draftSharedDesignBrief').click();
};
$('analyzeBtn').onclick = async () => {
  if (!project || $('analyzeBtn').disabled || analysisRun || briefWrite || analysisAdding) return;
  const scope = currentAnalysisScope();
  const target = scope === 'single' ? $('targetPage').value.trim() : '';
  const showError = error => {
    analysisOutcome = {owner: project, state: 'error', error};
    renderInventoryStatus();
  };
  if (scope === 'single' && (!target || !$('analysisNotes').value.trim())) {
    showError(tr('请填写目标内容单元及改版描述。', 'Enter both the target page and the redesign goal.'));
    $('analysisNotes').closest('details').open = true;
    $(target ? 'analysisNotes' : 'targetPage').focus();
    return;
  }
  if (sharedBriefDrafts.has(project.id) || project.pages.some(page => briefDrafts.has(briefKey(project.id, page.id)))) {
    showError(tr('请先保存未完成的文档修改，再启动盘点。', 'Save your unsaved brief changes before starting the inventory.'));
    return;
  }
  if ($('pageList').querySelector('[aria-busy="true"]')) {
    showError(tr('请等待内容单元选择保存。', 'Wait for the content-unit selection to finish saving.'));
    return;
  }
  if (!confirm(tr('将筛选出的源码路径、代码片段与本次分析要求发送给已配置的文本模型？', 'Send selected source paths, code excerpts, and your instructions to the configured text provider?'))) return;
  const id = project.id;
  const previousPages = project.pages.filter(page => page.id && pageDesigns(page.id).length)
    .map(page => ({id: page.id, title: page.title}));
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
        const recommended = data.pages.filter(page => page.id && page.recommended);
        const alreadyChosen = data.pages.some(page => page.id && page.selected);
    const singleTarget = scope === 'single' ? data.pages.find(page => page.id && page.selected) : null;
        const initialTargets = scope === 'single'
          ? [singleTarget || data.pages.find(page => page.id && page.focus) || data.pages.find(page => page.id && (page.path === target || page.path.includes(target) || page.title.includes(target))) || (recommended.length === 1 ? recommended[0] : null)].filter(Boolean)
          : recommended;
        if (!alreadyChosen && initialTargets.length) {
          for (const page of initialTargets) {
            const saved = await api(`/pages/${enc(id)}/${enc(page.id)}`, json('PATCH', {selected: true}));
            page.selected = Boolean(saved.selected);
          }
        }
        analysisOutcome = {owner: data, state: 'ready'};
        const newPageIds = new Set((data.pages || []).map(page => page.id));
        const removedPages = previousPages.filter(page => page.id && !newPageIds.has(page.id));
        const pageChangeNotice = $('inventoryPageChangeNotice');
        pageChangeNotice.hidden = removedPages.length === 0;
        pageChangeNotice.textContent = removedPages.length
          ? tr(`内容单元列表已更新。以下旧内容单元稿将转入「未关联的历史设计稿」归档区：${removedPages.map(page => page.title).join('、')}。`, `The content-unit list changed. Designs for these previous content units will move to “Unlinked historical designs”: ${removedPages.map(page => page.title).join(', ')}.`)
          : '';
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
    if (!$('analyzeBtn').disabled && project?.id === id && document.body.dataset.workspaceStage === 'inventory' && document.activeElement === document.body) $('analyzeBtn').focus({preventScroll: true});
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
  if (!picker.options.length) picker.add(new Option(tr('尚未选择内容单元', 'No content units selected'), ''));
  if ([...picker.options].some(option => option.value === previous)) picker.value = previous;
  else {
    const recommended = project.pages.find(page => page.selected && page.recommended && page.document?.trim());
    picker.value = recommended?.id || '';
    if (previous && !picker.value) $('designTargetRecommendation').textContent = tr('原目标已不在当前范围。请返回调整范围，或明确更换目标。', 'Previous target is outside the current scope. Adjust scope or explicitly choose another target.');
  }
  picker.disabled = !picker.value;
  if (previous !== picker.value) $('designNotes').value = project.pages.find(page => page.id === picker.value)?.design_notes || '';
  const targetPage = project.pages.find(page => page.id === picker.value);
  $('designTargetName').textContent = targetPage?.title || tr('尚未选择内容单元', 'No content unit selected');
  $('designTargetRecommendation').textContent = targetPage?.recommended ? tr('★ AI 推荐目标 · 可随时更换', '★ AI-recommended target · change any time') : targetPage ? tr('当前设计范围中的目标', 'Target in the current scope') : previous ? tr('原目标已不在当前范围。请返回调整范围，或明确更换目标。', 'Previous target is outside the current scope. Adjust scope or explicitly choose another target.') : tr('尚无 AI 推荐目标；请先完成文档并明确选择目标。', 'No AI-recommended target yet. Complete briefs and explicitly choose a target.');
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
  if (!queue.children.length) queue.append(node('span', tr('请先在 02 勾选设计内容单元。', 'Select design content units in step 02 first.'), 'muted small'));
  if (findArtifact(referenceId)?.page_id !== picker.value) referenceId = undefined;
  if (!picker.value) setDesignInspector(false);
  clearPrompt();
  renderArtifacts();
}
function openDesignTargetChoices() {
  const options = $('designTargetOptions');
  const pages = project?.pages.filter(page => page.selected && page.id) || [];
  options.replaceChildren(...pages.map(page => {
    const label = node('label', '', 'design-target-option');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'designTargetChoice'; radio.value = page.id; radio.checked = page.id === $('designTarget').value;
    label.append(radio, node('span', page.title), ...(page.recommended ? [node('small', tr('AI 推荐', 'AI pick'))] : []));
    return label;
  }));
  $('applyDesignTarget').disabled = !pages.length;
  $('designTargetDialog').showModal();
}
$('changeDesignTarget').onclick = openDesignTargetChoices;
$('applyDesignTarget').onclick = () => {
  const id = $('designTargetOptions').querySelector('input:checked')?.value;
  if (!id) return;
  selectDesignTarget(id);
  $('designTargetDialog').close();
};
function selectDesignTarget(id, preserveOverview = false) {
  const match = project.pages.find(page => page.selected && page.id === id);
  if (!match) {
    $('designTargetRecommendation').textContent = tr('原目标已不在当前设计范围，请先调整范围或明确选择其他目标。', 'The previous target is outside the current scope. Adjust scope or explicitly choose another target.');
    return;
  }
  if (!preserveOverview) overview = false;
  if ($('designNotes').dataset.pageId !== id) {
    compareDesignId = undefined;
    for (const noticeId of ['designImportFeedback', 'designApprovalFeedback']) implementationText(noticeId, '');
  }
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
  $('designModeCreate').focus();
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
  if (reviewRevision !== comparedRevision && !confirm(tr(`「${page.title}」的共享总纲或逐个内容单元文档已更新。确认 ${version} 符合当前要求？`, `The shared or content-unit brief for “${page.title}” changed. Does ${version} meet the current requirements?`))) return false;
  const result = await api(`/artifacts/${enc(id)}/${enc(artifact.id)}/approve`, json('POST', {brief_revision: reviewRevision}));
  if (project?.id !== id) return false;
  for (const item of pageDesigns(artifact.page_id)) item.approved = item.id === artifact.id;
  Object.assign(findArtifact(artifact.id) || artifact, result);
  clearPrompt();
  renderArtifacts();
  renderHandoff();
  notice($('designApprovalFeedback'), tr(`✓ 已确认「${page.title}」· ${version}。没有写入源码或部署。`, `✓ Approved “${page.title}” · ${version}. No source was written or deployed.`));
  updateBriefsNavigation();
  return true;
}
const pageDesigns = id => project.artifacts.filter(item => item.page_id === id);
const designVersionName = (item, items = pageDesigns(item.page_id)) => tr(`第 ${items.indexOf(item) + 1} 版`, `Version ${items.indexOf(item) + 1}`);
const designNeedsReview = item => Boolean(item && !isCurrentApproval(item) && (item.approved || (item.brief_revision != null && item.brief_revision !== designPage(item)?.brief_revision)));
const designVersionState = item => isCurrentApproval(item) ? tr('✓ 已确认', '✓ Approved')
  : designNeedsReview(item) ? tr('! 文档已更新 · 需重审', '! Brief updated · review again') : tr('◷ 待审', '◷ Pending review');
function designReviewBadge(item) {
  return node('span', designVersionState(item), isCurrentApproval(item) ? 'current-tag' : designNeedsReview(item) ? 'review-tag' : 'design-draft-tag');
}
function designCanApprove(item) {
  if (!item || item.page_id !== $('designTarget').value) return false;
  const page = designPage(item);
  return Boolean(page?.selected && page.document?.trim() && pageDesigns(page.id).at(-1)?.id === item.id && !isCurrentApproval(item));
}
function updateReviewApproval(control, item) {
  const approved = item && pageDesigns(item.page_id).at(-1)?.id === item.id && isCurrentApproval(item);
  control.disabled = approvalBusy || !designCanApprove(item);
  control.textContent = approved ? tr('✓ 当前内容单元最新版已确认', '✓ Latest version approved') : tr('确认当前内容单元最新版', 'Approve latest for this content unit');
}
function designApprovalHelp(item) {
  const page = item ? designPage(item) : project?.pages.find(entry => entry.id === $('designTarget').value);
  if (!page) return tr('请先选择已保存功能文档的内容单元。', 'Choose a content unit with a saved functional brief first.');
  if (!item && !page.document?.trim()) return tr(`「${page.title}」缺少功能文档。请先保存文档，再生成或导入。`, `“${page.title}” needs a functional brief before you can generate or import a draft.`);
  if (!item) return tr(`「${page.title}」暂无设计稿。可生成或导入图片。`, `“${page.title}” has no draft. Generate one or import an image.`);
  const label = `${page.title} · ${designVersionName(item)}`;
  if (!page.document?.trim()) return tr(`${label} 可预览。请先保存当前内容单元功能文档，再细修或确认。`, `${label} can be previewed. Save this content unit’s brief before refining or approving.`);
  if (item.id !== pageDesigns(page.id).at(-1)?.id) return isCurrentApproval(item)
    ? tr(`${label} 已确认，但不是最新版。交接前须另行确认最新版。`, `${label} is approved but is not the latest. Approve the latest separately before handoff.`)
    : tr(`${label} 不是最新版。请切换到当前内容单元最新版再确认。`, `${label} is not the latest version. Switch to the latest to approve it.`);
  if (designNeedsReview(item)) return tr(`${label} 依据的共享总纲或逐个内容单元文档已更新。请核对最新要求后重新确认。`, `${label}: the shared or content-unit brief changed. Check the latest requirements before approving again.`);
  return isCurrentApproval(item) ? tr(`${label} 已确认。`, `${label} is approved.`)
    : tr(`确认仅适用于 ${label}（当前内容单元当前最新版），不会写入源码或部署。`, `Approval applies only to ${label}, this content unit’s latest version. It does not write or deploy source.`);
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
  location.hash = 'specHeading';
  updateBriefsNavigation();
  updateBriefsDocumentView('page');
  $('briefsMarkdown')?.focus();
}
function renderDesignHandoff(stage = document.body.dataset.workspaceStage) {
  const pages = project?.pages.filter(page => page.selected) || [];
  const approved = pages.filter(handoffApproval).length;
  const canPlan = Boolean(pages.length && approved === pages.length);
  const review = stage === 'review';
  implementationText('designNextTitle', review ? tr('确认后可进行下一步', 'Next steps after approval') : tr('设计画布', 'Design canvas'));
  implementationText('designNextHelp', review ? (canPlan
    ? tr('所选内容单元的最新版均已确认。可导出资料或进入代码方案；生成方案不会写入源码。', 'The latest versions for all selected content units are approved. Export the package or proceed to the code proposal. Generating it does not write source files.')
    : tr(`已确认所选内容单元的最新版：${approved}/${pages.length}。全部确认后可进入代码方案。`, `Latest content-unit versions approved: ${approved}/${pages.length}. Approve all selected content units to proceed to the code proposal.`))
    : tr('预览、比较和导入不会确认稿件。进入审阅后，可逐个内容单元核对并单独确认。', 'Previewing, comparing, and importing do not approve drafts. In Review, check and explicitly approve each content unit.'));
  const next = $('designNextLink');
  next.hidden = review ? !canPlan : !project?.artifacts.length;
  next.href = review ? '#implementation' : '#design';
  implementationText('designNextLink', review ? tr('进入代码方案 →', 'Open code proposal →') : tr('前往审阅 →', 'Go to Review →'));
  $('designExportApproved').hidden = !project?.artifacts.some(isCurrentApproval);
}
$('designCompareWith').onchange = () => {
  compareDesignId = $('designCompareWith').value;
  renderArtifacts();
  renderAvailability();
};
$('designBriefLink').onclick = () => {
  const pageId = $('designTarget').value;
  if (project && pageId) {
    briefFocus.set(project.id, pageId);
    updateBriefsDocumentView('page');
    renderPages();
    renderAvailability();
  }
};
function renderDesignSidebar(pages, page, versions, selected) {
  const list = $('designPageList');
  list.replaceChildren();
  $('designPageCount').textContent = tr(`共 ${pages.length} 个内容单元`, `${pages.length} ${pages.length === 1 ? 'content unit' : 'content units'}`);
  if (!pages.length) list.append(node('li', tr('请先在 02 勾选设计内容单元。', 'Select content units in step 02 first.'), 'design-help'));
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
  if (!versions.length) choices.append(node('li', tr('当前内容单元暂无设计稿。', 'No designs for the current content unit.'), 'design-help'));
  for (const item of [...versions].reverse()) {
    const name = designVersionName(item, versions);
    const thumb = node('img', '');
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.src = imageURL(item);
    const row = node('li', '', 'design-version-row');
    row.dataset.preview = String(item === selected);
    const copy = node('div', '', 'design-version-copy');
    copy.append(node('strong', name), node('p', page.title, 'design-help'), designReviewBadge(item));
    if (item === selected) copy.append(node('span', tr('◎ 当前预览', '◎ Current preview'), 'design-preview-tag'));
    const open = node('button', tr('预览', 'Preview'), 'quiet');
    open.type = 'button';
    open.dataset.designFocus = `version:${item.id}`;
    open.setAttribute('aria-label', tr(`预览 ${page.title} · ${name}`, `Preview ${page.title} · ${name}`));
    open.setAttribute('aria-pressed', String(item === selected));
    open.onclick = () => selectReviewVersion(item);
    row.append(thumb, copy, open);
    choices.append(row);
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
  const baseOptionsUI = $('designBaseOptions');
  baseOptionsUI.replaceChildren(...[
    ['', tr('不使用底稿', 'No revision base')], ...[...versions].reverse().map(item => [item.id, `${designVersionName(item, versions)}${item === latest ? tr(' · 最新版', ' · Latest') : ''}`]),
  ].map(([id, title]) => {
    const label = node('label', '', 'design-base-option');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'designBaseChoice'; radio.value = id; radio.checked = base.value === id;
    radio.onchange = () => { base.value = id; };
    label.append(radio, node('span', title)); return label;
  }));
  $('designBaseField').hidden = !versions.length;
  const approval = $('designApprovalSummary');
  approval.replaceChildren(node('span', selected ? `${designVersionName(selected, versions)} · ${selected === latest ? tr('当前内容单元最新版', 'Latest for this content unit') : tr('历史版本', 'Earlier version')}` : tr('暂无版本', 'No version yet')));
  approval.dataset.approved = String(Boolean(selected && isCurrentApproval(selected)));
  if (latest && selected !== latest) {
    const open = node('button', tr('切换到最新版', 'Select latest'), 'quiet');
    open.type = 'button';
    open.dataset.designFocus = 'latest';
    open.onclick = () => { selectReviewVersion(latest); $('designPreviewBtn').focus({preventScroll: true}); };
    approval.append(open);
  }
  $('designCurrentTitle').textContent = page ? tr(`当前内容单元：${page.title}`, `Current content unit: ${page.title}`) : tr('当前内容单元', 'Current content unit');
  const state = $('designCurrentState');
  state.textContent = selected ? designVersionState(selected) : tr('无稿件', 'No draft');
  state.className = selected && isCurrentApproval(selected) ? 'current-tag' : selected && designNeedsReview(selected) ? 'review-tag' : 'design-draft-tag';
  $('designPreviewState').hidden = !selected;
  implementationText('designPreviewState', tr('◎ 当前预览', '◎ Current preview'));
  const savedInput = (available, dirty) => dirty ? tr('● 有未保存的修改；设计使用已保存内容', '● Unsaved changes; design uses saved inputs') : available ? tr('✓ 已保存', '✓ Saved') : tr('○ 尚未保存', '○ Not saved');
  implementationText('designPageInput', page ? `${tr('内容单元文档：', 'Content-unit brief: ')}${savedInput(page.document?.trim(), briefDrafts.has(briefKey(project.id, page.id)))}` : tr('尚未选入设计内容单元，请先调整设计范围。', 'No content units selected for design. Adjust the design scope first.'));
  implementationText('designSharedInput', `${tr('共享设计方向：', 'Shared design direction: ')}${savedInput(project.analysis?.design_brief?.trim(), sharedBriefDrafts.has(project.id))}`);
  $('designBriefLink').hidden = !page;
  const details = $('designVersionDetails');
  details.replaceChildren(...[
    [tr('内容单元归属', 'Content unit'), page?.title || '—'],
    [tr('版本', 'Version'), selected ? designVersionName(selected, versions) : '—'],
    [tr('审阅状态', 'Review status'), selected ? designVersionState(selected) : tr('○ 无稿件', '○ No draft')],
  ].map(([label, value]) => {
    const row = node('div', '');
    row.append(node('dt', label), node('dd', value));
    return row;
  }));
  const preview = $('designCurrentPreview');
  preview.hidden = !selected;
  if (selected) {
    const title = `${page.title} · ${designVersionName(selected, versions)}`;
    const control = imageButton(selected, title, () => previewReviewVersion(selected));
    control.setAttribute('aria-label', tr(`预览 ${title}`, `Preview ${title}`));
    control.setAttribute('aria-haspopup', 'dialog');
    control.dataset.designFocus = 'current-preview';
    preview.replaceChildren(control);
  } else preview.replaceChildren(node('p', page ? tr('为当前内容单元生成或导入第一张设计稿。', 'Generate or import the first draft for this content unit.') : tr('选择内容单元后在这里审阅设计稿。', 'Select a content unit to review its drafts here.')));
}
const orphanLinks = new WeakSet();
function renderOrphanDesignArchive() {
  const orphans = project.artifacts.filter(item => !project.pages.some(page => page.id === item.page_id));
  const archive = $('orphanDesignArchive');
  archive.classList.toggle('hidden', !orphans.length);
  $('orphanDesignTitle').textContent = tr(`未关联的历史设计稿（${orphans.length}）`, `Unlinked legacy designs (${orphans.length})`);
  const targets = project.pages.filter(page => page.selected && page.document?.trim());
  $('orphanDesignList').replaceChildren(...orphans.map(item => {
    const row = node('li', '', 'orphan-design-item');
    const title = item.prompt?.match(/^Design a frontend visual for (.+?)\./m)?.[1] || tr(`旧内容单元稿件 ${item.id}`, `Legacy content-unit design ${item.id}`);
    row.append(node('strong', `${title} · ${designVersionName(item)}`), node('span', tr('⊘ 未关联内容单元', '⊘ Unlinked'), 'design-draft-tag'));
    row.append(button(tr('预览', 'Preview'), () => previewImage(item, `${title} · ${item.id}`)));
    const select = document.createElement('fieldset');
    select.className = 'orphan-design-targets';
    select.setAttribute('aria-label', tr(`将「${title}」关联到内容单元`, `Link “${title}” to a page`));
    select.append(node('legend', tr('所属内容单元', 'Destination content unit')));
    for (const page of targets) {
      const option = node('label', '', 'orphan-design-target');
      const radio = document.createElement('input'); radio.type = 'radio'; radio.name = `orphan-target-${item.id}`; radio.value = page.id;
      option.append(radio, node('span', page.title)); select.append(option);
    }
    const label = select;
    const link = node('button', tr('重新关联', 'Relink'), 'quiet');
    link.type = 'button';
    link.disabled = !targets.length || orphanLinks.has(item);
    link.setAttribute('aria-describedby', 'orphanDesignHelp designLinkFeedback');
    link.onclick = async () => {
      if (orphanLinks.has(item)) return;
      const owner = project;
      const targetId = row.querySelector('input:checked')?.value;
      const target = targets.find(page => page.id === targetId);
      if (!target) {
        implementationText('designLinkFeedback', tr('请选择要关联的内容单元。', 'Choose a destination page.'));
        return;
      }
      orphanLinks.add(item);
      link.disabled = true;
      implementationText('designLinkFeedback', tr('◷ 正在重新关联…', '◷ Relinking…'));
      implementationText('designLinkResult', '');
      try {
        const saved = await api(`/artifacts/${enc(owner.id)}/${enc(item.id)}/link`, json('POST', {page_id: target.id}));
        if (project !== owner) return;
        Object.assign(item, saved, {approved: false});
        const restore = document.activeElement === link || document.activeElement === document.body;
        implementationText('designLinkFeedback', '');
        if (restore) selectDesignTarget(target.id);
        else renderArtifacts();
        renderHandoff();
        renderAvailability();
        updateBriefsNavigation();
        implementationText('designLinkResult', tr(`已关联到「${target.title}」· 待审，尚未确认。`, `Linked to “${target.title}” · pending review, not approved.`));
        if (restore && ['design', 'review'].includes(document.body.dataset.workspaceStage)) $('designHint').focus({preventScroll: true});
      } catch (error) {
        if (project === owner) implementationText('designLinkFeedback', tr(`重新关联失败：${error.message}。可以重试。`, `Relinking failed: ${error.message}. You can retry.`));
      } finally {
        orphanLinks.delete(item);
        if (link.isConnected) link.disabled = false;
        else if (project === owner && owner.artifacts.includes(item) && !designPage(item)) renderOrphanDesignArchive();
      }
    };
    row.append(label, link);
    if (!targets.length) row.append(node('small', tr('关联前请选入内容单元并保存其文档。', 'Select a content unit and save its brief before linking.'), 'design-help'));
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
  $('canvasInspectorTitle').textContent = page ? tr(`当前内容单元设置：${page.title}`, `Content-unit settings: ${page.title}`) : tr('当前内容单元设置', 'Current content-unit settings');
  const alternatives = [...versions].reverse().filter(item => item !== selected);
  const compared = alternatives.find(item => item.id === compareDesignId) || alternatives[0];
  const compare = !overview && !singleDesign && Boolean(compared);
  const mode = overview ? 'overview' : compare ? 'compare' : 'single';
  $('canvasPanel').dataset.view = mode;
  const onCanvas = overview ? pages.map(entry => ({entry, artifact: pageDesigns(entry.id).at(-1)}))
    : (compare ? [selected, compared] : [selected].filter(Boolean)).map(artifact => ({entry: page, artifact}));
  $('canvasOverview').classList.toggle('hidden', pages.length < 2);
  $('canvasCompare').hidden = !compared;
  $('canvasSingle').hidden = !selected;
  for (const [id, active] of [['canvasCompare', compare], ['canvasSingle', mode === 'single' && Boolean(selected)], ['canvasOverview', overview]]) {
    $(id).setAttribute('aria-pressed', String(active));
  }
  $('designCompareField').hidden = !compare;
  const comparePicker = $('designCompareWith');
  comparePicker.replaceChildren(...alternatives.map(item => new Option(designVersionName(item, versions), item.id)));
  if (compared) comparePicker.value = compared.id;
  $('designCompareOptions').replaceChildren(...alternatives.map(item => {
    const option = button(designVersionName(item, versions), () => { comparePicker.value = item.id; compareDesignId = item.id; renderArtifacts(); renderAvailability(); }, 'quiet design-compare-option');
    option.setAttribute('aria-pressed', String(item.id === compared?.id)); return option;
  }));
  implementationText('designCompareHelp', page && !overview && !compared ? (selected
    ? tr('当前只有一个版本。生成或导入新稿后即可比较。', 'There is only one version. Generate or import another to compare.')
    : tr('生成或导入至少两个版本后即可比较。', 'Generate or import at least two versions to compare.')) : '');
  for (const id of ['canvasPan', 'canvasZoomOut', 'canvasZoomIn', 'canvasFit', 'canvasFitCurrent']) $(id).disabled = !onCanvas.length;
  $('canvasEmpty').classList.toggle('hidden', Boolean(onCanvas.length));
  if (pages.length) $('canvasEmpty').textContent = page
    ? designApprovalHelp(undefined)
    : tr('所选内容单元缺少功能文档。请在设计范围中选择内容单元，补齐文档。', 'Selected content units lack briefs. Choose a content unit under Design scope to complete its brief.');
  const count = onCanvas.filter(item => item.artifact).length;
  const hint = overview ? tr(`多内容单元画布 · ${count}/${pages.length} 个内容单元有设计稿`, `Multi-unit canvas · ${count}/${pages.length} content units have designs`)
    : page ? (compare
      ? tr(`${page.title} · ${designVersionName(selected)}（当前预览）与 ${designVersionName(compared)}`, `${page.title} · ${designVersionName(selected)} (current preview) vs ${designVersionName(compared)}`)
      : tr(`${page.title} · ${versions.length} 个版本`, `${page.title} · ${versions.length} ${versions.length === 1 ? 'version' : 'versions'}`))
      : tr('请先选择已保存功能文档的内容单元。', 'Choose a content unit with a saved brief first.');
  if ($('designHint').textContent !== hint) $('designHint').textContent = hint;
  const selection = selected && designNeedsReview(selected)
    ? tr(`${designVersionName(selected, versions)} · 基于旧文档，需复核后再确认。`, `${designVersionName(selected, versions)} · Based on older briefs; review before approving.`)
    : designApprovalHelp(selected);
  if ($('designSelection').textContent !== selection) $('designSelection').textContent = selection;
  renderDesignSidebar(pages, page, versions, selected);
  renderOrphanDesignArchive();
  $('revisionBase').classList.toggle('hidden', !reference);
  if (reference) {
    const preview = document.createElement('img');
    preview.src = imageURL(reference); preview.alt = tr('当前细修底稿缩略图', 'Current refinement reference thumbnail'); preview.className = 'revision-base-thumb';
    $('revisionBase').replaceChildren(preview,
      node('span', tr(`细修底稿：${designVersionName(reference, versions)}`, `Revision base: ${designVersionName(reference, versions)}`)),
      button(tr('取消底稿', 'Clear base'), () => chooseReference(undefined)));
  }
  const cards = onCanvas.map(({entry, artifact}) => {
    const name = artifact ? designVersionName(artifact) : '';
    const title = overview || !artifact ? entry.title : `${entry.title} · ${name}`;
    const active = entry === page && (artifact ? artifact === selected : true);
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
      if (artifact) status.append(node('span', tr('◎ 当前预览', '◎ Current preview'), 'design-preview-tag'));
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
        surface.append(icon, node('strong', ready ? tr('打开内容单元设置', 'Open content-unit settings') : tr('补齐功能文档', 'Complete functional brief')), node('small', ready ? tr('为当前内容单元生成或导入设计稿', 'Generate or import a draft for this content unit') : tr('打开当前内容单元文档', 'Open this content unit’s brief')));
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
    const image = imageButton(artifact, title, () => previewReviewVersion(artifact));
    image.setAttribute('aria-label', tr(`查看大图：${title}`, `View full-size image: ${title}`));
    image.setAttribute('aria-haspopup', 'dialog');
    card.append(status, image, meta);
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
    link.append(icon, node('strong', tr('补选设计内容单元', 'Add content units to the design scope')), node('small', tr('前往盘点与文档', 'Go to Inventory & Docs')));
    link.onclick = () => $('briefs').focus({preventScroll: true});
    tile.append(link);
    cards.push(tile);
  }
  designCanvas.render(JSON.stringify([project.id, mode, overview ? null : page?.id, overview ? null : selected?.id, compare ? compared.id : null]), cards);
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
  const pages = handoffPages();
  return {
    scope: JSON.stringify([project?.path, project?.analysis?.scope, project?.analysis?.target_page, pages.map(page => page.id).sort()]),
    designs: JSON.stringify(pages.map(page => [page.id, page.brief_revision, handoffApproval(page)?.id]).sort((a, b) => a[0].localeCompare(b[0]))),
    approved: pages.flatMap(page => {
      const artifact = handoffApproval(page);
      return artifact ? [[page.title, pageDesigns(page.id).indexOf(artifact) + 1]] : [];
    }),
  };
}
function implementationStageLabel() {
  if (implementationWriteIssue && implementationWriteIssue.id === project?.id) return tr('待核对', 'Needs recheck');
  if (implementation) return implementation.invalid ? tr('需重新生成', 'Regeneration needed') : tr('待审阅', 'Awaiting review');
  if (implementationReceipt) return tr('有写回记录', 'Write recorded');
  return tr('未开始', 'Not started');
}
const implementationWritePaths = proposal => {
  if (!proposal?.diff) return [];
  const paths = splitImplementationDiff(proposal.diff).map(file => file.name);
  return paths.every(path => path && !path.startsWith('"') && path !== '/dev/null') ? [...new Set(paths)] : [];
};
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
  const count = project?.source?.indexed_files;
  const writePaths = implementationWritePaths(proposal);
  const writeIssue = implementationWriteIssue?.id === project?.id ? implementationWriteIssue : undefined;
  const generationIssue = implementationGenerationIssue?.id === project?.id ? implementationGenerationIssue : undefined;
  const state = stale ? ['stale', tr('! 方案仅供参考', '! Reference only')]
    : ready ? ['ready', tr('◷ 待审阅 · 尚未写入', '◷ Awaiting review · not written')]
      : ['idle', tr('○ 尚无方案', '○ No proposal')];
  implementationCondition('implementationRead', count > 0 ? 'ready' : 'neutral', !project ? tr('○ 未连接', '○ Not connected') : count > 0 ? tr('✓ 已读取源码', '✓ Source indexed') : count === 0 ? tr('! 未扫描到源码', '! No source indexed') : tr('○ 尚未核实', '○ Not verified'));
  implementationCondition('implementationAccess', writable ? 'ready' : 'neutral', !project ? tr('○ 未连接', '○ Not connected') : writable ? tr('✓ 已授权写入', '✓ Write access granted') : tr('▣ 只读', '▣ Read-only'));
  implementationText('writeHeaderAccess', `${tr('项目权限：', 'Project access: ')}${$('implementationAccess').textContent}`);
  implementationText('writeHeaderTask', `${tr('后台任务：', 'Background task: ')}${implementationBusy ? implementationOperation === 'write' ? tr('正在处理写回请求', 'Processing write request') : tr('正在生成或查询方案', 'Generating or checking proposal') : tr('无进行中任务', 'No active task')}`);
  implementationText('writeStageStatus', implementationStageLabel());
  $('implementationModelSettings').hidden = !project || textOk;
  $('implementationState').dataset.state = state[0];
  implementationText('implementationState', state[1]);
  $('planImplementation').setAttribute('aria-busy', String(implementationBusy && implementationOperation === 'generate'));
  $('applyImplementation').setAttribute('aria-busy', String(implementationBusy && implementationOperation === 'write'));
  $('implementationStaleReview').classList.toggle('hidden', !stale);
  implementationCondition('implementationApproval', selected.length && !remaining.length ? 'ready' : 'warning', !selected.length
    ? tr('待选择 · 请在内容单元盘点中勾选目标内容单元。', 'Content units needed · select target content units in inventory.') : remaining.length
      ? tr(`待确认 · ${remaining.map(page => page.title).join('、')}`, `Approval needed · ${remaining.map(page => page.title).join(', ')}`)
      : tr(`✓ 已确认 ${selected.length}/${selected.length} 个内容单元的最新版`, `✓ Latest designs approved for ${selected.length}/${selected.length} content units`));
  const link = $('implementationPrerequisiteLink');
  const needsSetup = !project || count === 0;
  link.classList.toggle('hidden', !needsSetup && Boolean(selected.length && !remaining.length));
  link.href = needsSetup ? '#project' : selected.length ? '#design-review' : '#briefs';
  implementationText('implementationPrerequisiteLink', needsSetup ? tr('前往项目接入', 'Go to Setup') : selected.length ? tr('返回设计审阅', 'Back to Review') : tr('前往内容单元盘点', 'Go to Inventory'));
  implementationCondition('implementationModel', textOk ? 'ready' : 'warning', textOk ? tr('✓ 已配置文本模型。生成需要模型支持图片输入。', '✓ Text model configured. Generation requires image input support.') : tr('未就绪 · 请在模型设置中检查文本模型。', 'Not ready · check the text model in Model settings.'));
  const fresh = proposal?.invalid === 'unverified' ? tr('已恢复后台方案，但无法核实它所依据的确认稿。差异可供参考；写入前须重新生成。', 'The background proposal was recovered, but its design basis could not be verified. You can review it for reference; regenerate before writing.')
    : proposal?.invalid === 'scope' ? tr('改动范围已变更，请重新生成。', 'The scope changed. Generate a new proposal.')
    : proposal?.invalid === 'designs' || (proposal && remaining.length) ? tr('功能文档或确认稿已变更，请核对后重新生成。', 'Briefs or approved designs changed. Review them and regenerate.')
      : ['conflict', 'write-result'].includes(proposal?.invalid) ? tr('此次写回未获完整确认。请先核对目标项目中的源码，再重新生成方案。', 'This write was not fully confirmed. Inspect the target source before generating a new proposal.')
        : tr('写入前由服务器复查源文件及方案是否仍有效。', 'The server rechecks the source and proposal before writing.');
  implementationCondition('implementationFreshness', stale ? 'warning' : 'neutral', fresh);
  const generatingProposal = implementationBusy && implementationOperation === 'generate';
  $('planImplementation').disabled = projectConnecting || implementationBusy || !writable || count === 0 || !selected.length || Boolean(remaining.length) || !textOk;
  implementationText('planImplementation', generatingProposal ? tr('正在生成或查询方案…', 'Generating or checking proposal…') : generationIssue ? tr('重试生成代码方案', 'Retry code proposal') : proposal ? tr('重新生成代码方案', 'Regenerate code proposal') : tr('生成代码方案', 'Generate code proposal'));
  implementationText('implementationStatusNote', stale ? fresh : generationIssue && proposal ? tr('本次生成失败；仍显示之前的方案，并非本次生成结果。', 'Generation failed. The previous proposal is still shown; it is not a new result.') : '');
  implementationText('implementationJobHelp', implementationBusy || projectConnecting ? tr('请等待当前任务完成。', 'Wait for the current task to finish.')
    : !project ? tr('请先接入项目。', 'Connect a project first.')
      : count === 0 ? tr('未扫描到源码，请核对服务器目录与读取权限。', 'No source was indexed. Check the server directory and read access.')
        : !selected.length ? tr('请先在盘点中选择目标内容单元。', 'Select target content units in Inventory first.')
          : remaining.length ? tr('请返回审阅并确认所选内容单元的最新版；预览不等于确认。', 'Return to Review and approve the latest designs. Previewing is not approval.')
            : !textOk ? tr('请配置支持图片输入的文本模型。', 'Configure a text model that supports image input.')
              : !writable ? tr('当前接入方式下不能启动生成；已有差异仍可审阅。', 'This connection does not allow starting generation. Existing diffs remain available for review.')
                : tr('使用所选内容单元的最新版确认稿、已保存文档和相关源码。生成不会修改源码。', 'Uses the latest approved designs, saved briefs, and relevant source. Generation does not modify source.'));
  $('applyImplementation').disabled = projectConnecting || implementationBusy || !ready || !writable || !selected.length || !proposal?.token || !writePaths.length;
  implementationText('applyImplementation', implementationBusy && implementationOperation === 'write' ? tr('正在处理写回…', 'Processing write-back…') : tr('确认写回', 'Confirm write-back'));
  $('implementationContinueReview').hidden = !proposal;
  implementationText('implementationWriteScope', proposal && writePaths.length ? tr(`方案涉及 ${writePaths.length} 个可识别文件：${writePaths.join('、')}`, `The proposal lists ${writePaths.length} identifiable file(s): ${writePaths.join(', ')}`) : proposal ? tr('当前差异未提供可确认的逐文件范围。', 'The diff does not provide a verifiable file list.') : '');
  implementationText('implementationWriteError', writeIssue ? tr(`未能确认本次写回结果：${writeIssue.message}。若部分文件已写入，请先核对目标源码和服务器记录，再决定是否重新生成。`, `Could not confirm this write: ${writeIssue.message}. Some files may have been written. Check the target source and server records before generating again.`) : '');
  const writeHelp = !project ? tr('请先连接项目。', 'Connect a project first.')
    : !writable ? tr('当前项目为只读，无法写回。已有方案仍可查看。', 'This project is read-only. Writing is unavailable, but an existing proposal can still be reviewed.')
      : implementationBusy || projectConnecting ? tr('请等待当前任务结束。', 'Wait for the current task to finish.')
        : !selected.length ? tr('没有选中的内容单元；请在内容单元盘点中勾选目标内容单元。', 'No content units are selected. Select target content units in inventory.')
          : remaining.length ? tr(`还有内容单元未确认最新版设计：${remaining.map(page => page.title).join('、')}。`, `Approve the latest designs for these content units: ${remaining.map(page => page.title).join(', ')}.`)
            : stale ? tr('方案已过期；请检查状态说明并重新生成。', 'The proposal is stale. Check the status and regenerate it.')
              : !proposal ? tr('尚无待写入方案；先生成并审阅代码差异。', 'There is no proposal to apply. Generate and review a code diff first.')
                : !proposal.token || !writePaths.length ? tr('无法核实写回标识或文件范围，暂不能写回。', 'The write identifier or file scope could not be verified. Writing is unavailable.')
                  : tr('当前项目已有写入权限。打开确认对话框不会写入。', 'This project has write access. Opening the confirmation dialog does not write files.');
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
      sections.push({index, name: '', inHunk: false});
      before = after = 0;
      continue;
    }
    if (!git && (before || after)) {
      if (line[0] === ' ' || line[0] === '-') before--;
      if (line[0] === ' ' || line[0] === '+') after--;
      if (before < 0 || after < 0 || ![' ', '-', '+', '\\'].includes(line[0])) return [];
      continue;
    }
    const section = sections.at(-1);
    if (git && implementationHunk.test(line) && section) section.inHunk = true;
    if ((!git || (section && !section.inHunk && !section.name)) && line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')) {
      const previous = implementationDiffPath(line);
      const next = implementationDiffPath(lines[index + 1]);
      const kind = previous === '/dev/null' ? 'add' : next === '/dev/null' ? 'remove' : previous === next || previous.replace(/^a\//, '') === next.replace(/^b\//, '') ? 'modify' : 'change';
      const name = next === '/dev/null' ? previous : next;
      if (!git) sections.push({index, name, kind});
      else Object.assign(section, {name: name.replace(/^[ab]\//, ''), kind});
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
    row.insertCell().append(node('code', removed ? `−${line.slice(1)}` : line));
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
  const opened = proposal ? implementationOpened.get(proposal) || new Set() : new Set();
  if (proposal) implementationOpened.set(proposal, opened);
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
  implementationText('implementationValidation', `${checkText} ${tr('语法检查不会执行项目构建、测试或运行验证。', 'Syntax checks do not build, test, or run the project.')}`);
  implementationText('implementationReviewSummary', !proposal ? tr('尚无可审阅方案。', 'No proposal to review yet.') : proposal.invalid
    ? tr('仅供参考 · 不可写回', 'Reference only · cannot be written') : tr('尚未写入源码', 'Not written to source'));
  implementationText('implementationSkippedSummary', skipped.length ? tr(`${skipped.length} 个文件未自动检查，建议手动验证。`, `${skipped.length} files were not checked automatically. Verify them manually.`)
    : proposal?.validation ? tr('报告未列出跳过的文件；语法检查不运行项目构建，也不代表已完成全面验证。', 'The report lists no skipped files. Syntax checks do not run the project build or imply full validation.')
      : tr('服务端未提供检查覆盖范围。', 'The server did not report check coverage.'));
  implementationList('implementationCheckedFiles', checked, true);
  implementationList('implementationSkippedFiles', skipped, true);
  implementationList('implementationCoverageList', coverage.map(page => `${page.title} (${page.component}): ${page.summary} · ${tr('模型的一致性说明（需人工核对）', 'Model consistency note (verify manually)')}: ${page.consistency} · ${page.files}`));
  $('implementationCoverage').classList.toggle('hidden', !coverage.length);
  const list = $('implementationFileList');
  const activeFileControl = list.contains(document.activeElement) ? document.activeElement : null;
  const focusIndex = activeFileControl?.dataset.implFile;
  const validFileList = files.length > 0 && files.every(file => file.name);
  $('implementationFiles').classList.toggle('hidden', !validFileList);
  $('implementationDiffPager').hidden = !validFileList || files.length < 2;
  const describeChange = kind => ({add: tr('+ 新增', '+ Added'), remove: tr('− 删除', '− Deleted'), modify: tr('M 修改', 'M Modified')})[kind] || tr('◇ 变更', '◇ Changed');
  function showFile(index, resetScroll = false) {
    implementationFile = files[index] ? index : 0;
    const file = validFileList ? files[implementationFile] : undefined;
    if (file && implementationView === 'diff') opened.add(implementationFile);
    implementationText('implementationFileProgress', file ? tr(`${implementationFile + 1} / ${files.length} · 已打开 ${opened.size} 个文件`, `${implementationFile + 1} / ${files.length} · ${opened.size} file(s) opened`) : '');
    for (const control of list.querySelectorAll('button')) control.setAttribute('aria-pressed', String(Number(control.dataset.implFile) === implementationFile));
    for (const [id, blocked] of [['implementationPrevFile', implementationFile === 0], ['implementationNextFile', implementationFile >= files.length - 1]]) {
      $(id).setAttribute('aria-disabled', String(blocked));
    }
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
      implementationText('implementationDiffStats', file ? [describeChange(file.kind), comparison && `+${comparison.added} / −${comparison.removed}`].filter(Boolean).join(' · ') : diff ? tr('原始差异 · 无法可靠按文件拆分', 'Raw diff · file boundaries unavailable') : '');
      code.textContent = comparison ? '' : text;
      code.dataset.text = text;
      code.dataset.language = language;
      code.dataset.framed = String(Boolean(file));
    }
    if (resetScroll) $('implementationDiff').scrollTo(0, 0);
  }
  for (const [id, step] of [['implementationPrevFile', -1], ['implementationNextFile', 1]]) {
    $(id).onclick = () => { if ($(id).getAttribute('aria-disabled') !== 'true') showFile(implementationFile + step, true); };
  }
  const signature = JSON.stringify([language, validFileList ? files.map(file => [file.name, file.kind]) : [], checked, skipped]);
  const changedList = list.dataset.signature !== signature;
  if (changedList) {
    list.dataset.signature = signature;
    list.replaceChildren(...(validFileList ? files : []).map((file, index) => {
    const item = node('li', '');
    const control = node('button', '', 'quiet');
    control.type = 'button';
    const path = node('code', file.name);
    control.append(path, node('span', describeChange(file.kind), 'write-badge'));
    const normalized = value => String(value).replace(/^\.\//, '');
    if (skipped.some(path => normalized(path) === normalized(file.name))) {
      control.append(node('span', tr('未自动检查', 'Not checked'), 'impl-file-status'));
    } else if (checked.some(path => normalized(path) === normalized(file.name))) {
      control.append(node('span', tr('语法检查通过', 'Syntax check passed'), 'impl-file-status'));
    }
    control.dataset.implFile = index;
    control.setAttribute('aria-controls', 'implementationDiff');
    item.append(control);
    return item;
    }));
  }
  for (const control of list.querySelectorAll('button')) control.onclick = () => showFile(Number(control.dataset.implFile), true);
  showFile(implementationFile);
  if (changedList && focusIndex !== undefined && implementationView === 'diff' && document.body.dataset.workspaceStage === 'write') {
    (list.querySelectorAll('button')[Number(focusIndex)] || $('implementationState')).focus({preventScroll: true});
  }
}
for (const control of $('implementationReviewControls').querySelectorAll('button')) control.onclick = () => {
  implementationView = control.dataset.implView;
  renderImplementationReview(updateImplementationControls());
};
$('implementationContinueReview').onclick = () => {
  implementationView = 'diff';
  renderImplementationReview(updateImplementationControls());
  ($('implementationFileList').querySelector('[aria-pressed="true"]') || $('implementationReview')).focus();
};
$('implementationInputToggle').onclick = () => {
  const panel = $('implementationInputs');
  panel.hidden = !panel.hidden;
  $('implementationInputToggle').setAttribute('aria-expanded', String(!panel.hidden));
};
function renderHandoff() {
  const proposal = updateImplementationControls();
  const selected = handoffPages();
  const approved = selected.filter(handoffApproval).length;
  implementationText('implementationProject', project?.name || tr('未连接项目', 'No project connected'));
  implementationText('implementationPath', project?.path || '—');
  implementationText('implementationScope', project?.analysis?.scope === 'single' ? tr('单内容单元修改', 'Single-content-unit change') : project?.analysis?.scope === 'full' ? tr('全量重设计', 'Whole frontend') : selected.length ? tr('所选内容单元', 'Selected content units') : '—');
  implementationText('implementationTargets', selected.length ? selected.map(page => page.path ? `${page.title} · ${page.path}` : page.title).join(tr('、', ', ')) : project?.analysis?.target_page || '—');
  implementationText('handoffIntro', project ? tr(`已确认 ${approved}/${selected.length} 个所选内容单元。方案使用已确认设计稿、功能文档和相关源码片段。生成不会写入项目。`, `${approved}/${selected.length} selected content units approved. The proposal uses approved designs, briefs, and relevant source excerpts. Generating does not write to the project.`) : tr('连接项目并确认所选内容单元的设计稿后，即可在此交接审阅。', 'Connect a project and approve the selected designs to start handoff.'));
  const inputs = $('implementationInputTags');
  const basis = proposal ? proposal.inputs?.approved : implementationInputs().approved;
  const labels = (basis || []).map(([title, version]) => tr(`${title} · 第 ${version} 版`, `${title} · Version ${version}`));
  inputs.replaceChildren(...labels.map(label => node('li', label)));
  if (proposal) implementationText('implementationApproval', !basis ? tr('方案所用确认稿未能核实', 'Proposal design basis not verified') : proposal.invalid ? tr('以上为旧方案的依据', 'Previous proposal basis') : '');
  else if (selected.length && approved === selected.length) implementationText('implementationApproval', '');
  renderImplementationReview(proposal);
  $('deployImplementation').classList.toggle('hidden', !implementationReceipt?.deployment_token);
  $('deployImplementation').disabled = Boolean(deploymentJob);
  $('implementationReceiptDetails').classList.toggle('hidden', !implementationReceipt);
  const {at, files: receiptFiles, pages: receiptPages} = implementationReceipt ?? {};
  const files = Array.isArray(receiptFiles) ? receiptFiles.filter(path => typeof path === 'string') : [];
  const pages = Array.isArray(receiptPages) ? receiptPages.filter(page => page?.title) : [];
  const date = at && Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString(tr('zh-CN', 'en')) : '';
  const parts = [tr('已收到写回回执', 'Write receipt received'), date, Array.isArray(receiptFiles) ? tr(`回执列出 ${files.length} 个已写入文件`, `${files.length} written file(s) listed`) : tr('回执未列出实际写入文件', 'No written files listed in the receipt')];
  implementationText('implementationReceipt', implementationReceipt ? parts.filter(Boolean).join(' · ') : tr('暂无已确认的写回记录。', 'No confirmed write recorded.'));
  implementationText('implementationReceiptPages', pages.length ? tr(`内容单元：${pages.map(page => page.title).join('、')}`, `Content units: ${pages.map(page => page.title).join(', ')}`) : '');
  implementationList('implementationReceiptFiles', files, true);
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
$('editDesignRequirements').onclick = event => setDesignInspector(true, event.currentTarget);
$('openDesignRevision').onclick = event => {
  if (!project || $('openDesignRevision').disabled) return;
  setDesignMode('create');
  renderArtifacts();
  setDesignInspector(true, event.currentTarget);
};
$('designRefineCurrent').onclick = event => {
  if (!project || $('designRefineCurrent').disabled) return;
  chooseReference($('designSidebarBase').value || reviewedDesignId, event.currentTarget);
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
  }, $(inPreview ? 'imageReviewFeedback' : 'designApprovalFeedback'));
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
  notice($('designInspectorFeedback'), tr('当前内容单元设计要求已保存。', 'Page design notes saved.'));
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
  $('designFailureList').setAttribute('aria-label', tr('失败内容单元', 'Failed content units'));
  if (!project) return;
  const pages = project.pages.filter(page => page.selected);
  const job = designJob?.id === project.id ? designJob : undefined;
  const currentDrafts = pages.filter(hasCurrentDesign).length;
  const coverage = pages.length ? tr(`已有当前稿 ${currentDrafts}/${pages.length} 个内容单元`, `Current drafts: ${currentDrafts}/${pages.length} selected content units`) : tr('尚未选入设计内容单元', 'No content units selected for design');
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
  const scope = job ? tr(`涉及内容单元：${job.pages.join('、')}`, `Task content units: ${job.pages.join(', ')}`) : tr('暂无生成任务。补稿与细修均需手动启动。', 'No generation task. Start batch fill or refinement manually.');
  if ($('designTaskScope').textContent !== scope) $('designTaskScope').textContent = scope;
  const list = $('designFailureList');
  const focus = document.activeElement?.dataset.failureControl;
  const focusedRow = document.activeElement?.dataset.failedPage;
  list.replaceChildren(...failures.map(({page, failure}) => {
    const row = node('li', '');
    row.dataset.failedPage = page.id;
    row.tabIndex = -1;
    row.append(node('span', tr(`${page.title}：${failure.reason}`, `${page.title}: ${failure.reason}`)));
    const locate = node('button', tr('定位内容单元', 'Locate content unit'), 'quiet');
    locate.type = 'button';
    locate.dataset.failureControl = `locate:${page.id}`;
    locate.onclick = () => locateDesignPage(page);
    const retry = node('button', tr('单内容单元重试', 'Retry this content unit'), 'quiet');
    retry.type = 'button';
    retry.dataset.failureControl = `retry:${page.id}`;
    const imageReady = Boolean(config?.ai_configured || relayReady('image'));
    const textReady = Boolean(config?.ai_configured || relayReady('text'));
    const blocked = !imageReady ? $('imageModelHint').textContent
      : !project.analysis?.design_brief?.trim() ? $('sharedBriefDesignHint').textContent
        : !page.document?.trim() && (!failure.batch || !textReady) ? tr('请先补齐当前内容单元功能文档。', 'Complete this content unit’s functional brief first.') : '';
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
  let confirmResolve;
  $('designConfirmDialog').addEventListener('close', () => { if (confirmResolve) { confirmResolve(false); confirmResolve = undefined; } });
  function confirmDesignAction({title, summary, details = '', provider = designProviderNotice()}) {
    $('designConfirmTitle').textContent = title;
    $('designConfirmSummary').textContent = summary;
    $('designConfirmDetailText').textContent = details;
    $('designConfirmDetails').hidden = !details;
    $('designConfirmProvider').textContent = provider;
    $('acceptDesignConfirm').textContent = title.includes('细修') ? tr('确认细修', 'Confirm refinement') : tr('确认并生成', 'Confirm and generate');
    return new Promise(resolve => { confirmResolve = resolve; $('designConfirmDialog').showModal(); });
  }
  $('acceptDesignConfirm').onclick = () => { const resolve = confirmResolve; confirmResolve = undefined; $('designConfirmDialog').close(); resolve?.(true); };
  $('cancelDesignConfirm').onclick = () => $('designConfirmDialog').close();
  async function generateDesign(payload = project && designPayload()) {
  if (!project || !payload || payload.project_id !== project.id || generating || !(config?.ai_configured || relayReady('image')) || !project.analysis?.design_brief?.trim()) return;
  const selectedPage = project.pages.find(page => page.id === payload.page_id && page.selected);
  if (!selectedPage?.document?.trim() || (payload.base_artifact_id && !payload.prompt.trim())) return;
  const base = payload.base_artifact_id && findArtifact(payload.base_artifact_id);
  if (payload.base_artifact_id && base?.page_id !== selectedPage.id) return;
  const message = base ? tr(`细修「${selectedPage.title}」的${designVersionName(base)}？`, `Refine ${designVersionName(base)} for “${selectedPage.title}”?`)
    : tr(`为「${selectedPage.title}」生成一张图？`, `Generate one image for “${selectedPage.title}”?`);
  if (!await confirmDesignAction({title: base ? tr('确认细修设计稿', 'Confirm design refinement') : tr('确认启动生图', 'Confirm image generation'), summary: message, details: base ? `${tr('细修底稿：', 'Reference: ')}${designVersionName(base)}` : '', provider: designProviderNotice()})) return;
  const id = payload.project_id;
  setDesignInspector(false);
  $('generationProgressText').textContent = base ? tr(`正在细修：${selectedPage.title}`, `Refining: ${selectedPage.title}`) : tr(`正在生成：${selectedPage.title}`, `Generating: ${selectedPage.title}`);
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
    const outcome = base ? (failed ? tr('细修失败', 'Refinement failed') : tr('细修完成', 'Refinement complete'))
      : (failed ? tr('生成失败', 'Generation failed') : tr('生成完成', 'Generation complete'));
    finishDesignJob(id, timer, `${outcome} · ${selectedPage.title}`, failed);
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
    ? $('designInspectorFeedback') : $('designImportFeedback');
  implementationText('designImportFeedback', '');
  feedback().classList.remove('hidden');
  feedback().dataset.state = 'busy';
  implementationText(feedback().id, tr(`◷ 正在导入 ${file.name}…`, `◷ Importing ${file.name}…`));
  designImportJob = {title: page.title};
  renderAvailability();
  try {
    const query = new URLSearchParams({notes: payload.prompt});
    if (payload.base_artifact_id) query.set('base_artifact_id', payload.base_artifact_id);
    const artifact = await api(`/designs/import/${enc(payload.project_id)}/${enc(payload.page_id)}?${query}`, {method: 'POST', body: file});
    if (project?.id !== payload.project_id) return;
    addDesignVersion(payload, artifact);
    feedback().dataset.state = 'success';
    notice(feedback(), tr(`✓ 图片已导入「${page.title}」：${designVersionName(artifact)}，待审。`, `✓ Image imported into “${page.title}” as ${designVersionName(artifact)}. Pending review.`));
  } catch (error) {
    if (project?.id === payload.project_id) {
      feedback().dataset.state = 'error';
      notice(feedback(), tr(`导入「${page.title}」的 ${file.name} 失败：${error.message}。请重新选择图片后重试。`, `Could not import ${file.name} into “${page.title}”: ${error.message}. Choose an image to retry.`));
    }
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
  updateBriefsNavigation();
}
function pendingDesignPages() {
  return project?.pages.filter(page => page.selected && designQueuePageIds.has(page.id) && !project.artifacts.some(item => item.page_id === page.id && item.brief_revision === page.brief_revision)) ?? [];
}
// Missing panel IDs stay independent, while known IDs continue to merge normally.
function panelGroupOverrides() {
  try { const stored = JSON.parse(localStorage.getItem(`frontloom-panel-groups:${project?.id}`) || '{}'); return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}; } catch { return {}; }
}
function designGroupLabel(group, overrides = panelGroupOverrides()) {
  const first = group[0];
  const manual = Object.hasOwn(overrides, first.id);
  const id = manual ? overrides[first.id] : first.panelId;
  if (!id && !manual) return tr('暂按单独一图（缺少面板标识）', 'Separate image for now (missing panel ID)');
  return id?.startsWith('single:') || !id ? tr('单独一图（手动拆分）', 'Separate image (manual split)') : id;
}
function groupDesignPages(pages) {
  const overrides = panelGroupOverrides();
  const groups = new Map();
  for (const page of pages) {
    const hasOverride = Object.hasOwn(overrides, page.id);
    const groupId = hasOverride ? overrides[page.id] : page.panelId;
    const key = groupId || `single:${page.id}`;
    groups.set(key, [...(groups.get(key) || []), page]);
  }
  return [...groups.values()];
}
function savePanelGroup(pageId, groupId) {
  const overrides = panelGroupOverrides();
  overrides[pageId] = groupId;
  try { localStorage.setItem(`frontloom-panel-groups:${project.id}`, JSON.stringify(overrides)); } catch { /* Group edits remain usable in memory only where storage is unavailable. */ }
}
function restoreSuggestedPanelGroups() {
  if (!Object.keys(panelGroupOverrides()).length) { implementationText('inventoryHandoffHelp', tr('当前已使用 AI 建议分组。', 'AI-suggested groups are already in use.')); return; }
  try { localStorage.removeItem(`frontloom-panel-groups:${project.id}`); } catch { /* Storage is optional. */ }
  renderPages(); renderInventoryNext(); renderAvailability();
  implementationText('inventoryHandoffHelp', tr('已恢复 AI 建议分组；预计图数已更新。', 'Restored AI-suggested groups; the image estimate has been updated.'));
}

$('batchDesign').onclick = () => run($('batchDesign'), () => runDesignBatch(pendingDesignPages()), $('designFeedback'));
async function runDesignBatch(pages) {
  if (!project || generating || pageSelectionBusy || !pages.length || !project.analysis?.design_brief?.trim() || !(config?.ai_configured || relayReady('image'))) return;
  const missingBrief = pages.some(page => !page.document?.trim());
  if (missingBrief && !(config?.ai_configured || relayReady('text'))) return;
  const batches = groupDesignPages(pages);
  const overrides = panelGroupOverrides();
  const manuallyGrouped = pages.some(page => Object.hasOwn(overrides, page.id));
  const coveredPages = pages.filter(page => Object.hasOwn(overrides, page.id));
  const hasDefaultPages = coveredPages.length < pages.length;
  const allManualSplits = coveredPages.length > 0 && coveredPages.every(page => overrides[page.id]?.startsWith('single:'));
  const allManualMerges = coveredPages.length > 0 && coveredPages.every(page => !overrides[page.id]?.startsWith('single:'));
  const mergeNotice = !manuallyGrouped
    ? tr('按 AI 建议的默认分组生成。', 'Generate using AI-suggested default groups.')
    : hasDefaultPages
      ? tr('手动调整的内容单元按调整后的分组生成，其余按 AI 建议的默认分组生成。', 'Manually adjusted content units will use their adjusted groups; the rest will use AI-suggested default groups.')
      : allManualMerges
        ? tr('按手动合并后的分组生成。', 'Generate using the manually merged groups.')
        : allManualSplits
          ? tr('手动拆分为独立图片生成。', 'Generate as separate images from manual splits.')
          : tr('按手动调整后的分组生成。', 'Generate using the manually adjusted groups.');
  const detailText = batches.map(group => `${designGroupLabel(group)}: ${group.map(page => page.title).join(tr('、', ', '))}`).join('\n');
  if (!await confirmDesignAction({title: tr('确认批量生图', 'Confirm batch generation'), summary: tr(`将生成 ${batches.length} 张图，涉及 ${pages.length} 个内容单元。${missingBrief ? `缺失的功能文档将先由 ${designProvider('text')} 起草。` : ''}`, `Generate ${batches.length} images for ${pages.length} content units?${missingBrief ? ` Missing briefs will first be drafted by ${designProvider('text')}.` : ''}`), details: `${mergeNotice}\n${detailText}`, provider: designProviderNotice()})) return;
  const id = project.id;
  const notesByPage = new Map(pages.map(page => [page.id, page.id === $('designTarget').value ? $('designNotes').value : (page.design_notes || '')]));
  if (pages.length > 1) overview = true;
  renderArtifacts();
  let completed = 0;
  const failures = [];
  let referenceArtifactId;
  let title = pages[0].title;
  const update = () => {
    $('generationProgressText').textContent = tr(`批量生图 · 已处理 ${completed}/${pages.length} · 正在处理：${title}`, `Batch generation · ${completed}/${pages.length} processed · Working on: ${title}`);
  };
  update();
  const timer = startDesignJob(id, pages);
  try {
    for (const batchPages of batches) {
      if (project?.id !== id || designJob?.id !== id) break;
      const page = batchPages[0];
      title = batchPages.map(item => item.title).join(' / ');
      designJob.current = page.id;
      const notes = notesByPage.get(page.id);
      if (pages.length > 1) $('generationProgress').querySelector('progress').value = completed;
      update();
      markWorkingDesignPage();
      try {
        for (const member of batchPages) {
          if (!member.document?.trim()) Object.assign(member, await api(`/pages/${enc(id)}/${enc(member.id)}/document`, json('POST', {language}), 'text'));
        }
        const prompt = batchPages.length > 1
          ? `${batchPages.map((member, index) => `状态 ${index + 1}：${member.title}\\n${member.document}\\n设计备注：${notesByPage.get(member.id) || '无'}`).join('\\n\\n')}\\n\\n请在同一张图中通过清晰标注或分区展示以上同一面板的多个阶段状态。保持共享组件的形态、布局和视觉风格一致，只呈现各阶段的状态差异。`
          : notes;
        if (prompt.length > 32000) {
          throw new Error(tr(`该面板合并后的提示词为 ${prompt.length} 个字符，超过 32000 字符上限。请缩短阶段文档或设计备注后重试。`, `The combined prompt for this panel is ${prompt.length} characters, over the 32,000-character limit. Shorten the stage documents or design notes and try again.`));
        }
        if (batchPages.length === 1 && page.design_notes !== prompt) await savePage(page, {design_notes: prompt});
        if (project?.id !== id || designJob?.id !== id) break;
        const payload = {project_id: id, page_id: page.id, page_ids: batchPages.map(member => member.id), prompt, ...(referenceArtifactId ? {reference_artifact_id: referenceArtifactId} : {})};
        const artifact = await api('/designs/generate', json('POST', payload), 'image');
        if (project?.id === id) {
          for (const member of batchPages) {
            const linked = {...artifact, page_id: member.id};
            if (member.id !== page.id) project.artifacts.push(linked);
            designFailures.delete(member.id);
          }
        }
        addDesignVersion(payload, artifact);
        referenceArtifactId = artifact.id;
      } catch (error) {
        failures.push(...batchPages.map(member => member.title));
        if (project?.id === id) for (const member of batchPages) designFailures.set(member.id, {batch: true, reason: error.message, payload: {project_id: id, page_id: member.id, prompt: notesByPage.get(member.id)}});
      }
      completed += batchPages.length;
    }
  } finally {
    const succeeded = completed - failures.length;
    finishDesignJob(id, timer, tr(`补稿结束 · 成功 ${succeeded}/${pages.length} 个内容单元 · 失败 ${failures.length} 个内容单元`, `Fill finished · ${succeeded}/${pages.length} succeeded · ${failures.length} failed`), Boolean(failures.length));
    if (project?.id === id) renderWorkspace();
  }
}

async function withImplementationProgress(message, action, operation = 'generate') {
  const progress = $('implementationProgress');
  const meter = progress.querySelector('progress');
  const id = project.id;
  const started = Date.now();
  let finished = false;
  const update = state => {
    if (finished || project?.id !== id) return;
    progress.classList.remove('hidden');
    const seconds = Math.floor((Date.now() - started) / 1000);
    implementationText('implementationElapsed', tr(`本次已等待 ${seconds} 秒`, `${seconds}s elapsed since this check started`));
    if (operation === 'write') {
      if (state?.status === 'writing' && state.stage === 'writing') {
        const tracked = Number.isFinite(state.completed) && Number.isFinite(state.total) && state.total > 0;
        if (tracked) {
          meter.max = state.total;
          meter.value = state.completed;
        }
        const tally = tracked ? ` ${state.completed}/${state.total}` : '';
        implementationText('implementationProgressText', tr(`正在写回源码${tally}`, `Writing source files${tally}`));
      }
      return;
    }
    if (state && Number.isFinite(state.total) && state.total > 0 && Number.isFinite(state.completed) && state.completed >= 0 && state.completed <= state.total) {
      meter.max = state.total;
      meter.value = state.completed;
      const page = state.page ? ` · ${state.page}` : '';
      implementationText('implementationProgressText', tr(`${message} 已处理 ${state.completed}/${state.total} 个内容单元${page}`, `${message} ${state.completed}/${state.total} content units processed${page}`));
    }
  };
  implementationOperation = operation;
  implementationBusy = true;
  progress.dataset.outcome = '';
  meter.hidden = false;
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
      if (state?.status === 'writing') update(state);
    } catch { /* the write request remains the source of truth */ }
    finally { pollBusy = false; }
  }, 600) : undefined;
  let outcome = 'complete';
  try {
    return await action(update);
  } catch (error) {
    outcome = error.writeOutcome === 'partial_failure' ? 'partial_failure' : 'failed';
    throw error;
  } finally {
    finished = true;
    clearInterval(timer);
    if (pollTimer) clearInterval(pollTimer);
    if (project?.id === id && operation === 'write') {
      progress.dataset.outcome = outcome;
      meter.max = 1;
      meter.value = outcome === 'complete' ? 1 : 0;
      meter.hidden = outcome !== 'complete';
      implementationText('implementationElapsed', '');
      implementationText('implementationProgressText', outcome === 'complete' ? tr('✓ 写回完成', '✓ Write complete')
        : outcome === 'partial_failure' ? tr('部分写回失败，请检查受影响的文件。', 'Partial write failure: check the affected files.')
          : tr('写回未完成', 'Write did not complete'));
    } else progress.classList.add('hidden');
    implementationBusy = false;
    implementationOperation = undefined;
    renderHandoff();
    if (project && project.id !== id && !implementation) restoreImplementation(project.id);
  }
}

async function waitForImplementation(id, onProgress) {
  const endpoint = `/implementation/${enc(id)}/jobs`;
  for (let attempt = 0; attempt < 300 && project?.id === id; attempt++) {
    const result = await api(endpoint, {cache: 'no-store'}).catch(error => {
      if (error.status === 403 || error.status === 404) throw error;
      return null;
    });
    if (result?.status === 'ready') return result.proposal;
    if (result?.status === 'failed') throw new Error(result.detail);
    if (result?.status === 'idle') throw new Error(tr('生成任务已中断，请重新生成。', 'The generation job was interrupted. Start a new one.'));
    if (result?.status === 'running') onProgress?.(result);
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (project?.id === id) throw new Error(tr('等待方案超时。任务可能仍在运行；请重新打开项目查询。', 'Timed out waiting for the proposal. The job may still be running; reopen the project to check.'));
}

async function restoreImplementation(id) {
  try {
    const result = await api(`/implementation/${enc(id)}/jobs`, {cache: 'no-store'});
    if (project?.id !== id || implementationBusy || implementation) return;
    if (result.status === 'failed') {
      implementationGenerationIssue = {id};
      notice($('implementationFeedback'), result.detail || tr('后台生成未完成。可以检查后重试。', 'Background generation failed. Check the issue and retry.'));
      updateImplementationControls();
      return;
    }
    if (!['ready', 'running'].includes(result.status)) return;
    const proposal = result.proposal ?? await withImplementationProgress(
      tr('正在查询后台生成任务…', 'Checking the background generation job…'), update => waitForImplementation(id, update),
    );
    if (project?.id !== id || !proposal || implementation) return;
    implementation = {...proposal, projectId: id, inputs: undefined, invalid: 'unverified'};
    implementationView = 'diff';
    implementationFile = 0;
    renderHandoff();
  } catch (error) {
    if (project?.id === id && ![403, 404].includes(error.status)) notice($('implementationFeedback'), error.message);
  }
}

$('planImplementation').onclick = async () => {
  updateImplementationControls();
  if ($('planImplementation').disabled) return;
  const send = tr('将所选内容单元的确认稿、功能文档和相关源码片段发送给当前文本模型以生成差异？不会发送整个仓库或写入项目。服务商可能收费。', 'Send the selected content units’ approved designs, briefs, and relevant source excerpts to the current text model to generate a diff? This does not send the whole repository or write to the project. Provider charges may apply.');
  const replace = implementation?.projectId === project.id ? tr('生成成功后，新方案将替换当前审阅方案。', 'If generation succeeds, the new proposal will replace the one under review.') : '';
  if (!confirm([send, replace].filter(Boolean).join('\n\n'))) return;
  const id = project.id;
  const inputs = implementationInputs();
  implementationGenerationIssue = undefined;
  $('implementationFeedback').classList.add('hidden');
  implementationText('implementationFeedback', '');
  try {
    const result = await withImplementationProgress(
      tr('正在逐个内容单元生成并检查代码方案…', 'Generating and checking changes one content unit at a time…'),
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
    notice($('implementationFeedback'), tr('方案已生成，可逐文件审阅。尚未写入源码。', 'Proposal generated. Review it file by file. No source was written.'));
  } catch (error) {
    if (project?.id !== id) return;
    implementationGenerationIssue = {id};
    notice($('implementationFeedback'), tr(`未能生成代码方案：${error.message}`, `Could not generate the code proposal: ${error.message}`));
    updateImplementationControls();
  }
};
$('applyImplementation').onclick = () => {
  const proposal = updateImplementationControls();
  const dialog = $('implementationConfirm');
  if ($('applyImplementation').disabled || !proposal || dialog.open) return;
  implementationConfirmation = proposal;
  implementationText('implementationConfirmProject', `${project.name || tr('目标项目', 'Target project')} · ${project.path || '—'}`);
  implementationList('implementationConfirmFiles', implementationWritePaths(proposal), true);
  dialog.showModal();
};
$('implementationConfirm').addEventListener('close', () => {
  implementationConfirmation = undefined;
  if (document.body.dataset.workspaceStage === 'write' && !$('implementationConfirm').open && document.activeElement === document.body) {
    ($('applyImplementation').disabled ? $('implementationReview') : $('applyImplementation')).focus({preventScroll: true});
  }
});
$('implementationConfirmApply').onclick = async () => {
  const dialog = $('implementationConfirm');
  const proposal = updateImplementationControls();
  if (!dialog.open) return;
  if ($('applyImplementation').disabled || !proposal || proposal !== implementationConfirmation) {
    dialog.close();
    notice($('implementationFeedback'), tr('确认期间权限或方案已变更，未提交写回。请重新核对。', 'Access or the proposal changed while confirming. No write request was sent.'));
    return;
  }
  const {projectId, token} = proposal;
  dialog.close();
  implementationWriteIssue = undefined;
  try {
    const receipt = await withImplementationProgress(
      tr('正在请求写回并复查方案…', 'Requesting write-back and rechecking the proposal…'),
      async () => {
        const result = await api(`/implementation/${enc(projectId)}/apply`, json('POST', {token}));
        if (!Array.isArray(result?.files) && !Number.isFinite(Date.parse(result?.at))) {
          throw new Error(tr('服务器未返回可识别的写回回执', 'The server did not return a recognizable write receipt'));
        }
        return result;
      },
      'write',
    );
    if (project?.id !== projectId) return;
    implementation = undefined;
    implementationReceipt = receipt;
    try { localStorage.setItem(`frontloom-write:${projectId}`, JSON.stringify(receipt)); }
    catch { /* The receipt stays available during this session. */ }
    renderHandoff();
  } catch (error) {
    if (project?.id !== projectId) return;
    proposal.invalid = error.status === 409 ? 'conflict' : 'write-result';
    implementationWriteIssue = {id: projectId, message: error.message};
    renderHandoff();
  }
};
$('deployImplementation').onclick = () => run($('deployImplementation'), async () => {
  if (deploymentJob || !confirm(tr(`重新部署当前项目「${project.name}」？`, `Redeploy the current project “${project.name}”?`))) return;
  const id = project.id;
  const {job} = await api(`/implementation/${enc(id)}/deploy`, json('POST', {token: implementationReceipt.deployment_token}));
  deploymentJob = job;
  const feedback = $('implementationDeployFeedback');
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
}, $('implementationDeployFeedback'));
function downloadExport(approvedOnly) {
  if (project) location.href = `/api/export/${enc(project.id)}?approved_only=${approvedOnly}`;
}
$('designExportApproved').onclick = $('exportBtn').onclick = () => downloadExport(true);
$('exportAllBtn').onclick = () => downloadExport(false);
for (const close of document.querySelectorAll('[data-close]')) close.onclick = () => $(close.dataset.close).close();
$('languageBtn').onclick = () => run(null, async () => {
  language = tr('en', 'zh');
  try { localStorage.setItem('frontloom-lang', language); } catch { /* Keep the language for this session. */ }
  translate();
  renderWorkspace();
  await listProjects();
});
async function initializeWorkspace() {
  specStartup = 'loading';
  renderBriefsNext();
  $('startupStatus').classList.remove('hidden');
  $('startupStatus').textContent = tr('正在连接工作区…', 'Connecting to the workspace…');
  $('retryStartup').classList.add('hidden');
  try {
    translate();
    config = await api('/config');
    renderAvailability();
    await listProjects();
    specStartup = 'ready';
    $('startupStatus').classList.add('hidden');
    let lastId;
    try { lastId = localStorage.getItem(lastInventoryProjectKey); } catch { /* Storage is optional. */ }
    const last = savedProjects.find(item => String(item.id) === lastId);
    if (!project && !projectConnecting && ['', '#workspace'].includes(location.hash) && last) {
      await connectProject({saved: last}, $('projectHistory').querySelector('summary'));
      if (!project) $('projectHistory').open = true;
    }
  } catch (error) {
    specStartup = 'error';
    notice($('startupStatus'), `${tr('工作区连接失败。', 'Could not connect to the workspace.')} ${error.message}`);
    $('retryStartup').classList.remove('hidden');
    $('projectHistory').open = true;
  } finally {
    renderBriefsNext();
  }
}
$('retryStartup').onclick = initializeWorkspace;
initializeWorkspace();

import {$} from './dom.js';
import {mountDesignCanvas} from './vendor/design-canvas.js';
import {publishTestBridge} from './test-bridge.js';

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
let designScenario = 'auto';
let directionContext = 0;
let ruleDraftProject;
let designRulesSave = {projectId: undefined, pending: undefined, inFlight: false, revision: 0};
const conflictErrors = new WeakMap();
let designStartedAt = 0;
let implementationStartedAt = 0;
let longWaitKind = '';
let generationAbort;
let directionWaitTimeout;
let longWaitTimer;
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
let implementationRecoveryEnabled = false;
let implementationConfirmation;
let implementationWriteIssue;
let implementationGenerationIssue;
let implementationLookup;
const confirmedImplementationScopes = new Map();
const onImplementationReview = () => location.hash === '#implementationReview';
const implementationOpened = new WeakMap();
let deploymentJob;
window.mountDesignCanvas = mountDesignCanvas;
const designCanvas = mountDesignCanvas($('canvasViewport'), $('artifactGrid'), $('canvasZoom'), {grid: true});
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
      413: path === '/projects/inspect-upload'
        ? tr('脚本文件为空或超过 2 MB，请选择有效文件。', 'The script is empty or exceeds 2 MB. Choose a valid file.')
        : tr('请选择不超过 10 MiB、2000 万像素的图片。', 'Choose an image up to 10 MiB and 20 megapixels.'),
      409: detail.includes('源码证据版本不一致') || detail.includes('源码版本不一致')
        ? tr('源码已更新，建议重新盘点后再生成设计文档。', 'Source files changed. Run inventory again before generating the design brief.')
        : detail,
      422: tr(`无法完成操作：${detail}`, `The request was rejected: ${detail}`),
      503: detail || tr('请在工作区顶部的「模型设置」填写对应渠道。', 'Configure the corresponding channel in Model settings at the top of the workspace.'),
    };
    const error = new Error(errors[response.status] || detail || `${response.status} ${response.statusText}` || tr('服务器返回了空错误响应。', 'The server returned an empty error response.'));
    error.status = response.status;
    error.detail = detail;
    error.writeOutcome = response.headers.get('X-Frontloom-Write-Outcome');
    throw error;
  }
  return result;
}

let interactionResolve;
let interactionHideTimer;
async function interactionDialog({title, message, confirmText, cancelText, confirmOnly = false}) {
  const dialog = $('interactionDialog');
  if (dialog.open) { closeInteraction(false); await new Promise(resolve => setTimeout(resolve, 85)); }
  clearTimeout(interactionHideTimer);
  $('interactionTitle').textContent = title || tr('请确认', 'Please confirm');
  const body = $('interactionMessage');
  body.replaceChildren(...String(message || '').split('\n\n').filter(Boolean).map(text => node('p', text)));
  $('interactionAccept').textContent = confirmText || tr('确认', 'Confirm');
  $('interactionCancel').textContent = cancelText || tr('取消', 'Cancel');
  $('interactionCancel').hidden = confirmOnly;
  return new Promise(resolve => {
    interactionResolve = resolve;
    dialog.classList.remove('closing');
    dialog.showModal();
    $('interactionAccept').focus();
  });
}
function closeInteraction(result) {
  const dialog = $('interactionDialog');
  if (!dialog.open) return;
  const resolve = interactionResolve;
  interactionResolve = undefined;
  dialog.classList.add('closing');
  interactionHideTimer = setTimeout(() => {
    if (dialog.open) dialog.close();
    dialog.classList.remove('closing');
    resolve?.(result);
  }, 80);
}
$('interactionAccept').onclick = () => closeInteraction(true);
$('interactionCancel').onclick = () => closeInteraction(false);
$('interactionDialog').addEventListener('cancel', event => { event.preventDefault(); closeInteraction(false); });
$('interactionDialog').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.repeat) return;
  event.preventDefault();
  closeInteraction(document.activeElement.id === 'interactionCancel' ? false : true);
});
$('interactionDialog').addEventListener('close', () => {
  if (interactionResolve) { const resolve = interactionResolve; interactionResolve = undefined; resolve(false); }
});
const frontloomConfirm = message => interactionDialog({title: tr('确认操作', 'Confirm action'), message});
const frontloomNotice = message => interactionDialog({title: tr('提示', 'Notice'), message, confirmOnly: true});
function startLongWait(kind, startedAt) {
  clearInterval(longWaitTimer);
  longWaitKind = kind;
  const banner = $('longWaitBanner');
  banner.hidden = false;
  $('stopLongWait').hidden = kind === 'plan' || kind === 'implementation';
  const update = () => {
    const minutes = Math.floor((Date.now() - startedAt) / 60000);
    $('longWaitText').textContent = tr(`生成时间较长，已等待 ${minutes} 分钟。任务仍在继续。`, `Generation is taking longer than usual; waited ${minutes} minutes. The task is still running.`);
  };
  update();
  longWaitTimer = setInterval(update, 10000);
}
function stopLongWait() {
  clearInterval(longWaitTimer);
  longWaitTimer = undefined;
  longWaitKind = '';
  $('longWaitText').textContent = '';
  $('longWaitBanner').hidden = true;
}
$('continueLongWait').onclick = stopLongWait;
$('stopLongWait').onclick = async () => {
  const kind = longWaitKind;
  if (kind === 'design-request' || kind === 'design-directions') generationAbort?.abort();
  if (kind === 'design-directions') {
    clearTimeout(directionWaitTimeout);
    directionWaitTimeout = undefined;
  }
  if (kind === 'plan' && project) await api(`/projects/${enc(project.id)}/image-plan/cancel`, json('POST', {})).catch(() => {});
  if (kind === 'implementation' && project) await api(`/implementation/${enc(project.id)}/jobs/cancel`, json('POST', {})).catch(() => {});
  stopLongWait();
  if (kind === 'implementation') notice($('implementationFeedback'), tr('已请求停止生成任务。', 'Stop requested for the generation task.'));
};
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
for (const id of ['modelSettingsBtn', 'projectTextSettings', 'projectImageSettings', 'inventoryModelSettings', 'implementationModelSettings', 'planModelSettings', 'specModelSettings']) {
  $(id).onclick = openModelSettings;
}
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
const pageBriefBatchReports = new Map();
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
let inventoryExpanded = false;
const inventoryInitialLimit = 4;
let briefsDocumentView = 'shared';
let briefsSharedEditing = true;
let specStartup = 'loading';
const inventoryEvidenceOpen = new Set();
const inventoryBriefErrors = new Map();
const lastInventoryProjectKey = 'frontloom-last-project';
$('scratchStart').onclick = () => {
  const form = $('scratchDesignForm');
  const opening = form.hidden;
  form.hidden = !form.hidden;
  if (opening) {
    form.reset();
    $('scratchUploadFeedback').textContent = '';
    $('scratchFeedback').textContent = '';
    $('scratchCreate').disabled = false;
    $('scratchInspectUpload').disabled = false;
    $('scratchTitle').focus();
  }
};
$('scratchInspectUpload').onclick = async () => {
  const file = $('scratchFile').files?.[0];
  if (!file) { $('scratchUploadFeedback').textContent = tr('请先选择一个脚本文件。', 'Choose a script file first.'); return; }
  const button = $('scratchInspectUpload');
  button.disabled = true;
  $('scratchUploadFeedback').textContent = tr('正在临时分析文件…文件不会保存在服务器。', 'Analyzing temporarily… the file will not be stored on the server.');
  try {
    const result = await api('/projects/inspect-upload', {method: 'POST', headers: {'Content-Type': 'application/octet-stream', 'X-Frontloom-Filename': encodeURIComponent(file.name)}, body: file});
    if (!$('scratchTitle').value.trim()) $('scratchTitle').value = result.title;
    if (result.suggestion && (!$('scratchPurpose').value.trim() || await frontloomConfirm(tr(`使用提取的用途替换已填写内容？\n${result.suggestion}`, `Replace the existing purpose?\n${result.suggestion}`)))) $('scratchPurpose').value = result.suggestion;
    $('scratchUploadFeedback').textContent = tr(`已提取页面线索；原文件已丢弃。${result.route_count ? `识别到 ${result.route_count} 个页面入口。` : ''}`, `Page hints extracted; the original file was discarded.${result.route_count ? ` Found ${result.route_count} routes.` : ''}`);
  } catch (error) {
    $('scratchUploadFeedback').textContent = error.message || tr('文件分析失败。', 'File analysis failed.');
  } finally { button.disabled = false; $('scratchFile').value = ''; }
};
$('scratchDesignForm').onsubmit = async event => {
  event.preventDefault();
  const button = $('scratchCreate');
  button.disabled = true;
  $('scratchFeedback').textContent = tr('正在准备设计空间…', 'Preparing your design workspace…');
  try {
    const data = await api('/projects/scratch', json('POST', {title: $('scratchTitle').value.trim(), purpose: $('scratchPurpose').value.trim()}));
    openProject(data);
    try { localStorage.setItem(lastInventoryProjectKey, data.id); } catch {}
    void listProjects();
    location.hash = 'spec';
    updateBriefsNavigation();
  } catch (error) {
    $('scratchFeedback').textContent = error.message || tr('暂时无法开始，请检查设置后重试。', 'Could not start. Check settings and try again.');
  } finally { button.disabled = false; }
};
$('projectNext').onclick = () => {
  if (projectConnecting || !['readable', 'scratch'].includes(projectSourceState(project))) return;
  location.hash = scratchProject() && project.analysis.inventory_confirmed ? 'spec' : 'inventory';
  updateBriefsNavigation();
  $('briefs').focus();
};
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
    inventoryProgressTypes: pages.length || project?.inventory_job?.status === 'ready' ? String(pages.length) : '—',
    inventoryProgressSelected: project ? String(picked) : '—',
    inventoryProgressBriefs: picked ? `${selected.filter(page => page.document?.trim()).length}/${picked}` : '—',
    inventoryProgressDrafts: picked ? `${selected.filter(hasCurrentDesign).length}/${picked}` : '—',
    inventoryProgressApproved: picked ? `${selected.filter(handoffApproval).length}/${picked}` : '—',
  };
  for (const [id, value] of Object.entries(counts)) if ($(id).textContent !== value) $(id).textContent = value;
  $('inventoryPathLine').hidden = !project?.path;
  const projectName = project?.name || project?.path || tr('未连接项目', 'No project connected');
  implementationText('inventoryScopeProject', projectName);
  implementationText('inventoryScopeDirectory', project?.path || '');
  $('inventoryScopeDirectoryLine').hidden = !project?.path;
  implementationText('inventorySummaryProject', projectName);
  const source = projectSourceState(project);
  const unchecked = tr('未检查', 'Not checked');
  implementationText('inventoryReadState', source === 'readable' ? tr('可读', 'Readable') : source === 'unreadable' ? tr('不可读', 'Unreadable') : unchecked);
  implementationText('inventoryWriteState', typeof project?.writable === 'boolean' ? projectAccessLabel(project.writable) : unchecked);
  const panels = project?.inventory_skipped_panels || [];
  const routes = project?.inventory_skipped_routes || [];
  const skipped = [...panels, ...routes];
  const skippedDetails = $('inventorySkippedPanels');
  skippedDetails.hidden = skipped.length === 0;
  const skippedCounts = [
    panels.length && tr(`已跳过 ${panels.length} 个页内面板`, `Skipped ${panels.length} in-page panels`),
    routes.length && tr(`已跳过 ${routes.length} 个冗余入口`, `Skipped ${routes.length} redundant entries`),
  ].filter(Boolean);
  implementationText('inventorySkippedSummary', skipped.length
    ? skippedCounts.join(tr('，', ', ')) + tr('（展开查看原因）', ' (expand for details)')
    : '');
  $('inventorySkippedList').replaceChildren(...skipped.map(item => {
    const row = node('li', '');
    row.append(node('span', `${item.title} · ${item.path}`), node('span', item.reason));
    return row;
  }));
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
  const query = $('inventorySearch').value.trim().toLocaleLowerCase();
  $('inventorySearchField').hidden = !pages.length;

  const recommendedCount = pages.filter(page => page.id && page.recommended && !page.selected).length;
  const recommend = $('selectRecommendedPages');
  recommend.classList.toggle('hidden', !recommendedCount);
  recommend.disabled = Boolean(pageSelectionBusy || selectionLocked() || analysisAdding || sharedBriefBusy);
  recommend.textContent = tr(`选入其余 ${recommendedCount} 个推荐项`, `Select ${recommendedCount} remaining recommendations`);
  let matches = 0;
  for (const row of $('pageList').querySelectorAll('.inventory-type')) {
    const included = !query || row.dataset.search.includes(query);
    row.hidden = !included || (++matches > inventoryInitialLimit && !inventoryExpanded);
  }
  const empty = pages.length > 0 && matches === 0;
  $('pageList').classList.toggle('hidden', empty);
  $('inventoryColumnLabels').hidden = matches === 0;
  $('briefsFilteredEmpty').classList.toggle('hidden', !empty);
  implementationText('briefsFilteredEmpty', !empty ? '' : tr('没有符合当前搜索条件的候选。', 'No candidates match the current search.'));
  $('inventoryClearFilter').hidden = !empty;
  implementationText('inventoryClearFilter', tr('查看全部候选', 'Show all candidates'));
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
$('inventorySearch').oninput = () => { updateBriefsInventoryFilter(); };
$('inventoryClearFilter').onclick = () => {
  $('inventorySearch').value = '';
  updateBriefsInventoryFilter();
  $('inventorySearch').focus();
};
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
let submittingPlan, watchingPlan;
const planActive = run => ['preparing', 'generating'].includes(run?.status);
function imagePlanFor(owner) {
  return owner?.analysis?.image_plan || [];
}
function planMessage(run) {
  if (!run) return '';
  if (run.status === 'done') return tr('设计图已生成，可进入审阅。', 'Designs are ready for review.');
  if (run.status === 'failed' && !run.step) {
    const completed = Object.keys(run.completed || {}).length;
    const total = run.total || imagePlanFor(project).length;
    const count = total ? `${completed}/${total}` : String(completed);
    const reason = run.failure_reason || Object.values(run.errors || {}).join('；') || tr('生成中断', 'Generation interrupted');
    return tr(`${reason} · 已完成 ${count}，可重试剩余设计图。`, `${reason} · Completed ${count}. Retry the remaining designs.`);
  }
  const position = `${run.current}/${run.total}`;
  const title = project?.pages.find(p => p.id === run.page_id)?.title || '';
  const step = run.step === 'page_document' ? tr(`第 ${position} 张的页面文档：${title}`, `page brief for image ${position}: ${title}`)
    : run.step === 'image' || run.status === 'generating' ? tr(`第 ${position} 张设计图`, `image ${position}`)
    : tr('共享设计说明', 'shared design brief');
  if (run.status === 'failed') return `${step} · ${run.failure_reason || Object.values(run.errors || {}).join('；') || tr('生成中断', 'Generation interrupted')}`;
  return tr(`正在${run.step === 'image' ? '生成' : '准备'}${step}`, `Preparing ${step}`) + (run.part ? ` (${run.part}${run.parts ? '/' + run.parts : ''})` : '');
}
function renderInventoryNext() {
  const pages = project?.pages || [];
  const total = pages.length;
  const selected = pages.filter(page => page.id && page.selected).length;
  const busy = projectConnecting || pageSelectionBusy || selectionLocked();
  const missing = $('missingPages');
  missing.hidden = !project || scratchProject() || projectSourceState(project) !== 'readable';
  if (missing.dataset.owner !== project?.id || total <= 1) missing.open = total <= 1;
  missing.dataset.owner = project?.id || '';
  $('manualCandidate').disabled = busy || analysisAdding;
  $('discoverMore').disabled = $('analyzeBtn').disabled;
  $('scopeTally').textContent = tr(`已选 ${selected} / ${total}`, `${selected} of ${total} selected`);
  const analyzed = $('analysisProgress').dataset.state === 'ready';
  const tally = total && selected === total
    ? tr(`全部 ${total} 个候选均已选。`, `All ${total} candidates are selected.`)
    : total ? tr(`共 ${total} 个候选，已选 ${selected} 个。`, `${selected} of ${total} candidates selected.`) : '';
  const noResults = analyzed && total === 0;
  const help = busy ? tr('请等待盘点或选择更新完成。', 'Wait for the scan or selection update to finish.')
    : selected ? '' : noResults ? tr('本次分析没有返回可用候选。', 'This analysis returned no usable candidates.')
      : total ? tr('请先勾选至少一个代表模板。', 'Select at least one representative template.')
        : tr('请先分析源码，再选择代表模板。', 'Analyze the source before choosing representative templates.');
  $('rangeAddPage').hidden = !scratchProject();
  $('rangeAddPage').disabled = busy || analysisAdding;
  $('confirmInventoryScope').disabled = Boolean(busy || !selected);
  $('adjustInventoryScope').hidden = $('inventoryEmptyRecovery').hidden = !noResults || busy;
  const count = $('inventoryCandidateTally');
  count.hidden = !total;
  implementationText(count.id, total ? tr(`已选 ${selected} / ${total}`, `${selected} of ${total} selected`) : '');
  implementationText('inventoryHandoffHelp', [tally, help].filter(Boolean).join(' '));
}
$('adjustInventoryScope').onclick = () => {
  $(currentAnalysisScope() === 'single' ? 'targetPage' : 'scopeFull').focus();
};
$('confirmInventoryScope').onclick = async () => {
  renderInventoryNext();
  if ($('confirmInventoryScope').disabled || !project) return;
  const owner = project;
  const selected_page_ids = owner.pages.filter(page => page.id && page.selected).map(page => page.id);
  let failure = '';
  pageSelectionBusy = true;
  renderPages();
  renderInventoryNext();
  try {
    const result = await api(`/projects/${enc(owner.id)}/inventory-scope`, json('POST', {selected_page_ids, language, instructions: $('analysisNotes').value}), 'text');
    if (project !== owner) return;
    owner.analysis = {...(owner.analysis || {}), inventory_confirmed: true, confirmed_page_ids: result.selected_page_ids, scope_version: result.scope_version};
    if (result.analyzing) {
      delete owner.analysis.image_plan;
      delete owner.analysis.plan_id;
      owner.plan_run = null;
      owner.pages.filter(p => p.selected).forEach(p => p.analysis_status = 'pending');
      clearInterval(analysisRun?.timer);
      analysisRun = {id: owner.id, scope: 'selected', state: 'running'};
      watchInventory(analysisRun);
    }
    location.hash = 'spec';
    updateBriefsNavigation();
    $('specHeading').focus();
  } catch (error) {
    failure = error.message || tr('无法确认页面范围，请重试。', 'Could not confirm the selected pages. Please try again.');
  } finally {
    pageSelectionBusy = false;
    if (project?.id === owner.id) {
      renderPages();
      renderInventoryNext();
      renderAvailability();
      if (failure) implementationText('inventoryHandoffHelp', failure);
    }
  }
};
function specPageState(page) {
  const key = briefKey(project.id, page.id);
  if (briefWrite?.key === key || pageBriefGenerating.has(page.id)) return ['busy', tr('◷ 处理中', '◷ Working')];
  if (inventoryBriefErrors.has(key)) return ['error', tr('! 保存失败', '! Save failed')];
  if (briefDrafts.has(key)) return ['dirty', tr('● 未保存', '● Unsaved')];
  if (page.document?.trim() && page.document_stale) return ['review', tr('已保存 · 待复核', 'Saved · Review needed')];
  return page.document?.trim() ? ['saved', tr('已保存', 'Saved')] : ['empty', tr('缺稿', 'Brief needed')];
}
function chooseSpecPage(id) {
  if (!project || !project.pages.some(page => page.id === id && page.selected)) return false;
  if (id === briefFocus.get(project.id)) return true;
  briefFocus.set(project.id, id);
  updateBriefsDocumentView('page');
  renderPages();
  renderAvailability();
  return true;
}
window.addEventListener('beforeunload', event => {
  if (!briefDrafts.size && !sharedBriefDrafts.size) return;
  event.preventDefault();
  event.returnValue = '';
});
function renderSpecPages() {
  const pages = project?.pages.filter(page => page.id && page.selected) || [];
  const reading = projectConnecting || (!project && specStartup === 'loading');
  const failed = !project && (specStartup === 'error' || projectRequest?.state === 'error');
  const analysisFailed = project && analysisOutcome?.owner === project && analysisOutcome.state === 'error';
  const current = project && briefFocus.get(project.id);
  const source = projectSourceState(project);
  implementationText('specHeaderRead', scratchProject() ? noSourceLabel() : project ? tr('源码：', 'Source: ') + (source === 'readable' ? tr('可读', 'Readable') : source === 'unreadable' ? tr('不可读', 'Unreadable') : tr('尚未核实', 'Unverified')) : '');
  implementationText('specHeaderWrite', project && !scratchProject() ? tr('写权限：', 'Write permission: ') + (typeof project.writable === 'boolean' ? projectAccessLabel(project.writable) : tr('尚未核实', 'Unverified')) : '');
  const loaded = Boolean(project && !reading && (pages.length || !inventoryBusy()));
  const missing = pages.filter(page => !page.document?.trim()).length;
  $('specPageCount').hidden = $('specMissingCount').hidden = !loaded;
  $('briefsPagePanel').hidden = !loaded || !pages.some(page => page.id === current);
  implementationText('specPageCount', loaded ? tr(`已入选 ${pages.length} 个页面`, `${pages.length} selected`) : '');
  implementationText('specMissingCount', loaded ? tr(`缺稿 ${missing} 个页面`, `${missing} without a saved brief`) : '');
  implementationText('specPageMessage', reading ? tr('正在读取入选页面…', 'Loading selected pages…')
    : pages.length ? '' : failed ? tr('无法读取项目，请返回接入后重试。', 'Could not load the project. Return to Setup to retry.')
      : !project ? tr('尚未连接项目。', 'No project connected.')
        : inventoryBusy() ? tr('正在等待盘点结果…', 'Waiting for the inventory…')
          : analysisFailed ? tr('盘点未完成，请返回盘点查看错误并重试。', 'Inventory did not finish. Return to Inventory to see the error and retry.')
            : tr('尚未选择页面。', 'No pages selected yet.'));
  const recovery = $('specPageRecovery');
  recovery.hidden = reading || !project;
  implementationText('specPageRecovery', pages.length ? tr('返回盘点调整范围', 'Return to Inventory to adjust scope') : tr('返回盘点选择页面', 'Return to Inventory to select pages'));
  const choices = $('specPageChoices');
  const rows = reading ? [] : pages.map(page => [page.id, page.title, page.path || '', specPageState(page)]);
  const signature = JSON.stringify([project?.id, language, current, rows]);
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
      const copy = node('span', '', 'spec-choice-copy');
      const badge = node('span', status, 'workspace-badge');
      badge.dataset.state = state === 'saved' ? 'ready' : ['error', 'dirty', 'review', 'empty'].includes(state) ? 'attention' : 'idle';
      copy.append(node('strong', title));
      if (source) copy.append(node('code', source));
      copy.append(badge);
      if (id === current) copy.append(node('span', tr('正在编辑', 'Editing'), 'spec-current'));
      row.append(radio, copy);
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
  const current = selected.find(page => page.id === briefFocus.get(project?.id));
  const pageSaved = Boolean(current?.document?.trim());
  const sharedSaved = Boolean(project?.analysis?.design_brief?.trim());
  const pageDirty = Boolean(current && briefDrafts.has(briefKey(project.id, current.id)));
  const sharedDirty = sharedBriefDrafts.has(project?.id);
  const busy = projectConnecting || pageSelectionBusy || inventoryBusy() || Boolean(briefWrite) || sharedBriefBusy || pageBriefBatchBusy || analysisAdding;
  implementationText('specRequestScope', current ? tr(`当前目标：${current.title}`, `Current target: ${current.title}`) + (current.path ? ` · ${current.path}` : '') : tr('尚未选择页面。', 'No page selected.'));
  const pageState = pageDirty ? tr('本页简报有未保存修改', 'Page brief has unsaved changes') : pageSaved ? tr('本页简报已保存', 'Page brief saved') : tr('本页缺稿', 'Page brief needed');
  const sharedState = sharedDirty ? tr('共享方向有未保存修改', 'Shared direction has unsaved changes') : sharedSaved ? tr('共享方向已保存', 'Shared direction saved') : tr('共享方向尚未填写', 'Shared direction needed');
  implementationText('specRequestDirection', current ? `${pageState} · ${sharedState}` : sharedState);
  implementationText('briefsNextHelp', busy ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
    : !current ? tr('请在盘点中选择页面。', 'Choose pages in Inventory.')
      : !pageSaved || !sharedSaved ? tr('进入设计前，请保存非空的本页简报与共享方向。', 'Save a nonempty brief for this page and a shared direction before opening Design.')
        : tr('设计使用两份文档的已保存版本。进入设计不会保存修改、生成图片或批准稿件。', 'Design uses the saved versions of both documents. Opening Design does not save edits, generate images, or approve drafts.'));
  $('specFixBrief').hidden = Boolean(busy || !current || pageSaved);
  $('specFixBrief').onclick = () => $('briefsMarkdown')?.focus();
  $('specFixDirection').hidden = Boolean(busy || !current || sharedSaved);
  $('specFixDirection').onclick = () => $('briefsEditMode').click();
  $('briefsContinue').disabled = Boolean(busy || !current || !pageSaved || !sharedSaved);
  implementationText('specAddHelp', !project ? tr('接入项目后可补充内容单元。', 'Connect a project before adding a content unit.') : $('addPageBtn').disabled ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.') : '');
}
$('briefsContinue').onclick = () => {
  renderBriefsNext();
  if ($('briefsContinue').disabled) return;
  selectDesignTarget(briefFocus.get(project.id));
  location.hash = 'design';
  updateBriefsNavigation();
  notice($('designFeedback'), tr('已进入设计阶段。尚未启动设计稿生成。', 'Design stage opened. Draft generation has not started.'));
  $('design').focus();
};
const selectionLocked = () => inventoryBusy() && analysisRun.scope !== 'selected' && !project.pages.every(p => p.confidence === 'discovered');
const sourcePending = page => project?.analysis?.on_demand && (!project.analysis.inventory_confirmed || (page ? page.analysis_status !== 'ready' : project.pages.some(p => p.selected && p.analysis_status !== 'ready')));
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
const designRoutes = new Set(['#design', '#designPanel', '#canvasViewport', '#batchDesign', '#design-review', '#designPageReview', '#orphanDesignArchive']);
function updateBriefsNavigation() {
  const navs = ['setupNav', 'inventoryNav', 'specNav', 'designNav', 'reviewNav', 'implementationNav'];
  for (const id of navs) $(id).removeAttribute('aria-current');
  const hash = location.hash;
  const stage = ['', '#workspace', '#setup', '#project', '#connectPanel', '#projectHistory'].includes(hash) ? 'setup'
    : ['#spec', '#specHeading', '#briefsSharedPanel', '#briefsPagePanel'].includes(hash) ? 'spec'
      : ['#design-review', '#designPageReview', '#orphanDesignArchive'].includes(hash) ? 'review'
        : designRoutes.has(hash) ? 'design'
          : ['#implementation', '#handoff', '#implementationReview'].includes(hash) ? 'write' : 'inventory';
  const enteringDocs = stage === 'spec' && document.body.dataset.workspaceStage !== 'spec';
  document.body.dataset.workspaceStage = stage;
  document.body.dataset.projectConnected = String(Boolean(project));
  const delivery = project && projectSourceState(project) !== 'readable';
  document.body.dataset.sourceState = projectSourceState(project);
  $('inventoryNav').firstElementChild.textContent = scratchProject() ? tr('范围', 'Scope') : tr('盘点', 'Inventory');
  $('implementationNav').firstElementChild.textContent = delivery ? tr('交付', 'Export') : tr('写回', 'Write back');
  $('briefsTitle').textContent = scratchProject() ? tr('确认设计范围', 'Confirm design scope') : tr('源码盘点', 'Source inventory');
  const showCodeReview = !delivery && stage === 'write' && onImplementationReview();
  $('implementationPlan').hidden = Boolean(delivery || showCodeReview);
  $('implementationReviewView').hidden = $('implementationReviewView').inert = !showCodeReview;
  $('implementation').setAttribute('aria-labelledby', delivery ? 'implementationExportTitle' : showCodeReview ? 'implementationTitle' : 'implementationPlanTitle');
  if (!showCodeReview && $('implementationConfirm').open) $('implementationConfirm').close();
  if (stage === 'write') updateImplementationControls();
  $('pagesPanel').setAttribute('aria-labelledby', stage === 'spec' ? 'specHeading' : 'briefsTitle');
  if (project && enteringDocs) {
    renderPages();
    renderBriefsNext();
  }
  if (!project && stage !== 'setup') {
    const labels = {
      inventory: tr('盘点源码', 'Inventory source files'), spec: tr('编写文档', 'Write briefs'),
      design: tr('查看设计稿', 'View designs'), review: tr('审阅设计稿', 'Review designs'),
      write: onImplementationReview() ? tr('代码差异审阅与写回', 'Code diff review and write-back') : tr('实现方案与代码计划', 'Implementation proposal and code plan'),
    };
    $('disconnectedStageTitle').textContent = labels[stage];
  }
  const previousStage = document.body.dataset.visibleDesignStage;
  if (stage === 'design' || stage === 'review') {
    document.body.dataset.visibleDesignStage = stage;
  } else delete document.body.dataset.visibleDesignStage;
  $('designPanel').setAttribute('aria-labelledby', stage === 'review' ? 'versionReviewTitle' : 'designTitle');
  const reviewing = stage === 'review';
  const archive = $('orphanDesignArchive');
  const archiveHost = reviewing ? $('reviewArchiveHost') : $('designPageReview').parentElement;
  if (archive.parentElement !== archiveHost) {
    archiveHost.append(archive);
    (reviewing ? $('reviewLinkReceipt') : archiveHost).append($('designLinkResult'));
  }
  if (reviewing && previousStage !== stage) {
    reviewComparison = undefined;
    setReviewFit(false);
  }
  renderVersionReview();
  renderDesignHandoff(stage);
  if (project && previousStage !== document.body.dataset.visibleDesignStage) renderAvailability();
  const navId = {setup: 'setupNav', inventory: 'inventoryNav', spec: 'specNav', design: 'designNav', review: 'reviewNav', write: 'implementationNav'}[stage];
  $(navId).setAttribute('aria-current', 'step');
  const pages = project?.pages || [];
  const selected = pages.filter(page => page.selected);
  const readyBriefs = selected.filter(page => page.document?.trim()).length;
  const designs = selected.filter(hasCurrentDesign).length;
  const approved = selected.filter(page => project?.artifacts?.some(item => item.page_id === page.id && isCurrentApproval(item))).length;
  const states = {
    inventoryStageStatus: inventoryBusy() ? tr('进行中', 'In progress') : project?.inventory_job?.status === 'ready' ? tr('完成', 'Complete') : project?.inventory_job?.status === 'failed' ? tr('未完成', 'Incomplete') : tr('未开始', 'Not started'),
    specStageStatus: !project || !selected.length ? tr('未开始', 'Not started') : project.analysis?.design_brief?.trim() && readyBriefs === selected.length ? tr('完成', 'Complete') : tr('进行中', 'In progress'),
    designStageStatus: (approved === selected.length && selected.length) ? tr('完成', 'Complete') : designs ? tr('待审阅', 'Awaiting review') : project?.artifacts?.length ? tr('进行中', 'In progress') : tr('未开始', 'Not started'),
    writeStageStatus: implementationStageLabel(),
  };
  const currentStatus = {inventory: 'inventoryStageStatus', spec: 'specStageStatus', design: 'designStageStatus', review: 'designStageStatus', write: 'writeStageStatus'}[stage];
  for (const [id, text] of Object.entries(states)) {
    const label = id === currentStatus ? tr('当前', 'Current') : text;
    if ($(id).textContent !== label) $(id).textContent = label;
  }
}
function focusDesignRoute(restoringDesign = false) {
  let target = $(location.hash.slice(1));
  if (document.body.dataset.workspaceStage === 'review') {
    const pending = project && (restoringDesign || !$('designTarget').value) && (handoffPages().find(page => !handoffApproval(page) && pageDesigns(page.id).length) || handoffPages()[0]);
    if (pending) selectDesignTarget(pending.id, true);
    if (location.hash === '#orphanDesignArchive' && !$('reviewUnlinked').hidden) {
      $('reviewUnlinked').open = true;
      $('reviewUnlinked').querySelector('summary').focus();
    } else $(location.hash === '#designPageReview' ? 'reviewVersionsTitle' : 'versionReviewTitle').focus();
    return;
  }
  if (restoringDesign && project?.plan_run?.status === 'failed' && location.hash === '#batchDesign') target = $('batchDesign');
  const details = target.closest('details');
  if (details) details.open = true;
  if (target.disabled && details) details.querySelector('summary').focus();
  else target.focus();
}
window.addEventListener('hashchange', () => {
  updateBriefsNavigation();
  if (document.body.dataset.workspaceStage === 'review') { focusDesignRoute(); return; }
  if (project && designRoutes.has(location.hash)) focusDesignRoute();
  if (['#setup', '#project'].includes(location.hash)) $('projectTitle').focus();
  else if (!project && document.body.dataset.workspaceStage !== 'setup') $('disconnectedStageTitle').focus();
  else if (location.hash === '#inventory' && document.activeElement !== $('briefs')) $('briefs').focus();
  else if (location.hash === '#spec') $('specHeading').focus();
  else if (project && document.body.dataset.workspaceStage === 'write') {
    if (onImplementationReview()) renderImplementationReview(updateImplementationControls());
    $(onImplementationReview() ? 'implementationTitle' : 'implementationPlanTitle').focus();
  }
});

function serverModelConfigured(kind) {
  return Boolean(kind === 'image' ? config?.image_configured || config?.ai_configured : config?.ai_configured);
}
function renderAvailability() {
  const textOk = serverModelConfigured('text') || relayReady('text');
  const sourceReadable = projectSourceState(project) === 'readable';
  $('activeTextModel').parentElement.classList.toggle('hidden', !project || !relayReady('text'));
  $('activeImageModel').parentElement.classList.toggle('hidden', !relayReady('image'));
  const imageOk = serverModelConfigured('image') || relayReady('image');
  for (const [kind, title, ready] of [['text', tr('文本模型', 'Text model'), textOk], ['image', tr('图片模型', 'Image model'), imageOk]]) {
    const state = !config ? tr('状态未知', 'Status unknown') : ready ? tr('已就绪', 'Ready') : !relayConnected(kind) ? tr('缺少渠道', 'Channel missing') : tr('未选模型', 'No model selected');
    const model = relayReady(kind) ? relay[`${kind}Model`] : serverModelConfigured(kind) ? tr('服务端配置', 'Server configuration') : '';
    const header = $(`${kind}HeaderStatus`);
    const symbol = $(`${kind}StateSymbol`);
    const pill = $(`${kind}ModelPill`);
    const summary = !config ? tr('尚未检查', 'Not checked') : ready ? tr('已就绪', 'Ready') : tr('未就绪', 'Not ready');
    const headerText = tr(`${title} ${summary}`, `${title}: ${summary}`);
    const check = $(`project${kind === 'text' ? 'Text' : 'Image'}Check`);
    check.dataset.state = ready ? 'ready' : config ? 'attention' : 'idle';
    implementationText(check.id, summary);
    implementationText(`${check.id}Help`, ready ? model : !config ? tr('等待读取工作区模型配置。', 'Waiting for workspace model configuration.') : kind === 'text'
      ? tr(`${state}。自动盘点需要文本模型。`, `${state}. Automated inventory requires a text model.`)
      : tr(`${state}。生成设计稿需要图片模型。`, `${state}. Generating designs requires an image model.`));
    $(`project${kind === 'text' ? 'Text' : 'Image'}Settings`).hidden = !config || ready;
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
  const stageLabel = document.body.dataset.workspaceStage === 'review' ? tr('阶段：审阅', 'Stage: Review') : tr('阶段：设计', 'Stage: Design');
  const sourceState = projectSourceState(project);
  const sourceLabel = scratchProject() ? noSourceLabel() : sourceState === 'readable' ? tr('源码可读', 'Source readable')
    : sourceState === 'unreadable' ? tr('源码不可读', 'Source unreadable') : tr('源码可读性未核实', 'Source readability unverified');
  const writeLabel = typeof project?.writable === 'boolean'
    ? tr(`项目写权限：${projectAccessLabel(project.writable)}`, `Project write access: ${projectAccessLabel(project.writable)}`)
    : tr('项目写权限未核实', 'Project write access unverified');
  implementationText('designProjectContext', [stageLabel, sourceLabel, writeLabel].join(' · '));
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
  if (!designScopeCount) implementationText('canvasEmptyMessage', tr('尚未选入代表模板。请返回「盘点」调整设计范围。', 'No representative templates selected. Return to Inventory to adjust the design scope.'));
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
  $('analyzeBtn').disabled = !sourceReadable || projectConnecting || !textOk || targetNeeded || operationBusy;
  $('analyzeBtn').setAttribute('aria-busy', String(inventoryBusy()));
  $('analysisScope').disabled = inventoryBusy();
  $('scopeFull').disabled = inventoryBusy();
  $('scopeSingle').disabled = inventoryBusy();
  $('targetPage').disabled = !singleScope || inventoryBusy();
  $('analysisNotes').readOnly = inventoryBusy();
  const blocker = !project ? tr('连接项目后可盘点。', 'Connect a project to start an inventory.')
    : projectConnecting || operationBusy ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
      : !sourceReadable ? tr('请返回接入，核对服务器目录及源码读取权限。', 'Return to Setup and verify the server directory and source read permissions.')
      : targetNeeded ? tr('单内容单元模式需要目标内容单元及改版描述。', 'Single-unit mode requires a target and a redesign goal.') : '';
  if ($('inventoryBlocker').textContent !== blocker) $('inventoryBlocker').textContent = blocker;
  $('inventoryReadRecovery').hidden = scratchProject() || !project || sourceReadable || projectConnecting || operationBusy;
  renderInventoryOverview();
  $('generateBtn').textContent = designMode === 'refine' ? tr('按参考图细修', 'Refine reference') : tr('生成设计稿', 'Generate design');
  $('generateBtn').setAttribute('aria-busy', String(generating));
  $('saveDesignNotes').hidden = $('saveDesignNotes').disabled = !selectedPage || $('designNotes').value === (selectedPage.design_notes || '');
  $('sourcePreparation').textContent = sourcePending() ? inventoryBusy() ? tr('正在核查所选源码，完成后即可起草。', 'Checking selected sources before drafting.') : tr('依据未就绪。请返回盘点核对路径并重新确认范围。', 'Check paths and reconfirm scope in Inventory.') : '';
  const hasTarget = Boolean(selectedPage?.selected && selectedPage.document?.trim());
  const detectedExisting = Boolean(project?.source?.indexed_files > 0 && project?.pages?.length);
  if (designScenario === 'auto') setDesignScenario(detectedExisting ? 'iterate' : 'new');
  const directionMissing = designScenario === 'new' && !$('designDirectionChoices').querySelector('input[name=designDirection]:checked');
  $('generateBtn').disabled = !project || !canGenerate || generating || missingNotes || directionMissing || (designMode === 'refine' && !referenceId) || !Boolean(selectedPage?.selected && selectedPage.document?.trim());
  const importing = Boolean(designImportJob);
  $('importDesign').disabled = $('pickDesignFile').disabled = $('designInspectorImport').disabled = !hasTarget || importing;
  $('pickDesignFile').setAttribute('aria-busy', String(importing));
  const importScope = importing ? tr(`正在导入：${designImportJob.title}`, `Importing: ${designImportJob.title}`)
    : hasTarget ? tr(`导入目标：${selectedPage.title} · 将新增版本，无需图片模型。`, `Import into ${selectedPage.title} as a new version. No image model needed.`)
      : selectedPage ? tr(`导入前请保存「${selectedPage.title}」的功能文档。`, `Save the functional brief for “${selectedPage.title}” before importing.`)
        : tr('请先选择要导入图片的内容单元。', 'Select a content unit to import an image into.');
  for (const id of ['designImportScope', 'designInspectorImportHelp']) {
    if ($(id).textContent !== importScope) $(id).textContent = importScope;
  }
  $('regenerateCurrentDesign').classList.toggle('hidden', !selectedPage || !pageDesigns(selectedPage.id).length);
  $('regenerateCurrentDesign').disabled = generating || !canGenerate || !hasTarget;
  renderCoverage();
  renderPlanProgress();
  $('designProviderNotice').textContent = designProviderNotice();
  const hasReference = Boolean(project?.artifacts.some(item => item.page_id === $('designTarget').value && project.pages.some(page => page.id === item.page_id && page.selected && page.document?.trim())));
  if (!hasReference && designMode === 'refine') {
    designMode = 'create';
    $('designModeCreate').checked = true;
    $('designModeRefine').checked = false;
  }
  $('designModeRefine').disabled = !hasReference;
  $('designRefineAvailability').textContent = hasReference ? tr('可选择已有设计稿作为底稿', 'An existing design can be used as a reference') : tr('当前目标暂无设计稿，可先生成或导入。', 'No design exists for the current target. Generate or import one first.');
  $('designModeRefine').closest('.design-mode-card').classList.toggle('is-disabled', !hasReference);
  $('designModeRefine').closest('.design-mode-card').title = hasReference ? '' : tr('当前目标暂无设计稿，可先生成或导入。', 'No design exists for the current target. Generate or import one first.');
  $('designScenarioRecommendation').textContent = detectedExisting ? tr('已检测到现有源码，推荐迭代；可切换到全新设计。', 'Existing source detected; iteration recommended. You can switch to new design.') : tr('未发现现有页面，推荐全新设计。', 'No existing pages found; new design recommended.');
  $('designModeHelp').textContent = designScenario === 'iterate' && designMode === 'create'
    ? tr('迭代改版：没有已保存设计稿可作底图，将依据现有页面简报和保留规则设计新版。', 'Iteration mode: no saved design image is available as a base, so the new draft follows the existing page brief and preservation rules.')
    : designMode === 'create'
      ? tr('全新设计：不会引用已有设计稿。', 'New design: no existing design image will be used.')
    : referenceId ? tr('细修模式已选择底稿。', 'Refinement mode has a reference selected.')
    : tr('当前目标暂无可用设计稿，可先生成或导入。', 'No usable design exists for the current target. Generate or import one first.');
  $('designGenerateHelp').textContent = !project ? tr('请先接入目标项目。', 'Connect a project first.')
    : !selectedPage?.selected ? tr('请先选择目标内容单元。', 'Select a target content unit first.')
    : !hasTarget ? tr('请先保存所选内容单元的功能文档。', 'Save the selected content unit’s functional brief first.')
    : directionMissing ? tr('请先选择一个设计方向。', 'Choose a design direction first.')
    : !imageOk ? $('imageModelHint').textContent : !hasSharedBrief ? $('sharedBriefDesignHint').textContent
      : generating ? tr('已有生图任务，请等待完成。', 'Wait for the current design task to finish.')
        : missingNotes ? tr('请输入细修要求。', 'Enter revision instructions.') : '';
  $('editDesignRequirements').disabled = !hasTarget;
  const planBusy = Boolean(submittingPlan || planActive(project?.plan_run) || watchingPlan?.unknown);
  const generationBusy = generating || planBusy;
  $('openDesignRevision').disabled = !hasTarget || !canGenerate || generationBusy;
  $('openDesignRevision').setAttribute('aria-busy', String(generationBusy));
  $('generateBtn').disabled ||= planBusy;
  $('regenerateCurrentDesign').disabled ||= planBusy;
  implementationText('designActiveTask', generationBusy
    ? (submittingPlan ? tr('正在提交生图任务…', 'Submitting generation task…') : $('generationProgressText').textContent) : '');
  const targetFailure = selectedPage && designFailures.get(selectedPage.id);
  implementationText('designOperationError', targetFailure && !generationBusy
    ? tr(`「${selectedPage.title}」的${targetFailure.payload.base_artifact_id ? '细化' : '生成'}失败：${targetFailure.reason}。可在任务进度中重试。`, `Could not ${targetFailure.payload.base_artifact_id ? 'refine' : 'generate'} “${selectedPage.title}”: ${targetFailure.reason}. Retry under Task progress.`) : '');
  $('designSidebarBase').disabled = !hasTarget;
  const reviewed = project && findArtifact(reviewedDesignId);
  $('designRefineCurrent').hidden = !reviewed;
  $('designRefineCurrent').disabled = !reviewed || !hasTarget || !canGenerate || generationBusy;
  implementationText('designRevisionModelHelp', generationBusy
    ? tr('请等待当前生成或细化任务完成。', 'Wait for the active generation or refinement task.')
    : !hasTarget || !canGenerate ? $('designGenerateHelp').textContent : '');
  $('designPreviewBtn').hidden = $('designPreviewBtn').disabled = !reviewed;
  const staleTarget = hasStaleDesign(selectedPage);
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
  renderVersionReview();
  $('addPageBtn').disabled = !project || projectConnecting || inventoryBusy() || analysisAdding || sharedBriefBusy || pageSelectionBusy || Boolean(briefWrite) || pageBriefBatchBusy;
  renderSharedDesignBrief();
  renderBriefsNext();
  updateImplementationControls();
  const pending = handoffPages().filter(page => !handoffApproval(page));
  const count = handoffPages().length - pending.length;
  $('exportBtn').disabled = !count || project?.analysis?.inventory_confirmed === false;
  implementationText('exportBtn', deliveryLabel(count, pending.length));
  implementationText('deliveryGuide', project && !sourceReadable ? deliveryGuide() : '');
  $('exportAllBtn').disabled = !project;
  implementationText('implementationExportHelp', !project ? tr('先连接项目。', 'Connect a project first.') : project.analysis?.inventory_confirmed === false ? tr('请先确认设计范围。', 'Confirm the page selection first.')
    : pending.length ? tr(`以下页面尚未批准最新版，不会导出：${pending.map(p => p.title).join('、')}`, `Excluded pending approval: ${pending.map(p => p.title).join(', ')}`)
    : count ? tr('包含设计图、页面文档、共享方向和版本清单。', 'Includes designs, page briefs, shared direction and a version manifest.')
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

const projectAccessLabel = writable => writable ? tr('可写', 'Writable') : tr('只读', 'Read-only');
let projectListState = 'loading';
let invalidatedSourceProject;

function scratchProject() { return projectSourceState(project) === 'scratch'; }
function noSourceLabel() { return tr('无源码 · 可设计和导出', 'No source · Design and export'); }
function deliveryGuide() {
  return tr('可直接导出设计资料。需要代码差异时，请在接入页另行连接可读源码目录，导入设计稿并重新核对批准。', 'Export directly. For a code diff, connect a readable directory in Setup, import the designs and approve them again.');
}
function deliveryLabel(count, pending) {
  return pending && count ? tr(`导出已批准的 ${count} 页`, `Export ${count} approved pages`)
    : tr(`导出设计资料包（${count} 页）`, `Export design package (${count})`);
}
function projectSourceState(data) {
  if (!data) return 'idle';
  if (data.source_mode === 'scratch') return 'scratch';
  if (!data.path?.trim()) return 'unknown';
  if (data.id === invalidatedSourceProject || data.source?.readable === false) return 'unreadable';
  if (data.source?.readable === true) return 'readable';
  return 'unknown';
}

async function listProjects() {
  projectListState = 'loading';
  renderProjectHistory();
  try {
    const records = await api('/projects', {cache: 'no-store'});
    if (!Array.isArray(records)) throw new Error('Expected saved project records');
    savedProjects = records;
    projectListState = 'ready';
  } catch {
    projectListState = 'error';
  }
  renderProjectHistory();
}

function savedProjectSummary(data) {
  const briefs = Array.isArray(data.pages) ? data.pages.filter(page => page.document?.trim()).length : null;
  const designs = Array.isArray(data.artifacts) ? data.artifacts.length : null;
  const outputs = [briefs > 0 && tr(`${briefs} 份页面文档`, `${briefs} page briefs`), designs > 0 && tr(`${designs} 份设计稿`, `${designs} design drafts`)].filter(Boolean);
  if (data.analysis?.design_brief?.trim()) outputs.push(tr('共享设计方向', 'Shared design direction'));
  if (data.write_receipt) outputs.push(tr('写回记录', 'Write receipt'));
  if (outputs.length) return outputs.join(' · ');
  if (briefs === 0 && designs === 0 || data.output_count === 0) return tr('暂无产出', 'No outputs yet');
  if (Number.isInteger(data.output_count) && data.output_count > 0) return tr(`${data.output_count} 份产出`, `${data.output_count} outputs`);
  return tr('打开后查看产出', 'Open to check outputs');
}

function renderProjectHistory() {
  const list = $('projectHistoryList');
  const focused = document.activeElement?.dataset.savedProject;
  const retryFocused = document.activeElement === $('retryStartup');
  $('projectHistoryEmpty').hidden = projectListState !== 'ready' || Boolean(savedProjects?.length);
  $('retryStartup').hidden = projectListState !== 'error';
  implementationText('startupStatus', projectListState === 'loading' ? tr('正在读取已保存项目…', 'Loading saved projects…')
    : projectListState === 'error' ? tr('无法读取已保存项目。', 'Could not load saved projects.') : '');
  list.replaceChildren(...(savedProjects || []).map(item => {
    const row = node('li', '');
    const current = project?.id === item.id ? project : undefined;
    row.dataset.current = String(Boolean(current));
    const icon = $('chooseProjectFolder').querySelector('svg').cloneNode(true);
    const details = node('div', '');
    const path = current?.path || item.path;
    const name = item.name || path || tr('保存的项目', 'Saved project');
    details.append(node('strong', name));
    if (path) details.append(node('code', path));
    details.append(node('small', savedProjectSummary(current || item)));
    const action = node('div', '', 'setup-saved-action');
    if (current) action.append(node('span', tr('当前项目', 'Current project'), 'workspace-badge'));
    if (!current || !['scratch', 'readable'].includes(projectSourceState(current))) {
      const open = node('button', '', 'quiet workspace-control');
      open.type = 'button';
      open.dataset.savedProject = item.id;
      open.dataset.projectName = name;
      open.setAttribute('aria-describedby', 'projectFeedback');
      open.onclick = () => connectProject({saved: item}, open);
      action.append(open);
    }
    row.append(icon, details, action);
    return row;
  }));
  renderProjectOpenButtons();
  if (focused && !projectConnecting) {
    const replacement = [...list.querySelectorAll('button')].find(control => control.dataset.savedProject === focused);
    (replacement || $('projectHistoryTitle')).focus({preventScroll: true});
  } else if (retryFocused && $('retryStartup').hidden) $('projectHistoryTitle').focus({preventScroll: true});
}

function renderProjectOpenButtons() {
  for (const control of $('projectHistoryList').querySelectorAll('button')) {
    const opening = projectConnecting && control.dataset.savedProject === String(projectRequest.saved?.id);
    const label = opening ? tr('正在打开…', 'Opening…') : tr('打开', 'Open');
    control.disabled = projectConnecting;
    control.textContent = label;
    control.setAttribute('aria-label', `${label} · ${control.dataset.projectName}`);
  }
}

function renderProjectForm() {
  const state = projectRequest?.state;
  const pathInput = $('projectPath');
  const draftEmpty = !pathInput.value.trim();
  const sourceState = projectSourceState(project);
  const readable = sourceState === 'readable';
  const retrySource = tr('请核对目录及读取权限后重试。', 'Check the directory and source read permissions, then retry.');
  for (const id of ['projectPath', 'projectWritable', 'chooseProjectFolder']) $(id).disabled = projectConnecting;
  $('submitProject').disabled = projectConnecting || draftEmpty;
  $('submitProject').classList.toggle('quiet', readable);
  $('submitProject').classList.toggle('primary', !readable);
  implementationText('submitProjectLabel', projectConnecting && !projectRequest.saved
    ? tr('正在连接…', 'Connecting…') : tr('连接项目', 'Connect project'));
  renderProjectOpenButtons();

  const fieldError = state === 'outside' && !projectRequest.saved;
  if (fieldError) pathInput.setAttribute('aria-invalid', 'true');
  else pathInput.removeAttribute('aria-invalid');
  $('projectPathError').dataset.state = fieldError ? 'error' : 'hint';
  implementationText('projectPathError', fieldError
    ? tr('该目录不在服务器允许范围内，请浏览并选择允许的目录。', 'This directory is outside the allowed server paths. Browse and select an allowed directory.')
    : draftEmpty ? tr('请输入或选择服务器目录。', 'Enter or choose a server directory.') : '');

  const currentName = project?.name || project?.path || '';
  $('headerProjectName').title = currentName;
  implementationText('headerProjectName', currentName || tr('未连接项目', 'No project connected'));
  implementationText('headerProjectConnection', project ? tr('已连接', 'Connected') : tr('未连接', 'Not connected'));
  implementationText('connectedProjectName', currentName);
  $('connectedProjectName').hidden = !project;
  $('projectConnectedPathLine').hidden = !project?.path;
  implementationText('connectedProjectPath', project?.path || '');
  $('projectCurrentTitle').dataset.state = project ? 'connected' : 'idle';
  $('repositoryStatusMark').textContent = project ? '✓' : '○';
  implementationText('projectConnectionLabel', project ? tr('已连接项目：', 'Connected project:') : tr('尚未连接项目', 'No project connected yet'));
  const count = sourceState === 'unreadable' ? undefined : project?.source?.indexed_files;
  implementationText('connectedProjectCount', Number.isFinite(count)
    ? count >= 5000 ? tr('5,000+（达到扫描上限）', '5,000+ (scan limit reached)') : tr(`${count.toLocaleString('zh-CN')} 个文件`, `${count.toLocaleString('en')} ${count === 1 ? 'file' : 'files'}`)
    : '—');
  const unchecked = tr('尚未检查', 'Not checked');
  $('projectSourceCheck').dataset.state = readable ? 'ready' : project ? 'attention' : 'idle';
  implementationText('projectSourceCheck', scratchProject() ? noSourceLabel() : readable ? tr('源码可读', 'Readable') : sourceState === 'unreadable' ? tr('源码不可读', 'Unreadable') : project ? tr('尚未核实', 'Unverified') : unchecked);
  implementationText('projectSourceCheckHelp', scratchProject() ? deliveryGuide() : readable ? tr('可以读取项目源码。', 'The project source can be read.')
    : project ? (count === 0 ? tr(`未扫描到源码文件。${retrySource}`, `No source files were indexed. ${retrySource}`) : retrySource) : '');
  const accessKnown = Boolean(project && sourceState !== 'unreadable' && typeof project.writable === 'boolean');
  $('connectedProjectAccess').dataset.state = accessKnown && project.writable ? 'ready' : 'idle';
  implementationText('connectedProjectAccess', accessKnown ? projectAccessLabel(project.writable) : unchecked);
  implementationText('projectWriteCheckHelp', accessKnown && project.writable
    ? tr('写回前仍需审阅差异并明确确认。', 'Review the diff and confirm before writing.')
    : accessKnown && readable ? tr('可盘点，不可写回。', 'Inventory is available. Write-back is unavailable.') : accessKnown ? tr('不可写回。', 'Write-back is unavailable.') : '');
  $('projectNext').lastElementChild.textContent = scratchProject() ? tr('继续设计', 'Continue design') : tr('进入盘点', 'Open inventory');
  $('projectNext').disabled = projectConnecting || !(readable || scratchProject());
  implementationText('projectNextHelp', projectConnecting ? tr('请等待本次连接检查完成。', 'Wait for the connection checks to finish.')
    : readable || scratchProject() ? '' : project ? retrySource : tr('请连接项目并确认源码可读。', 'Connect a project and verify source readability.'));

  const target = [projectRequest?.saved?.name, projectRequest?.path].filter(Boolean).join(' · ');
  const feedback = $('projectFeedback');
  const failed = ['outside', 'source-error', 'server-error', 'error'].includes(state);
  feedback.dataset.state = failed ? 'error' : state || '';
  let message = '';
  if (state === 'busy') message = projectRequest.saved ? tr(`正在打开… ${target}`, `Opening… ${target}`) : tr(`正在连接… ${target}`, `Connecting… ${target}`);
  if (state === 'success') message = tr(`已核对当前项目 ${currentName}。`, `Checked the current project ${currentName}.`);
  if (state === 'source-error') message = tr(`无法读取此项目源码（${target}），请核对目录及读取权限后重试。`, `Cannot read the source for ${target}. ${retrySource}`);
  if (state === 'error') {
    const action = projectRequest.saved ? tr('请重试打开项目。', 'Try opening the project again.') : tr('请检查路径与权限后重试。', 'Check the path and permissions, then retry.');
    message = tr(`无法${projectRequest.saved ? '打开' : '连接'}项目（${target}）。${projectRequest.error} ${action}`, `Could not ${projectRequest.saved ? 'open' : 'connect'} ${target}. ${projectRequest.error} ${action}`);
  }
  if (state === 'outside') message = tr(`目录不在服务器允许范围内（${target}）。请浏览并选择允许的目录。`, `The directory is outside allowed server paths (${target}). Browse and choose an allowed directory.`);
  if (state === 'server-error') message = tr('服务暂时无法处理请求，请稍后重试。', 'The service cannot process this request right now. Please try again later.');
  if (failed && project) message += tr(` 当前项目：${currentName}。`, ` Current project: ${currentName}.`);
  implementationText(feedback.id, message);
  implementationText('inventoryProjectLink', project ? tr('切换项目', 'Change project') : tr('连接或打开项目', 'Connect or open project'));
  renderInventoryOverview();
}

$('projectPath').oninput = () => {
  projectRequest = undefined;
  $('projectPath').removeAttribute('aria-invalid');
  $('projectWritable').checked = false;
  renderProjectForm();
};
let folderRequest;
let folderLoading = false;
let folderFailed = false;

function updateFolderSelection() {
  const candidate = selectedFolder || (!folderFailed && !folderLoading ? folderStack.at(-1)?.path : '');
  $('connectFolder').disabled = !candidate;
  implementationText('folderSelection', candidate
    ? tr(`${selectedFolder ? '已选择' : '可使用当前位置'}：${candidate}`, `${selectedFolder ? 'Selected' : 'Use current location'}: ${candidate}`)
    : folderLoading ? tr('请等待目录读取完成。', 'Wait for the directory list to finish loading.') : tr('请选择允许访问的目录。', 'Choose an allowed directory.'));
  for (const row of $('folderItems').querySelectorAll('[data-folder-path]')) {
    const active = row.dataset.folderPath === selectedFolder;
    row.classList.toggle('selected', active);
    const control = row.querySelector('.folder-select');
    control.setAttribute('aria-pressed', String(active));
    control.textContent = active ? tr('✓ 已选择', '✓ Selected') : tr('选择', 'Select');
    control.setAttribute('aria-label', tr(`${control.textContent} ${row.dataset.folderName}`, `${control.textContent} ${row.dataset.folderName}`));
  }
}

$('chooseProjectFolder').onclick = () => {
  if (projectConnecting) return;
  $('folderDialog').showModal();
  renderFolderColumns([]);
};
$('folderUp').onclick = () => {
  if (folderStack.length) renderFolderColumns(folderStack.slice(0, -1));
};
$('retryFolder').onclick = () => renderFolderColumns(folderStack);

async function renderFolderColumns(stack) {
  const dialog = $('folderDialog');
  const host = $('folderItems');
  const request = folderRequest = {};
  const restoreFocus = dialog.contains(document.activeElement) && document.activeElement !== dialog.querySelector('[autofocus]');
  folderStack = stack;
  const path = stack.at(-1)?.path;
  folderLoading = true;
  folderFailed = false;
  selectedFolder = undefined;
  implementationText('folderBreadcrumbs', path || tr('允许访问的目录入口', 'Allowed directory roots'));
  implementationText('folderUpHelp', stack.length <= 1 ? tr('已到允许范围的顶部。', 'This is the top of the allowed directory range.') : '');
  $('folderUp').disabled = stack.length <= 1;
  $('retryFolder').hidden = true;
  host.replaceChildren();
  host.setAttribute('aria-busy', 'true');
  implementationText('folderError', tr('正在读取服务器目录…', 'Loading server directories…'));
  updateFolderSelection();
  if (restoreFocus) host.focus({preventScroll: true});
  try {
    const items = await api(`/directories${path ? `?path=${enc(path)}` : ''}`, {cache: 'no-store'});
    if (!dialog.open || folderRequest !== request) return;
    if (!Array.isArray(items)) throw new Error('Expected a directory list');
    host.replaceChildren(...items.map(item => {
      const row = node('li', '', 'folder-item');
      row.dataset.folderPath = item.path;
      row.dataset.folderName = item.name;
      const open = node('button', '', 'folder-open');
      open.type = 'button';
      open.append($('chooseProjectFolder').querySelector('svg').cloneNode(true), node('span', item.name, 'folder-item-name'));
      open.setAttribute('aria-label', tr(`打开目录 ${item.name}`, `Open directory ${item.name}`));
      open.onclick = () => renderFolderColumns([...stack, item]);
      const select = node('button', '', 'quiet workspace-control folder-select');
      select.type = 'button';
      select.onclick = () => {
        selectedFolder = selectedFolder === item.path ? undefined : item.path;
        updateFolderSelection();
      };
      row.append(open, select);
      return row;
    }));
    implementationText('folderError', items.length ? '' : path ? tr('此目录没有子目录。', 'This directory has no subdirectories.') : tr('没有可浏览的目录。', 'No directories are available.'));
  } catch {
    if (!dialog.open || folderRequest !== request) return;
    folderFailed = true;
    $('retryFolder').hidden = false;
    implementationText('folderError', tr('无法读取此处的目录列表。可重试或返回上一级。', 'Could not load this directory list. Retry or go up one level.'));
  } finally {
    if (dialog.open && folderRequest === request) {
      folderLoading = false;
      host.removeAttribute('aria-busy');
      updateFolderSelection();
      if (restoreFocus && document.activeElement === host) {
        const next = folderFailed ? $('retryFolder') : host.querySelector('button') || (!$('connectFolder').disabled ? $('connectFolder') : dialog.querySelector('[autofocus]'));
        next.focus();
      }
    }
  }
}

$('connectFolder').onclick = () => {
  const candidate = selectedFolder || folderStack.at(-1)?.path;
  if (!candidate || $('connectFolder').disabled) return;
  $('projectPath').value = candidate;
  $('projectPath').oninput();
  $('folderDialog').close();
};
$('folderDialog').addEventListener('close', () => {
  folderRequest = undefined;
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
    renderProjectForm();
    return;
  }
  $('projectPath').removeAttribute('aria-invalid');
  connectProject({path, writable: $('projectWritable').checked}, $('submitProject'));
};

async function connectProject({saved, path, writable, restoringDesign = false}, trigger) {
  if (projectConnecting) return;
  projectRequest = {saved, path: saved?.path || path, state: 'busy'};
  projectConnecting = true;
  renderProjectForm();
  renderAvailability();
  try {
    const data = saved ? await api(`/projects/${enc(saved.id)}${restoringDesign ? '' : '?refresh=true'}`, {cache: 'no-store'})
      : await api('/projects', json('POST', {path, writable}));
    projectRequest.path = data.path || projectRequest.path;
    const sameProject = project && project.id === data.id;
    const reviewRestore = restoringDesign && document.body.dataset.workspaceStage === 'review';
    if (reviewRestore && (String(data.id) !== String(saved.id) || !Array.isArray(data.artifacts) || !Array.isArray(data.pages))) {
      throw new Error(tr('项目响应缺少可核查的设计版本。', 'The project response did not include verifiable design records.'));
    }
    if (!reviewRestore && !saved && projectSourceState(data) === 'unknown') {
      projectRequest.state = 'source-error';
      if (sameProject) invalidatedSourceProject = project.id;
    } else {
      if (invalidatedSourceProject === data.id) invalidatedSourceProject = undefined;
      const scan = !restoringDesign && projectSourceState(data) === 'readable' && !data.analysis?.scope && !data.pages?.length && data.inventory_job?.status !== 'running';
      openProject(scan ? await api(`/projects/${enc(data.id)}/candidates`, json('POST', {})) : data);
      projectRequest.state = 'success';
      try { localStorage.setItem(lastInventoryProjectKey, String(project.id)); } catch { /* Storage is optional. */ }
      if (!saved) $('projectWritable').checked = false;
    }
  } catch (error) {
    if (error.status >= 500 && !saved) {
      projectRequest.state = 'server-error';
      return;
    }
    const detail = error.detail || '';
    const outside = error.status === 403 && !/WRITABLE_PROJECT_ROOTS|read.only/i.test(detail)
      && /outside|allowed (?:path|director|root)|PROJECT_ROOTS/i.test(detail);
    const sourceFailure = /(?:source|project directory).*(?:unreadable|not readable|no longer exists|removed)|(?:cannot|could not|unable to) read.*(?:source|project directory)/i.test(detail);
    projectRequest.state = outside ? 'outside' : sourceFailure ? 'source-error' : 'error';
    projectRequest.error = error.message;
    if (sourceFailure && project && (saved ? saved.id === project.id : path === project.path)) invalidatedSourceProject = project.id;
  } finally {
    projectConnecting = false;
    renderProjectForm();
    renderProjectHistory();
    renderAvailability();
    if (!saved && projectRequest.state === 'success') void listProjects();
    if (restoringDesign && projectRequest.state === 'success' && designRoutes.has(location.hash)) focusDesignRoute(true);
    if (trigger && document.activeElement === document.body && document.body.dataset.workspaceStage === 'setup') {
      const replacement = saved && [...$('projectHistoryList').querySelectorAll('button')].find(control => control.dataset.savedProject === String(saved.id));
      const target = replacement || (saved ? $('projectHistoryTitle') : $('submitProject'));
      target.focus({preventScroll: true});
    }
  }
}
function openProject(data) {
  if (project?.id !== data.id) {
    designRulesSave = {projectId: data.id, pending: undefined, inFlight: false, revision: 0};
    updateBriefsDocumentView('shared', true);
    for (const id of ['specPageToolsToggle']) {
      const toggle = $(id);
      $(toggle.getAttribute('aria-controls')).hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
    }
    inventoryExpanded = false;
    $('inventorySearch').value = '';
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
    designScenario = 'auto';
    designMode = 'create';
    $('designModeCreate').checked = true;
    $('designModeRefine').checked = false;
    clearDesignDirections();
    reviewedDesignId = undefined;
    reviewComparison = undefined;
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
  if (watchingPlan && (watchingPlan.id !== data.id || watchingPlan.version !== data.analysis?.plan_id || watchingPlan.runId !== data.plan_run?.run_id || !planActive(data.plan_run))) stopPlanWatch();
  if (project?.analysis?.plan_id !== data.analysis?.plan_id) $('generationProgress').classList.add('hidden');
  if (project?.id !== data.id) {
    $('deliveryStatus').textContent = '';
    $('returnToDraft').hidden = true;
    clearInterval(analysisRun?.timer);
    analysisRun = undefined;
    $('briefsElapsed').textContent = '';
  }
  project = data;
  const job = data.inventory_job;
  if (job?.status === 'failed') analysisOutcome = {owner: data, state: 'error', error: job.detail};
  else if (job?.status === 'incomplete') analysisOutcome = {owner: data, state: 'incomplete', progress: job.progress};
  else if (job?.status === 'cancelled') analysisOutcome = {owner: data, state: 'cancelled', progress: job.progress};
  if (projectSourceState(data) === 'readable' && job?.status === 'running' && !inventoryBusy()) {
    const task = {id: data.id, state: 'running', scope: job.scope, target: job.target, progress: job.progress};
    analysisRun = task;
    watchInventory(task);
  }
  if (planActive(data.plan_run)) watchPlan(data.id, data.analysis.plan_id);
  renderWorkspace();
  if (projectSourceState(data) === 'readable' && !implementationBusy && !implementation && !implementationLookup && implementationGenerationIssue?.id !== data.id) restoreImplementation(data.id);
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
  const fragments = Array.isArray(project.analysis?.summary_fragments) ? project.analysis.summary_fragments
    .map(fragment => `${tr(`第 ${fragment.batch} 批摘要${fragment.paths?.length ? `（${fragment.paths.join('、')}）` : ''}`, `Summary batch ${fragment.batch}${fragment.paths?.length ? ` (${fragment.paths.join(', ')})` : ''}`)}：${fragment.summary}`)
    .join('\n') : '';
  const fragmentNote = fragments ? tr(`部分摘要（仅覆盖成功批次）：\n${fragments}`, `Partial summaries (successful batches only):\n${fragments}`) : '';
  const designRecommendation = project.analysis?.scope === 'full' && project.analysis?.design_recommendation ? tr(`系统首轮设计建议：${project.analysis.design_recommendation}`, `System recommendation for the first design pass: ${project.analysis.design_recommendation}`) : '';
  const repaired = project.analysis?.repaired_title_count;
  const titleNote = Number.isInteger(repaired) && repaired > 0 ? tr(`已自动补全 ${repaired} 个候选标题。`, `Automatically filled in ${repaired} candidate ${repaired === 1 ? 'title' : 'titles'}.`) : '';
  $('analysisSummary').textContent = [scopeNote, titleNote, designRecommendation, productBrief ? tr(`全局产品说明:\n${productBrief}`, `Product-wide brief:\n${productBrief}`) : '', summary, fragmentNote, journeyDetails ? tr(`跨内容单元流程:\n${journeyDetails}`, `Cross-page journeys:\n${journeyDetails}`) : ''].filter(Boolean).join('\n\n');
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
const inventorySourceEvidence = page => (page.evidence?.length ? page.evidence : page.sources || []).filter(item => typeof item === 'string' && item.trim());
function inventoryEmptyMessage() {
  if (!project) return tr('请先接入项目，盘点后可在这里核对代表模板及源码证据。', 'Connect a project first. Its representative templates and source evidence will appear here after analysis.');
  if (inventoryBusy()) return tr('正在从源码归纳代表模板，结果将在这里显示。', 'Identifying representative templates from source. Results will appear here.');
  const outcome = analysisOutcome?.owner === project ? analysisOutcome.state : '';
  if (outcome === 'incomplete') return tr('不完整候选未加入可选范围；请重试分析补齐。', 'Incomplete candidates are not selectable; retry analysis to fill the gaps.');
  if (outcome === 'error') return tr('本次分析未完成，请查看上方错误提示。', 'Analysis did not complete. See the error above.');
  if (outcome === 'ready' || project.inventory_job?.status === 'ready') return tr('分析未返回可用候选。可重新分析，或返回「接入」检查服务器目录和读取权限。', 'Analysis returned no usable candidates. Run it again, or return to Setup to check the server directory and read access.');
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
  const state = task?.state || (project?.inventory_job?.status === 'ready' ? 'ready' : project?.inventory_job?.status === 'incomplete' ? 'incomplete' : project?.inventory_job?.status === 'cancelled' ? 'cancelled' : 'idle');
  $('analysisProgress').dataset.state = state;
  const resultState = $('inventoryResultState');
  resultState.hidden = state !== 'ready' && state !== 'incomplete';
  resultState.textContent = state === 'incomplete' ? tr('部分完成', 'Partially complete') : tr('已完成', 'Inventory complete');
  $('briefsAnalysisMeter').classList.toggle('hidden', state !== 'running');
  $('stopAnalysis').hidden = state !== 'running' && state !== 'stopping';
  $('stopAnalysis').disabled = state === 'stopping';
  $('briefsAnalysisMeter').removeAttribute('value');
  $('briefsAnalysisMeter').setAttribute('aria-label', tr('源码盘点进度', 'Source inventory progress'));
  const scope = task?.scope === 'single' ? tr(`单页：${task.target}`, `Single page: ${task.target}`) : tr('全站分析', 'Whole site');
  const progress = task?.progress;
  const incompleteCount = project?.inventory_incomplete_candidates?.length || project?.analysis?.incomplete_candidates?.length || 0;
  const failedCount = progress?.failed || project?.inventory_job?.failed_count || 0;
  const discovery = progress?.stage === 'structure' || progress?.stage === 'page_discovery';
  const runningDetail = !progress ? '' : discovery
    ? tr(' · 正在识别候选', ' · Identifying candidates')
    : progress.stage === 'summarizing'
      ? tr(` · 正在生成摘要 · 已处理 ${progress.summary_completed || 0}/${progress.summary_total || 0} 批${progress.summary_failed ? `（其中 ${progress.summary_failed} 批未完成）` : ''}`, ` · Generating summaries · ${progress.summary_completed || 0}/${progress.summary_total || 0} batches handled${progress.summary_failed ? ` (${progress.summary_failed} incomplete)` : ''}`)
      : progress.stage === 'merging'
        ? progress.merge_skipped ? tr(' · 无需归并', ' · No merge needed') : tr(` · 正在归并摘要 · 第 ${progress.merge_round || 1} 轮`, ` · Merging summaries · round ${progress.merge_round || 1}`)
        : progress.stage === 'image_plan'
          ? progress.image_plan_status === 'validated'
            ? tr(' · 出图计划已通过校验，无需补正', ' · Image plan validated; no correction needed')
            : progress.image_plan_status === 'correcting'
              ? tr(` · 正在补正出图计划 · 已核验 ${progress.image_plan_completed || 0}/${progress.image_plan_total || 0} 组`, ` · Correcting image plan · ${progress.image_plan_completed || 0}/${progress.image_plan_total || 0} groups checked`)
              : tr(' · 正在校验出图计划', ' · Checking image plan')
          : progress.stage === 'page_analysis'
      ? tr(` · 已处理 ${progress.completed || 0}/${progress.total || 0} 个候选（不完整 ${progress.incomplete || 0}，失败 ${progress.failed || 0}） · 正在分析 ${progress.active || 0} 个${progress.eta_seconds != null ? ` · 预计还需约 ${Math.ceil(progress.eta_seconds / 60)} 分钟` : ' · 正在估算剩余时间'}`, ` · ${progress.completed || 0}/${progress.total || 0} candidates handled (${progress.incomplete || 0} incomplete, ${progress.failed || 0} failed) · analyzing ${progress.active || 0}${progress.active === 1 ? ' candidate' : ' candidates'}${progress.eta_seconds != null ? ` · about ${Math.ceil(progress.eta_seconds / 60)} min remaining` : ' · estimating remaining time'}`)
      : '';
  const message = task?.reconnecting ? tr('正在重新连接，等待服务端确认盘点状态…', 'Reconnecting to check inventory status…') : state === 'running' ? (['summarizing', 'merging', 'image_plan'].includes(progress?.stage) ? `${scope}${runningDetail}` : tr(`正在分析源码 · ${scope}${runningDetail}`, `Analyzing source · ${scope}${runningDetail}`))
    : state === 'incomplete' ? (task?.detail || project?.inventory_job?.detail || tr(`已返回 ${incompleteCount} 个不完整候选${failedCount ? `，另有 ${failedCount} 个候选失败` : ''}；已读事实和缺失区间见上方列表。`, `${incompleteCount} incomplete candidate(s) returned${failedCount ? `; ${failedCount} candidate(s) failed` : ''}. Verified facts and missing ranges are listed above.`))
    : state === 'cancelled' ? tr(`已中断 · 已完成 ${task?.progress?.completed || 0}/${task?.progress?.total || 0} 个候选，已完成内容已保留。`, `Interrupted · ${task?.progress?.completed || 0}/${task?.progress?.total || 0} candidates complete; completed results were kept.`)
    : state === 'error' ? tr('盘点未完成', 'Inventory did not complete')
    : state === 'ready' ? tr('✓ 分析完成', '✓ Analysis complete')
    : project ? tr('尚未盘点。请选择分析范围并启动。', 'Not yet analyzed. Choose a scope and start the inventory.')
    : tr('连接项目后，选择分析范围并启动盘点。', 'Connect a project, choose an analysis scope, and start the inventory.');
  const briefFailed = state === 'ready' && project?.analysis?.design_brief_status === 'failed';
  const titleError = state === 'error' && /^模型汇总候选第 \d+ 条，字段 title：/.test(task.error);
  const error = titleError ? tr('未能补全候选标题。请重试，已有盘点结果和编辑内容均已保留。', 'A candidate title could not be filled in. Please retry. Your previous inventory and edits are preserved.')
    : state === 'error' ? (() => {
      const detail = typeof task.error === 'string' ? task.error.replace(/请重试[。！？]?/g, '').trim() : task.error;
      return tr(`${detail} 可检查后重试；现有编辑内容仍保留。`, `${detail} Check the issue and retry. Existing edits are still available.`);
    })()
    : task?.stopError ? tr(`停止请求失败：${task.stopError}`, `Stop request failed: ${task.stopError}`)
    : briefFailed ? tr('分析已完成，设计总纲未更新。', 'Analysis complete; the shared design brief was not updated.') : '';
  if ($('analysisProgressText').textContent !== message) $('analysisProgressText').textContent = message;
  if ($('briefsAnalysisError').textContent !== error) $('briefsAnalysisError').textContent = error;
  const details = $('inventoryErrorDetails');
  details.hidden = !titleError;
  if (!titleError) details.open = false;
  $('inventoryErrorDetailsLabel').textContent = tr('技术详情', 'Technical details');
  $('inventoryErrorDetail').textContent = titleError ? task.error : '';
  $('retryDesignBriefFromInventory').classList.toggle('hidden', !briefFailed);
  $('stopAnalysis').onclick = async () => {
  const task = analysisRun;
  if (!task || task.state !== 'running') return;
  task.state = 'stopping';
  renderInventoryStatus();
  try {
    await api(`/analyze/jobs/${enc(task.id)}/cancel`, json('POST', {}));
    if (task !== analysisRun) return;
    task.state = 'cancelled';
    analysisOutcome = {owner: project, state: 'cancelled', progress: task.progress};
  } catch (error) {
    if (task !== analysisRun) return;
    task.state = 'running';
    task.stopError = error.message;
    $('briefsAnalysisError').textContent = tr(`未能停止盘点：${error.message}`, `Could not stop inventory: ${error.message}`);
  }
  renderInventoryStatus();
};

  $('briefsAnalyzeLabel').textContent = tr('全站深度发现', 'Discover across the site');
  const pages = project?.pages || [];
  const missing = pages.filter(page => !inventorySourceEvidence(page).length).length;
  const provisional = pages.length > 0 && pages.every(page => page.confidence === 'discovered');
  const analysis = project?.analysis;
  const coverage = analysis?.scanned_snippet_count;
  const ready = state === 'ready' && pages.length > 0 && !missing && !provisional;
  const analyze = $('analyzeBtn');
  const secondary = pages.some(page => page.id && page.selected) && state !== 'error';
  analyze.classList.toggle('quiet', secondary);
  analyze.classList.toggle('primary', !secondary);
  const incompleteCandidates = project?.inventory_incomplete_candidates || analysis?.incomplete_candidates || [];
  const incompleteList = $('inventoryIncompleteCandidates');
  const incompleteRows = incompleteCandidates.map(candidate => {
    const files = candidate.source_coverage?.files || {};
    const readCount = Object.values(files).reduce((total, file) => total + (file.read || []).length, 0);
    const missing = candidate.source_coverage?.missing_ranges || [];
    const ranges = missing.map(item => `${item.path} [${item.range[0]}, ${item.range[1]})`).join('、');
    return node('li', candidate.analysis_error || `${candidate.inventory_position ? `第 ${candidate.inventory_position} 页 · ` : ''}${candidate.title || candidate.path} (${candidate.path}) · 不完整：已核查 ${readCount} 个区间；缺失：${ranges || '区间详情不可用'}`);
  });
  // Older inventory runs saved failed statuses on the selectable pages only.
  const failedCandidates = project?.inventory_failed_candidates ?? (state === 'incomplete' && failedCount
    ? pages.filter(page => page.analysis_status === 'failed') : []);
  const failedRows = failedCandidates.map((candidate, index) => {
    const position = candidate.inventory_position || index + 1;
    return node('li', tr(
      `第 ${position} 页『${candidate.title}』（${candidate.path}）源码分析失败，可能影响该页面的流程梳理和出图覆盖。`,
      `Page ${position} “${candidate.title}” (${candidate.path}) could not be analyzed. This may affect workflow analysis and design image coverage for this page.`));
  });
  const phaseGapRows = (project?.inventory_gaps || []).map(gap => node('li', gap.detail || tr('盘点阶段未能完成。', 'An inventory stage did not complete.')));
  incompleteRows.push(...failedRows, ...phaseGapRows);
  incompleteList.replaceChildren(...incompleteRows);
  incompleteList.hidden = incompleteRows.length === 0;
  $('inventorySummaryPanel').dataset.state = ready ? 'ready' : state === 'error' || state === 'ready' || state === 'incomplete' ? 'attention' : 'idle';
  const mark = $('inventorySummaryMark');
  mark.dataset.state = ready ? 'ready' : state === 'error' || state === 'ready' || state === 'incomplete' ? 'attention' : 'idle';
  implementationText(mark.id, state === 'incomplete' ? tr('部分完成', 'Partially complete')
    : state === 'ready' ? (ready ? tr('分析完成', 'Analysis complete') : pages.length ? tr('结果需核对', 'Results need verification') : tr('无可用候选', 'No usable candidates'))
      : state === 'running' ? tr('分析中', 'Analyzing')
        : state === 'cancelled' ? tr('已中断', 'Interrupted')
          : state === 'error' ? tr('未完成', 'Not complete') : tr('待分析', 'Not analyzed'));
  if (state === 'ready' && !ready) implementationText('analysisProgressText', mark.textContent);
  $('inventorySummaryPanel').hidden = !project;
  const analyzedScope = analysis?.scope === 'single' && analysis.target_page
    ? tr(`目标页面：${analysis.target_page}。`, `Target page: ${analysis.target_page}.`)
    : analysis?.scope === 'full' ? tr('分析范围：整个前端。', 'Analysis scope: full frontend.') : '';
  const lead = [analyzedScope,
    Number.isInteger(coverage) && coverage >= 0 ? tr(`覆盖 ${coverage} 个文件片段。`, `Covered ${coverage} file excerpts.`) : tr('覆盖量未报告。', 'Coverage count unavailable.'),
    missing ? tr(`${missing} 个候选缺少可核查的源码证据。`, `${missing} candidate(s) lack verifiable source evidence.`) : '',
    provisional ? tr('候选仍待源码核查。', 'Candidate evidence still needs verification.') : ''
  ].filter(Boolean).join(' ');
  const coverageAvailable = state === 'ready' || state === 'incomplete' || Boolean(analyzedScope || Number.isInteger(coverage));
  const priorCoverage = coverageAvailable && (state === 'running' || state === 'error');
  implementationText('inventorySummaryLead', coverageAvailable
    ? `${priorCoverage ? tr('以下为已保存的分析覆盖信息。', 'Showing previously saved coverage. ') : ''}${lead}`
    : tr('分析返回结果后显示覆盖范围。', 'Coverage appears after analysis returns results.'));
  const resultLine = $('inventoryResultLine');
  resultLine.hidden = !pages.length;
  resultLine.dataset.state = ready ? 'ready' : 'neutral';
  implementationText(resultLine.id, pages.length ? (provisional ? tr(`已发现 ${pages.length} 个候选，源码核查尚未完成。`, `Found ${pages.length} candidates. Source verification is pending.`)
    : state === 'running' || state === 'error' ? tr(`当前显示已有的 ${pages.length} 个候选，不代表本次分析已完成。`, `Showing ${pages.length} existing candidates; this does not indicate that the current scan finished.`)
      : tr(`共 ${pages.length} 个代表模板候选。${missing ? `其中 ${missing} 个缺少可核查的源码证据。` : ''}`, `${pages.length} representative template candidates.${missing ? ` ${missing} lack verifiable source evidence.` : ''}`)) : '');
  const hasDetails = Boolean((pages.length || state === 'ready') && $('analysisSummary').textContent.trim());
  renderInventoryNext();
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
  button.disabled = !selectable.length || pageSelectionBusy || selectionLocked() || analysisAdding || sharedBriefBusy;
}
$('selectAllPageTypes').onclick = async () => {
  if (!project || pageSelectionBusy || selectionLocked() || sharedBriefBusy) return;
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
  const text = total ? tr(`共 ${total} 个候选，已选 ${count} 个`, `${count} of ${total} candidates selected`) : '';
  if ($('briefsSelectedCount').textContent !== text) $('briefsSelectedCount').textContent = text;
  renderInventoryNext();
  updateBriefsInventoryFilter();
}
function specBatchPages() {
  const missing = project?.pages.filter(page => page.id && page.selected && !page.document?.trim()) || [];
  const eligible = missing.filter(page => !briefDrafts.has(briefKey(project.id, page.id)));
  return {missing, eligible};
}
$('headerToggle').onclick = event => {
  const button = event.currentTarget;
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
};
function sharedDirectionReady() {
  return Boolean(project?.analysis?.design_brief?.trim()) && !sharedBriefDrafts.has(project.id);
}
function directionShortcut(button, needed, pageId, batch = false) {
  button.hidden = !needed || sharedDirectionReady();
  button.textContent = sharedBriefDrafts.has(project?.id) ? tr('去保存修改', 'Save changes')
    : batch ? tr('批量填写共享方向', 'Set shared direction for batch') : tr('先填写共享方向', 'Set shared direction');
  button.onclick = () => {
    $('returnToDraft').hidden = false;
    $('returnToDraft').dataset.page = pageId || '';
    $('briefsEditMode').click();
    $('sharedDesignBrief').scrollIntoView({block: 'center'});
  };
}
$('returnToDraft').onclick = () => {
  const pageId = $('returnToDraft').dataset.page;
  $('returnToDraft').hidden = true;
  if (pageId) chooseSpecPage(pageId);
  const target = pageId ? document.querySelector('[data-draft-brief]') : $('draftMissingPageBriefs');
  if (!target) return;
  target.scrollIntoView({block: 'center'});
  if (target.disabled) {
    target.parentElement.tabIndex = -1;
    target.parentElement.focus({preventScroll: true});
  } else target.focus({preventScroll: true});
};
function renderPageBriefBatch() {
  const button = $('draftMissingPageBriefs');
  const retry = $('specRetryBatch');
  const {missing, eligible} = specBatchPages();
  const report = pageBriefBatchReports.get(project?.id);
  const textReady = Boolean(config?.ai_configured || relayReady('text'));
  const sharedReady = sharedDirectionReady();
  const selectedCount = project?.pages.filter(page => page.id && page.selected).length || 0;
  $('specBatchActions').hidden = selectedCount <= 1;
  directionShortcut($('batchDirection'), eligible.length, undefined, true);
  const blocked = !project || projectConnecting || pageSelectionBusy || pageBriefBatchBusy || briefWrite || inventoryBusy() || sharedBriefBusy || analysisAdding;
  const hasPages = Boolean(project?.pages.some(page => page.id && page.selected));
  button.disabled = Boolean(blocked || !eligible.length || !textReady || !sharedReady);
  retry.hidden = !eligible.some(page => report?.get(page.id)?.state === 'failed');
  retry.disabled = button.disabled;
  $('specModelSettings').hidden = !eligible.length || textReady;
  implementationText(button.id, pageBriefBatchBusy
    ? tr(`正在起草（${pageBriefBatchCompleted}/${pageBriefBatchTotal}）`, `Drafting (${pageBriefBatchCompleted}/${pageBriefBatchTotal})`)
    : tr('起草全部缺稿', 'Draft all missing briefs'));
  implementationText('inventoryBatchHelp', !eligible.length ? '' : !textReady
    ? tr('文本模型未就绪，仍可手写并保存。', 'The text model is not ready. Manual editing and saving are available.')
    : !sharedReady ? tr('自动起草需要已保存的共享方向。', 'AI drafting needs a saved shared direction.') : '');
  implementationText('pageBriefCoverage', projectConnecting || !hasPages ? '' : pageBriefBatchBusy ? pageBriefBatchProgress
    : !missing.length ? tr('所有入选页面均已有简报。', 'All selected pages have briefs.')
      : eligible.length !== missing.length ? tr(`可起草 ${eligible.length} 份，跳过 ${missing.length - eligible.length} 份未保存草稿。`, `${eligible.length} eligible. ${missing.length - eligible.length} unsaved drafts will be skipped.`) : '');
  const results = $('specBatchResults');
  const entries = [...(report?.values() || [])];
  const signature = JSON.stringify([language, entries]);
  if (results.dataset.signature !== signature) {
    results.dataset.signature = signature;
    results.replaceChildren(...entries.map(({title, state, reason}) => node('li', `${title} · ${state === 'saved' ? tr('已起草并保存，请复核', 'Drafted and saved, review needed') : state === 'skipped' ? tr('已跳过', 'Skipped') : tr('起草失败', 'Drafting failed')}${reason ? ` · ${reason}` : ''}`)));
  }
  results.hidden = !entries.length;
}
async function requestPageBrief(projectId, pageId) {
  const url = `/pages/${enc(projectId)}/${enc(pageId)}/document`;
  let result = await api(url, json('POST', {language}), 'text');
  while (result.job_id) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    result = await api(`${url}/jobs/${enc(result.job_id)}`, {cache: 'no-store'});
  }
  return result;
}

async function draftSpecBatch(failedOnly, control) {
  renderPageBriefBatch();
  if (control.disabled || control.hidden) return;
  const owner = project;
  const {missing, eligible} = specBatchPages();
  const previous = pageBriefBatchReports.get(owner.id);
  const targets = failedOnly ? eligible.filter(page => previous?.get(page.id)?.state === 'failed') : eligible;
  if (!targets.length || !await frontloomConfirm(tr(`将向已配置的文本模型发送 ${targets.length} 个页面的相关输入，并保存生成的简报。继续？`, `Send relevant inputs for ${targets.length} pages to the configured text model and save the generated briefs?`))) return;
  const report = failedOnly ? new Map(previous) : new Map();
  if (!failedOnly) for (const page of missing) {
    if (!eligible.includes(page)) report.set(page.id, {title: page.title, state: 'skipped', reason: tr('有未保存草稿', 'Unsaved draft')});
  }
  pageBriefBatchReports.set(owner.id, report);
  pageBriefBatchBusy = true;
  pageBriefBatchCompleted = 0;
  pageBriefBatchTotal = targets.length;
  for (const page of targets) pageBriefGenerating.add(page.id);
  try {
    for (const page of targets) {
      if (project !== owner) break;
      const current = owner.pages.find(item => item.id === page.id && item.selected);
      if (!current || current.document?.trim() || briefDrafts.has(briefKey(owner.id, page.id))) {
        report.set(page.id, {title: page.title, state: 'skipped'});
      } else {
        pageBriefBatchProgress = tr(`正在起草 ${pageBriefBatchCompleted + 1}/${pageBriefBatchTotal}：${page.title}`, `Drafting ${pageBriefBatchCompleted + 1}/${pageBriefBatchTotal}: ${page.title}`);
        renderAvailability();
        try {
          const result = await requestPageBrief(owner.id, page.id);
          if (!result.document?.trim()) throw new Error(tr('服务未返回非空简报', 'The service returned no brief'));
          Object.assign(current, result, {selected: current.selected});
          inventoryBriefErrors.delete(briefKey(owner.id, page.id));
          report.set(page.id, {title: page.title, state: 'saved'});
        } catch (error) {
          report.set(page.id, {title: page.title, state: 'failed', reason: error.message});
        }
      }
      pageBriefGenerating.delete(page.id);
      pageBriefBatchCompleted++;
      if (project === owner) renderAvailability();
    }
  } finally {
    pageBriefBatchBusy = false;
    pageBriefBatchProgress = '';
    for (const page of targets) pageBriefGenerating.delete(page.id);
    if (project === owner) {
      renderPages();
      renderDesignTargets();
      renderHandoff();
      updateBriefsNavigation();
    }
    renderAvailability();
    if (project === owner && document.body.dataset.workspaceStage === 'spec' && document.activeElement === document.body) {
      const retry = $('specRetryBatch');
      (!retry.hidden && !retry.disabled ? retry : $('specPageChoices').querySelector('input:checked') || $('specHeading')).focus({preventScroll: true});
    }
  }
}
$('draftMissingPageBriefs').onclick = event => draftSpecBatch(false, event.currentTarget);
$('specRetryBatch').onclick = event => draftSpecBatch(true, event.currentTarget);
function renderPages() {
  const area = $('pageList');
  const editor = $('briefsEditor');
  const previous = document.activeElement?.dataset.briefControl;
  const pages = project?.pages || [];
  const editable = pages.filter(page => page.id && page.selected);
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
    row.dataset.search = `${page.title || ''} ${page.path || ''}`.toLocaleLowerCase();
    const type = node('div', '', 'inventory-type-body inventory-row-grid');
    const title = node('h4', '');
    title.id = `inventory-type-title-${body.children.length}`;
    const name = node('label', page.title, 'inventory-name');
    name.htmlFor = `${title.id}-pick`;
    title.append(name);
    if (page.analysis_status === 'incomplete' || page.analysis_status === 'failed' || page.analysis_status === 'discovering') {
      const labels = {
        discovering: tr('源码分析中…', 'Source analysis in progress…'),
        incomplete: tr('分析未完成', 'Analysis incomplete'),
        failed: tr('分析失败', 'Analysis failed'),
      };
      const label = labels[page.analysis_status];
      if (label) {
        const status = node('span', label, 'workspace-badge');
        status.dataset.state = page.analysis_status === 'discovering' ? 'running' : 'warning';
        title.append(status);
      }
      if (page.analysis_status === 'failed') type.append(node('small', tr('可重新盘点，或取消选择以忽略此页面。', 'Run inventory again to retry, or deselect this page to ignore it.'), 'briefs-warning'));
    }
    const identity = node('div', '', 'inventory-identity');
    identity.append(title);
    if (page.path) identity.append(node('code', page.path, 'briefs-route'));
    const choiceState = node('span', tr('✓ 已入选', '✓ Selected'), 'inventory-choice-state inventory-only');
    choiceState.hidden = !page.selected;
    identity.append(choiceState);
    type.append(identity);
    if (project.analysis?.scope === 'single') type.append(node('small', page.selected ? tr('设计目标', 'Design target') : tr('参考内容单元', 'Reference page'), 'briefs-page-role'));
    const recommendation = node('div', '', 'inventory-recommendation');
    recommendation.append(node('span', page.recommended ? tr('AI 推荐', 'AI recommended') : tr('未推荐', 'Not recommended'), 'workspace-badge'));
    if (page.recommended) recommendation.firstElementChild.dataset.state = 'ready';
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
    const group = node('div', tr('模板关系待核对', 'Template relationship needs verification'), 'inventory-group');
    const rationale = node('div', '', 'inventory-rationale');
    if (typeof page.purpose === 'string' && page.purpose.trim()) {
      rationale.append(node('p', tr(`页面用途：${page.purpose}`, `Page purpose: ${page.purpose}`)));
    } else {
      rationale.append(node('p', tr('尚无单独设计的依据。', 'No rationale for a separate design was reported.'), 'inventory-coverage-note'));
    }
    const evidence = node('div', '', 'inventory-evidence-cell');
    const files = inventorySourceEvidence(page);
    if (files.length) {
      const evidenceKey = JSON.stringify([id, page.id, page.path, page.title]);
      const disclosure = node('button', tr('源码证据', 'Source evidence'), 'quiet workspace-control workspace-disclosure');
      disclosure.type = 'button';
      disclosure.dataset.briefControl = `evidence:${page.id || title.id}`;
      disclosure.setAttribute('aria-label', tr(`源码证据：${page.title}`, `Source evidence for ${page.title}`));
      const list = inventoryEvidenceList(page);
      list.id = `${title.id}-evidence`;
      const updateDisclosure = open => {
        list.hidden = !open;
        disclosure.setAttribute('aria-expanded', String(open));
      };
      disclosure.setAttribute('aria-controls', list.id);
      updateDisclosure(inventoryEvidenceOpen.has(evidenceKey));
      disclosure.onclick = () => {
        const open = list.hidden;
        if (open) inventoryEvidenceOpen.add(evidenceKey);
        else inventoryEvidenceOpen.delete(evidenceKey);
        updateDisclosure(open);
      };
      evidence.append(disclosure);
      type.append(group, rationale, evidence, recommendation, list);
    } else {
      evidence.append(node('p', tr('依据不足：暂无可核查的源码证据。', 'Insufficient evidence: no verifiable source evidence is available.')));
      type.append(group, rationale, evidence, recommendation);
    }
    const choice = document.createElement('input');
    choice.type = 'checkbox';
    choice.checked = Boolean(page.selected);
    choice.disabled = !page.id || selectionLocked() || pageSelectionBusy;
    if (!page.id) {
      const unavailable = node('small', tr('此候选缺少可保存的内容单元记录，暂不可选择。', 'This candidate cannot be selected because it has no saved content-unit record.'));
      unavailable.id = `${title.id}-unavailable`;
      identity.append(unavailable);
      choice.setAttribute('aria-describedby', unavailable.id);
    }
    choice.dataset.briefControl = `select:${page.id}`;
    choice.dataset.selectable = String(Boolean(page.id));
    choice.setAttribute('aria-labelledby', title.id);
    choice.id = name.htmlFor;
    identity.prepend(choice);
    row.append(type);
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
          liveRow.querySelector('.inventory-choice-state').hidden = !current.selected;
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
            liveChoice.closest('.inventory-type').querySelector('.inventory-choice-state').hidden = !previousSelection;
          }
          updateBriefsSelection();
        }
        choice.checked = Boolean(page.selected);
      } finally {
        choice.removeAttribute('aria-busy');
        pageSelectionBusy = false;
        for (const input of area.querySelectorAll('input[type="checkbox"]')) input.disabled = input.dataset.selectable !== 'true' || selectionLocked();
        renderAvailability();
        if (choice.isConnected && !choice.disabled && document.activeElement === document.body) {
          choice.focus({preventScroll: true});
        }
      }
    };
  }
  area.replaceChildren(body);
  updateBriefsInventoryFilter();
  editor.replaceChildren(active ? briefEditor(active) : node('p', tr('请返回盘点并选入要编写简报的代表模板。', 'Return to Inventory and select templates to document.'), 'briefs-empty'));
  renderPageBriefBatch();
  if (previous) [...$('pagesPanel').querySelectorAll('[data-brief-control]')].find(control => control.dataset.briefControl === previous && !control.disabled)?.focus({preventScroll: true});
}
function inventoryEvidenceList(page) {
  const list = node('ul', '', 'briefs-evidence');
  for (const entry of inventorySourceEvidence(page)) {
    const item = node('li', '');
    item.textContent = entry;
    list.append(item);
  }
  return list;
}
function briefEditor(page) {
  const id = project.id;
  const key = briefKey(id, page.id);
  const editor = node('div', '');
  const toolbar = node('div', '', 'spec-line');
  const heading = node('div', '', 'spec-editor-heading');
  const title = node('h3', page.title);
  const label = node('label', tr(`${page.title} 的 Markdown 简报`, `Markdown brief for ${page.title}`), 'briefs-editor-label');
  label.id = 'specMarkdownLabel';
  label.htmlFor = 'briefsMarkdown';
  heading.append(title);
  if (page.path) heading.append(node('code', page.path, 'briefs-route'));
  heading.append(label);
  const text = node('textarea', '', 'briefs-text workspace-control');
  text.id = 'briefsMarkdown';
  text.dataset.briefControl = `text:${page.id}`;
  text.rows = 7;
  text.placeholder = tr('说明目标用户、内容顺序、关键状态和响应式行为。', 'Describe the audience, content order, key states, and responsive behavior.');
  text.value = briefDrafts.get(key) ?? page.document ?? '';
  text.setAttribute('aria-describedby', 'specMarkdownHelp briefsEditorStatus inventoryBriefError');
  const help = node('p', tr('在本页简报中记录目标与页面差异。跨页约束写入共享方向。', 'Record goals and page-specific differences here. Put cross-page rules in the shared direction.'), 'spec-meta');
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
  const preview = node('button', tr('预览', 'Preview'), 'quiet workspace-control');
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
  const footer = node('div', '', 'spec-line spec-editor-footer');
  const status = node('p', '', 'spec-state');
  status.id = 'briefsEditorStatus';
  status.setAttribute('role', 'status');
  const error = node('p', inventoryBriefErrors.get(key) || '', 'briefs-error');
  error.id = 'inventoryBriefError';
  error.setAttribute('role', 'alert');
  const direction = node('button', '', 'quiet workspace-control');
  direction.type = 'button';
  direction.id = 'pageDirection';
  const draftHelp = node('p', '', 'briefs-meta');
  draftHelp.id = 'inventoryPageModelHelp';
  const save = node('button', tr('保存页面简报', 'Save page brief'), 'primary workspace-control');
  save.type = 'button';
  save.dataset.briefControl = `save:${page.id}`;
  const draft = node('button', tr('起草本页简报', 'Draft this page brief'), 'quiet workspace-control');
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
    const sharedReady = sharedDirectionReady();
    directionShortcut(direction, !page.document?.trim(), page.id);
    save.disabled = !dirty || locked || Boolean(briefWrite);
    save.textContent = busy() && !briefWrite.asDraft ? tr('保存中…', 'Saving…') : inventoryBriefErrors.has(key) && dirty ? tr('重试保存', 'Retry save') : tr('保存本页简报', 'Save this page brief');
    save.setAttribute('aria-busy', String(busy() && !briefWrite.asDraft));
    const textReady = Boolean(config?.ai_configured || relayReady('text'));
    const hasSavedBrief = Boolean(page.document?.trim());
    draft.hidden = hasSavedBrief;
    draft.textContent = busy() && briefWrite.asDraft ? tr('正在起草…', 'Drafting…') : tr('起草本页简报', 'Draft this page brief');
    draft.disabled = sourcePending(page) || locked || Boolean(briefWrite) || !sharedReady || !textReady || dirty || hasSavedBrief;
    draftHelp.textContent = hasSavedBrief ? ''
      : dirty ? tr('已保留手工草稿，可继续编辑或保存。', 'Your manual draft is kept. Continue editing or save it.')
        : !textReady ? tr('文本模型未就绪，可打开模型设置，或继续手写。', 'Open Model settings to check the text model, or continue writing manually.')
          : !sharedReady ? tr('自动起草需先保存共享方向。', 'AI drafting needs a saved shared direction.')
            : tr('自动起草会保存生成的简报，请复核正文。', 'AI drafting saves its result. Review the generated brief.');
    text.readOnly = projectConnecting || inventoryBusy() || (busy() && briefWrite.asDraft) || pageBriefGenerating.has(page.id);
    for (const control of tools.children) control.disabled = text.readOnly;
    status.dataset.state = busy() || locked ? 'busy' : inventoryBriefErrors.has(key) ? 'error' : dirty ? 'dirty' : page.document?.trim() ? 'saved' : 'empty';
    const message = busy() ? (briefWrite.asDraft ? tr('正在起草…', 'Drafting…') : tr('正在保存…', 'Saving…'))
      : pageBriefGenerating.has(page.id) ? tr('等待批量起草完成…', 'Waiting for batch drafting…')
        : inventoryBriefErrors.has(key) ? tr('保存失败，正文已保留。', 'Save failed. Your text is kept.')
          : dirty ? tr('有未保存修改', 'Unsaved changes')
            : page.document?.trim() ? tr('本页简报已保存', 'Page brief saved') : tr('缺稿', 'Brief needed');
    if (status.textContent !== message) status.textContent = message;
    save.title = save.disabled ? (dirty && !busy() ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.') : message) : '';
  }
  editor.refreshBrief = update;
  text.oninput = () => {
    if (text.value === (page.document || '')) briefDrafts.delete(key);
    else briefDrafts.set(key, text.value);
    if (busy() && !briefWrite.asDraft) briefDrafts.set(key, text.value);
    inventoryBriefErrors.delete(key);
    error.textContent = '';
    update();
    renderInventoryOverview();
    renderBriefsNext();
    renderPageBriefBatch();
  };
  async function write(asDraft, control) {
    if (briefWrite || sharedBriefBusy || pageBriefBatchBusy || inventoryBusy() || project?.id !== id) return;
    if (asDraft && draft.disabled) return;
    if (!asDraft && save.disabled) return;
    if (asDraft && !project?.analysis?.design_brief?.trim()) {
      error.textContent = tr('请先保存共享设计方向，再自动起草内容单元文档。', 'Save the shared direction before drafting a content-unit brief with AI.');
      return;
    }
    if (asDraft && !await frontloomConfirm(text.value.trim()
      ? tr('向配置的文本模型发送此内容单元的相关输入，替换当前内容并保存 AI 草稿？', 'Send relevant content-unit inputs to the configured text model, replace the current content, and save the AI draft?')
      : tr('向配置的文本模型发送此内容单元的相关输入，并保存 AI 草稿？', 'Send relevant content-unit inputs to the configured text model and save the AI draft?'))) return;
    const submitted = text.value;
    briefWrite = {key, asDraft};
    error.textContent = '';
    update();
    renderAvailability();
    try {
      const url = `/pages/${enc(id)}/${enc(page.id)}`;
      const result = asDraft ? await requestPageBrief(id, page.id)
        : await api(url, json('PATCH', {document: submitted}));
      const pending = briefDrafts.get(key);
      if (asDraft || pending === submitted || pending === result.document) briefDrafts.delete(key);
      inventoryBriefErrors.delete(key);
      if (project?.id !== id) return;
      const current = project.pages.find(item => item.id === page.id);
      if (!current) return;
      // A brief write must not revert a selection that completed while it was pending.
      const selected = current.selected;
      Object.assign(current, result, {selected});
      text.value = briefDrafts.get(key) ?? current.document ?? '';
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
  actions.append(direction, draft, save);
  toolbar.append(heading, preview);
  footer.append(actions, status);
  editor.append(toolbar);
  if (inventorySourceEvidence(page).length) {
    const details = node('details', '', 'workspace-evidence');
    details.append(node('summary', tr('源码证据', 'Source evidence')), inventoryEvidenceList(page));
    editor.append(details);
  }
  if (page.document_stale && page.document?.trim()) {
    editor.append(node('p', tr('沿用旧稿，请对照盘点证据复核。', 'Review needed: the previous brief was retained. Check the current source evidence.'), 'inventory-page-change-notice'));
  }
  editor.append(help, frame, footer, error, draftHelp);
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
  textarea.readOnly = Boolean(!project || projectConnecting || inventoryBusy() || sharedBriefBusy === 'draft');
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
  $('draftSharedDesignBrief').disabled = sourcePending() || !id || !project.analysis || !project.pages.length || locked || sharedBriefBusy || !(config?.ai_configured || relayReady('text'));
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
  $('saveSharedDesignBrief').disabled = Boolean(!id || !dirty || locked || sharedBriefBusy);
  $('saveSharedDesignBrief').textContent = sharedBriefBusy === 'save' ? tr('保存中…', 'Saving…') : failed ? tr('重试保存共享方向', 'Retry saving shared direction') : tr('保存共享方向', 'Save shared direction');
  $('saveSharedDesignBrief').setAttribute('aria-busy', String(sharedBriefBusy === 'save'));
  implementationText('sharedDesignBriefStatus', !project ? tr('○ 连接项目后可编辑共享方向。', '○ Connect a project to edit the shared direction.')
    : sharedBriefBusy ? (sharedBriefBusy === 'save' ? tr('◷ 正在保存共享方向…', '◷ Saving shared direction…') : tr('◷ 正在起草共享方向…', '◷ Drafting shared direction…'))
      : failed ? tr('! 未能确认保存；内容已保留，可重试。', '! Save not verified. Your text is kept; you can retry.')
        : dirty ? tr('共享方向有未保存修改', 'Shared direction has unsaved changes')
          : saved.trim() ? tr('共享方向已保存', 'Shared direction saved')
            : tr('尚未填写共享方向。', 'No shared direction yet.'));
  if (project && (!project.analysis || !project.pages.length)) implementationText('inventorySharedModelHelp', tr('自动起草需要可用的盘点结果。', 'AI drafting requires inventory results.'));
  else if (locked || sharedBriefBusy) implementationText('inventorySharedModelHelp', tr('请等待当前操作完成。', 'Wait for the current operation to finish.'));
  $('sharedDesignBriefError').textContent ||= '';
}
$('sharedDesignBrief').oninput = () => {
  if (!project) return;
  if (sharedBriefBusy !== 'save' && $('sharedDesignBrief').value === (project.analysis?.design_brief || '')) sharedBriefDrafts.delete(project.id);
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
  const data = await api(`/projects/${enc(id)}`, {cache: 'no-store'});
  if (project?.id !== id) return;
  const pending = sharedBriefDrafts.get(id);
  if (pending === value || pending === data.analysis?.design_brief) sharedBriefDrafts.delete(id);
  const field = $('sharedDesignBrief');
  field.value = sharedBriefDrafts.get(id) ?? data.analysis?.design_brief ?? '';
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
    if (project?.id === id && !$('returnToDraft').hidden && sharedDirectionReady()) {
      sharedBriefBusy = false;
      renderAvailability();
      $('returnToDraft').click();
    }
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
  if (!await frontloomConfirm([send, replacement].filter(Boolean).join('\n\n'))) return;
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
$('discoverMore').onclick = () => $('analyzeBtn').click();
$('manualCandidate').onclick = () => $('pageDialog').showModal();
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
  if (!await frontloomConfirm(tr('将筛选出的源码路径、代码片段与本次分析要求发送给已配置的文本模型？', 'Send selected source paths, code excerpts, and your instructions to the configured text provider?'))) return;
  const id = project.id;
  const previousPages = project.pages.filter(page => page.id && pageDesigns(page.id).length)
    .map(page => ({id: page.id, title: page.title}));
  const task = {id, scope, target, state: 'running'};
  analysisRun = task;
  analysisOutcome = undefined;
  renderPages();
  renderAvailability();
  renderInventoryStatus();
  try {
    await api('/analyze/jobs', json('POST', {project_id: id, discovery_only: true, scope, target_page: target, instructions: $('analysisNotes').value, language}), 'text');
  } catch (error) {
    if (analysisRun === task) {
      analysisRun = undefined;
      showError(error.message);
      renderWorkspace();
    }
    return;
  }
  await watchInventory(task, previousPages);
};

async function watchInventory(task, previousPages = []) {
  const {id} = task;
  const current = () => analysisRun === task && project?.id === id;
  const timer = task.timer = setInterval(() => {
    if (!current()) return;
    const start = task.progress?.started_at;
    const elapsed = Math.max(0, Math.floor(Date.now() / 1000 - start));
    $('briefsElapsed').textContent = !start ? tr('查询进度中…', 'Checking progress…') : tr(`已等待 ${elapsed} 秒`, `${elapsed}s elapsed`);
  }, 1000);
  try {
    while (current()) {
      let job;
      try {
        job = await api(`/analyze/jobs/${enc(id)}`, {cache: 'no-store'});
        task.progress = job.progress || task.progress;
        if (!current()) return;
        if (job.status === 'cancelled') {
          task.state = 'cancelled';
          analysisOutcome = {owner: project, state: 'cancelled', progress: task.progress};
          break;
        }
        if (job.status !== 'running') break;
        if (job.candidate_count !== project.pages.length || job.candidate_key !== project.inventory_job?.candidate_key) {
          const data = await api(`/projects/${enc(id)}`);
          if (current()) openProject(data);
        }
        task.reconnecting = false;
      } catch {
        if (!current()) return;
        task.reconnecting = true;
      }
      renderInventoryStatus();
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (current()) {
      const data = await api(`/projects/${enc(id)}`);
      if (current()) {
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
    if (current()) analysisOutcome = {owner: project, state: 'error', error: error.message};
  } finally {
    clearInterval(timer);
    if (current()) {
      $('briefsElapsed').textContent = '';
      analysisRun = undefined;
      renderWorkspace();
    }
    renderAvailability();
    if (!$('analyzeBtn').disabled && project?.id === id && document.body.dataset.workspaceStage === 'inventory' && document.activeElement === document.body) $('analyzeBtn').focus({preventScroll: true});
  }
}
$('rangeAddPage').onclick = $('addPageBtn').onclick = () => $('pageDialog').showModal();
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
      if (scratchProject()) {
        project.analysis.inventory_confirmed = false;
        project.plan_run = null;
        location.hash = 'inventory';
      }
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
    const pages = project.pages.filter(page => page.id && page.selected);
    const fromDocs = pages.find(page => page.id === briefFocus.get(project.id));
    const recommended = pages.find(page => page.recommended && page.document?.trim());
    picker.value = (fromDocs || recommended || (pages.length === 1 ? pages[0] : undefined))?.id || '';
    if (previous && !picker.value) $('designTargetRecommendation').textContent = tr('原目标已不在当前范围。请返回调整范围，或明确更换目标。', 'Previous target is outside the current scope. Adjust scope or explicitly choose another target.');
  }
  picker.disabled = !picker.value;
  if (previous !== picker.value) $('designNotes').value = project.pages.find(page => page.id === picker.value)?.design_notes || '';
  const targetPage = project.pages.find(page => page.id === picker.value);
  $('designTargetName').textContent = targetPage?.title || tr('尚未选择内容单元', 'No content unit selected');
  $('designTargetRecommendation').textContent = targetPage?.recommended ? tr('★ AI 推荐目标 · 可随时更换', '★ AI-recommended target · change any time') : targetPage ? tr('当前设计范围中的目标', 'Target in the current scope') : previous ? tr('原目标已不在当前范围。请返回调整范围，或明确更换目标。', 'Previous target is outside the current scope. Adjust scope or explicitly choose another target.') : tr('尚无 AI 推荐目标；请先完成文档并明确选择目标。', 'No AI-recommended target yet. Complete briefs and explicitly choose a target.');
  const queue = $('designQueueTargets');
  queue.replaceChildren(...imagePlanFor(project).map(row => node('li', row.title)));
  if (findArtifact(referenceId)?.page_id !== picker.value) referenceId = undefined;
  if (!picker.value) setDesignInspector(false);
  clearPrompt();
  renderArtifacts();
}
let designTargetTrigger;
function openDesignTargetChoices() {
  designTargetTrigger = $('changeDesignTarget');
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
$('designTargetDialog').addEventListener('close', () => {
  if (designTargetTrigger?.isConnected) designTargetTrigger.focus();
  designTargetTrigger = undefined;
});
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
  if ($('designNotes').dataset.pageId && $('designNotes').dataset.pageId !== id && !$('saveDesignNotes').hidden && !window.confirm(tr('本页要求尚未保存，放弃修改并切换页面？', 'Discard unsaved page requirements and switch pages?'))) return;
  if (!preserveOverview) overview = false;
  if ($('designNotes').dataset.pageId !== id) {
    compareDesignId = undefined;
    for (const noticeId of ['designImportFeedback', 'designApprovalFeedback']) implementationText(noticeId, '');
  }
  $('designTarget').value = id;
  if ($('designNotes').dataset.pageId !== id) {
    $('designNotes').value = project.pages.find(page => page.id === id)?.design_notes || '';
    referenceId = undefined;
    designScenario = 'auto';
    designMode = 'create';
    $('designModeCreate').checked = true;
    $('designModeRefine').checked = false;
    clearDesignDirections();
    reviewedDesignId = undefined;
  }
  $('designFeedback').classList.add('hidden');
  renderDesignTargets();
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
$('designModeRefine').onchange = () => { if ($('designModeRefine').disabled) return; setDesignMode('refine'); };
function clearDesignDirections() {
  directionContext++;
  $('designDirectionChoices').replaceChildren(node('legend', tr('选择一个设计方向', 'Choose a design direction')));
  $('designDirectionsStatus').textContent = '';
}
function setDesignScenario(scenario) {
  if (scenario !== designScenario) clearDesignDirections();
  designScenario = scenario;
  const iterate = scenario === 'iterate';
  $('designScenarioNew').checked = !iterate;
  $('designScenarioIterate').checked = iterate;
  $('designDirectionChoices').hidden = iterate;
  $('generateDesignDirections').hidden = iterate;
}
$('designScenarioNew').onchange = () => { setDesignScenario('new'); setDesignMode('create'); };
$('generateDesignDirections').onclick = () => run($('generateDesignDirections'), async () => {
  const pageId = $('designTarget').value;
  if (!pageId || !project?.pages.find(page => page.id === pageId)?.document?.trim()) throw new Error(tr('请先选择目标页面并保存页面简报。', 'Select a target page and save its brief first.'));
  implementationText('designDirectionsStatus', tr('正在生成 2–3 个设计方向…', 'Generating 2–3 design directions…'));
  const controller = new AbortController();
  generationAbort = controller;
  const context = directionContext;
  const directionsStarted = Date.now();
  clearTimeout(directionWaitTimeout);
  const waitTimeout = setTimeout(() => { if (generationAbort === controller) startLongWait('design-directions', directionsStarted); }, 300000);
  directionWaitTimeout = waitTimeout;
  let result;
  try {
    result = await api(`/projects/${enc(project.id)}/design-directions`, {...json('POST', {page_id: pageId, language}), signal: controller.signal});
  } catch (error) {
    if (context !== directionContext) return;
    throw error;
  } finally {
    clearTimeout(waitTimeout);
    if (directionWaitTimeout === waitTimeout) directionWaitTimeout = undefined;
    if (generationAbort === controller) generationAbort = undefined;
    if (longWaitKind === 'design-directions') stopLongWait();
  }
  if (context !== directionContext) return;
  const choices = $('designDirectionChoices');
  choices.replaceChildren(node('legend', tr('选择一个 AI 设计方向', 'Choose an AI design direction')));
  result.directions.forEach((direction, index) => {
    const label = node('label', '', 'design-direction-option');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'designDirection'; radio.value = direction.prompt; radio.checked = index === 0;
    label.append(radio, node('span', `${direction.name} · ${direction.style}\n${direction.layout}\n${tr('适合：', 'Suitable for: ')}${direction.suitable_for}`));
    choices.append(label);
  });
  choices.hidden = false;
  choices.onchange = renderAvailability;
  renderAvailability();
  implementationText('designDirectionsStatus', tr('方向已生成。选定后再生成完整设计稿。', 'Directions are ready. Select one before generating the full design.'));
});
$('designScenarioIterate').onchange = () => { setDesignScenario('iterate'); setDesignMode($('designModeRefine').disabled ? 'create' : 'refine'); };
function queueRules() {
  const state = designRulesSave;
  ruleDraftProject = project.id;
  state.dirty = true;
  $('designRulesFeedback').classList.remove('hidden');
  $('designRulesFeedback').textContent = tr('有改动', 'Changed');
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    if (state === designRulesSave) persistDesignRules().catch(() => {});
  }, 450);
}
$('designStrictness').onchange = $('preservationRules').oninput = $('creativeFreedom').oninput = queueRules;
$('retryDesignRules').onclick = () => persistDesignRules().catch(() => {});
async function persistDesignRules() {
  if (!project?.id || !project.analysis) return;
  const id = project.id;
  if (designRulesSave.projectId !== id) {
    designRulesSave = {projectId: id, pending: undefined, inFlight: false, revision: 0};
  }
  const saveState = designRulesSave;
  clearTimeout(saveState.timer);
  if (saveState.inFlight) return saveState.inFlight;
  if (!saveState.dirty) return;
  saveState.inFlight = flushRules(saveState, id);
  try { await saveState.inFlight; }
  finally { saveState.inFlight = null; }
}
async function flushRules(saveState, id) {
  while (saveState.dirty && designRulesSave === saveState) {
    saveState.dirty = false;
    $('designRulesFeedback').textContent = tr('正在保存', 'Saving');
    try {
      const rules = await api(`/projects/${enc(id)}/design-rules`, json('PATCH', {
        preservation_rules: $('preservationRules').value.split(/\n/).map(value => value.trim()).filter(Boolean),
        creative_freedom: $('creativeFreedom').value.trim(), strictness: $('designStrictness').value,
      }));
      if (designRulesSave !== saveState || project?.id !== id) return;
      if (!saveState.dirty) {
        Object.assign(project.analysis, {preservation_rules: rules.preservation_rules, design_strictness: rules.design_strictness, creative_freedom: $('creativeFreedom').value.trim()});
        ruleDraftProject = undefined;
        $('designRulesFeedback').textContent = tr('已保存', 'Saved');
        $('retryDesignRules').hidden = true;
      }
    } catch (error) {
      if (designRulesSave !== saveState || project?.id !== id) return;
      if (saveState.dirty) continue;
      saveState.dirty = true;
      $('designRulesFeedback').closest('details').open = true;
      notice($('designRulesFeedback'), tr('未保存 · 请重试', 'Not saved · Retry'));
      $('retryDesignRules').hidden = false;
      throw error;
    }
  }
}

function designPayload() {
  const direction = designScenario === 'new' ? document.querySelector('input[name=designDirection]:checked')?.value || '' : '';
  const scenario = designScenario === 'iterate' ? 'Iteration mode: redesign the selected existing page while preserving its specified existing elements and interactions; modify only the selected page or region.' : 'New design mode: create a coherent page from the selected direction.';
  const preservation = $('preservationRules').value.trim();
  const freedom = $('creativeFreedom').value.trim();
  const prompt = [scenario, direction && `Design direction: ${direction}`, preservation && `Preservation rules: ${preservation}`, freedom && `Creative freedom: ${freedom}`, $('designNotes').value.trim()].filter(Boolean).join('\n\n');
  return {project_id: project.id, page_id: $('designTarget').value, prompt, ...(designMode === 'refine' && referenceId ? {base_artifact_id: referenceId} : {})};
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
function previewImage(artifact, title, review = false, magnify = false) {
  const previewDialog = $('imageDialog');
  previewDialog.dataset.reviewPreview = String(magnify);
  $('reviewImageTools').hidden = !magnify;
  $('imagePreviewFrame').tabIndex = magnify ? 0 : -1;
  $('imagePreviewFrame').setAttribute('role', 'region');
  $('imagePreviewFrame').setAttribute('aria-labelledby', 'imageTitle');
  fitReviewImage();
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
  else if (document.body.dataset.workspaceStage === 'review') restoreDesignFocus(trigger, $('versionReviewTitle'));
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
  const decision = tr(`批准「${page.title}」的${version}作为实现参考？写回源码需要另行确认。`, `Approve ${version} of “${page.title}” as the implementation reference? Writing source requires separate confirmation.`);
  const reviewNotice = reviewRevision !== comparedRevision || page.document_stale
    ? tr('请先核对当前已保存的页面简报与共享设计方向。', 'Check the currently saved page brief and shared direction before approving.') : '';
  if (!await frontloomConfirm([decision, reviewNotice].filter(Boolean).join('\n\n'))) return false;
  const result = await submitDesignApproval(id, artifact.id, reviewRevision);
  if (project?.id !== id) return false;
  for (const item of pageDesigns(artifact.page_id)) item.approved = item.id === artifact.id;
  Object.assign(findArtifact(artifact.id) || artifact, result);
  clearPrompt();
  renderArtifacts();
  renderHandoff();
  notice($('designApprovalFeedback'), tr(`✓ 「${page.title}」· ${version}已批准为实现参考。`, `✓ “${page.title}” · ${version} approved as the implementation reference.`));
  updateBriefsNavigation();
  return true;
}
const pageDesigns = id => project.artifacts.filter(item => item.page_id === id);
const designVersionName = (item, items = pageDesigns(item.page_id)) => tr(`第 ${items.indexOf(item) + 1} 版`, `Version ${items.indexOf(item) + 1}`);
const designNeedsReview = item => Boolean(item && !isCurrentApproval(item) && (item.approved || (item.brief_revision != null && item.brief_revision !== designPage(item)?.brief_revision)));
const designVersionState = item => isCurrentApproval(item) ? tr('✓ 已批准', '✓ Approved')
  : designNeedsReview(item) ? tr('! 文档已更新 · 需重审', '! Brief updated · review again') : tr('◷ 待审', '◷ Pending review');
function designReviewBadge(item) {
  const badge = node('span', designVersionState(item), 'workspace-badge');
  badge.dataset.state = isCurrentApproval(item) ? 'ready' : 'attention';
  return badge;
}
function designCanApprove(item) {
  if (!item || item.page_id !== $('designTarget').value) return false;
  const page = designPage(item);
  return Boolean(page?.selected && page.document?.trim() && pageDesigns(page.id).at(-1)?.id === item.id && !isCurrentApproval(item));
}
function updateReviewApproval(control, item) {
  const approved = item && pageDesigns(item.page_id).at(-1)?.id === item.id && isCurrentApproval(item);
  control.disabled = approvalBusy || !designCanApprove(item);
  control.setAttribute('aria-busy', String(approvalBusy));
  control.textContent = approved ? tr('✓ 此版本已批准', '✓ This version is approved')
    : tr('批准此版本作为实现参考', 'Approve this version as implementation reference');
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
  const firstPending = pages.find(page => !handoffApproval(page));
  const next = $('designNextLink');
  implementationText('designNextTitle', tr('下一步', 'Next step'));
  implementationText('designNextHelp', !pages.length
    ? tr('尚无选中的内容单元。请先返回内容单元盘点并选择设计范围。', 'No content units are selected. Return to inventory and choose a design scope first.')
    : canPlan
      ? tr(`已确认 ${approved}/${pages.length} 个内容单元的最新版。进入写回页只打开入口，不会生成代码或修改文件。`, `${approved}/${pages.length} latest designs are approved. Opening the write-back stage does not generate code or modify files.`)
      : tr(`已确认 ${approved}/${pages.length}。${firstPending.document?.trim() ? `「${firstPending.title}」的最新版尚未确认。` : `「${firstPending.title}」尚无可确认的设计稿。`}请继续审阅后再进入写回。`, `${approved}/${pages.length} approved. ${firstPending.document?.trim() ? `The latest design for “${firstPending.title}” is not approved.` : `“${firstPending.title}” has no design to approve yet.`} Continue review before entering write-back.`));
  next.hidden = !pages.length || (!canPlan && stage === 'review');
  next.href = canPlan ? '#implementation' : '#design-review';
  implementationText('designNextLink', canPlan ? tr('前往代码方案 →', 'Open code proposal →') : tr('继续审阅 →', 'Continue review →'));
  next.onclick = canPlan || !pages.length ? null : event => {
    event.preventDefault();
    if (location.hash === '#design-review') focusDesignRoute();
    else location.hash = 'design-review';
  };
  $('designExportApproved').hidden = !approved;
  if (project && projectSourceState(project) !== 'readable') {
    implementationText('designNextHelp', tr(`已批准 ${approved}/${pages.length} 页。`, `${approved}/${pages.length} approved. `) + deliveryGuide());
    if (canPlan) implementationText('designNextLink', tr('前往交付 →', 'Open delivery →'));
  }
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
  if (!page) list.closest('details').open = true;
  list.replaceChildren();
  $('designPageCount').textContent = tr(`共 ${pages.length} 个内容单元`, `${pages.length} ${pages.length === 1 ? 'content unit' : 'content units'}`);
  if (!pages.length) list.append(node('li', tr('请先在 02 勾选设计内容单元。', 'Select content units in step 02 first.'), 'design-help'));
  for (const entry of pages) {
    const items = pageDesigns(entry.id);
    const hasBrief = Boolean(entry.document?.trim());
    const state = !hasBrief ? tr('缺少文档', 'Brief needed') : items.length ? designVersionState(items.at(-1)) : tr('无设计稿', 'No designs');
    const icon = node('span', '▤', 'design-page-icon');
    icon.setAttribute('aria-hidden', 'true');
    const label = entry === page ? tr(`${entry.title} · 当前目标`, `${entry.title} · Current target`) : entry.title;
    list.append(designChoice(label, state, () => selectDesignTarget(entry.id), `page:${entry.id}`, entry === page, icon));
  }
  const choices = $('designVersionList');
  choices.replaceChildren();
  if (!versions.length) choices.append(node('li', page ? tr('当前模板暂无设计稿。', 'No designs for the current template.') : tr('请先选择目标模板。', 'Choose a target template first.'), 'design-help'));
  for (const item of [...versions].reverse()) {
    const name = designVersionName(item, versions);
    const thumb = node('img', '');
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.src = imageURL(item);
    const row = node('li', '', 'design-version-row');
    row.dataset.preview = String(item === selected);
    const copy = node('div', '', 'design-version-copy');
    copy.append(node('strong', name, 'design-version-number'), node('p', page.title, 'design-help'));
    const metadata = reviewMetadata(item);
    if (metadata) copy.append(node('small', metadata, 'design-version-meta'));
    copy.append(designReviewBadge(item));
    if (item === selected) copy.append(node('span', tr('◎ 当前预览', '◎ Current preview'), 'workspace-badge'));
    const open = node('button', tr('预览', 'Preview'), 'quiet workspace-control');
    open.type = 'button';
    open.dataset.designFocus = `version:${item.id}`;
    open.setAttribute('aria-label', tr(`预览 ${page.title} · ${name}`, `Preview ${page.title} · ${name}`));
    open.setAttribute('aria-pressed', String(item === selected));
    open.onclick = () => {
      if (overview) {
        overview = false;
        singleDesign = true;
      }
      selectReviewVersion(item);
    };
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
  approval.hidden = !latest || selected === latest;
  approval.dataset.approved = String(Boolean(selected && isCurrentApproval(selected)));
  if (latest && selected !== latest) {
    const open = node('button', tr('切换到最新版', 'Select latest'), 'quiet workspace-control');
    open.type = 'button';
    open.dataset.designFocus = 'latest';
    open.onclick = () => { selectReviewVersion(latest); $('designPreviewBtn').focus({preventScroll: true}); };
    approval.append(open);
  }
  implementationText('designCurrentTitle', page ? tr(`当前目标模板：${page.title}`, `Current template: ${page.title}`) : tr('尚未选择目标模板', 'No target template selected'));
  $('designTargetPath').hidden = !page?.path;
  implementationText('designTargetPath', page?.path || '');
  const savedInput = (available, dirty) => {
    if (!available) return dirty ? tr('● 有草稿，尚需保存', '● Draft needs saving') : tr('○ 尚未保存', '○ Not saved');
    return dirty ? tr('● 有未保存的修改；设计使用已保存内容', '● Unsaved changes; design uses saved inputs') : tr('✓ 已保存', '✓ Saved');
  };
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
  if (page?.document_stale) {
    $('designPageInput').append(tr(' · 请对照源码复核', ' · Check against the source'));
  }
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
    row.append(button(tr('预览', 'Preview'), () => previewImage(item, `${title} · ${item.id}`, false, document.body.dataset.workspaceStage === 'review'), 'quiet workspace-control'));
    const select = document.createElement('fieldset');
    select.className = 'orphan-design-targets';
    select.setAttribute('aria-label', tr(`将「${title}」关联到内容单元`, `Link “${title}” to a page`));
    select.append(node('legend', tr('所属内容单元', 'Destination content unit')));
    for (const page of targets) {
      const option = node('label', '', 'orphan-design-target');
      const radio = document.createElement('input'); radio.type = 'radio'; radio.name = `orphan-target-${item.id}`; radio.value = page.id;
      option.append(radio, node('span', page.title));
      if (page.path) option.append(node('code', page.path));
      select.append(option);
    }
    const label = select;
    const link = node('button', tr('重新关联', 'Relink'), 'quiet workspace-control');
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
      select.disabled = link.disabled = true;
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
        implementationText('designLinkResult', tr(`已关联到「${target.title}」，尚未批准。`, `Linked to “${target.title}” · approval pending.`));
        const stage = document.body.dataset.workspaceStage;
        if (restore && stage === 'review') $('reviewVersionsTitle').focus({preventScroll: true});
        else if (restore && stage === 'design') $('designHint').focus({preventScroll: true});
      } catch (error) {
        if (project === owner) {
          implementationText('designLinkFeedback', tr(`重新关联失败：${error.message}`, `Relinking failed: ${error.message}`));
          link.textContent = tr('重试关联', 'Retry relinking');
        }
      } finally {
        orphanLinks.delete(item);
        if (link.isConnected) select.disabled = link.disabled = false;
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
  if (ruleDraftProject && ruleDraftProject !== project?.id) {
    ruleDraftProject = undefined;
    $('designRulesFeedback').textContent = '';
    $('retryDesignRules').hidden = true;
  }
  if (!ruleDraftProject && !['preservationRules', 'creativeFreedom', 'designStrictness'].includes(document.activeElement?.id)) {
    $('preservationRules').value = (project?.analysis?.preservation_rules ?? page?.preservation_rules ?? []).join('\n');
    $('creativeFreedom').value = project?.analysis?.creative_freedom || '';
    $('designStrictness').value = project?.analysis?.design_strictness || 'standard';
  }
  $('canvasInspectorTitle').textContent = page ? tr(`当前内容单元设置：${page.title}`, `Content-unit settings: ${page.title}`) : tr('当前内容单元设置', 'Current content-unit settings');
  const alternatives = [...versions].reverse().filter(item => item !== selected);
  const compared = alternatives.find(item => item.id === compareDesignId) || alternatives[0];
  const compare = !overview && !singleDesign && Boolean(compared);
  const mode = overview ? 'overview' : compare ? 'compare' : 'single';
  $('canvasPanel').dataset.view = mode;
  const onCanvas = overview ? pages.map(entry => ({entry, artifact: pageDesigns(entry.id).at(-1)}))
    : (compare ? [selected, compared] : [selected].filter(Boolean)).map(artifact => ({entry: page, artifact}));
  $('canvasOverview').classList.toggle('hidden', pages.length < 2);
  $('canvasCompare').hidden = true;
  for (const id of ['designCompareFromList', 'designCompareFromDecision']) {
    const control = $(id);
    control.hidden = !compared;
    control.setAttribute('aria-pressed', String(compare));
    implementationText(id, compare ? tr('退出比较', 'Exit comparison') : tr('比较版本', 'Compare versions'));
  }
  $('canvasSingle').hidden = !selected || mode === 'single';
  for (const [id, active] of [['canvasCompare', compare], ['canvasSingle', mode === 'single' && Boolean(selected)], ['canvasOverview', overview]]) {
    $(id).setAttribute('aria-pressed', String(active));
  }
  $('designCompareField').hidden = !compare;
  const comparePicker = $('designCompareWith');
  comparePicker.replaceChildren(...alternatives.map(item => new Option(designVersionName(item, versions), item.id)));
  if (compared) comparePicker.value = compared.id;
  $('designCompareOptions').replaceChildren(...alternatives.map(item => {
    const option = node('button', designVersionName(item, versions), 'quiet workspace-control design-compare-option');
    option.type = 'button';
    option.dataset.designFocus = `compare:${item.id}`;
    option.setAttribute('aria-controls', 'artifactGrid');
    option.setAttribute('aria-pressed', String(item.id === compared?.id));
    option.onclick = () => {
      comparePicker.value = item.id;
      comparePicker.onchange();
    };
    return option;
  }));
  implementationText('designCompareHelp', page && !overview && !compared ? (selected
    ? tr('当前只有一个版本。生成或导入新稿后即可比较。', 'There is only one version. Generate or import another to compare.')
    : tr('生成或导入至少两个版本后即可比较。', 'Generate or import at least two versions to compare.')) : '');
  for (const id of ['canvasPan', 'canvasZoomOut', 'canvasZoomIn', 'canvasFit', 'canvasFitCurrent']) $(id).disabled = !onCanvas.length;
  $('canvasEmpty').classList.toggle('hidden', Boolean(onCanvas.length));
  if (pages.length) implementationText('canvasEmptyMessage', page
    ? designApprovalHelp(undefined)
    : tr('请在「设计范围」中选择要查看的模板。', 'Choose a template to view under Design scope.'));
  const count = onCanvas.filter(item => item.artifact).length;
  const hint = overview ? tr(`多内容单元画布 · ${count}/${pages.length} 个内容单元有设计稿`, `Multi-unit canvas · ${count}/${pages.length} content units have designs`)
    : page ? (compare
      ? tr(`${page.title} · ${designVersionName(selected)}（当前预览）与 ${designVersionName(compared)}`, `${page.title} · ${designVersionName(selected)} (current preview) vs ${designVersionName(compared)}`)
      : selected ? tr(`当前预览：${page.title} · ${designVersionName(selected)}`, `Current preview: ${page.title} · ${designVersionName(selected)}`)
        : tr(`${page.title} · 暂无设计稿`, `${page.title} · No design drafts`))
      : tr('请先选择已保存功能文档的内容单元。', 'Choose a content unit with a saved brief first.');
  if ($('designHint').textContent !== hint) $('designHint').textContent = hint;
  const checkStatus = page?.self_check_status || (selected ? 'pending_review' : '');
  const statusLabel = checkStatus === 'passed' ? tr('自检通过', 'Self-check passed') : checkStatus === 'conflict' ? tr('有冲突待裁决', 'Conflict needs a decision') : selected ? tr('待验收', 'Awaiting review') : '';
  $('designSelection').dataset.acceptance = checkStatus;
  const selection = selected && designNeedsReview(selected)
    ? tr(`${designVersionName(selected, versions)} · 基于旧文档，需复核后再确认。`, `${designVersionName(selected, versions)} · Based on older briefs; review before approving.`)
    : designApprovalHelp(selected);
  if ($('designSelection').textContent !== selection) $('designSelection').textContent = selection;
  if (statusLabel) $('designSelection').prepend(node('strong', `${statusLabel} · `, 'acceptance-status'));
  const reviewStatus = selected ? selected.self_check_status === 'passed' ? tr('自检通过', 'Self-check passed') : selected.self_check_status === 'conflict' ? tr('有冲突待裁决', 'Conflict needs a decision') : tr('待验收', 'Awaiting review') : '';
  if (page) page.acceptance_status = reviewStatus;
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
    if (artifact.has_prompt || artifact.prompt) {
      const owner = project.id;
      meta.append(button(tr('查看生成说明', 'View generation prompt'), async () => {
        const text = artifact.prompt || (await api(`/artifacts/${enc(owner)}/${enc(artifact.id)}/prompt`, {cache: 'no-store'})).prompt;
        if (project?.id === owner) showPrompt(text || tr('这份稿件的生成说明已缺失。', 'The generation prompt is unavailable.'));
      }));
    }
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
let reviewComparison;
let reviewZoom = 1;
const reviewDecisions = new Map();
const reviewVersionName = (item, versions) => `v${String(versions.indexOf(item) + 1).padStart(2, '0')}`;
const reviewBriefVersion = revision => Number.isInteger(revision) && revision >= 0 ? `r${String(revision).padStart(2, '0')}` : typeof revision === 'string' && revision.trim() ? revision : '—';

function reviewContext() {
  const page = project?.pages.find(item => item.selected && item.id === $('designTarget').value);
  const versions = page ? pageDesigns(page.id) : [];
  const candidate = versions.find(item => item.id === reviewedDesignId) || versions.at(-1);
  const approved = [...versions].reverse().find(item => item.approved === true);
  const key = page ? briefKey(project.id, page.id) : undefined;
  return {page, versions, candidate, approved, key};
}

function reviewMetadata(item) {
  const source = item.source === 'import' ? tr('导入', 'Imported') : ['generated', 'generate'].includes(item.source) ? tr('生成', 'Generated') : '';
  const time = typeof item.created_at === 'string' && Number.isFinite(Date.parse(item.created_at)) ? new Date(item.created_at).toLocaleString(tr('zh-CN', 'en')) : '';
  return [source, time].filter(Boolean).join(' · ');
}

function reviewStatus(item) {
  if (item.approved) return isCurrentApproval(item) ? tr('已批准', 'Approved') : tr('已批准 · 需复核', 'Approved · review needed');
  return tr('待审阅', 'Pending review');
}

function renderReviewFacts(id, facts) {
  const list = $(id);
  const signature = JSON.stringify(facts);
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren(...facts.map(([label, value, code]) => {
    const pair = node('div', '');
    const detail = node('dd', code ? '' : value);
    if (code) detail.append(node('code', value));
    pair.append(node('dt', label), detail);
    return pair;
  }));
}

function renderReviewChoices(context) {
  const {page, versions, candidate} = context;
  const list = $('reviewVersions');
  const signature = JSON.stringify([language, context.key, candidate?.id, approvalBusy, versions.map(item => [item.id, item.filename, reviewStatus(item), item.brief_revision, reviewMetadata(item)])]);
  if (list.dataset.signature === signature) return;
  const focused = list.contains(document.activeElement) ? document.activeElement.value : undefined;
  list.dataset.signature = signature;
  list.replaceChildren(...[...versions].reverse().map(item => {
    const row = node('label', '', 'review-version-choice');
    const radio = node('input', '');
    radio.type = 'radio';
    radio.name = 'reviewCandidate';
    radio.value = item.id;
    radio.checked = item === candidate;
    radio.disabled = approvalBusy;
    radio.setAttribute('aria-controls', 'reviewPreviews reviewDecision');
    radio.onchange = () => {
      if (!radio.checked || approvalBusy) return;
      if (reviewComparison?.id === item.id) reviewComparison.id = candidate.id;
      selectReviewVersion(item);
    };
    const thumbnail = node('img', '');
    thumbnail.alt = '';
    thumbnail.loading = 'lazy';
    thumbnail.onerror = () => { thumbnail.removeAttribute('src'); };
    thumbnail.src = imageURL(item);
    const copy = node('span', '', 'review-version-copy');
    const version = reviewVersionName(item, versions);
    const status = node('span', reviewStatus(item), 'workspace-badge');
    if (isCurrentApproval(item)) status.dataset.state = 'ready';
    copy.append(node('code', version), status);
    if (item === candidate) copy.append(node('small', tr('正在查看', 'Viewing'), 'review-viewing'));
    const metadata = reviewMetadata(item);
    if (metadata) copy.append(node('small', metadata));
    if (item.brief_revision != null) copy.append(node('small', tr(`简报 ${reviewBriefVersion(item.brief_revision)}`, `Brief ${reviewBriefVersion(item.brief_revision)}`)));
    row.append(radio, thumbnail, copy);
    return row;
  }));
  if (focused) [...list.querySelectorAll('input')].find(radio => radio.value === focused && !radio.disabled)?.focus({preventScroll: true});
}

function reviewFigure(item, context, comparison) {
  const version = reviewVersionName(item, context.versions);
  const role = comparison ? tr('对照', 'Comparison') : tr('当前候选', 'Current candidate');
  const caption = tr(`${role}：${version}`, `${role}: ${version}`);
  const title = `${context.page.title} · ${caption}`;
  const figure = node('figure', '');
  const heading = node('figcaption', '');
  heading.append(`${role}${tr('：', ': ')}`, node('code', version));
  const image = node('img', '');
  image.alt = title;
  const open = node('button', '', 'image-button review-image-button');
  open.type = 'button';
  open.setAttribute('aria-label', tr(`放大预览 ${title}`, `Enlarge ${title}`));
  open.setAttribute('aria-haspopup', 'dialog');
  const url = imageURL(item);
  open.onclick = () => previewImage(item, title, false, true);
  const failure = node('div', '', 'review-image-error');
  failure.hidden = true;
  const status = node('p', '');
  status.setAttribute('role', 'status');
  const retry = node('button', tr('重试加载图片', 'Retry image'), 'quiet workspace-control');
  retry.type = 'button';
  retry.setAttribute('aria-label', tr(`重试加载 ${title}`, `Retry loading ${title}`));
  retry.onclick = () => {
    retry.disabled = true;
    status.textContent = tr('正在重新加载图片…', 'Reloading image…');
    image.src = `${url}?retry=${Date.now()}`;
  };
  image.onerror = () => {
    const focused = document.activeElement === open;
    open.hidden = true;
    failure.hidden = false;
    retry.disabled = false;
    status.textContent = tr(`无法加载 ${version} 的预览。`, `Could not load the ${version} preview.`);
    if (focused) retry.focus({preventScroll: true});
  };
  image.onload = () => {
    const focused = !failure.hidden && (document.activeElement === retry || document.activeElement === document.body && retry.disabled && figure.isConnected);
    open.hidden = false;
    failure.hidden = true;
    retry.disabled = false;
    if (focused) open.focus({preventScroll: true});
  };
  open.append(image);
  failure.append(status, retry);
  figure.append(heading, open, failure);
  image.src = url;
  return figure;
}

function renderVersionReview() {
  if (document.body.dataset.workspaceStage !== 'review') return;
  const context = reviewContext();
  const {page, versions, candidate, approved, key} = context;
  const loading = projectConnecting || (!project && specStartup === 'loading');
  const loadError = !project && !loading && (specStartup === 'error' || ['error', 'outside', 'source-error'].includes(projectRequest?.state));
  const ready = Boolean(candidate && !loading);
  const version = ready ? reviewVersionName(candidate, versions) : '';
  $('reviewContext').hidden = !page;
  implementationText('reviewPageName', page?.title || '');
  implementationText('reviewPagePath', page?.path || '');
  $('reviewPagePath').hidden = !page?.path;
  implementationText('reviewCurrentVersion', version || '—');
  implementationText('reviewApprovedVersion', approved ? reviewVersionName(approved, versions) : tr('无', 'None'));
  const placeholder = $('reviewLoadState');
  placeholder.hidden = ready;
  $('reviewLoadMessage').dataset.state = loadError ? 'error' : '';
  implementationText('reviewLoadMessage', ready ? '' : loading ? tr('正在加载设计版本…', 'Loading design versions…')
    : loadError ? tr(`无法读取设计版本。${projectRequest?.error || ''}`, `Could not load design versions. ${projectRequest?.error || ''}`)
      : !project ? tr('请先接入项目以查看设计版本。', 'Connect a project to view its designs.')
        : page ? tr('此页面还没有设计版本。', 'This page has no design versions yet.') : tr('尚未选择审阅页面。', 'Choose a page to review.'));
  $('reviewRetryLoad').hidden = !loadError;
  const recovery = $('reviewRecovery');
  recovery.hidden = loading || ready;
  recovery.href = project ? '#design' : '#setup';
  implementationText(recovery.id, !project ? tr('前往项目接入', 'Go to Setup') : page ? tr('返回画布生成或导入', 'Generate or import on the canvas') : tr('返回画布选择页面', 'Choose a page on the canvas'));
  renderReviewChoices(loading ? {...context, versions: [], candidate: undefined} : context);
  const options = versions.filter(item => item !== candidate).reverse();
  const comparing = ready && options.length > 0 && reviewComparison?.key === key;
  const comparison = comparing ? options.find(item => item.id === reviewComparison.id) || options[0] : undefined;
  const toggle = $('reviewCompareToggle');
  toggle.hidden = !ready;
  toggle.disabled = approvalBusy || !options.length;
  toggle.setAttribute('aria-pressed', String(Boolean(comparison)));
  implementationText(toggle.id, comparison ? tr('退出比较', 'Exit comparison') : tr('比较版本', 'Compare versions'));
  implementationText('reviewCompareHint', ready && !options.length ? tr('至少需要两个同页版本。', 'Comparison requires two versions of the same page.') : '');
  setReviewFit($('reviewPreviews').dataset.fit === 'width');
  $('reviewCompareField').hidden = !comparison;
  const picker = $('reviewCompareVersion');
  const optionsKey = JSON.stringify([key, options.map(item => item.id), candidate?.id]);
  if (picker.dataset.options !== optionsKey) {
    picker.dataset.options = optionsKey;
    picker.replaceChildren(...options.map(item => new Option(reviewVersionName(item, versions), item.id)));
  }
  if (comparison) picker.value = comparison.id;
  picker.disabled = approvalBusy;
  const previews = $('reviewPreviews');
  previews.hidden = $('reviewPreviewActions').hidden = $('reviewDetails').hidden = !ready;
  const signature = JSON.stringify([language, key, ready && page.title, ready && candidate.id, ready && candidate.filename, version, comparison?.id, comparison?.filename]);
  if (previews.dataset.signature !== signature) {
    previews.dataset.signature = signature;
    previews.replaceChildren(...(ready ? [...(comparison ? [reviewFigure(comparison, context, true)] : []), reviewFigure(candidate, context, false)] : []));
  }
  $('reviewUnlinked').hidden = !project || $('orphanDesignArchive').classList.contains('hidden');
  $('reviewDecision').hidden = !ready;
  if (ready) renderReviewDecision(context, version);
}

function renderReviewDecision({page, candidate, approved, versions, key}, version) {
  const decision = reviewDecisions.get(key);
  const savedBrief = Boolean(page.document?.trim());
  const draftBasis = reviewBriefVersion(candidate.brief_revision);
  const currentBasis = savedBrief ? reviewBriefVersion(page.brief_revision) : '—';
  const comparable = draftBasis !== '—' && currentBasis !== '—';
  const mismatch = comparable && candidate.brief_revision !== page.brief_revision;
  const currentApproval = isCurrentApproval(candidate);
  const latest = versions.at(-1);
  implementationText('reviewDecisionTitle', `${page.title} · ${version}`);
  renderReviewFacts('reviewBasis', [[tr('稿件依据', 'Draft brief'), draftBasis, true], [tr('当前简报', 'Current brief'), currentBasis, true]]);
  const metadata = reviewMetadata(candidate);
  renderReviewFacts('reviewVersionFacts', [
    [tr('页面', 'Page'), page.title], [tr('版本', 'Version'), version, true], [tr('状态', 'Status'), reviewStatus(candidate)],
    ...(metadata ? [[tr('来源及时间', 'Origin and time'), metadata]] : []),
    ...(candidate.reviewed_revision != null ? [[tr('批准时核对的简报', 'Brief reviewed at approval'), reviewBriefVersion(candidate.reviewed_revision), true]] : []),
  ]);
  $('reviewBasisNote').dataset.state = mismatch ? 'mismatch' : '';
  implementationText('reviewBasisNote', !comparable ? tr('无法核对简报版本。', 'Brief revisions could not be verified.')
    : mismatch ? tr(`此稿依据 ${draftBasis}，当前简报为 ${currentBasis}。请先核对变化。`, `This draft used ${draftBasis}. Review the changes in the current brief, ${currentBasis}.`)
      : tr('稿件依据与当前简报版本一致。', 'The draft and current brief revisions match.'));
  const uncertain = decision?.state === 'unknown';
  const submitting = approvalBusy && decision?.state === 'busy';
  const sourceReadable = projectSourceState(project) === 'readable';
  const remaining = handoffPages().filter(item => !handoffApproval(item));
  const replace = approved && approved !== candidate ? reviewVersionName(approved, versions) : '';
  const help = submitting ? '' : uncertain ? tr('请重新核对批准记录。', 'Recheck the approval record.')
    : !savedBrief ? tr('请先在文档阶段保存本页简报。', 'Save this page brief in Docs first.')
      : currentApproval ? !sourceReadable ? tr('准备方案前，请在接入阶段核对源码读取权限。', 'Check source readability in Setup before preparing a proposal.')
        : remaining.length ? tr(`请先批准这些页面的最新版：${remaining.map(item => item.title).join('、')}。`, `Approve the latest versions for: ${remaining.map(item => item.title).join(', ')}.`)
          : tr('进入代码方案后，由你另行启动生成。', 'Start generation separately in Code proposal.')
        : candidate !== latest ? tr(`当前批准流程要求最新版。请选择 ${reviewVersionName(latest, versions)}。`, `The approval workflow requires the latest version. Select ${reviewVersionName(latest, versions)}.`)
          : replace ? tr(`批准后，${version} 将替换 ${replace} 作为本页的实现依据。`, `Approval replaces ${replace} with ${version} as this page’s implementation reference.`)
            : tr('批准将此版本设为本页实现依据。代码方案和写回各有独立操作。', 'Approval sets this version as the implementation reference. Proposal generation and write-back have separate controls.');
  implementationText('reviewDecisionHelp', help);
  if (decision?.state === 'success' && !versions.some(item => item.id === decision.itemId && item.approved)) reviewDecisions.delete(key);
  implementationText('reviewReceipt', submitting ? tr(`正在批准 ${decision.version}…`, `Approving ${decision.version}…`)
    : decision?.state === 'success' && reviewDecisions.has(key) ? tr(`已批准 ${decision.version}。`, `${decision.version} approved.`) : '');
  implementationText('reviewApprovalError', !submitting && (uncertain || decision?.state === 'failed' && decision.itemId === candidate.id) ? decision.reason : '');
  const approve = $('reviewApprove');
  approve.hidden = currentApproval && !uncertain;
  approve.disabled = approvalBusy || (!uncertain && !designCanApprove(candidate));
  approve.setAttribute('aria-busy', String(submitting));
  implementationText(approve.id, submitting ? tr(`正在批准 ${decision.version}…`, `Approving ${decision.version}…`)
    : uncertain ? tr('重新核对批准记录', 'Recheck approval record')
      : decision?.state === 'failed' && decision.itemId === candidate.id ? tr(`重试批准 ${version}`, `Retry approving ${version}`)
        : tr(`批准 ${version} 作为实现依据`, `Approve ${version} for implementation`));
  const exportOnly = !sourceReadable && currentApproval;
  const nextPage = remaining[0];
  $('reviewContinue').hidden = !currentApproval || !nextPage || uncertain;
  if (nextPage) {
    const hasDesign = pageDesigns(nextPage.id).length;
    implementationText('reviewContinue', hasDesign ? tr(`继续审阅「${nextPage.title}」`, `Review ${nextPage.title}`) : tr(`设计「${nextPage.title}」`, `Design ${nextPage.title}`));
    $('reviewContinue').onclick = () => {
      locateDesignPage(nextPage);
      if (!hasDesign && nextPage.document?.trim()) location.hash = 'design';
    };
  }
  if (exportOnly) {
    const count = handoffPages().length - remaining.length;
    implementationText('reviewPrepare', deliveryLabel(count, remaining.length));
    implementationText('reviewDecisionHelp', (remaining.length ? tr(`暂不包含：${remaining.map(p => p.title).join('、')}。`, `Excluded: ${remaining.map(p => p.title).join(', ')}. `) : '') + deliveryGuide());
  } else implementationText('reviewPrepare', tr('准备代码方案', 'Prepare code proposal'));
  $('reviewPrepare').hidden = !currentApproval || uncertain;
  $('reviewPrepare').disabled = approvalBusy || (!exportOnly && Boolean(remaining.length)) || project.analysis?.inventory_confirmed === false;
  $('reviewSetupLink').hidden = sourceReadable || scratchProject() || !currentApproval;
  const regeneration = $('reviewRegenerate');
  const failure = designFailures.get(page.id);
  const active = generating && designJob?.id === project.id && designJob.current === page.id;
  regeneration.hidden = !mismatch && !failure && !active;
  const generationBlock = regeneration.hidden ? '' : active || generating || submittingPlan || planActive(project.plan_run) || watchingPlan?.unknown || approvalBusy
    ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
    : !savedBrief || !project.analysis?.design_brief?.trim() ? tr('请先保存页面简报和共享设计方向。', 'Save the page brief and shared direction first.')
      : !serverModelConfigured('image') && !relayReady('image') ? tr('图片模型未就绪，请查看模型设置。', 'The image model is unavailable. Check Model settings.') : '';
  regeneration.disabled = Boolean(generationBlock);
  implementationText('reviewGenerationHelp', generationBlock);
  implementationText('reviewGenerationState', active ? $('generationProgressText').textContent : failure ? tr(`生成失败：${failure.reason}`, `Generation failed: ${failure.reason}`) : '');
}

function submitDesignApproval(projectId, itemId, revision, signal) {
  return api(`/artifacts/${enc(projectId)}/${enc(itemId)}/approve`, {
    ...json('POST', {brief_revision: revision}),
    signal,
  });
}

async function checkReviewApproval(projectId, decision) {
  const data = await api(`/projects/${enc(projectId)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
  if (String(data.id) !== String(projectId) || !Array.isArray(data.artifacts)) throw new Error(tr('批准记录不可用。', 'Approval records are unavailable.'));
  const records = data.artifacts.filter(item => item.page_id === decision.pageId);
  const saved = records.find(item => item.id === decision.itemId);
  if (!saved || typeof saved.approved !== 'boolean') throw new Error(tr('未找到可核查的版本记录。', 'No verifiable version record was found.'));
  if (project?.id === projectId) {
    for (const local of pageDesigns(decision.pageId)) {
      const record = records.find(item => item.id === local.id);
      if (!record || typeof record.approved !== 'boolean') continue;
      local.approved = record.approved;
      local.reviewed_revision = record.reviewed_revision;
    }
  }
  return saved.approved && (saved.reviewed_revision ?? saved.brief_revision) === decision.revision;
}

async function approveVersionFromReview() {
  const {page, candidate, approved, versions, key} = reviewContext();
  if (!candidate || approvalBusy) return;
  const projectId = project.id;
  let decision = reviewDecisions.get(key);
  const recheck = decision?.state === 'unknown';
  if (!recheck) {
    if (!designCanApprove(candidate)) return;
    const version = reviewVersionName(candidate, versions);
    const replace = approved && approved !== candidate ? reviewVersionName(approved, versions) : '';
    const action = tr(`批准「${page.title}」的 ${version} 作为实现依据？`, `Approve ${version} of “${page.title}” for implementation?`);
    const change = replace ? tr(`当前依据 ${replace} 将被替换。`, `This replaces the current reference, ${replace}.`) : '';
    if (!await frontloomConfirm([action, change, $('reviewBasisNote').textContent].filter(Boolean).join('\n\n'))) return;
    decision = {pageId: page.id, itemId: candidate.id, version, revision: page.brief_revision};
  }
  decision.state = 'busy';
  reviewDecisions.set(key, decision);
  approvalBusy = true;
  renderAvailability();
  try {
    let verified = false;
    if (!recheck) {
      const result = await submitDesignApproval(projectId, decision.itemId, decision.revision, AbortSignal.timeout(15000)).catch(error => {
        if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
        return undefined;
      });
      verified = result?.id === decision.itemId && result.page_id === decision.pageId && result.approved === true
        && (result.reviewed_revision ?? result.brief_revision) === decision.revision;
      if (verified && project?.id === projectId) {
        for (const item of pageDesigns(decision.pageId)) item.approved = item.id === decision.itemId;
        Object.assign(findArtifact(decision.itemId), result);
      }
    }
    if (!verified) {
      try {
        verified = await checkReviewApproval(projectId, decision);
      } catch (error) {
        decision.state = 'unknown';
        decision.reason = tr(`未能确认 ${decision.version} 的批准结果：${error.message}`, `Could not verify approval of ${decision.version}: ${error.message}`);
        return;
      }
    }
    decision.state = verified ? 'success' : 'failed';
    decision.reason = verified ? '' : tr(`批准未完成。记录未显示 ${decision.version} 已按提交的简报版本获批。`, `Approval did not complete. The record does not show ${decision.version} approved for the submitted brief revision.`);
  } catch (error) {
    decision.state = 'failed';
    decision.reason = tr(`批准 ${decision.version} 失败：${error.message}`, `Could not approve ${decision.version}: ${error.message}`);
  } finally {
    approvalBusy = false;
    if (project?.id === projectId) {
      renderArtifacts();
      renderHandoff();
      updateBriefsNavigation();
    }
    renderAvailability();
    if (document.body.dataset.workspaceStage === 'review' && reviewContext().key === key && document.activeElement === document.body) {
      const next = decision.state === 'success' ? $('reviewPrepare') : $('reviewApprove');
      (next.disabled || next.hidden ? $('reviewVersionsTitle') : next).focus({preventScroll: true});
    }
  }
}

$('reviewApprove').onclick = approveVersionFromReview;
$('reviewPrepare').onclick = () => {
  renderVersionReview();
  if ($('reviewPrepare').hidden || $('reviewPrepare').disabled) return;
  if (projectSourceState(project) !== 'readable') return downloadExport(true);
  location.hash = 'implementation';
};
$('reviewBriefLink').onclick = () => $('designBriefLink').click();
$('reviewCompareToggle').onclick = () => {
  const {key} = reviewContext();
  reviewComparison = reviewComparison?.key === key ? undefined : {key};
  renderVersionReview();
};
$('reviewCompareVersion').onchange = () => {
  if (!reviewComparison) return;
  reviewComparison.id = $('reviewCompareVersion').value;
  renderVersionReview();
};
$('reviewEnlarge').onclick = () => {
  const {page, candidate, versions} = reviewContext();
  if (candidate) previewImage(candidate, tr(`${page.title} · 当前候选：${reviewVersionName(candidate, versions)}`, `${page.title} · Current candidate: ${reviewVersionName(candidate, versions)}`), false, true);
};
$('reviewRegenerate').onclick = () => {
  const {page} = reviewContext();
  if (!page || $('reviewRegenerate').disabled) return;
  return generateDesign({project_id: project.id, page_id: page.id, prompt: page.design_notes || ''});
};
$('reviewRetryLoad').onclick = () => {
  specStartup = 'loading';
  renderVersionReview();
  return initializeWorkspace();
};

function fitReviewImage() {
  reviewZoom = 1;
  const image = $('largeImage');
  for (const property of ['width', 'max-width', 'max-height']) image.style.removeProperty(`--review-image-${property}`);
  $('imagePreviewFrame').scrollTo(0, 0);
  implementationText('reviewImageScale', tr('适配', 'Fit'));
  $('reviewImageOut').disabled = true;
  $('reviewImageIn').disabled = false;
}

function zoomReviewImage(direction) {
  const image = $('largeImage');
  if (!image.naturalWidth) return;
  const next = Math.max(1, Math.min(4, reviewZoom * (direction > 0 ? 1.25 : 0.8)));
  if (next < 1.01) { fitReviewImage(); return; }
  const fitted = Math.min(image.naturalWidth, $('imagePreviewFrame').clientWidth, innerHeight * 0.64 * image.naturalWidth / image.naturalHeight);
  reviewZoom = next;
  image.style.setProperty('--review-image-width', `${Math.round(fitted * reviewZoom)}px`);
  image.style.setProperty('--review-image-max-width', 'none');
  image.style.setProperty('--review-image-max-height', 'none');
  implementationText('reviewImageScale', `${Math.round(reviewZoom * 100)}%`);
  $('reviewImageOut').disabled = false;
  $('reviewImageIn').disabled = reviewZoom === 4;
}
$('reviewImageOut').onclick = () => zoomReviewImage(-1);
$('reviewImageIn').onclick = () => zoomReviewImage(1);
$('reviewImageFit').onclick = fitReviewImage;
$('imageDialog').addEventListener('keydown', event => {
  if ($('reviewImageTools').hidden || event.ctrlKey || event.metaKey || event.altKey) return;
  if (!['+', '=', '-', '−', '0'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === '0') fitReviewImage();
  else zoomReviewImage(['+', '='].includes(event.key) ? 1 : -1);
});
function setReviewFit(fitWidth) {
  $('reviewPreviews').dataset.fit = fitWidth ? 'width' : 'whole';
  const control = $('reviewFit');
  control.setAttribute('aria-pressed', String(fitWidth));
  implementationText(control.id, tr('适配宽度', 'Fit preview width'));
}

$('reviewFit').onclick = () => setReviewFit($('reviewPreviews').dataset.fit !== 'width');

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
    pages: pages.map(page => ({title: page.title, path: page.path, revision: page.brief_revision})),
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
function implementationPlanFacts() {
  const pages = handoffPages();
  const source = projectSourceState(project);
  const textReady = Boolean(config?.ai_configured || relayReady('text'));
  const imageReady = serverModelConfigured('image') || relayReady('image');
  const currentScope = implementationInputs().scope;
  const chosen = Boolean(pages.length && confirmedImplementationScopes.get(project?.id) === currentScope);
  const pending = pages.filter(page => !handoffApproval(page));
  const missing = pages.filter(page => !page.document?.trim());
  const stale = pages.filter(page => page.document?.trim() && page.document_stale);
  const dirty = pages.filter(page => briefDrafts.has(briefKey(project.id, page.id)));
  const issue = implementationGenerationIssue?.id === project?.id ? implementationGenerationIssue : undefined;
  const working = implementationBusy || Boolean(implementationLookup?.id === project?.id && implementationLookup) || projectConnecting;
  const updatingInputs = inventoryBusy() || pageSelectionBusy || approvalBusy || Boolean(briefWrite) || pageBriefBatchBusy || sharedBriefBusy || analysisAdding;
  const next = working || updatingInputs ? tr('请等待当前任务或材料更新结束。', 'Wait for the current task or input update to finish.')
    : issue?.kind === 'unknown' ? tr('请先查询后台任务，再决定是否重试。', 'Check the background task before retrying.')
      : !project ? tr('请先接入项目。', 'Connect a project first.')
        : !pages.length ? tr('请前往源码盘点与页面范围，选入代表模板。', 'Choose representative templates in Source inventory and page scope.')
          : !chosen ? tr('请先选择上方的实现目标。', 'Choose the implementation target above.')
            : source !== 'readable' ? tr('请前往工作区入口与项目接入，核对服务器目录和源码读取权限。', 'Verify source read access in Workspace and project setup.')
              : missing.length || stale.length ? tr('请补齐或复核页面简报。', 'Complete or review the page briefs.')
                : pending.length ? tr('请在设计稿版本审阅中批准对应页面的最新版。', 'Approve the latest versions in Design version review.')
                  : !textReady ? tr('生成需要支持图片输入的文本模型。请检查模型设置或联系部署管理员。', 'Generation needs a text model with image-input support. Check Model settings or contact your deployment administrator.') : '';
  return {pages, source, textReady, imageReady, currentScope, chosen, pending, missing, stale, dirty, issue, working, next};
}

function renderImplementationPlan(proposal, facts) {
  const {pages, source, textReady, imageReady, chosen, pending, missing, stale, dirty, issue, working, next} = facts;
  const scopeName = pages.length === 1 ? pages[0].title : tr(`盘点入选范围（${pages.length} 个页面）`, `Inventory scope (${pages.length} pages)`);
  const name = project?.name || project?.path || tr('尚未连接项目', 'No project connected');
  const localizeNames = entries => entries.map(page => page.title).join(tr('、', ', '));
  const readable = source === 'readable';
  const readLabel = readable ? tr('可读取', 'Readable') : source === 'unreadable' ? tr('不可读取', 'Unreadable') : tr('尚未核实', 'Unverified');
  const knownWrite = typeof project?.writable === 'boolean';
  const modelLabel = ready => ready ? tr('已配置', 'Configured') : config ? tr('未就绪', 'Not ready') : tr('尚未核实', 'Unverified');
  implementationText('planContext', `${tr('当前项目：', 'Project: ')}${name} · ${tr('实现目标：', 'Target: ')}${chosen ? scopeName : tr('尚未选择', 'Not selected')}`);
  $('planTargetOption').hidden = !pages.length;
  $('planScopeChoice').checked = chosen;
  $('planScopeChoice').disabled = working;
  implementationText('planScopeName', scopeName);
  implementationText('planScopeSelection', chosen ? tr('已选择', 'Selected') : tr('待选择', 'Select to confirm'));
  implementationText('planTargetHelp', pages.length ? tr('生成按盘点中入选的范围提交。', 'Generation uses the scope selected in Inventory.')
    : inventoryBusy() ? tr('正在等待读取盘点结果。', 'Waiting for inventory results.')
      : tr('尚无可选目标。请先在盘点中选入代表模板。', 'No targets are available. Select representative templates in Inventory.'));
  const targetList = $('planTargetPages');
  const targetSignature = JSON.stringify([project?.id, language, pages.map(page => [page.id, page.title, page.path, specPageState(page), pageDesigns(page.id).at(-1)?.filename, handoffApproval(page)?.id])]);
  if (targetList.dataset.signature !== targetSignature) {
    targetList.dataset.signature = targetSignature;
    targetList.replaceChildren(...pages.map(page => {
      const row = node('li', '');
      const artifact = handoffApproval(page) || pageDesigns(page.id).at(-1);
      if (artifact?.filename) {
        const image = node('img', '');
        image.alt = '';
        image.loading = 'lazy';
        image.onerror = () => { image.hidden = true; };
        image.src = imageURL(artifact);
        row.append(image);
      }
      const copy = node('div', '');
      copy.append(node('strong', page.title));
      if (page.path) copy.append(node('code', page.path));
      copy.append(node('small', `${tr('简报', 'Brief')} · ${specPageState(page)[1]}`), node('small', handoffApproval(page) ? tr('设计稿已批准', 'Design approved') : tr('缺少有效批准稿', 'Approved design needed')));
      row.append(copy);
      return row;
    }));
  }
  const badge = (id, ready, label) => implementationCondition(id, ready ? 'ready' : 'attention', label);
  badge('planTargetState', chosen, chosen ? tr('已选择', 'Selected') : tr('待选择', 'Selection needed'));
  implementationText('planTargetDetail', pages.length ? `${tr('来源为盘点入选记录。', 'From the Inventory selection.')} ${pages.length === 1 && pages[0].path ? `${pages[0].title} · ${pages[0].path}` : localizeNames(pages)}` : tr('请先选入代表模板。', 'Choose representative templates first.'));
  const approved = pages.length > 0 && pending.length === 0;
  badge('planApprovalState', approved, approved ? tr('已批准', 'Approved') : tr('缺少有效批准稿', 'Approved design needed'));
  const designLabels = pages.flatMap(page => {
    const artifact = handoffApproval(page);
    return artifact ? [`${page.title} · ${designVersionName(artifact)}`] : [];
  });
  implementationText('planApprovalDetail', [designLabels.join(tr('、', ', ')), pending.length ? tr(`请核对并批准最新版：${localizeNames(pending)}。`, `Review and approve the latest versions for ${localizeNames(pending)}.`) : pages.length ? '' : tr('选入页面后可核对设计批准记录。', 'Choose pages to check design approvals.')].filter(Boolean).join(' '));
  const briefsReady = pages.length > 0 && !missing.length && !stale.length;
  badge('planBriefState', briefsReady, missing.length ? tr('缺少简报', 'Briefs missing') : stale.length ? tr('待复核', 'Review needed') : briefsReady ? tr('已保存', 'Saved') : tr('待选择页面', 'Pages needed'));
  implementationText('planBriefDetail', [briefsReady ? tr(`将使用 ${pages.length} 份已保存的页面简报。`, `Uses ${pages.length} saved page brief(s).`) : '', missing.length ? tr(`请补齐：${localizeNames(missing)}。`, `Complete briefs for ${localizeNames(missing)}.`) : '', stale.length ? tr(`请对照源码复核：${localizeNames(stale)}。`, `Check these briefs against the source: ${localizeNames(stale)}.`) : '', dirty.length ? tr(`未保存修改不会用于生成：${localizeNames(dirty)}。`, `Unsaved changes will be excluded for ${localizeNames(dirty)}.`) : ''].filter(Boolean).join(' '));
  badge('planSourceState', readable, readLabel);
  implementationText('planSourceDetail', readable ? project?.path || tr('可读取项目源码。', 'Project source is readable.') : tr('请检查服务器目录和读取权限。', 'Check the server directory and source read access.'));
  $('planSetupLink').hidden = readable;
  implementationText('planProject', name);
  implementationText('planRead', readLabel);
  implementationText('planWrite', knownWrite ? projectAccessLabel(project.writable) : tr('尚未核实', 'Unverified'));
  implementationText('planTextModel', modelLabel(textReady));
  implementationText('planImageModel', modelLabel(imageReady));
  implementationText('planAccessHelp', knownWrite && !project.writable ? tr('只读权限仅限制后续写回。生成方案使用文本模型。', 'Read-only access limits later write-back. Proposal generation uses the text model.') : tr('生成方案使用文本模型。写回需另行审阅和确认。', 'Generation uses the text model. Write-back requires a separate review and confirmation.'));
  const generatingPlan = implementationBusy && implementationOperation === 'generate';
  $('planGenerate').setAttribute('aria-disabled', String(Boolean(next)));
  $('planGenerate').setAttribute('aria-busy', String(generatingPlan));
  $('planCommand').dataset.state = next ? 'waiting' : 'ready';
  $('planCheckJob').hidden = issue?.kind !== 'unknown';
  $('planCheckJob').setAttribute('aria-disabled', String(working));
  $('planModelSettings').hidden = textReady && issue?.kind !== 'model';
  implementationText('planCommandHelp', next || tr('将按上方已核对的范围生成待人工审阅的方案。', 'Generate a proposal for human review from the scope and inputs above.'));
  implementationText('planGenerate', generatingPlan ? tr('正在生成实现方案…', 'Generating proposal…') : issue ? tr('重试生成实现方案', 'Retry proposal generation') : proposal ? tr('重新生成实现方案', 'Regenerate proposal') : tr('生成实现方案', 'Generate implementation proposal'));
  implementationText('planError', issue ? implementationPlanError(issue.kind) : '');
  updateImplementationPlanTask(proposal);
  $('planResult').hidden = !proposal;
  if (!proposal) return;
  badge('planResultState', !proposal.invalid, proposal.invalid ? tr('仅供参考', 'Reference only') : tr('待审阅', 'Pending review'));
  const paths = implementationWritePaths(proposal);
  implementationText('planResultSummary', paths.length ? tr(`差异涉及 ${paths.length} 个可识别文件。`, `The diff lists ${paths.length} identifiable file(s).`) : tr('请进入差异审阅查看原始差异。', 'Open diff review to inspect the original diff.'));
  const basis = proposal.inputs?.pages;
  const resultFacts = basis ? basis.map((page, index) => {
    const version = proposal.inputs.approved[index]?.[1];
    return [page.title, page.path, version && tr(`批准稿第 ${version} 版`, `Approved design version ${version}`), tr(`页面简报 ${reviewBriefVersion(page.revision)}`, `Page brief ${reviewBriefVersion(page.revision)}`)].filter(Boolean).join(' · ');
  }).concat(tr('生成输入包含当时可读的相关源码。', 'Generation included relevant source readable at submission.'))
    : [tr('后台恢复记录未提供可核实的目标与材料版本。', 'The recovered record does not identify a verifiable target and input revisions.')];
  const basisList = $('planResultBasis');
  const signature = JSON.stringify(resultFacts);
  if (basisList.dataset.signature !== signature) {
    basisList.dataset.signature = signature;
    implementationList(basisList.id, resultFacts);
  }
  implementationText('planResultNote', issue ? tr('当前显示先前取得的方案。', 'Showing the previously retrieved proposal.') : proposal.invalid ? $('implementationFreshness').textContent : '');
}

function updateImplementationPlanTask(proposal) {
  implementationText('planTask', implementationBusy && implementationOperation === 'generate' ? $('implementationProgressText').textContent
    : implementationLookup && implementationLookup.id === project?.id ? tr('正在读取后台方案记录…', 'Checking background proposal records…')
      : proposal && !implementationGenerationIssue ? tr('方案已生成，可查看代码差异。', 'Proposal generated. The code diff is available.') : '');
}

function implementationPlanError(kind) {
  return {
    unknown: tr('暂时无法确认后台任务状态。请先查询任务；已选范围仍保留。', 'The background task could not be verified. Check its status first. Your selected scope is kept.'),
    material: tr('生成依据已变更或无法访问。请从接入或材料来源重新核对，再重试。', 'An input changed or could not be accessed. Recheck Setup and the input views, then retry.'),
    model: tr('文本模型未能处理生成请求。请核对渠道和图片输入能力后重试。', 'The text model could not process the request. Check its channel and image-input support, then retry.'),
    format: tr('服务返回的方案无法读取。请稍后重新生成；已有方案仍可查看。', 'The returned proposal could not be read. Try generating again later. Any previous proposal is still available.'),
    access: tr('部署服务拒绝了生成或查询请求。请让管理员核对该接口的访问规则。', 'The deployment rejected proposal generation or lookup. Ask the administrator to check access to the endpoint.'),
    service: tr('方案生成未完成。请检查服务连接后重试。', 'Proposal generation did not complete. Check the service connection and retry.'),
  }[kind] || tr('方案生成失败。请检查材料和文本模型后重试。', 'Generation failed. Check the inputs and text model, then retry.');
}

$('planScopeChoice').onchange = () => {
  const facts = implementationPlanFacts();
  if (project && facts.pages.length && !facts.working) confirmedImplementationScopes.set(project.id, facts.currentScope);
  updateImplementationControls();
};
$('planDesignLink').onclick = () => {
  const {pages, pending} = implementationPlanFacts();
  const page = pending[0] || pages[0];
  if (page) selectDesignTarget(page.id);
};
$('planBriefLink').onclick = event => {
  const {pages, missing, stale, dirty} = implementationPlanFacts();
  const page = missing[0] || stale[0] || dirty[0] || pages[0];
  if (!page) return;
  event.preventDefault();
  chooseSpecPage(page.id);
  location.hash = 'spec';
};

function unresolvedImplementationConflicts(proposal) {
  const pending = new Map();
  const pages = new Map((project?.pages || []).filter(page => page.selected).map(page => [page.id, page]));
  const candidates = [...(proposal?.coverage || []).map(row => [row.page_id, row.conflicts || []])];
  for (const [pageId, page] of pages) candidates.push([pageId, page.conflicts || []]);
  for (const [pageId, conflicts] of candidates) {
    const page = pages.get(pageId);
    for (const conflict of Array.isArray(conflicts) ? conflicts : []) {
      if (!conflict || typeof conflict !== 'object') continue;
      const element = String(conflict.element || '');
      if ((page?.design_overrides || []).some(item => item.element === element)) continue;
      const key = JSON.stringify([pageId, element, conflict.contract || '', conflict.design || '']);
      pending.set(key, {page_id: pageId, element});
    }
  }
  return [...pending.values()];
}

function updateImplementationControls() {
  const selected = handoffPages();
  const remaining = selected.filter(page => !handoffApproval(page));
  const proposal = project && implementation?.projectId === project.id ? implementation : undefined;
  const unresolvedConflictCount = unresolvedImplementationConflicts(proposal).length;
  const inputs = implementationInputs();
  if (proposal?.inputs && !proposal.invalid) {
    if (proposal.inputs.scope !== inputs.scope) proposal.invalid = 'scope';
    else if (proposal.inputs.designs !== inputs.designs) proposal.invalid = 'designs';
  }
  const stale = Boolean(proposal?.invalid || (proposal && remaining.length));
  const textOk = Boolean(config?.ai_configured || relayReady('text'));
  const writable = project?.writable === true;
  const ready = Boolean(proposal && !stale);
  const count = project?.source?.indexed_files;
  const planFacts = implementationPlanFacts();
  const writePaths = implementationWritePaths(proposal);
  const writeIssue = implementationWriteIssue?.id === project?.id ? implementationWriteIssue : undefined;
  const generationIssue = implementationGenerationIssue?.id === project?.id ? implementationGenerationIssue : undefined;
  const loadingProposal = Boolean(implementationLookup && implementationLookup.id === project?.id);
  const state = stale ? ['attention', tr('方案仅供参考', 'Reference only')]
    : ready && !proposal.diff.trim() ? ['idle', tr('无文件变更', 'No file changes')]
      : ready ? ['idle', tr('待审阅', 'Awaiting review')]
        : loadingProposal ? ['idle', tr('正在读取方案…', 'Loading proposal…')]
          : ['idle', tr('暂无可用方案', 'No proposal available')];
  const basisPages = proposal?.inputs?.pages;
  implementationText('implementationReviewTarget', basisPages?.length
    ? basisPages.map(page => page.title || page.path || tr('目标名称未记录', 'Target name not recorded')).join(tr('、', ', '))
    : proposal ? tr('方案记录未提供目标', 'Target not recorded in this proposal') : tr('生成方案后显示', 'Available after generation'));
  implementationText('implementationReviewBriefs', basisPages?.length
    ? basisPages.map(page => {
      const revision = reviewBriefVersion(page.revision);
      const name = page.title || page.path || tr('未具名页面', 'Unnamed page');
      return revision === '—' ? tr(`${name}（版本未记录）`, `${name} (revision not recorded)`) : `${name} · ${revision}`;
    }).join(tr('、', ', '))
    : proposal ? tr('方案记录未提供简报版本', 'Brief revisions not recorded in this proposal') : tr('生成方案后显示', 'Available after generation'));
  implementationCondition('implementationRead', planFacts.source === 'readable' ? 'ready' : 'neutral', !project ? tr('未连接', 'Not connected') : planFacts.source === 'readable' ? tr('源码可读取', 'Source readable') : planFacts.source === 'unreadable' ? tr('源码不可读取', 'Source unreadable') : tr('尚未核实', 'Unverified'));
  implementationCondition('implementationAccess', writable ? 'ready' : 'neutral', typeof project?.writable === 'boolean' ? projectAccessLabel(project.writable) : tr('尚未核实', 'Unverified'));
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
  $('planImplementation').disabled = Boolean(planFacts.next);
  implementationText('planImplementation', generatingProposal ? tr('正在生成或查询方案…', 'Generating or checking proposal…') : generationIssue ? tr('重试生成代码方案', 'Retry code proposal') : proposal ? tr('重新生成代码方案', 'Regenerate code proposal') : tr('生成代码方案', 'Generate code proposal'));
  implementationText('implementationStatusNote', stale ? fresh : generationIssue && proposal ? tr('本次生成失败；仍显示之前的方案，并非本次生成结果。', 'Generation failed. The previous proposal is still shown; it is not a new result.') : '');
  implementationText('implementationJobHelp', planFacts.next);
  $('applyImplementation').disabled = !onImplementationReview() || projectConnecting || implementationBusy || !ready || !writable || !selected.length || !proposal?.token || !writePaths.length;
  implementationText('applyImplementation', implementationBusy && implementationOperation === 'write' ? tr('正在应用…', 'Applying…') : tr('确认应用…', 'Confirm application…'));
  $('implementationContinueReview').hidden = !proposal;
  implementationText('implementationWriteScope', proposal && writePaths.length ? tr(`方案涉及 ${writePaths.length} 个可识别文件：${writePaths.join('、')}`, `The proposal lists ${writePaths.length} identifiable file(s): ${writePaths.join(', ')}`) : proposal ? tr('当前差异未提供可确认的逐文件范围。', 'The diff does not provide a verifiable file list.') : '');
  implementationText('implementationWriteError', writeIssue ? tr(`未能确认本次写回结果：${writeIssue.message}。若部分文件已写入，请先核对目标源码和服务器记录，再决定是否重新生成。`, `Could not confirm this write: ${writeIssue.message}. Some files may have been written. Check the target source and server records before generating again.`) : '');
  const writeHelp = !project ? tr('请先连接项目。', 'Connect a project first.')
    : typeof project.writable !== 'boolean' ? tr('尚未确认写权限。可继续查看已有差异。', 'Write permission is unverified. Existing diffs remain available.')
      : !writable ? tr('项目为只读，可继续审阅，但不能写入。', 'This project is read-only. Review is available; writing is disabled.')
        : proposal && !proposal.diff.trim() ? tr('此方案没有文件变更。', 'This proposal has no file changes.')
      : implementationBusy || projectConnecting ? tr('请等待当前任务结束。', 'Wait for the current task to finish.')
        : !selected.length ? tr('没有选中的内容单元；请在内容单元盘点中勾选目标内容单元。', 'No content units are selected. Select target content units in inventory.')
          : remaining.length ? tr(`还有内容单元未确认最新版设计：${remaining.map(page => page.title).join('、')}。`, `Approve the latest designs for these content units: ${remaining.map(page => page.title).join(', ')}.`)
            : stale ? tr('方案已过期；请检查状态说明并重新生成。', 'The proposal is stale. Check the status and regenerate it.')
              : !proposal ? tr('尚无待写入方案；先生成并审阅代码差异。', 'There is no proposal to apply. Generate and review a code diff first.')
                : !proposal.token || !writePaths.length ? tr('无法核实写回标识或文件范围，暂不能写回。', 'The write identifier or file scope could not be verified. Writing is unavailable.')
                  : unresolvedConflictCount ? tr(`还有 ${unresolvedConflictCount} 项设计冲突，可在「检查结果」中查看，也可直接确认写回。`, `${unresolvedConflictCount} design conflict(s) remain. You can review them under Check results or confirm the write as is.`)
                    : tr('当前项目已有写入权限。打开确认对话框不会写入。', 'This project has write access. Opening the confirmation dialog does not write files.');
  implementationText('implementationWriteHelp', writeHelp);
  $('implementationWriteHelp').dataset.state = $('applyImplementation').disabled ? 'blocked' : 'ready';
  $('applyImplementation').title = writeHelp;
  renderImplementationPlan(proposal, planFacts);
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
async function resolveDesignConflict(page, conflict, decision) {
  const body = {page_id: page.page_id, element: conflict.element || '页面元素', contract: conflict.contract || '', design: conflict.design || '', decision};
  const titles = {page_exception: tr('记录本页例外', 'Record page exception'), revise_design: tr('返回修改设计稿', 'Return to revise the design'), update_contract: tr('更新共享契约', 'Update shared contract')};
  if (decision === 'update_contract') {
    const message = tr(`更新共享契约「${body.element}」？此操作会撤销该项目内全部设计稿的审批，需要重新审批。`, `Update the shared contract for “${body.element}”? All approved designs in this project will need to be approved again.`);
    if (!await frontloomConfirm(message)) return;
  } else {
    const impact = decision === 'page_exception'
      ? tr('此例外只应用于当前内容单元。', 'This exception applies only to the current content unit.')
      : tr('这会返回当前内容单元的设计稿；重新确认后再生成代码方案。', 'This returns you to the current content unit’s design; approve the revision before generating another code proposal.');
    if (!await frontloomConfirm(`${titles[decision]}：${body.element}？\n\n${impact}`)) return;
  }
  try {
    await api(`/projects/${enc(project.id)}/design-conflicts`, json('POST', body));
  } catch (error) {
    conflictErrors.set(conflict, tr(`未能保存「${titles[decision]}」，请重试。${error.message}`, `Could not save “${titles[decision]}”. Please retry. ${error.message}`));
    renderImplementationReview(implementation);
    return;
  }
  conflictErrors.delete(conflict);
  if (decision === 'page_exception') {
    const target = project.pages.find(item => item.id === page.page_id);
    target.self_check_status = 'pending_review';
    page.conflicts = (page.conflicts || []).filter(item => item !== conflict);
    const currentCoverage = implementation?.coverage?.find(item => item.page_id === page.page_id);
    if (currentCoverage) { currentCoverage.conflicts = page.conflicts; currentCoverage.self_check_status = 'needs_review'; }
    renderImplementationReview(implementation);
    target.design_overrides = [...(target.design_overrides || []), {element: body.element, contract: body.contract, design: body.design}];
    notice($('implementationFeedback'), tr('已记录本页例外；不会影响其他页面。', 'Page exception recorded; other pages are unchanged.'));
  } else if (decision === 'revise_design') {
    location.hash = 'design';
    selectDesignTarget(page.page_id);
    setDesignScenario('iterate');
    setDesignMode('refine');
    setDesignInspector(true);
  } else {
    implementation.invalid = 'unverified';
    for (const item of project.artifacts) item.approved = false;
    if (project.analysis) project.analysis.design_brief += `\n\n## Confirmed contract update: ${body.element}\n${body.contract}\nAccepted design: ${body.design}`;
    notice($('implementationFeedback'), tr('共享契约已更新；受影响的设计稿需重新审阅，并重新生成代码方案。', 'Shared contract updated; affected designs need review and the code proposal must be regenerated.'));
  }
  renderArtifacts();
  renderHandoff();
}

function renderImplementationReview(proposal) {
  const {checked = [], skipped = []} = proposal?.validation ?? {};
  const coverage = proposal?.coverage ?? [];
  for (const record of coverage) {
    const targetPage = project?.pages.find(page => page.id === record.page_id);
    if (targetPage) {
      const exceptions = targetPage.design_overrides || [];
      record.conflicts = (record.conflicts || []).filter(conflict => !exceptions.some(item => item.element === conflict.element));
      targetPage.self_check_status = record.conflicts.length ? 'conflict' : record.self_check_status || 'pending_review';
      targetPage.conflicts = record.conflicts;
    }
  }
  const diff = proposal?.diff || '';
  const files = diff ? splitImplementationDiff(diff) : [];
  const noChanges = Boolean(proposal && !diff.trim());
  const loading = Boolean(implementationLookup && implementationLookup.id === project?.id);
  const issue = implementationGenerationIssue?.id === project?.id ? implementationGenerationIssue : undefined;
  const hasReviewContent = Boolean(proposal && (!noChanges || proposal.validation || coverage.length));
  $('implementationReviewEmpty').classList.toggle('hidden', Boolean(proposal) && !noChanges);
  $('implementationReviewControls').classList.toggle('hidden', !hasReviewContent);
  implementationText('implementationReviewEmpty', noChanges ? tr('此方案没有文件变更。', 'This proposal has no file changes.')
    : loading ? tr('正在加载文件列表…', 'Loading the file list…')
      : issue ? implementationPlanError(issue.kind)
        : tr('暂无可审阅的代码方案。请返回实现方案与代码计划生成方案。', 'No code proposal to review. Return to Implementation proposal and code plan to generate one.'));
  const opened = proposal ? implementationOpened.get(proposal) || new Set() : new Set();
  if (proposal) implementationOpened.set(proposal, opened);
  const fileTally = files.length && files.every(file => file.name) ? `(${files.length})` : '';
  implementationText('implementationDiffCount', fileTally);
  implementationText('implementationFileTally', fileTally);
  $('implementationCheckedCount').textContent = proposal?.validation ? `(${checked.length})` : '';
  $('implementationSkippedCount').textContent = proposal?.validation ? `(${skipped.length})` : '';
  for (const control of $('implementationReviewControls').querySelectorAll('button')) {
    const active = implementationView === control.dataset.implView;
    control.setAttribute('aria-pressed', String(active));
    $(control.getAttribute('aria-controls')).classList.toggle('hidden', !hasReviewContent || !active || (noChanges && control.dataset.implView === 'diff'));
  }
  const checkText = checked.length ? tr(`${checked.length} 个文件通过语法检查。`, `${checked.length} files passed syntax checks.`) : proposal?.validation
    ? tr('报告中没有通过语法检查的文件。', 'The report lists no files as having passed syntax checks.')
    : tr('暂无自动检查结果。', 'No automated check results are available.');
  implementationText('implementationValidation', `${checkText} ${tr('语法检查不会执行项目构建、测试或运行验证。', 'Syntax checks do not build, test, or run the project.')}`);
  implementationText('implementationReviewSummary', proposal?.invalid ? tr('仅供参考 · 不可写回', 'Reference only · cannot be written') : '');
  implementationText('implementationSkippedSummary', skipped.length ? tr(`${skipped.length} 个文件未自动检查，建议手动验证。`, `${skipped.length} files were not checked automatically. Verify them manually.`)
    : proposal?.validation ? tr('报告未列出跳过的文件；语法检查不运行项目构建，也不代表已完成全面验证。', 'The report lists no skipped files. Syntax checks do not run the project build or imply full validation.')
      : tr('服务端未提供检查覆盖范围。', 'The server did not report check coverage.'));
  implementationList('implementationCheckedFiles', checked, true);
  implementationList('implementationSkippedFiles', skipped, true);
  const coverageList = $('implementationCoverageList');
  coverageList.replaceChildren(...coverage.map(page => {
    const item = node('li', '');
    item.append(node('strong', `${page.title} (${page.component}) · ${page.conflicts?.length ? tr('有设计冲突', 'Design conflicts') : page.self_check_status === 'passed' ? tr('自检通过', 'Self-check passed') : tr('待验收', 'Awaiting review')}`), node('p', `${page.summary} · ${page.consistency} · ${page.files}`));
    const checks = node('ul', '', 'self-check-results');
    const labels = {shared_contract: tr('共享契约', 'Shared contract'), page_layout: tr('页面布局', 'Page layout'), file_scope: tr('文件范围', 'File scope'), component_reuse: tr('组件复用', 'Component reuse')};
    for (const [key, label] of Object.entries(labels)) {
      const check = page.self_check?.[key] || {};
      const outcome = check.status === 'passed' ? tr('通过', 'Passed') : check.status === 'failed' ? tr('未通过', 'Failed') : tr('需复核', 'Review needed');
      checks.append(node('li', `${label} · ${outcome}${check.detail ? `：${check.detail}` : ''}`));
    }
    item.append(checks);
    for (const conflict of page.conflicts || []) {
      const detail = node('div', '', 'implementation-conflict');
      detail.append(node('strong', tr(`冲突元素：${conflict.element || '未命名'}`, `Conflict: ${conflict.element || 'Unnamed'}`)), node('p', `${tr('契约定义：', 'Contract: ')}${conflict.contract || tr('未提供', 'Not provided')}
${tr('设计稿表达：', 'Design: ')}${conflict.design || tr('未提供', 'Not provided')}`));
      const actions = node('div', '', 'button-row');
      for (const [decision, label] of [['page_exception', tr('本页例外', 'Page exception')], ['revise_design', tr('修改设计稿', 'Revise design')], ['update_contract', tr('更新共享契约', 'Update contract')]]) {
        const control = button(label, () => resolveDesignConflict(page, conflict, decision), 'quiet');
        actions.append(control);
      }
      detail.append(actions);
      if (conflictErrors.has(conflict)) {
        const feedback = node('p', conflictErrors.get(conflict), 'feedback');
        feedback.setAttribute('role', 'alert');
        detail.append(feedback);
      }
      item.append(detail);
    }
    return item;
  }));
  const conflictCount = coverage.reduce((sum, page) => sum + (page.conflicts?.length || 0), 0);
  $('implementationConflictDecisions').hidden = !conflictCount;
  $('implementationConflictDecisions').replaceChildren(...(conflictCount ? [node('h4', tr('发现设计冲突，可在对应页面选择处理方式。', 'Design conflicts found. You can choose how to handle them under each affected page.'))] : []));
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
    if (file && onImplementationReview() && implementationView === 'diff') opened.add(implementationFile);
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
    const current = node('span', tr('当前文件', 'Current file'), 'workspace-badge write-current-file');
    current.dataset.state = 'ready';
    current.setAttribute('aria-hidden', 'true');
    control.append(path, node('span', describeChange(file.kind), 'write-badge'), current);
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
  const restoreButtons = [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean);
  restoreButtons.forEach(button => {
    button.classList.toggle('hidden', !proposal);
    button.disabled = !implementationRecoveryEnabled || implementationBusy;
  });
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
for (const id of ['designCompareFromList', 'designCompareFromDecision']) {
  $(id).onclick = () => {
    const control = $(id);
    if (control.hidden) return;
    overview = false;
    singleDesign = control.getAttribute('aria-pressed') === 'true';
    renderArtifacts();
    renderAvailability();
    if (id === 'designCompareFromDecision') $('designHint').focus();
  };
}
$('pickDesignFile').onclick = () => {
  if (!$('importDesign').disabled) $('importDesign').click();
};
$('designSharedLink').onclick = () => {
  updateBriefsDocumentView('shared', false);
  renderSharedDesignBrief();
};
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
  if (typeof text === 'string' && text.trim()) frontloomNotice(text);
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
  return serverModelConfigured(kind) ? tr('服务端配置的服务商（未公开名称）', 'Server-configured provider (name not exposed)') : tr('尚未配置', 'Not configured');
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
  const run = project.plan_run;
  const batchFailures = run?.status === 'failed' ? Math.max(1, Object.keys(run.errors || {}).length) : 0;
  const metrics = [
    ['approved', '✓', tr('已确认', 'Approved'), counts.approved],
    ['pending', '◷', tr('待确认', 'Needs approval'), counts.pending],
    ['stale', '!', tr('需重审', 'Review again'), counts.stale],
    ['empty', '○', tr('无稿件', 'No draft'), counts.empty],
    ['failed', '×', tr('生成失败', 'Generation failed'), failures.length + batchFailures],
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
  const scope = !job && project.plan_run ? '' : job ? tr(`涉及内容单元：${job.pages.join('、')}`, `Task content units: ${job.pages.join(', ')}`) : tr('暂无生成任务。补稿与细修均需手动启动。', 'No generation task. Start batch fill or refinement manually.');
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
    const imageReady = serverModelConfigured('image') || relayReady('image');
    const textReady = Boolean(config?.ai_configured || relayReady('text'));
    const blocked = !imageReady ? $('imageModelHint').textContent
      : !project.analysis?.design_brief?.trim() ? $('sharedBriefDesignHint').textContent
        : !page.document?.trim() && (!failure.batch || !textReady) ? tr('请先补齐当前内容单元功能文档。', 'Complete this content unit’s functional brief first.') : '';
    retry.disabled = generating || pageSelectionBusy || Boolean(blocked);
    retry.onclick = () => run(retry, () => generateDesign(failure.payload), $('designFeedback'));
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
  designStartedAt = started;
  clearTimeout(longWaitTimer);
  setTimeout(() => { if (generating && designStartedAt === started) startLongWait('design-request', started); }, 300000);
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
  generationAbort = undefined;
  if (longWaitKind === 'design-request') stopLongWait();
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
  if (!project || !payload || payload.project_id !== project.id || generating || submittingPlan || planActive(project.plan_run) || watchingPlan?.unknown || !(serverModelConfigured('image') || relayReady('image')) || !project.analysis?.design_brief?.trim()) return;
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
    await persistDesignRules();
    if (project?.id !== id || selectedPage !== project.pages.find(p => p.id === payload.page_id)) return;
    generationAbort = new AbortController();
    const artifact = await api('/designs/generate', {...json('POST', payload), signal: generationAbort.signal}, 'image');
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
      const trigger = inInspector && $('canvasInspector').open ? $('designInspectorImport') : $('pickDesignFile');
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
function renderCoverage() {
  const pages = project?.pages.filter(p => p.selected) || [];
  const counts = [0, 0, 0, 0];
  for (const page of pages) {
    const designs = pageDesigns(page.id);
    counts[!designs.length ? 0 : designs.some(isCurrentApproval) ? 3 : hasCurrentDesign(page) ? 1 : 2]++;
  }
  const [missing, pending, stale, approved] = counts;
  const summary = pages.length < 2 ? '' : tr(`未出稿 ${missing} · 待批准 ${pending} · 需复核 ${stale} · 已批准 ${approved}`, `Missing ${missing} · Pending ${pending} · Recheck ${stale} · Approved ${approved}`);
  for (const id of ['designCoverage','reviewCoverage']) implementationText(id, summary);
  const retry = project?.plan_run?.status === 'failed';
  const busy = generating || watchingPlan?.unknown || submittingPlan || planActive(project?.plan_run);
  $('batchDesign').closest('details').hidden = pages.length < 2 && !retry;
  $('designQueueCount').textContent = tr(`未出稿 ${missing}`, `${missing} missing`);
  $('arrangeImages').disabled = Boolean(busy || !missing || sourcePending() || !project?.analysis?.inventory_confirmed);
  $('batchDesign').disabled = Boolean(busy || !imagePlanFor(project).length || (!retry && (!project?.analysis?.plan_version || project?.plan_run)));
  $('batchDesign').textContent = retry ? tr('重试未完成的图', 'Retry unfinished designs') : tr('开始生成缺少的图', 'Generate missing designs');
}
$('arrangeImages').onclick = () => run($('arrangeImages'), async () => {
  const owner = project;
  await persistDesignRules();
  if (owner !== project) return;
  const selected_page_ids = owner.pages.filter(p => p.selected).map(p => p.id);
  const result = await api(`/projects/${enc(owner.id)}/image-plan`, json('POST', {selected_page_ids}));
  if (owner !== project) return;
  Object.assign(owner.analysis, result);
  owner.plan_run = null;
  $('designBatchHelp').textContent = result.image_plan.filter(row => !row.skip).map(row => row.title).join('、');
  renderAvailability();
}, $('designBatchHelp'));
$('batchDesign').onclick = () => run($('batchDesign'), runDesignBatch, $('designBatchHelp'));
async function runDesignBatch() {
  const owner = project, a = owner?.analysis, plan = imagePlanFor(owner);
  await persistDesignRules();
  if (owner !== project || !plan.length || submittingPlan || watchingPlan?.unknown) return;
  if (owner.plan_run && !['done','failed'].includes(owner.plan_run.status)) return;
  if (owner.plan_run?.status === 'done') { location.hash = 'design'; return; }
  const needsText = !a.design_brief?.trim() || plan.some(row => row.page_ids.some(id => !owner.pages.find(p => p.id === id)?.document?.trim()));
  const feedback = document.body.dataset.workspaceStage === 'inventory' ? $('inventoryHandoffHelp') : $('designBatchHelp');
  if (!(serverModelConfigured('image') || relayReady('image'))) { feedback.textContent = tr('请先配置图片模型，出图建议已保留。', 'Configure the image model first. Your plan is saved.'); return; }
  if (needsText && !(config?.ai_configured || relayReady('text'))) { feedback.textContent = tr('准备设计说明需要文本模型，出图建议已保留。', 'Preparing briefs requires a text model. Your plan is saved.'); return; }
  stopPlanWatch();
  submittingPlan = a.plan_id;
  let submissionError;
  renderAvailability();
  try {
    const options = json('POST', {plan_id: a.plan_id, selected_page_ids: plan.flatMap(row => row.page_ids), language, retry: owner.plan_run?.status === 'failed'});
    if (relayReady('text')) Object.assign(options.headers, relayHeaders('text'));
    const state = await api(`/projects/${enc(owner.id)}/image-plan/run`, options, 'image');
    if (project?.id !== owner.id || project.analysis?.plan_id !== a.plan_id) return;
    project.plan_run = state;
    designJob = undefined;
    location.hash = 'design';
    watchPlan(owner.id, a.plan_id);
  } catch (e) {
    if (project?.id !== owner.id || project.analysis?.plan_id !== a.plan_id) return;
    if (!e.status || e.status >= 500) watchPlan(owner.id, a.plan_id, true);
    else submissionError = e.message;
  } finally {
    submittingPlan = undefined;
    renderAvailability();
    if (submissionError) feedback.textContent = submissionError;
  }
}
function renderPlanProgress() {
  const run = project?.plan_run, unknown = watchingPlan?.unknown;
  const detailsFailed = watchingPlan?.detailsFailed;
  $('planQueryNow').hidden = !(unknown || detailsFailed);
  if (!run && !unknown && !designJob) $('generationProgress').classList.add('hidden');
  if ((!run && !unknown) || (designJob && !planActive(run) && !unknown)) return;
  const area = $('generationProgress');
  area.classList.remove('hidden');
  area.classList.toggle('complete', !unknown && !planActive(run));
  const progress = detailsFailed ? tr('任务已结束，最新稿件尚未载入。请重新查询以刷新画布。', 'Task finished. Query again to load the latest designs.') : planMessage(run);
  implementationText('generationProgressText', [progress, unknown && tr('连接中断，正在重新查询。', 'Connection interrupted. Reconnecting.')].filter(Boolean).join(' · '));
  implementationText('generationElapsed', '');
  const meter = area.querySelector('progress');
  meter.max = run?.total || 1;
  meter.value = Object.keys(run?.completed || {}).length;
}
function stopPlanWatch() {
  clearTimeout(watchingPlan?.timer);
  if (longWaitKind === 'plan') stopLongWait();
  watchingPlan = undefined;
}
function watchPlan(id, version, unknown = false) {
  const runId = project.plan_run?.run_id;
  if (watchingPlan?.id === id && watchingPlan.version === version && watchingPlan.runId === runId) return;
  stopPlanWatch();
  const watch = watchingPlan = {id, version, runId, unknown, started: Date.now()};
  const watchStarted = watch.started;
  clearTimeout(longWaitTimer);
  setTimeout(() => { if (watchingPlan === watch && planActive(project?.plan_run)) startLongWait('plan', watchStarted); }, 300000);
  const current = () => watchingPlan === watch && project?.id === id && project.analysis?.plan_id === version && project.plan_run?.run_id === watch.runId;
  let delay = 1000, querying = false;
  watch.query = async () => {
    if (!current() || querying) return;
    clearTimeout(watch.timer);
    querying = true;
    let next = 1200;
    try {
      const state = watch.terminal || await api(`/projects/${enc(id)}/image-plan/status`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
      if (!current()) return;
      if (state.plan_id && state.plan_id !== version) {
        const latest = await api(`/projects/${enc(id)}`);
        if (current()) openProject(latest);
        return;
      }
      watch.unknown = false;
      delay = 1000;
      watch.runId = state.run_id;
      project.plan_run = state.status ? state : null;
      renderAvailability();
      if (!planActive(state)) {
        watch.terminal = state;
        const latest = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
        if (!current()) return;
        stopPlanWatch();
        if (latest.analysis?.plan_id === version && latest.plan_run?.run_id === state.run_id) openProject({...latest, plan_run: state.status ? state : null});
        else openProject(latest);
        return;
      }
    } catch {
      if (!current()) return;
      if (watch.terminal) watch.detailsFailed = true;
      else watch.unknown = true;
      renderAvailability();
      next = delay;
      delay = Math.min(delay * 2, 8000);
    } finally {
      querying = false;
      if (current() && !watch.terminal) watch.timer = setTimeout(watch.query, next);
    }
  };
  watch.query();
}
$('planQueryNow').onclick = () => watchingPlan?.query();
window.addEventListener('online', () => watchingPlan?.query());
document.addEventListener('visibilitychange', () => { if (!document.hidden) watchingPlan?.query(); });
async function withImplementationProgress(message, action, operation = 'generate') {
  const progress = $('implementationProgress');
  const meter = progress.querySelector('progress');
  const id = project.id;
  const started = Date.now();
  implementationStartedAt = started;
  let finished = false;
  clearTimeout(longWaitTimer);
  if (operation === 'generate') setTimeout(() => { if (implementationBusy && implementationStartedAt === started) startLongWait('implementation', started); }, 300000);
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
      const active = Number.isFinite(state.active) ? state.active : 0;
      const activeText = tr(` · 进行中 ${active} 页`, ` · ${active} in progress`);
      const eta = state.eta_seconds != null ? tr(` · 预计还需约 ${Math.ceil(state.eta_seconds / 60)} 分钟`, ` · about ${Math.ceil(state.eta_seconds / 60)} min remaining`) : tr(' · 正在估算剩余时间', ' · estimating remaining time');
      implementationText('implementationProgressText', tr(`${message} 已完成 ${state.completed}/${state.total} 页${activeText}${eta}`, `${message} ${state.completed}/${state.total} pages complete${activeText}${eta}`));
      updateImplementationPlanTask();
    }
  };
  implementationOperation = operation;
  implementationBusy = true;
  progress.dataset.outcome = '';
  meter.hidden = false;
  meter.removeAttribute('value');
  implementationText('implementationProgressText', message);
  const stop = $('stopImplementationPlan');
  stop.hidden = operation !== 'generate';
  stop.disabled = false;
  stop.onclick = async () => {
    if (stop.disabled || project?.id !== id) return;
    stop.disabled = true;
    implementationText('implementationProgressText', tr('正在停止生成方案…', 'Stopping proposal generation…'));
    try {
      await api(`/implementation/${enc(id)}/jobs/cancel`, json('POST', {}));
      stopConfirmed = true;
      outcome = 'cancelled';
      implementationText('implementationProgressText', tr('已中断；已完成内容已保留。', 'Interrupted; completed work was kept.'));
    } catch (error) {
      stop.disabled = false;
      implementationText('implementationProgressText', tr(`停止失败：${error.message}`, `Could not stop: ${error.message}`));
    }
  };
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
  let stopConfirmed = false;
  try {
    return await action(update);
  } catch (error) {
    if (!stopConfirmed) outcome = error.writeOutcome === 'partial_failure' ? 'partial_failure' : 'failed';
    throw error;
  } finally {
    finished = true;
    if (longWaitKind === 'implementation') stopLongWait();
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
      implementationRecoveryEnabled = outcome === 'partial_failure';
      [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean).forEach(button => {
        button.classList.toggle('hidden', !implementation);
        button.disabled = !implementationRecoveryEnabled;
      });
    } else if (operation === 'generate' && outcome === 'cancelled') {
      progress.classList.remove('hidden');
      meter.hidden = true;
      implementationText('implementationElapsed', '');
      implementationText('implementationProgressText', tr('已中断；已完成内容已保留。', 'Interrupted; completed work was kept.'));
    } else progress.classList.add('hidden');
    $('stopImplementationPlan').hidden = true;
    $('stopImplementationPlan').disabled = false;
    implementationBusy = false;
    implementationOperation = undefined;
    renderHandoff();
    if (project && project.id !== id && !implementation) restoreImplementation(project.id);
  }
}

for (const button of [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean)) button.onclick = async () => {
  if (!project || !await frontloomConfirm(tr('将恢复写回前保存的文件版本。确认继续？', 'Restore the saved pre-write versions of the affected files?'))) return;
  const buttons = [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean);
  buttons.forEach(item => { item.disabled = true; });
  try {
    await api(`/implementation/${enc(project.id)}/restore`, {method: 'POST'});
    buttons.forEach(item => { item.classList.add('hidden'); });
    notice($('implementationFeedback'), tr('已恢复到写回前。', 'Files restored to their pre-write versions.'));
  } catch (error) {
    notice($('implementationFeedback'), error.message || tr('恢复失败，请联系管理员。', 'Restore failed. Contact the administrator.'));
  } finally { buttons.forEach(item => { item.disabled = false; }); }
};

function implementationJobStatus(id) {
  return api(`/implementation/${enc(id)}/jobs`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
}

const implementationJobError = (kind, message = '') => Object.assign(new Error(message), {kind});

function implementationFailureKind(error) {
  if (error.kind) return error.kind;
  const detail = error.detail || error.message || '';
  if (/model|provider|图片输入|文本模型/i.test(detail) || error.status === 503) return 'model';
  if (error.status === 409 || /source|approval|brief|源码|批准|简报/i.test(detail)) return 'material';
  if ([401, 403, 404].includes(error.status)) return 'access';
  return 'service';
}

function verifyImplementationResult(proposal) {
  if (typeof proposal?.diff !== 'string' ||
      (proposal.coverage != null && (!Array.isArray(proposal.coverage) || proposal.coverage.some(item => !item || typeof item !== 'object'))) ||
      ['checked', 'skipped'].some(key => proposal.validation?.[key] != null && !Array.isArray(proposal.validation[key]))) {
    throw implementationJobError('format');
  }
  return proposal;
}

async function waitForImplementation(owner, onProgress) {
  let unavailable = 0;
  for (let attempt = 0; project === owner && attempt < 300; attempt++) {
    const state = await implementationJobStatus(owner.id).catch(() => undefined);
    if (project !== owner) return;
    if (state?.status === 'ready') return verifyImplementationResult(state.proposal);
    if (state?.status === 'failed') throw new Error(typeof state.detail === 'string' ? state.detail : '');
    if (state?.status === 'cancelled') throw new DOMException('Generation stopped by user.', 'AbortError');
    if (state?.status === 'idle') throw implementationJobError('service');
    if (state?.status === 'running') {
      unavailable = 0;
      onProgress?.(state);
    } else if (++unavailable >= 3) throw implementationJobError('unknown');
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw implementationJobError('unknown');
}

async function restoreImplementation(id, manual = false) {
  if (projectSourceState(project) !== 'readable') return;
  if (implementationLookup || implementationBusy || project?.id !== id) return;
  const owner = project;
  const previous = implementation;
  const lookup = implementationLookup = {id};
  renderImplementationReview(updateImplementationControls());
  try {
    const result = await implementationJobStatus(id);
    if (project !== owner || implementation !== previous) return;
    if (result?.status === 'failed') throw new Error(typeof result.detail === 'string' ? result.detail : '');
    if (result?.status === 'idle') {
      implementationGenerationIssue = manual ? {id, kind: 'service'} : undefined;
      return;
    }
    if (!['ready', 'running'].includes(result?.status)) throw implementationJobError('unknown');
    const proposal = result.status === 'ready' ? verifyImplementationResult(result.proposal) : await withImplementationProgress(
      tr('正在查询后台生成任务…', 'Checking the background generation job…'), update => waitForImplementation(owner, update),
    );
    if (project !== owner || !proposal || implementation !== previous) return;
    if (!previous || !proposal.token || previous.token !== proposal.token) {
      implementation = {...proposal, projectId: id, inputs: undefined, invalid: 'unverified'};
      implementationView = 'diff';
      implementationFile = 0;
    }
    implementationGenerationIssue = undefined;
  } catch (error) {
    if (project !== owner) return;
    if (!manual && [403, 404].includes(error.status)) return;
    const kind = implementationFailureKind(error);
    implementationGenerationIssue = {id, kind: kind === 'access' && manual || !error.kind && ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name) ? 'unknown' : kind};
  } finally {
    if (implementationLookup === lookup) implementationLookup = undefined;
    renderHandoff();
    if (project && project.id !== id && !implementation && !implementationBusy) restoreImplementation(project.id);
  }
}

$('planCheckJob').onclick = () => {
  if (implementationGenerationIssue?.kind === 'unknown' && implementationGenerationIssue.id === project?.id) restoreImplementation(project.id, true);
};

$('planGenerate').onclick = async () => {
  updateImplementationControls();
  const target = project;
  if (projectSourceState(target) !== 'readable' || document.body.dataset.workspaceStage !== 'write' || onImplementationReview() || $('planGenerate').getAttribute('aria-disabled') === 'true') return;
  const send = tr('将所选内容单元的确认稿、功能文档和相关源码片段发送给当前文本模型以生成差异？不会发送整个仓库或写入项目。服务商可能收费。', 'Send the selected content units’ approved designs, briefs, and relevant source excerpts to the current text model to generate a diff? This does not send the whole repository or write to the project. Provider charges may apply.');
  const replace = implementation?.projectId === project.id ? tr('生成成功后，新方案将替换当前审阅方案。', 'If generation succeeds, the new proposal will replace the one under review.') : '';
  if (!await frontloomConfirm([send, replace].filter(Boolean).join('\n\n'))) return;
  if (target !== project || projectSourceState(project) !== 'readable') return;
  const owner = project;
  const id = owner.id;
  const inputs = implementationInputs();
  implementationGenerationIssue = undefined;
  $('implementationFeedback').classList.add('hidden');
  implementationText('implementationFeedback', '');
  try {
    const result = await withImplementationProgress(
      tr('正在并发生成独立页面，并按顺序检查代码方案…', 'Generating independent pages concurrently, then checking proposals in order…'),
      async update => {
        try {
          await api(`/implementation/${enc(id)}/jobs`, {method: 'POST', signal: AbortSignal.timeout(15000)}, 'text');
        } catch (error) {
          if (!error.status || error.status === 408 || error.status >= 500 && error.status !== 503) throw implementationJobError('unknown');
          throw error;
        }
        return waitForImplementation(owner, update);
      },
    );
    if (project !== owner || !result) return;
    implementation = {...result, projectId: id, inputs};
    implementationRecoveryEnabled = false;
    implementationView = 'diff';
    implementationFile = 0;
    renderHandoff();
    notice($('implementationFeedback'), tr('方案已生成，可逐文件审阅。尚未写入源码。', 'Proposal generated. Review it file by file. No source was written.'));
  } catch (error) {
    if (project?.id !== id) return;
    if (error.detail === 'source_required' || String(error.detail).includes('Connect a project with readable source')) {
      invalidatedSourceProject = id;
      renderWorkspace();
      implementationText('deliveryStatus', deliveryGuide());
      return;
    }
    const kind = project === owner ? implementationFailureKind(error) : 'unknown';
    implementationGenerationIssue = {id, kind};
    notice($('implementationFeedback'), implementationPlanError(kind));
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
  if (onImplementationReview() && !$('implementationConfirm').open && document.activeElement === document.body) {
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
  if (deploymentJob || !await frontloomConfirm(tr(`重新部署当前项目「${project.name}」？`, `Redeploy the current project “${project.name}”?`))) return;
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
async function downloadExport(approvedOnly) {
  if (!project) return;
  const id = project.id;
  const url = `/api/export/${enc(id)}`;
  if (!approvedOnly) { location.href = `${url}?approved_only=false`; return; }
  const expected = handoffPages().map(page => `${page.id}:${handoffApproval(page)?.id || ''}`).join(',');
  location.hash = 'implementation';
  implementationText('deliveryStatus', tr('正在核对批准版本…', 'Checking approved versions…'));
  try {
    const response = await fetch(`${url}?delivery=true&expected=${enc(expected)}`, {cache: 'no-store'});
    if (!response.ok) throw new Error((await response.json()).detail);
    const blob = await response.blob();
    if (project?.id !== id) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `frontloom-${id}-design.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    implementationText('deliveryStatus', tr('已开始下载，可再次导出。', 'Download started. You can export again.'));
  } catch (error) {
    if (project?.id === id) implementationText('deliveryStatus', error.message || tr('导出失败，请刷新核对。', 'Export failed. Refresh to check.'));
  }
}
$('designExportApproved').onclick = $('exportBtn').onclick = () => downloadExport(true);
$('exportAllBtn').onclick = () => downloadExport(false);
for (const close of document.querySelectorAll('[data-close]')) close.onclick = () => $(close.dataset.close).close();
$('languageBtn').onclick = () => {
  language = tr('en', 'zh');
  try { localStorage.setItem('frontloom-lang', language); } catch { /* Keep the language for this session. */ }
  translate();
  renderWorkspace();
};

async function loadWorkspaceConfig() {
  try {
    config = await api('/config');
  } catch {
    // Leave readiness unverified when the configuration could not be loaded.
  }
  renderAvailability();
}

async function initializeWorkspace() {
  translate();
  const loadingConfig = loadWorkspaceConfig();
  await listProjects();
  specStartup = projectListState === 'ready' ? 'ready' : 'error';
  let lastId;
  try { lastId = localStorage.getItem(lastInventoryProjectKey); } catch { /* Storage is optional. */ }
  const last = projectListState === 'ready' && savedProjects?.find(item => String(item.id) === lastId);
  const restoringDesign = designRoutes.has(location.hash);
  if (!project && !projectConnecting && last && (restoringDesign || ['', '#workspace', '#briefs', '#inventory', '#spec', '#implementation', '#implementationReview', '#handoff'].includes(location.hash))) {
    await connectProject({saved: last, restoringDesign});
  }
  renderVersionReview();
  await loadingConfig;
  renderBriefsNext();
  renderVersionReview();
}
$('retryStartup').onclick = async () => {
  $('projectHistoryTitle').focus({preventScroll: true});
  await listProjects();
  specStartup = projectListState === 'ready' ? 'ready' : 'error';
  renderBriefsNext();
};
if (typeof ResizeObserver === 'function') {
  const header = document.querySelector('.workspace-header');
  new ResizeObserver(() => {
    const offset = `${Math.ceil(header.getBoundingClientRect().height) + 8}px`;
    $('project').style.setProperty('--setup-focus-offset', offset);
    $('pagesPanel').style.setProperty('--inventory-focus-offset', offset);
    $('designPanel').style.setProperty('--design-focus-offset', offset);
    $('implementation').style.setProperty('--plan-focus-offset', offset);
  }).observe(header);
}
publishTestBridge({
  state: {
    project: {get: () => project, set: value => { project = value; }},
    projectConnecting: {get: () => projectConnecting, set: value => { projectConnecting = value; }},
    config: {get: () => config, set: value => { config = value; }},
    analysisOutcome: {get: () => analysisOutcome, set: value => { analysisOutcome = value; }},
    projectListState: {get: () => projectListState, set: value => { projectListState = value; }},
    implementation: {get: () => implementation, set: value => { implementation = value; }},
  },
  actions: {
    openProject, projectSourceState, inventoryBusy, renderPages, renderWorkspace,
    updateImplementationControls, renderImplementationReview, serverModelConfigured,
    renderBriefsNext, updateBriefsNavigation, renderAvailability, renderArtifacts,
    clearPrompt, notice, renderInventoryOverview, renderDesignTargets, generateDesign,
  },
  helpers: {$, api, json, briefFocus, tr},
});
initializeWorkspace();

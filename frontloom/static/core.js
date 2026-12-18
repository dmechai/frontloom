import {$} from './dom.js?v=135';
import {mountDesignCanvas} from './vendor/design-canvas.js?v=135';
import {installInteractionDialog} from './interaction-dialog.js?v=135';

// 仅跨阶段的可变状态。单页内的临时状态留在各自模块。
const ws = {
  language: 'zh',
  project: undefined,
  config: undefined,
  folderStack: [],
  selectedFolder: undefined,
  projectConnecting: false,
  projectRequest: undefined,
  savedProjects: undefined,
  designQueuePageIds: new Set(),
  designQueueKnownPageIds: new Set(),
  referenceId: undefined,
  designMode: 'create',
  designScenario: 'auto',
  directionContext: 0,
  ruleDraftProject: undefined,
  designRulesSave: {projectId: undefined, pending: undefined, inFlight: false, revision: 0},
  designStartedAt: 0,
  implementationStartedAt: 0,
  longWaitKind: '',
  generationAbort: undefined,
  directionWaitTimeout: undefined,
  longWaitTimer: undefined,
  reviewedDesignId: undefined,
  singleDesign: true,
  compareDesignId: undefined,
  approvalBusy: false,
  designFailure: undefined,
  designJob: undefined,
  designInspectorReturn: undefined,
  designPreviewReturn: undefined,
  designPreviewNext: undefined,
  designPreviewId: undefined,
  designImportJob: undefined,
  generating: false,
  overview: false,
  overviewPageCount: 0,
  implementation: undefined,
  implementationView: 'diff',
  implementationFile: 0,
  implementationBusy: false,
  implementationOperation: undefined,
  implementationReceipt: undefined,
  implementationRecoveryEnabled: false,
  implementationConfirmation: undefined,
  implementationWriteIssue: undefined,
  implementationGenerationIssue: undefined,
  implementationLookup: undefined,
  deploymentJob: undefined,
  relayStorageAvailable: true,
  analysisRun: undefined,
  analysisOutcome: undefined,
  briefWrite: undefined,
  sharedBriefBusy: false,
  pageBriefBatchBusy: false,
  pageBriefBatchMode: '',
  pageBriefBatchOptions: undefined,
  pageBriefBatchProgress: '',
  pageBriefBatchCompleted: 0,
  pageBriefBatchTotal: 0,
  pageSelectionBusy: false,
  sharedBriefDrafts: new Map(),
  analysisAdding: false,
  inventoryExpanded: false,
  briefsDocumentView: 'shared',
  briefsSharedEditing: true,
  specStartup: 'loading',
  submittingPlan: undefined,
  watchingPlan: undefined,
  invalidatedSourceProject: undefined,
  reviewComparison: undefined,
};
// 由入口一次性绑定反向回调，避免阶段模块循环导入。
const views = {};

try { if (localStorage.getItem('frontloom-lang') === 'en') ws.language = 'en'; }
catch { /* Browser storage is optional. */ }

const conflictErrors = new WeakMap();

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

const onImplementationReview = () => location.hash === '#implementationReview';
const implementationOpened = new WeakMap();

window.mountDesignCanvas = mountDesignCanvas;
const designCanvas = mountDesignCanvas($('canvasViewport'), $('artifactGrid'), $('canvasZoom'), {grid: true});
const relayFields = {relayTextBase: 'textBase', relayTextKey: 'textKey', relayImageBase: 'imageBase', relayImageKey: 'imageKey', relayTextProtocol: 'textProtocol', relayImageProtocol: 'imageProtocol'};
const relay = {};
const relayStorageKey = 'frontloom-relay';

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
  if (!ws.config?.channel_configurable) return false;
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
const tr = (zh, en) => ws.language === 'zh' ? zh : en;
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

// Only messages authored here or explicitly by the UI may reach an error surface.
// Old job snapshots and provider errors are classification inputs, never display text.
class UserError extends Error {}
function userError(error, fallback) {
  if (error instanceof UserError) return error.message;
  const detail = String(error?.detail || error?.message || error || '');
  if (/分片正文超过安全保留上限/.test(detail)) return tr('分片正文未被截断或保存；已保留防止误重发的标记。请依据当前页面资料手动核对，不要再次请求模型。', 'Fragments were not truncated or saved; a marker prevents accidental resubmission. Review the current page evidence manually and do not resend the model request.');
  if (/共享方向未能安全合并/.test(detail)) return tr('共享方向未能安全合并，分片材料已保留。请在现有编辑区核对后手动保存；不会重发模型请求。', 'The shared direction could not be safely merged. Fragments are saved for review in the existing editor; no model request will be resent.');
  if (/恢复材料对应的源码已变化/.test(detail)) return tr('恢复材料对应的源码已变化。请核对最新源码后，选择刷新依据并保存。', 'The recovery material is based on changed source. Review the latest source, then refresh the basis before saving.');
  if (/逐项核对已保存的分片材料/.test(detail)) return tr('请先逐项核对已保存材料；未知项和必需冲突不会自动裁决。', 'Review each saved fragment first. Unknowns and required conflicts will not be decided automatically.');
  if (/共享方向恢复材料已变化/.test(detail)) return tr('恢复材料已变化，请刷新页面并重新核对后再保存。', 'Recovery material changed. Refresh and review it before saving.');
  if (/候选识别失败/.test(detail)) return tr('候选识别未完成，请查看任务状态和项目接入信息后重试。', 'Page discovery did not finish. Check task status and project connection before retrying.');
  if (/待复核/.test(detail)) return tr('源码已更新，原简报待复核。请重新生成本页简报。', 'Source updated. Review or regenerate the brief.');
  if (/任务中断/.test(detail)) return tr('任务中断，请核对已保存内容后重试。', 'Task interrupted. Check saved work and retry.');
  if (/超时|timeout|timed out|524/i.test(detail)) return tr('等待响应超时，请先核对任务状态再重试。', 'Request timed out. Check the task status before retrying.');
  if (/429|限流|频繁/.test(detail)) return tr('请求过于频繁，请稍后重试。', 'Too many requests. Try again later.');
  if (/401|鉴权|unauthorized/i.test(detail)) return tr('授权未通过，请检查模型设置后重试。', 'Check model authorization and retry.');
  if (/模型|上游|upstream|relay|provider|502|503/i.test(detail)) return tr('模型服务未能完成请求，请检查模型设置或稍后重试。', 'Check model settings or retry later.');
  if (error instanceof TypeError || error?.name === 'AbortError') return tr('连接中断，请检查网络并核对任务状态。', 'Check the connection and task status.');
  return fallback || tr('操作未完成，请检查输入和连接后重试。', 'Check the inputs and connection, then retry.');
}

async function api(path, options = {}, relayKind) {
  const request = {...options};
  if (relayKind && (path.startsWith('/models/') || relayReady(relayKind))) request.headers = {...request.headers, ...relayHeaders(relayKind)};
  const response = await fetch(`/api${path}`, request);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof result.detail === 'string' ? result.detail : Array.isArray(result.detail) ? result.detail.map(item => item.msg).join(' ') : '';
    const errors = {
      403: detail === 'Project is outside WRITABLE_PROJECT_ROOTS or read-only.' ? tr('该项目目录未开放写入。可取消勾选后以只读方式连接。', 'This project directory is not writable. Uncheck write access to connect read-only.') : tr('没有操作权限，请核对项目权限。', 'Check project permissions.'),
      413: path === '/projects/inspect-upload'
        ? tr('脚本文件为空或超过 2 MB，请选择有效文件。', 'The script is empty or exceeds 2 MB. Choose a valid file.')
        : tr('请选择不超过 10 MiB、2000 万像素的图片。', 'Choose an image up to 10 MiB and 20 megapixels.'),
          409: /恢复材料对应的源码已变化/.test(detail)
            ? tr('恢复材料对应的源码已变化。请核对最新源码后，选择刷新依据并保存。', 'The recovery material is based on changed source. Review the latest source, then refresh the basis before saving.')
            : /逐项核对已保存的分片材料/.test(detail)
              ? tr('请先逐项核对已保存材料；未知项和必需冲突不会自动裁决。', 'Review each saved fragment first. Unknowns and required conflicts will not be decided automatically.')
              : /共享方向恢复材料已变化/.test(detail)
                ? tr('恢复材料已变化，请刷新页面并重新核对后再保存。', 'Recovery material changed. Refresh and review it before saving.')
                : detail.includes('源码证据版本不一致') || detail.includes('源码版本不一致')
        ? tr('源码已更新，建议重新盘点后再生成设计文档。', 'Source files changed. Run inventory again before generating the design brief.')
        : userError(detail, tr('当前状态已变化，请刷新核对后重试。', 'Refresh and check the latest state before retrying.')),
      422: /分片正文超过安全保留上限/.test(detail)
        ? tr('分片正文未被截断或保存；已保留防止误重发的标记。请依据当前页面资料手动核对，不要再次请求模型。', 'Fragments were not truncated or saved; a marker prevents accidental resubmission. Review the current page evidence manually and do not resend the model request.')
        : detail.includes('共享方向未能安全合并')
          ? tr('共享方向未能安全合并，分片材料已保留。请在现有编辑区核对后手动保存；不会重发模型请求。', 'The shared direction could not be safely merged. Fragments are saved for review in the existing editor; no model request will be resent.')
          : tr('无法完成操作，请检查当前项目和输入后重试。', 'The operation could not be completed. Check the project and inputs, then retry.'),
      503: tr('服务暂时不可用，请稍后重试或检查模型设置。', 'The service is temporarily unavailable. Try again later or check Model settings.'),
    };
    const error = new UserError(errors[response.status] || userError(detail));
    error.status = response.status;
    error.detail = detail;
    error.writeOutcome = response.headers.get('X-Frontloom-Write-Outcome');
    throw error;
  }
  return result;
}

const {frontloomConfirm, frontloomNotice, frontloomChoiceDialog} = installInteractionDialog({$, tr, node});
function startLongWait(kind, startedAt) {
  clearInterval(ws.longWaitTimer);
  ws.longWaitKind = kind;
  const banner = $('longWaitBanner');
  banner.hidden = false;
  $('stopLongWait').hidden = kind === 'plan' || kind === 'implementation';
  const update = () => {
    const minutes = Math.floor((Date.now() - startedAt) / 60000);
    $('longWaitText').textContent = tr(`生成时间较长，已等待 ${minutes} 分钟。任务仍在继续。`, `Generation is taking longer than usual; waited ${minutes} minutes. The task is still running.`);
  };
  update();
  ws.longWaitTimer = setInterval(update, 10000);
}
function stopLongWait() {
  clearInterval(ws.longWaitTimer);
  ws.longWaitTimer = undefined;
  ws.longWaitKind = '';
  $('longWaitText').textContent = '';
  $('longWaitBanner').hidden = true;
}
$('continueLongWait').onclick = stopLongWait;
$('stopLongWait').onclick = async () => {
  const kind = ws.longWaitKind;
  if (kind === 'design-request' || kind === 'design-directions') ws.generationAbort?.abort();
  if (kind === 'design-directions') {
    clearTimeout(ws.directionWaitTimeout);
    ws.directionWaitTimeout = undefined;
  }
  if (kind === 'plan' && ws.project) await api(`/projects/${enc(ws.project.id)}/image-plan/cancel`, json('POST', {})).catch(() => {});
  if (kind === 'implementation' && ws.project) await api(`/implementation/${enc(ws.project.id)}/jobs/cancel`, json('POST', {})).catch(() => {});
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
    errorArea.textContent = userError(error);
    errorArea.classList.remove('hidden');
  } finally {
    if (control) control.disabled = false;
    views.workspace.renderAvailability();
  }
}
let modelSettingsReturn;
function openModelSettings(event) {
  modelSettingsReturn = event.currentTarget;
  $('modelSettings').showModal();
  $('modelSettingsClose').focus();
}
for (const id of ['modelSettingsBtn', 'projectTextSettings', 'projectImageSettings', 'inventoryModelSettings', 'planModelSettings', 'specModelSettings']) {
  $(id).onclick = openModelSettings;
}
$('modelSettings').addEventListener('close', () => {
  const trigger = modelSettingsReturn;
  modelSettingsReturn = undefined;
  (trigger?.getClientRects().length ? trigger : $('modelSettingsBtn')).focus({preventScroll: true});
});
const translateModelLists = [];

function saveRelay() {
  for (const [id, key] of Object.entries(relayFields)) relay[key] = $(id).value.trim();
  relay.imageIndependent = $('relayImageIndependent').checked;
  $('relayImageIndependentFields').classList.toggle('hidden', !relay.imageIndependent);
  try {
    localStorage.setItem(relayStorageKey, JSON.stringify(relay));
    ws.relayStorageAvailable = true;
  } catch {
    ws.relayStorageAvailable = false;
  }
  views.workspace.renderAvailability();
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
    const reason = userError(lookupError);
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

export {$, ws, UserError, userError, conflictErrors, designFailures,
  onImplementationReview, implementationOpened, designCanvas, relay, relayConnected,
  relayReady, relayHeaders, notice, tr, enc, json, api, frontloomConfirm,
  frontloomNotice, frontloomChoiceDialog, startLongWait, stopLongWait, node, button, run,
  translateModelLists, views};

const $ = id => document.getElementById(id);
let language = localStorage.getItem('frontloom-lang') === 'en' ? 'en' : 'zh';
let project, config, folderStack = [], selectedFolder;
let designQueuePageIds = new Set();
let designQueueKnownPageIds = new Set();
let referenceId;
let generating = false;
let overview = false;
let overviewPageCount = 0;
let implementation;
let implementationBusy = false;
let implementationReceipt;
let deploymentJob;
let generationNoticeTimer;
const designCanvas = window.mountDesignCanvas($('canvasViewport'), $('artifactGrid'), $('canvasZoom'));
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
function notice(area, text) {
  area.textContent = text;
  area.classList.remove('hidden');
}
const tr = (zh, en) => language === 'zh' ? zh : en;
const enc = encodeURIComponent;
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
        throw new Error(errors[response.status] || detail || `${response.status} ${response.statusText}` || tr('服务器返回了空错误响应。', 'The server returned an empty error response.'));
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
$('modelSettingsBtn').onclick = () => {
  $('modelSettings').showModal();
  $('modelSettingsClose').focus();
};
$('modelSettings').addEventListener('close', () => $('modelSettingsBtn').focus());
const translateModelLists = [];
function updateAnalysisScope() {
  const single = $('analysisScope').value === 'single';
  $('targetPageLabel').classList.toggle('hidden', !single);
  $('targetPage').classList.toggle('hidden', !single);
  $('targetPage').required = single;
  $('analysisNotesLabel').textContent = single ? tr('这页具体想怎么改？（可选）', 'What would you like changed on this page? (optional)') : tr('分析要求（可选）', 'Analysis instructions (optional)');
  $('analysisNotesHelp').textContent = single ? tr('写明这一个页面的专属目标、要改的组件或状态；AI 会以此作为修改要求，并参考其他页面保持整体一致。', 'Describe the goals, components, or states specific to this page. AI will treat this as the requested change and use other pages only for consistency.') : tr('描述希望 AI 在查找代表性页面时考虑的用户目标或流程。', 'Describe a user goal or journey for AI to consider when finding representative pages.');
  $('analysisNotes').placeholder = single ? tr('例如：只调整商品详情页；突出价格和规格选择，把加入购物车按钮固定在移动端底部。', 'Example: Change only product details; emphasize price and options, and pin Add to cart to the bottom on mobile.') : tr('例如：检查用户能否跨页面完成查找商品、加入购物车，并从错误状态恢复。', 'For example: Check whether users can find a product, add it to a cart, and recover from errors across multiple pages.');
}
$('analysisScope').onchange = updateAnalysisScope;
updateAnalysisScope();

function renderAvailability() {
  const textOk = Boolean(config?.ai_configured) || relayReady('text');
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
  $('textModelHint').classList.toggle('hidden', !project || textOk);
  $('textModelHint').textContent = config?.channel_configurable
    ? tr('文本分析和 AI 起草暂不可用，请在「模型设置」检查文本渠道和模型。仍可手动编辑文档。', 'Analysis and AI drafting are unavailable. Check the text channel and model in Model settings. You can still edit briefs manually.')
    : tr('文本分析和 AI 起草暂不可用，请联系管理员。仍可手动编辑文档。', 'Analysis and AI drafting are unavailable. Contact your administrator. You can still edit briefs manually.');
  $('imageModelHint').classList.toggle('hidden', !project || imageOk);
  $('imageModelHint').textContent = config?.channel_configurable
    ? tr('出图暂不可用，请在「模型设置」检查图片渠道和模型。仍可导入图片。', 'Generation is unavailable. Check the image channel and model in Model settings. You can still import images.')
    : tr('出图暂不可用，请联系管理员。仍可导入图片。', 'Generation is unavailable. Contact your administrator. You can still import images.');
  $('relayStatus').classList.toggle('hidden', !config?.channel_configurable);
  const storage = relayStorageAvailable
    ? tr('配置已保存在此浏览器。清空输入框可删除对应配置。', 'Settings are saved in this browser. Clear a field to remove its saved value.')
    : tr('浏览器无法保存配置，当前页面仍可使用。', 'This browser could not save your settings. They still work on this page.');
  if ($('relayStatus').textContent !== storage) $('relayStatus').textContent = storage;
  $('canvasEmpty').textContent = imageOk
    ? tr('生图或导入图片后，设计稿会显示在这里。', 'Generate or import an image to add it to the canvas.')
    : tr('配置图片中转后可生图，也可以直接导入图片。', 'Configure the image relay to generate a design, or import an image.');
  for (const draft of document.querySelectorAll('[data-draft-brief]')) draft.disabled = !textOk;
  const canGenerate = imageOk;
  const aiReady = Boolean(project) && textOk;
  $('analyzeBtn').disabled = !aiReady;
  const missingNotes = Boolean(referenceId && !$('designNotes').value.trim());
  $('generateBtn').textContent = generating ? tr('正在生成…', 'Generating…') : referenceId ? tr('按要求细修此页', 'Refine this page') : tr('仅生成当前页面（1张）', 'Generate one design for this page');
  const selectedPage = project?.pages.find(page => page.id === $('designTarget').value);
  $('saveDesignNotes').disabled = !selectedPage || $('designNotes').value === (selectedPage.design_notes || '');
  const hasTarget = Boolean(selectedPage?.selected && selectedPage.document?.trim());
  $('generateBtn').disabled = !project || !canGenerate || generating || missingNotes || !Boolean(selectedPage?.selected && selectedPage.document?.trim());
  $('importDesign').disabled = !project || missingNotes || !hasTarget;
  $('randomDesignBtn').classList.toggle('hidden', !hasTarget);
  $('randomDesignBtn').disabled = generating || !imageOk || Boolean(referenceId);
  const pending = pendingDesignPages();
  $('batchDesign').disabled = generating || !imageOk || !pending.length || (!textOk && pending.some(page => !page.document?.trim()));
  $('addPageBtn').disabled = !project;
  if (project) updateImplementationControls();
  const canExportApproved = Boolean(project?.artifacts.some(isCurrentApproval));
  $('exportBtn').disabled = !canExportApproved;
  $('exportAllBtn').disabled = !project;
}
function translate() {
  document.documentElement.lang = tr('zh-CN', 'en');
  document.title = tr('Front Loom — 前端设计工作台', 'Front Loom — Frontend design workspace');
  $('analysisNotes').placeholder = tr('例如：检查用户能否跨页面完成查找商品、加入购物车，并从错误状态恢复。', 'For example: Check whether users can find a product, add it to a cart, and recover from errors across multiple pages.');
  $('analysisNotes').setAttribute('aria-label', tr('分析要求（可选）', 'Analysis instructions (optional)'));
  for (const el of document.querySelectorAll('[data-en]')) {
    el.dataset.zh ??= el.textContent;
    el.textContent = tr(el.dataset.zh, el.dataset.en);
  }
  for (const el of document.querySelectorAll('[data-placeholder-en]')) {
    el.dataset.placeholderZh ??= el.placeholder;
    el.placeholder = tr(el.dataset.placeholderZh, el.dataset.placeholderEn);
  }
  $('targetPage').setAttribute('aria-label', tr('想修改哪个页面或区域？', 'Which page or area do you want to change?'));
  $('languageBtn').textContent = tr('EN', '中文');
  $('languageBtn').setAttribute('aria-label', tr('Switch to English', '切换到简体中文'));
  $('modelSettingsClose').setAttribute('aria-label', tr('关闭模型设置', 'Close model settings'));
  for (const update of translateModelLists) update();
  renderAvailability();
}

async function listProjects() {
  const area = $('projects');
  const saved = await api('/projects');
  const choose = button(tr('选择目录…', 'Choose directory…'), () => {
    folderStack = [];
    selectedFolder = undefined;
    $('connectFolder').disabled = true;
    $('projectWritable').checked = false;
  $('folderSelection').textContent = tr('选择一列中的文件夹作为项目', 'Select a folder from the columns');
    $('folderDialog').showModal();
    return run(null, () => renderFolderColumns(), $('folderError'));
  }, 'primary');
  area.replaceChildren(choose);
  for (const item of saved) area.append(button(item.name, () => loadProject(item.id)));
}
async function renderFolderColumns() {
  const host = $('folderItems');
  const path = folderStack.at(-1)?.path;
  const items = await api(`/directories${path ? `?path=${enc(path)}` : ''}`);
  const crumbs = $('folderBreadcrumbs');
  crumbs.replaceChildren();
  const root = button(tr('服务器根目录', 'Server root'), () => run(null, async () => {
    folderStack = [];
    selectedFolder = undefined;
    $('connectFolder').disabled = true;
    await renderFolderColumns();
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
    }, $('folderError')), 'breadcrumb'));
  });
  host.replaceChildren(...items.map(item => {
    const row = node('div', '', 'folder-item');
    const open = button('', () => run(null, async () => {
      folderStack.push(item);
      selectedFolder = item.path;
      $('connectFolder').disabled = false;
      $('folderSelection').textContent = tr(`当前项目：${selectedFolder}`, `Selected project: ${selectedFolder}`);
      await renderFolderColumns();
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
    row.append(open, select);
    return row;
  }));
  if (!items.length) host.append(node('p', path ? tr('此处没有子文件夹', 'No subfolders here') : tr('没有可浏览的文件夹', 'No folders available'), 'folder-empty'));
}

async function connectDirectory(path) {
  const data = await api('/projects', json('POST', {path, writable: $('projectWritable').checked}));
  $('folderDialog').close();
  openProject(data);
  await listProjects();
}
$('connectFolder').onclick = () => run($('connectFolder'), async () => {
  if (!selectedFolder) return;
  await connectDirectory(selectedFolder);
}, $('folderError'));
$('folderDialog').addEventListener('close', () => {
  selectedFolder = undefined;
  folderStack = [];
  $('connectFolder').disabled = true;
  $('projectWritable').checked = false;
  $('folderSelection').textContent = tr('选择一列中的文件夹作为项目', 'Select a folder from the columns');
});

async function loadProject(id) { openProject(await api(`/projects/${enc(id)}`)); }
function openProject(data) {
  if (project?.id !== data.id) {
    overviewPageCount = (data.pages || []).filter(page => page.selected).length;
    overview = overviewPageCount > 1;
    designQueuePageIds = new Set((data.pages || []).filter(page => page.selected).map(page => page.id));
    designQueueKnownPageIds = new Set(designQueuePageIds);
    implementation = undefined;
    implementationReceipt = data.write_receipt;
    deploymentJob = undefined;
    try { implementationReceipt ??= JSON.parse(localStorage.getItem(`frontloom-write:${data.id}`)); }
    catch { /* The receipt stays available during this session. */ }
    $('implementationFeedback').classList.add('hidden');
    referenceId = undefined;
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
  $('sourceStatus').classList.remove('hidden');
  const sourceCount = project.source.indexed_files >= 5000 ? '5,000+' : project.source.indexed_files.toLocaleString(language === 'zh' ? 'zh-CN' : 'en');
  const scanLimit = project.source.indexed_files >= 5000 ? tr('（达到扫描上限）', ' (scan limit reached)') : '';
  $('sourceStatus').textContent = tr(`已连接 ${project.name} · 共发现 ${sourceCount} 个源码文件${scanLimit}（分析时按需读取片段）`, `Connected to ${project.name} · Found ${sourceCount} source files${scanLimit}; excerpts are read as needed for analysis`);
  const journeyDetails = Array.isArray(project.analysis?.journeys) ? project.analysis.journeys.map(journey => `${journey.title || ''}: ${Array.isArray(journey.steps) ? journey.steps.map(step => `${step.page || ''} — ${step.action || ''}`).join(' → ') : ''}`).filter(Boolean).join('\n') : '';
  const productBrief = typeof project.analysis?.product_brief === 'string' ? project.analysis.product_brief : project.analysis?.product_brief ? JSON.stringify(project.analysis.product_brief, null, 2) : '';
  const scopeNote = project.analysis?.scope === 'single'
    ? tr(`本次局部设计目标：${project.analysis.target_page || ''}`, `Focused redesign target: ${project.analysis.target_page || ''}`)
    : project.analysis?.scope === 'full' ? tr('本次分析范围：整个前端', 'Analysis scope: full frontend') : '';
  const summary = project.analysis?.summary || '';
  const designRecommendation = project.analysis?.scope === 'full' && project.analysis?.design_recommendation ? tr(`首轮出图建议（${project.analysis.recommended_design_count || 0} 张）：${project.analysis.design_recommendation}`, `First-pass design recommendation (${project.analysis.recommended_design_count || 0} images): ${project.analysis.design_recommendation}`) : '';
  $('analysisSummary').textContent = [scopeNote, designRecommendation, productBrief ? tr(`全局产品说明:\n${productBrief}`, `Product-wide brief:\n${productBrief}`) : '', summary, journeyDetails ? tr(`跨页面流程:\n${journeyDetails}`, `Cross-page journeys:\n${journeyDetails}`) : ''].filter(Boolean).join('\n\n');
  $('analysisSummary').classList.toggle('hidden', !$('analysisSummary').textContent);
  $('designLocked').classList.add('hidden');
  $('designTools').classList.remove('hidden');
  renderPages();
  renderDesignTargets();
  renderHandoff();
  renderAvailability();
}
function renderPages() {
  const area = $('pageList');
  area.replaceChildren();
  for (const page of project.pages) {
    const card = node('section', '', 'page-card');
    const choice = node('input', '');
    choice.type = 'checkbox';
    choice.checked = page.selected;
    choice.setAttribute('aria-label', tr(`选择 ${page.title}`, `Select ${page.title}`));
    const info = node('div', '');
    info.append(node('strong', page.title), ...(page.recommended ? [node('span', tr('建议首轮设计', 'Recommended first pass'), 'current-tag')] : []), node('small', page.path || ''), node('small', page.purpose || ''));
    if (Array.isArray(page.flows)) info.append(node('small', page.flows.filter(flow => typeof flow === 'string').join(' → ')));
    if (Array.isArray(page.evidence)) info.append(node('small', page.evidence.join(' · ')));
    choice.onchange = () => run(choice, async () => {
      try {
        await savePage(page, {selected: choice.checked});
        if (choice.checked) designQueuePageIds.add(page.id);
        else designQueuePageIds.delete(page.id);
        designQueueKnownPageIds.add(page.id);
      } finally { choice.checked = page.selected; }
      renderWorkspace();
    });
    card.append(choice, info);
    if (page.selected) card.append(briefEditor(page));
    area.append(card);
  }
}
function briefEditor(page) {
  const editor = node('div', '', 'brief-editor');
  const details = document.createElement('details');
  details.open = page.briefOpen === true;
  const summary = node('summary', page.document?.trim() ? tr('查看/编辑 Markdown 功能文档', 'View/edit Markdown functional brief') : tr('展开功能文档文本框（可选）', 'Open the functional brief editor (optional)'));
  details.append(summary);
  const text = node('textarea', page.document || '');
  text.rows = 8;
  text.setAttribute('aria-label', tr('Markdown 功能文档', 'Markdown functional brief'));
  details.append(text);
  details.addEventListener('toggle', () => { page.briefOpen = details.open; });
  const actions = node('div', '', 'button-row actions-left');
  const saveHint = node('small', page.document?.trim() ? tr('文档已保存。', 'Brief saved.') : tr('先用 AI 起草或展开文本框手动填写，再保存。', 'Draft with AI or open the editor to write a brief, then save.'), 'muted small');
  const savedHint = saveHint.textContent;
  const save = button(tr('保存 Markdown', 'Save Markdown'), async () => {
    await savePage(page, {document: text.value});
    page.briefOpen = true;
    onBriefSaved(page);
    saveHint.textContent = tr('文档已保存。', 'Brief saved.');
    renderWorkspace();
  });
  save.disabled = true;
  text.oninput = () => {
    page.briefOpen = true;
    details.open = true;
    save.disabled = text.value === (page.document || '');
    saveHint.textContent = save.disabled ? savedHint : tr('文档有未保存的修改，请保存。', 'Save the changes to this brief.');
  };
  const draft = button(tr('AI 写功能文档', 'Draft brief with AI'), async () => {
    if (text.value.trim() && !confirm(tr('用 AI 生成的文档替换当前内容？', 'Replace the current brief with an AI draft?'))) return;
    const result = await api(`/pages/${enc(project.id)}/${enc(page.id)}/document`, json('POST', {language}), 'text');
    Object.assign(page, result);
    page.briefOpen = true;
    details.open = true;
    text.value = result.document;
    save.disabled = true;
    saveHint.textContent = tr('AI 文档已生成并保存，可展开检查或修改。', 'AI brief drafted and saved. Expand it to review or edit.');
    onBriefSaved(page);
  });
  draft.dataset.draftBrief = 'true';
  draft.disabled = !(config?.ai_configured || relayReady('text'));
  const openDesign = button(tr('打开该页设计', 'Open this page in design'), () => {
    if (!page.document?.trim()) {
      notice($('feedback'), tr('请先生成或保存功能文档，再打开该页的设计工作区。', 'Draft or save the functional brief before opening this page in the design workspace.'));
      return;
    }
    openCanvasSettings(page.id);
    $('feedback').classList.add('hidden');
    document.querySelector('#designTools').scrollIntoView({behavior: 'smooth', block: 'start'});
    $('designTarget').focus();
  });
  actions.append(draft, save, openDesign);
  editor.append(details, actions, saveHint);
  return editor;
}
function onBriefSaved(page) {
  renderDesignTargets();
  renderHandoff();
  const needsReview = project.artifacts.some(item => item.page_id === page.id && item.approved && !isCurrentApproval(item));
  notice($('feedback'), needsReview
    ? tr('功能文档已保存。对应设计稿需要复审。', 'Brief saved. The corresponding design needs another review.')
    : tr('功能文档已保存。', 'Brief saved.'));
}
async function savePage(page, changes) {
  Object.assign(page, await api(`/pages/${enc(project.id)}/${enc(page.id)}`, json('PATCH', changes)));
}
$('analyzeBtn').onclick = () => run($('analyzeBtn'), async () => {
  if (!confirm(tr('将筛选出的源码路径与代码片段发送给已配置的文本模型进行页面和用户流程分析？', 'Send selected source paths and code excerpts to the configured text provider for page and user-journey analysis?'))) return;
  const id = project.id;
  const progress = $('analysisProgress');
  const progressText = $('analysisProgressText');
  const started = Date.now();
  progress.classList.remove('hidden', 'complete', 'error');
  progress.setAttribute('role', 'status');
  progress.setAttribute('aria-live', 'polite');
  progressText.textContent = tr('正在读取源码片段并分析代表性页面… 已等待 0 秒。', 'Reading source excerpts and analyzing representative pages… 0s elapsed.');
  const timer = setInterval(() => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    progressText.textContent = tr(`正在分析代表性页面…已等待 ${seconds} 秒，请稍候。`, `Analyzing representative pages… ${seconds}s elapsed. Please wait.`);
  }, 1000);
  try {
    const payload = {project_id: id, scope: $('analysisScope').value, target_page: $('targetPage').value.trim(), instructions: $('analysisNotes').value, language};
    await api('/analyze/jobs', json('POST', payload), 'text');
    let result;
    for (let attempt = 0; attempt < 300; attempt++) {
      const job = await api(`/analyze/jobs/${enc(id)}`, {cache: 'no-store'});
      if (job.status === 'ready') { result = job.result; break; }
      if (job.status === 'failed') throw new Error(job.detail || tr('分析任务失败，服务端未返回错误详情。', 'Analysis failed without server error details.'));
      if (job.status === 'idle') throw new Error(tr('分析任务已中断。请重新开始；若服务刚重启，这是预期现象。', 'The analysis task was interrupted. Start again; a server restart can interrupt an active task.'));
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (!result) throw new Error(tr('等待分析结果超时。任务可能仍在运行，请稍后检查或重新打开项目。', 'Timed out waiting for analysis. The job may still be running; check again shortly or reopen the project.'));
    if (project.id === id) {
      await loadProject(id);
      const count = Array.isArray(result.pages) ? result.pages.length : 0;
      progress.classList.add('complete');
      progress.classList.remove('error');
      progress.setAttribute('role', 'status');
      progress.setAttribute('aria-live', 'polite');
      progressText.textContent = tr(`分析完成：找到 ${count} 个候选页面类型。请检查并勾选要设计的页面。`, `Analysis complete: ${count} candidate page types found. Review and select the ones to design.`);
      setTimeout(() => progress.classList.add('hidden'), 8000);
    }
  } catch (error) {
    progress.classList.add('error');
    progress.classList.remove('complete');
    progressText.textContent = tr(`分析未完成：${error.message}。可检查模型设置、服务状态后重试。`, `Analysis failed: ${error.message}. Check model settings/service status and retry.`);
    progress.setAttribute('role', 'alert');
    progress.setAttribute('aria-live', 'assertive');
    progress.classList.remove('hidden');
    throw error;
  } finally {
    clearInterval(timer);
  }
});
$('addPageBtn').onclick = () => $('pageDialog').showModal();
$('addPageForm').onsubmit = event => {
  event.preventDefault();
  run(event.submitter, async () => {
    const page = await api('/pages', json('POST', {project_id: project.id, title: $('pageTitle').value.trim(), path: $('pagePath').value, description: $('pagePurpose').value}));
    project.pages.push(page);
    designQueuePageIds.add(page.id);
    designQueueKnownPageIds.add(page.id);
    $('pageDialog').close();
    $('addPageForm').reset();
    renderWorkspace();
  }, $('pageError'));
};

function renderDesignTargets() {
  const picker = $('designTarget');
  const previous = picker.value;
  picker.replaceChildren();
  for (const page of project.pages) {
    if (page.selected && page.document?.trim()) picker.add(new Option(page.title, page.id));
  }
  if (!picker.options.length) picker.add(new Option(tr('暂无已保存文档的页面', 'No pages with saved briefs'), ''));
  picker.disabled = !picker.value;
  if ([...picker.options].some(option => option.value === previous)) picker.value = previous;
  if (!previous && picker.value) $('designNotes').value = project.pages.find(page => page.id === picker.value)?.design_notes || '';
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
  clearPrompt();
  renderArtifacts();
}
function selectDesignTarget(id, preserveOverview = false) {
  if (!preserveOverview) overview = false;
  $('designTarget').value = id;
  $('designNotes').value = project.pages.find(page => page.id === id)?.design_notes || '';
  referenceId = undefined;
  $('designFeedback').classList.add('hidden');
  clearPrompt();
  renderArtifacts();
  renderAvailability();
}
function openCanvasSettings(id, preserveOverview = false) {
  selectDesignTarget(id, preserveOverview);
  const page = project.pages.find(item => item.id === id);
  $('canvasInspectorTitle').textContent = page?.title || tr('当前页面设置', 'Current page settings');
  $('canvasInspector').classList.remove('hidden');
  $('designNotes').focus();
}
function designPayload() {
  return {project_id: project.id, page_id: $('designTarget').value, prompt: $('designNotes').value, base_artifact_id: referenceId};
}
function findArtifact(id) {
  return project.artifacts.find(item => item.id === id);
}
function designPage(artifact) {
  return project.pages.find(page => page.id === artifact.page_id);
}
function isCurrentApproval(artifact) {
  if (!artifact.approved) return false;
  const page = designPage(artifact);
  return Boolean(page?.document?.trim() && (artifact.reviewed_revision ?? artifact.brief_revision) === page.brief_revision);
}
function imageURL(artifact) {
  return `/api/artifacts/${enc(project.id)}/${enc(artifact.filename)}`;
}
function previewImage(artifact, title) {
  $('imageTitle').textContent = title;
  $('largeImage').src = imageURL(artifact);
  $('largeImage').alt = title;
  $('openImage').href = imageURL(artifact);
  $('imageDialog').showModal();
}
function imageButton(artifact, title) {
  const preview = button('', () => {
    if (designPage(artifact)) openCanvasSettings(artifact.page_id, true);
    else previewImage(artifact, title);
  }, 'image-button');
  preview.setAttribute('aria-label', tr(`打开 ${title} 的画布设置`, `Open canvas settings for ${title}`));
  const img = node('img', '');
  img.loading = 'lazy';
  img.alt = '';
  img.src = imageURL(artifact);
  preview.append(img);
  return preview;
}
function chooseReference(id) {
  const artifact = findArtifact(id);
  if (artifact && (overview || $('designTarget').value !== artifact.page_id)) selectDesignTarget(artifact.page_id, overview);
  referenceId = id;
  clearPrompt();
  renderArtifacts();
  renderAvailability();
  if (artifact) {
    $('canvasInspectorTitle').textContent = designPage(artifact)?.title || tr('当前页面设置', 'Current page settings');
    $('canvasInspector').classList.remove('hidden');
    $('designNotes').focus();
  }
}
async function confirmDesign(artifact) {
  const id = project.id;
  const page = designPage(artifact);
  const reviewRevision = page?.brief_revision;
  const comparedRevision = artifact.reviewed_revision ?? artifact.brief_revision;
  if (page && reviewRevision !== comparedRevision && !confirm(tr('请先核对当前功能文档。确认这张图符合最新版要求？', 'Confirm this image matches the current functional brief?'))) return;
  const result = await api(`/artifacts/${enc(id)}/${enc(artifact.id)}/approve`, json('POST', {brief_revision: reviewRevision}));
  if (project.id !== id) return;
  for (const item of project.artifacts.filter(item => item.page_id === artifact.page_id)) item.approved = item.id === artifact.id;
  Object.assign(artifact, result);
  clearPrompt();
  renderArtifacts();
  renderHandoff();
  notice($('designFeedback'), tr('已确认。04 里可以直接查看实现参考。', 'Confirmed. View the implementation reference in step 04.'));
}
function renderArtifacts() {
  const cards = [];
  const isMultiPage = project.pages.filter(page => page.selected).length > 1;
  if (!isMultiPage) overview = false;
  const toggle = $('canvasOverview');
  toggle.classList.toggle('hidden', !isMultiPage);
  toggle.setAttribute('aria-pressed', String(overview));
  toggle.textContent = overview ? tr('返回单页', 'Back to page') : tr('多页总览', 'Multi-page overview');
  const target = overview ? '' : $('designTarget').value;
  const versions = target ? project.artifacts.filter(item => item.page_id === target) : project.pages.filter(page => page.selected).flatMap(page => {
    const items = project.artifacts.filter(item => item.page_id === page.id);
    return [items.find(isCurrentApproval) || items.at(-1)].filter(Boolean);
  });
  const reference = findArtifact(referenceId);
  $('canvasEmpty').classList.toggle('hidden', Boolean(versions.length));
  $('designHint').textContent = versions.length
    ? tr('点击设计图打开本页浮动设置；选作细修底稿后可直接输入要求。点击「放大预览」查看大图。', 'Click a design to open its floating page settings. Select a revision base and enter notes there; use “Preview” to enlarge the image.')
    : tr('还没有设计稿。生成或导入一张图片后即可预览。', 'Generate or import a design to preview it here.');
  $('revisionBase').classList.toggle('hidden', !reference);
  if (reference) $('revisionBase').replaceChildren(
    node('span', tr(`以第 ${versions.indexOf(reference) + 1} 版为底稿。`, `Editing version ${versions.indexOf(reference) + 1}.`)),
    button(tr('取消选择', 'Clear selection'), () => chooseReference(undefined)),
  );
  for (let index = versions.length - 1; index >= 0; index--) {
    const artifact = versions[index];
    const title = target ? tr(`第 ${index + 1} 版`, `Version ${index + 1}`) : designPage(artifact).title;
    const current = isCurrentApproval(artifact);
    const card = node('article', '', 'artifact');
    card.dataset.canvasId = artifact.id;
    card.classList.toggle('selected-artifact', artifact === reference);
    const meta = node('div', '', 'artifact-meta');
    const status = node('div', '', 'version-status');
    status.dataset.cardHandle = '';
    status.append(node('strong', title));
    if (artifact.source === 'import') status.append(node('span', tr('导入', 'Imported')));
    if (artifact.base_artifact_id) {
      const baseIndex = versions.findIndex(item => item.id === artifact.base_artifact_id);
      if (baseIndex >= 0) status.append(node('span', tr(`细修自第 ${baseIndex + 1} 版`, `Edited from v${baseIndex + 1}`)));
    }
    if (artifact.approved) status.append(node('strong', current ? tr('已确认', 'Approved') : tr('文档已更新 · 待复审', 'Brief updated · review needed'), current ? 'current-tag' : 'review-tag'));
    else if (artifact.brief_revision && artifact.brief_revision !== designPage(artifact)?.brief_revision) {
      status.append(node('strong', tr('基于旧版文档', 'Based on an earlier brief'), 'review-tag'));
    }
    const select = node('label', '', 'reference-pick');
    const radio = node('input', '');
    radio.type = 'radio';
    radio.name = 'revision-base';
    radio.checked = artifact === reference;
    radio.setAttribute('aria-label', tr(`选第 ${index + 1} 版细修`, `Select version ${index + 1} to edit`));
    radio.onchange = () => chooseReference(artifact.id);
    select.append(radio, node('span', tr('选作细修底稿', 'Select as revision base')));
    meta.append(select, button(tr('放大预览', 'Preview'), () => previewImage(artifact, title)));
    meta.append(button(tr('设置本页', 'Page settings'), () => openCanvasSettings(artifact.page_id, true)));
    if (artifact.prompt) meta.append(button(tr('查看生成说明', 'View generation prompt'), () => showPrompt(artifact.prompt)));
    if (!current) {
      const approve = button(artifact.approved ? tr('复审并确认', 'Review and confirm') : tr('确认此稿', 'Approve design'), () => confirmDesign(artifact), 'approve');
      approve.onclick = () => run(approve, () => confirmDesign(artifact), $('designFeedback'));
      approve.disabled = !designPage(artifact)?.document?.trim();
      meta.append(approve);
    }
    card.append(status, imageButton(artifact, title), meta);
    cards.push(card);
  }
  designCanvas.render(`${project.id}:${target}`, cards);
}
function updateImplementationControls() {
  const selected = project.pages.filter(page => page.selected);
  const remaining = selected.filter(page => !project.artifacts.some(item => item.page_id === page.id && isCurrentApproval(item)));
  const proposal = implementation?.projectId === project.id ? implementation : undefined;
  const blockers = [];
  if (!project.writable) blockers.push(tr('请重新连接项目并勾选写入权限。', 'Reconnect the project with write permission.'));
  if (!selected.length) blockers.push(tr('请在 02 勾选要实现的页面。', 'Select pages in step 02.'));
  if (remaining.length) {
    const titles = remaining.map(page => page.title).join('、');
    blockers.push(tr(`请在 03 确认这些页面的稿件：${titles}。旧稿仍可复审确认。`, `Approve designs in step 03 for: ${titles}. You can review and reuse existing designs.`));
  }
  if (!(config?.ai_configured || relayReady('text'))) blockers.push(tr('请在「模型设置」选择支持图片输入的文本模型。', 'Select a vision-capable text model in Model settings.'));
  $('handoffIntro').textContent = blockers.join(' ') || (proposal
    ? tr('方案已就绪，可直接写入项目，也可展开查看代码差异。', 'The proposal is ready. Apply it now or expand the code diff.')
    : tr('所有已确认的勾选页面会一起分析并生成一份统一代码方案；确认方案后一次写回项目。', 'All approved selected pages are analyzed together into one implementation proposal, then written to the project in one apply step after you confirm.'));
  $('planImplementation').disabled = implementationBusy || !project.writable || !selected.length || Boolean(remaining.length) || !(config?.ai_configured || relayReady('text'));
  const planButton = $('planImplementation');
  planButton.classList.toggle('hidden', Boolean(proposal));
  planButton.classList.toggle('primary', !implementationReceipt);
  planButton.classList.toggle('quiet', Boolean(implementationReceipt));
  planButton.textContent = implementationReceipt ? tr('生成下一次改动', 'Generate another change') : tr('按确认稿生成前端代码改动', 'Generate frontend code changes');
  $('applyImplementation').classList.toggle('hidden', !proposal);
  $('applyImplementation').disabled = implementationBusy || !proposal || !project.writable || Boolean(remaining.length);
  return proposal;
}
function renderHandoff() {
  const proposal = updateImplementationControls();
  const receipt = $('implementationReceipt');
  $('deployImplementation').classList.toggle('hidden', !implementationReceipt?.deployment_token);
  $('deployImplementation').disabled = Boolean(deploymentJob);
  receipt.classList.toggle('hidden', !implementationReceipt);
  if (implementationReceipt) {
    const {files, at} = implementationReceipt;
    const date = new Date(at).toLocaleString(language === 'zh' ? 'zh-CN' : 'en');
    receipt.textContent = tr(`上次写入成功 · ${date} · ${files.length} 个文件\n${files.join('、')}`, `Last write succeeded · ${date} · ${files.length} files\n${files.join(', ')}`);
    if (!implementationReceipt.deployment_token) receipt.textContent += '\n' + tr('此项目尚无已配置的部署任务。', 'No deployment task is configured for this project.');
  } else {
    receipt.textContent = '';
  }
  $('implementationDiff').textContent = proposal?.diff || '';
  const review = $('implementationReview');
  review.classList.toggle('hidden', !proposal);
  if (!proposal) review.open = false;
  const validation = $('implementationValidation');
  validation.classList.toggle('hidden', !proposal?.validation);
  const {checked = [], skipped = []} = proposal?.validation ?? {};
  validation.textContent = [
    checked.length && tr(`${checked.length} 个文件通过语法检查。`, `${checked.length} files passed syntax checks.`),
    skipped.length && tr(`未自动检查：${skipped.join('、')}。`, `Not checked automatically: ${skipped.join(', ')}.`),
  ].filter(Boolean).join(' ');
  const area = $('handoffGrid');
  area.replaceChildren();
  const chosen = project.artifacts.filter(item => item.approved && designPage(item));
  if (!chosen.length) area.append(node('p', tr('在 03 确认设计稿后，这里会显示实现参考。', 'Approve a design in step 03 to see it here.'), 'empty-state'));
  for (const artifact of chosen) {
    const page = designPage(artifact);
    const title = page.title;
    const card = node('article', '', 'handoff-card');
    const heading = node('div', '', 'handoff-heading');
    heading.append(node('h4', title));
    if (page?.path) heading.append(node('small', page.path, 'muted'));
    if (!isCurrentApproval(artifact)) {
      heading.append(node('strong', tr('文档已更新 · 待复审', 'Brief updated · review needed'), 'review-tag'));
      heading.append(button(tr('回到审稿', 'Review design'), () => {
        selectDesignTarget(artifact.page_id);
        $('designTarget').focus();
      }));
    }
    card.append(heading, imageButton(artifact, title));
    if (page) {
      const brief = node('details', '', 'handoff-brief');
      brief.open = true;
      brief.append(node('summary', tr('当前功能文档', 'Current functional brief')), node('pre', page.document || '', 'prompt'));
      card.append(brief);
    }
    area.append(card);
  }
}
$('canvasOverview').onclick = () => {
  overview = !overview;
  referenceId = undefined;
  renderArtifacts();
  renderAvailability();
};
$('designTarget').onchange = () => selectDesignTarget($('designTarget').value, overview);
$('closeCanvasInspector').onclick = () => $('canvasInspector').classList.add('hidden');
$('designNotes').oninput = () => { clearPrompt(); renderAvailability(); };
$('saveDesignNotes').onclick = () => run($('saveDesignNotes'), async () => {
  const page = project.pages.find(item => item.id === $('designTarget').value);
  if (!page) return;
  await savePage(page, {design_notes: $('designNotes').value});
  notice($('designFeedback'), tr('本页设计要求已保存。', 'Page design notes saved.'));
  renderAvailability();
}, $('designFeedback'));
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
$('randomDesignBtn').onclick = () => run($('randomDesignBtn'), () => {
  const styles = [
    tr('尝试编辑感强的杂志式布局：大胆标题、非对称网格、精致留白。', 'Try an editorial layout: bold headlines, asymmetric grids, generous whitespace.'),
    tr('尝试温暖柔和的风格：自然色彩、圆润卡片、亲和的层次。', 'Try a warm, approachable style: natural colors, soft cards, friendly hierarchy.'),
    tr('尝试简洁现代的产品风格：清晰网格、克制配色、突出操作。', 'Try a clean modern product style: precise grid, restrained palette, clear actions.'),
    tr('尝试鲜明活泼的风格：高对比色彩、有表现力的图形和轻快节奏。', 'Try a vivid expressive style: high-contrast colors, graphic details, energetic rhythm.'),
  ];
  const style = styles[Math.floor(Math.random() * styles.length)];
  $('designNotes').value = [$('designNotes').value.trim(), style].filter(Boolean).join('\n');
  clearPrompt();
  renderAvailability();
  return generateDesign();
});
$('generateBtn').onclick = () => run($('generateBtn'), () => generateDesign(), $('designFeedback'));
async function generateDesign() {
  const payload = designPayload();
  const message = payload.base_artifact_id
    ? tr('将选中的底稿和改稿要求发给图片模型？上游可能收费。', 'Send the selected image and revision notes to the image model? Your provider may charge.')
    : tr('调用图片模型生成一张图？上游可能收费。', 'Generate one image? Your provider may charge.');
  if (!confirm(message)) return;
  const selectedPage = project.pages.find(page => page.id === payload.page_id);
  if (selectedPage && selectedPage.design_notes !== payload.prompt) await savePage(selectedPage, {design_notes: payload.prompt});
  clearTimeout(generationNoticeTimer);
  $('generationProgress').classList.remove('complete');
  const progressText = $('generationProgressText');
  const started = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    progressText.textContent = tr(`图片模型正在生成…已等待 ${seconds} 秒。`, `Image model is generating… ${seconds}s elapsed.`);
  }, 1000);
  progressText.textContent = tr('图片模型正在生成…已等待 0 秒。', 'Image model is generating… 0s elapsed.');
  $('generationProgress').classList.remove('hidden');
  generating = true;
  renderAvailability();
  try {
    const artifact = await api('/designs/generate', json('POST', payload), 'image');
    addDesignVersion(payload, artifact);
    $('generationProgress').classList.add('complete');
    progressText.textContent = tr('生成完成，设计稿已加入画布。', 'Generation complete. The design was added to the canvas.');
    generationNoticeTimer = setTimeout(() => $('generationProgress').classList.add('hidden'), 8000);
  } catch (error) {
    $('generationProgress').classList.add('complete');
    progressText.textContent = tr('生图未完成，请查看下方错误提示。', 'Generation did not complete. Check the error below.');
    generationNoticeTimer = setTimeout(() => $('generationProgress').classList.add('hidden'), 8000);
    throw error;
  } finally {
    clearInterval(timer);
    generating = false;
    renderAvailability();
  }
}
$('importDesign').onchange = () => run($('importDesign'), async () => {
  const file = $('importDesign').files[0];
  if (!file) return;
  $('importDesign').value = '';
  const payload = designPayload();
  const query = new URLSearchParams({notes: payload.prompt});
  if (payload.base_artifact_id) query.set('base_artifact_id', payload.base_artifact_id);
  const artifact = await api(`/designs/import/${enc(payload.project_id)}/${enc(payload.page_id)}?${query}`, {method: 'POST', body: file});
  addDesignVersion(payload, artifact);
}, $('designFeedback'));
function addDesignVersion(payload, artifact) {
  if (project.id !== payload.project_id) return;
  project.artifacts.push(artifact);
  if (!overview && $('designTarget').value !== payload.page_id) return;
  renderArtifacts();
  notice($('designFeedback'), tr('新版本已加入，可以放大预览或确认。', 'New version added. Preview or approve it above.'));
}
function pendingDesignPages() {
  return project?.pages.filter(page => page.selected && designQueuePageIds.has(page.id) && !project.artifacts.some(item => item.page_id === page.id && item.brief_revision === page.brief_revision)) ?? [];
}
$('batchDesign').onclick = () => run($('batchDesign'), async () => {
  const pages = pendingDesignPages();
  if (!pages.length || !confirm(tr(`为 ${pages.length} 个页面生成设计？缺失的功能文档会先由文本模型起草，上游可能收费。`, `Generate designs for ${pages.length} pages? The text model will draft missing briefs first. Your providers may charge.`))) return;
  const id = project.id;
  overview = pages.length > 1;
  referenceId = undefined;
  renderArtifacts();
  clearTimeout(generationNoticeTimer);
  const progress = $('generationProgress');
  progress.classList.remove('hidden', 'complete');
  generating = true;
  renderAvailability();
  const started = Date.now();
  let completed = 0;
  const failures = [];
  let title = '';
  const queue = pages.map(page => page.title).join(' → ');
  const update = () => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    $('generationProgressText').textContent = tr(`队列：${queue} · 已处理 ${completed}/${pages.length} · 正在处理：${title} · ${seconds} 秒`, `Queue: ${queue} · ${completed}/${pages.length} done · Processing: ${title} · ${seconds}s`);
  };
  const timer = setInterval(update, 1000);
  try {
    for (const page of pages) {
      if (project?.id !== id) break;
      title = page.title;
      update();
      try {
        if (!page.document?.trim()) Object.assign(page, await api(`/pages/${enc(id)}/${enc(page.id)}/document`, json('POST', {language}), 'text'));
        if (project?.id !== id) break;
        const notes = page.id === $('designTarget').value ? $('designNotes').value : (page.design_notes || '');
        if (page.design_notes !== notes) await savePage(page, {design_notes: notes});
        const payload = {project_id: id, page_id: page.id, prompt: notes};
        addDesignVersion(payload, await api('/designs/generate', json('POST', payload), 'image'));
      } catch (error) {
        failures.push(`${page.title} · ${error.message}`);
      }
      completed++;
    }
  } finally {
    clearInterval(timer);
    generating = false;
    progress.classList.add('hidden');
    renderWorkspace();
  }
  if (project?.id === id) notice($('designFeedback'), failures.length ? failures.join(' / ') : tr('批量生成完成。请在总览画布审阅各页设计。', 'Batch complete. Review each design on the overview canvas.'), Boolean(failures.length));
}, $('designFeedback'));

async function withImplementationProgress(message, action) {
  const progress = $('implementationProgress');
  const started = Date.now();
  const update = () => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    $('implementationProgressText').textContent = `${message} ${tr(`已等待 ${seconds} 秒。`, `${seconds}s elapsed.`)}`;
  };
  implementationBusy = true;
  renderHandoff();
  update();
  progress.classList.remove('hidden');
  const timer = setInterval(update, 1000);
  try {
    return await action();
  } finally {
    clearInterval(timer);
    progress.classList.add('hidden');
    implementationBusy = false;
    renderHandoff();
  }
}

async function waitForImplementation(id) {
  const endpoint = `/implementation/${enc(id)}/jobs`;
  for (let attempt = 0; attempt < 180; attempt++) {
    if (project?.id !== id) return;
    const result = await api(endpoint, {cache: 'no-store'}).catch(() => null);
    if (result?.status === 'ready') return result.proposal;
    if (result?.status === 'failed') throw new Error(result.detail);
    if (result?.status === 'idle') throw new Error(tr('生成任务已中断，请重新生成。', 'The generation job was interrupted. Start a new one.'));
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(tr('暂时无法取得生成结果，可以重新打开项目查看。', 'The result is unavailable. Reopen the project to check again.'));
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
    const proposal = result.proposal ?? await withImplementationProgress(
      tr('正在生成代码方案并检查语法…', 'Generating and checking code changes…'), () => waitForImplementation(id),
    );
    if (project?.id !== id || !proposal) return;
    implementation = {projectId: id, ...proposal};
    renderHandoff();
  } catch (error) {
    if (project?.id === id) notice($('implementationFeedback'), error.message);
  }
}

$('planImplementation').onclick = () => run($('planImplementation'), async () => {
  if (!confirm(tr('将确认稿、功能文档和相关源码发给当前文本模型，生成代码差异？', 'Send approved images, briefs and relevant source to the current text model to generate a diff?'))) return;
  const id = project.id;
  implementation = undefined;
  const result = await withImplementationProgress(
    tr('正在生成代码方案并检查语法…', 'Generating and checking code changes…'),
    async () => {
      await api(`/implementation/${enc(id)}/jobs`, {method: 'POST'}, 'text');
      return waitForImplementation(id);
    },
  );
  if (project?.id !== id) return;
  implementation = {projectId: id, ...result};
  renderHandoff();
}, $('implementationFeedback'));
$('applyImplementation').onclick = () => run($('applyImplementation'), async () => {
  const {projectId, token} = implementation;
  if (project?.id !== projectId || !confirm(tr(`按确认稿写入改动，并写入 ${project.path}？`, `Write the changes based on the approved design to ${project.path}?`))) return;
  const receipt = await withImplementationProgress(
    tr('正在复查并写入项目文件…', 'Rechecking and writing project files…'),
    () => api(`/implementation/${enc(projectId)}/apply`, json('POST', {token})),
  );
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
  } catch (error) {
    notice($('startupStatus'), `${tr('工作区连接失败。', 'Could not connect to the workspace.')} ${error.message}`);
    $('retryStartup').classList.remove('hidden');
  }
}
$('retryStartup').onclick = initializeWorkspace;
initializeWorkspace();

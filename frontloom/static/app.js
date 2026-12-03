const $ = id => document.getElementById(id);
let language = localStorage.getItem('frontloom-lang') === 'en' ? 'en' : 'zh';
let project, config, folderStack = [], activeBrief;
let promptVersion = 0;
const tr = (zh, en) => language === 'zh' ? zh : en;
const enc = encodeURIComponent;
const json = (method, data) => ({method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});

async function api(path, options) {
  const response = await fetch(`/api${path}`, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errors = {
      403: tr('此入口无法访问服务器工作区。', 'This entry point cannot access the server workspace.'),
      413: tr('请选择不超过 10 MiB、2000 万像素的图片。', 'Choose an image up to 10 MiB and 20 megapixels.'),
      422: tr('无法完成操作。请检查代码文件、功能文档或图片格式。', 'Check source files, the brief, or the image format.'),
      503: tr('请先配置模型 API Key。', 'Configure a model API key first.'),
    };
    throw new Error(errors[response.status] || (typeof result.detail === 'string' ? result.detail : response.statusText));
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
function renderAvailability() {
  $('modelStatus').textContent = config?.ai_configured ? tr('模型已配置', 'Model configured') : tr('待配置模型 API Key', 'Model API key required');
  $('modelHelp').textContent = config?.isolated_workspace
    ? tr('此工作区挂载了示例项目。可以手写功能文档、整理提示词、导入设计稿并导出 ZIP。站内 AI 需要服务端模型 API Key。', 'This workspace includes a sample repository. Write briefs, copy prompts, import designs, and export a ZIP. Built-in AI requires a server-side model API key.')
    : config?.ai_configured ? tr('02 使用文本模型。03 可使用图片模型，也可到无限画布手动生图。', 'Step 02 uses a text model. Step 03 can use the image model or Infinite Canvas.')
    : tr('在自部署服务的 .env 填写 MODEL_API_KEY、MODEL_BASE_URL、MODEL_NAME 和 IMAGE_MODEL，再重启。仍可手写功能文档、复制提示词到无限画布并导入图片。', 'Set MODEL_API_KEY, MODEL_BASE_URL, MODEL_NAME, and IMAGE_MODEL in the server .env and restart. Manual briefs, prompt copy, and image import still work.');
  $('analyzeBtn').disabled = !project || !config?.ai_configured;
  $('generateBtn').disabled = !project || !config?.ai_configured;
  $('directionBtn').disabled = !project || !config?.ai_configured || $('designTarget').value !== 'direction';
  $('addPageBtn').disabled = !project;
  $('exportBtn').disabled = !project;
  $('quickExportBtn').disabled = !project;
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
  $('languageBtn').textContent = tr('EN', '中文');
  renderAvailability();
}

async function listProjects() {
  const area = $('projects');
  const saved = await api('/projects');
  const choose = button(tr('选择目录…', 'Choose directory…'), () => {
    folderStack = [];
    $('folderDialog').showModal();
    return run(null, showFolders, $('folderError'));
  }, 'primary');
  area.replaceChildren(choose);
  if (config?.isolated_workspace && !saved.length) {
    const roots = await api('/directories');
    for (const root of roots) area.append(button(tr('连接示例项目', 'Connect sample project'), async () => {
      openProject(await api('/projects', json('POST', {path: root.path})));
      await listProjects();
    }));
  }
  for (const item of saved) area.append(button(item.name, () => loadProject(item.id)));
}
async function showFolders(path = folderStack.at(-1)) {
  const items = await api(`/directories${path ? `?path=${enc(path)}` : ''}`);
  $('folderLocation').textContent = path || tr('已授权的挂载目录', 'Allowed mounts');
  $('folderItems').replaceChildren(...items.map(item => button(item.name + ' ›', () => run(null, async () => {
    await showFolders(item.path);
    folderStack.push(item.path);
  }, $('folderError')))));
  if (!items.length) $('folderItems').append(node('p', path ? tr('此目录没有可选的子目录。', 'No subdirectories.') : tr('还没有可用挂载，请先配置服务器目录。', 'Configure a server mount first.')));
  $('connectFolder').disabled = !path;
  $('folderBack').disabled = !path;
}
$('folderBack').onclick = () => run(null, async () => {
  const parent = folderStack.slice(0, -1);
  folderStack = parent;
  await showFolders();
}, $('folderError'));
$('connectFolder').onclick = () => run($('connectFolder'), async () => {
  const data = await api('/projects', json('POST', {path: folderStack.at(-1)}));
  $('folderDialog').close();
  openProject(data);
  await listProjects();
}, $('folderError'));

async function loadProject(id) { openProject(await api(`/projects/${enc(id)}`)); }
function openProject(data) {
  if (project?.id !== data.id) {
    activeBrief = undefined;
    $('designTarget').value = '';
    $('designNotes').value = '';
    clearPrompt();
  }
  project = data;
  renderWorkspace();
}
function renderWorkspace() {
  if (!project) return;
  $('sourceStatus').classList.remove('hidden');
  $('sourceStatus').textContent = tr(`已连接 ${project.name} · 已实际读取 ${project.source.sample}`, `Connected to ${project.name} · Read ${project.source.sample}`);
  $('analysisSummary').textContent = project.analysis?.summary || '';
  $('analysisSummary').classList.toggle('hidden', !$('analysisSummary').textContent);
  $('designTools').classList.remove('hidden');
  renderPages();
  renderDesignTargets();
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
    info.append(node('strong', page.title), node('small', page.path || ''), node('small', page.purpose || ''));
    if (Array.isArray(page.evidence)) info.append(node('small', page.evidence.join(' · ')));
    const edit = button(tr('编辑功能文档', 'Edit brief'), () => {
      activeBrief = activeBrief === page.id ? undefined : page.id;
      renderPages();
    });
    edit.disabled = !page.selected;
    choice.onchange = () => run(choice, async () => {
      try { await savePage(page, {selected: choice.checked}); }
      finally { choice.checked = page.selected; }
      activeBrief = page.selected ? page.id : undefined;
      renderWorkspace();
    });
    card.append(choice, info, edit);
    if (page.selected && activeBrief === page.id) card.append(briefEditor(page));
    area.append(card);
  }
}
function briefEditor(page) {
  const editor = node('div', '', 'brief-editor');
  const text = node('textarea', page.document || '');
  text.rows = 8;
  text.setAttribute('aria-label', tr('Markdown 功能文档', 'Markdown functional brief'));
  const actions = node('div', '', 'button-row actions-left');
  const draft = button(tr('AI 写功能文档', 'Draft brief with AI'), async () => {
    if (text.value.trim() && !confirm(tr('用 AI 生成的文档替换当前内容？', 'Replace the current brief with an AI draft?'))) return;
    const result = await api(`/pages/${enc(project.id)}/${enc(page.id)}/document`, json('POST', {language}));
    page.document = result.document;
    text.value = result.document;
    renderDesignTargets();
  });
  draft.disabled = !config?.ai_configured;
  actions.append(draft, button(tr('保存 Markdown', 'Save Markdown'), async () => {
    await savePage(page, {document: text.value});
    renderDesignTargets();
    $('feedback').textContent = tr('功能文档已保存。', 'Brief saved.');
    $('feedback').classList.remove('hidden');
  }));
  editor.append(text, actions);
  return editor;
}
async function savePage(page, changes) {
  Object.assign(page, await api(`/pages/${enc(project.id)}/${enc(page.id)}`, json('PATCH', changes)));
}
$('analyzeBtn').onclick = () => run($('analyzeBtn'), async () => {
  if (!confirm(tr('将代码目录中筛选出的文件路径和片段发送给已配置的文本模型？', 'Send selected source paths and excerpts to the configured text provider?'))) return;
  const id = project.id;
  await api('/analyze', json('POST', {project_id: id, instructions: $('analysisNotes').value, language}));
  if (project.id === id) await loadProject(id);
});
$('addPageBtn').onclick = () => $('pageDialog').showModal();
$('addPageForm').onsubmit = event => {
  event.preventDefault();
  run(event.submitter, async () => {
    const page = await api('/pages', json('POST', {project_id: project.id, title: $('pageTitle').value.trim(), path: $('pagePath').value, description: $('pagePurpose').value}));
    project.pages.push(page);
    activeBrief = page.id;
    $('pageDialog').close();
    $('addPageForm').reset();
    renderWorkspace();
  }, $('pageError'));
};

function renderDesignTargets() {
  const picker = $('designTarget');
  const previous = picker.value;
  picker.replaceChildren(new Option(tr('项目视觉方向板', 'Project direction board'), 'direction'));
  for (const page of project.pages.filter(item => item.selected && item.document?.trim())) picker.add(new Option(page.title, page.id));
  if ([...picker.options].some(option => option.value === previous)) picker.value = previous;
  clearPrompt();
  renderArtifacts();
}
function clearPrompt() {
  promptVersion++;
  $('promptTools').classList.add('hidden');
  $('promptText').textContent = '';
}
function designPayload() {
  return {project_id: project.id, page_id: $('designTarget').value, prompt: $('designNotes').value};
}
function renderArtifacts() {
  const area = $('artifactGrid');
  area.replaceChildren();
  const target = $('designTarget').value;
  for (const artifact of project.artifacts.filter(item => item.page_id === target).reverse()) {
    const card = node('article', '', 'artifact');
    const img = node('img', '');
    img.alt = tr('设计稿预览', 'Design preview');
    img.loading = 'lazy';
    img.src = `/api/artifacts/${enc(project.id)}/${enc(artifact.filename)}`;
    const link = node('a', '');
    link.href = img.src;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.append(img);
    const meta = node('div', '', 'artifact-meta');
    meta.append(artifact.approved ? node('strong', tr('已确认', 'Approved')) : button(tr('确认此稿', 'Approve this design'), async () => {
      await api(`/artifacts/${enc(project.id)}/${enc(artifact.id)}/approve`, {method: 'POST'});
      for (const item of project.artifacts.filter(item => item.page_id === target)) item.approved = item.id === artifact.id;
      clearPrompt();
      renderArtifacts();
    }, 'approve'));
    meta.append(button(tr('查看该稿提示词', 'View prompt'), () => showPrompt(artifact.prompt)));
    card.append(link, meta);
    area.append(card);
  }
}
function showPrompt(text) {
  $('promptText').textContent = text;
  $('promptTools').classList.remove('hidden');
}
$('designTarget').onchange = () => { clearPrompt(); renderAvailability(); renderArtifacts(); };
$('designNotes').oninput = clearPrompt;
$('directionBtn').onclick = () => run($('directionBtn'), async () => {
  const id = project.id;
  const result = await api(`/design-directions/${enc(id)}`, {method: 'POST'});
  if (project.id === id && $('designTarget').value === 'direction') showPrompt(result.prompt);
});
$('previewBtn').onclick = () => run($('previewBtn'), async () => {
  const version = ++promptVersion;
  const result = await api('/designs/prompt', json('POST', designPayload()));
  if (version === promptVersion) showPrompt(result.prompt);
});
$('copyPrompt').onclick = () => run($('copyPrompt'), async () => {
  await navigator.clipboard.writeText($('promptText').textContent);
  $('feedback').textContent = tr('提示词已复制。', 'Prompt copied.');
  $('feedback').classList.remove('hidden');
});
$('generateBtn').onclick = () => run($('generateBtn'), async () => {
  if (!confirm(tr('调用图片模型生成一张图？上游可能收费。', 'Generate one image? Your provider may charge for this request.'))) return;
  const payload = designPayload();
  const artifact = await api('/designs/generate', json('POST', payload));
  if (project.id === payload.project_id) { project.artifacts.push(artifact); renderArtifacts(); }
});
$('importDesign').onchange = () => run($('importDesign'), async () => {
  const file = $('importDesign').files[0];
  if (!file) return;
  $('importDesign').value = '';
  const payload = designPayload();
  const artifact = await api(`/designs/import/${enc(payload.project_id)}/${enc(payload.page_id)}?notes=${enc(payload.prompt.slice(0, 1000))}`, {method: 'POST', body: file});
  if (project.id === payload.project_id) { project.artifacts.push(artifact); renderArtifacts(); }
});
function downloadExport() {
  if (project) location.href = `/api/export/${enc(project.id)}`;
}
$('exportBtn').onclick = downloadExport;
$('quickExportBtn').onclick = downloadExport;
for (const close of document.querySelectorAll('[data-close]')) close.onclick = () => $(close.dataset.close).close();
$('languageBtn').onclick = () => run(null, async () => {
  language = tr('en', 'zh');
  localStorage.setItem('frontloom-lang', language);
  translate();
  renderWorkspace();
  await listProjects();
});
run(null, async () => {
  translate();
  config = await api('/config');
  await listProjects();
});

import {$, ws, UserError, userError, designFailures, onImplementationReview, relay, relayConnected, relayReady,
  notice, tr, enc, json, api, run, frontloomConfirm, node, translateModelLists, views} from './core.js?v=136';
import {briefFocus, currentAnalysisScope, lastInventoryProjectKey, renderInventoryOverview,
  updateBriefsDocumentView, planActive, renderBriefsNext, sourcePending,
  inventoryBusy, filterInventoryHistory, syncInventoryDraft, updateAnalysisScope, renderInventoryStatus,
  renderPageSelectionActions, watchInventory} from './inventory.js?v=136';
import {renderPageBriefBatch, renderPages, renderSharedDesignBrief} from './briefs.js?v=136';
import {renderDesignTargets, selectDesignTarget, setDesignInspector, clearDesignDirections,
  setDesignScenario, findArtifact, hasCurrentDesign, hasStaleDesign,
  isCurrentApproval, pageDesigns, updateReviewApproval, designApprovalHelp,
  renderDesignHandoff, renderArtifacts, clearPrompt, designProvider,
  designProviderNotice, renderDesignTask, generateDesign, renderCoverage,
  renderPlanProgress, stopPlanWatch, watchPlan} from './design.js?v=136';
import {renderVersionReview, setReviewFit} from './review.js?v=136';
import {handoffPages, handoffApproval, implementationStageLabel, implementationText,
  updateImplementationControls, renderImplementationReview, renderHandoff,
  restoreImplementation, loadEligibility} from './delivery.js?v=136';
import * as briefsView from './briefs.js?v=136';
import * as designView from './design.js?v=136';
import * as reviewView from './review.js?v=136';
import * as deliveryView from './delivery.js?v=136';
import {publishTestBridge} from './test-bridge.js?v=136';

function resetScratchForm({hide = true} = {}) {
  const form = $('scratchDesignForm');
  form.reset();
  if (hide) {
    form.hidden = true;
    $('sourceStart').setAttribute('aria-pressed', 'true');
    $('scratchStart').setAttribute('aria-expanded', 'false');
  }
  $('scratchUploadFeedback').textContent = '';
  $('scratchFeedback').textContent = '';
  $('scratchCreate').disabled = false;
  $('scratchInspectUpload').disabled = false;
}
$('sourceStart').onclick = () => {
  $('scratchDesignForm').hidden = true;
  $('scratchStart').setAttribute('aria-expanded', 'false');
  $('sourceStart').setAttribute('aria-pressed', 'true');
  $('projectPath').focus();
};
$('scratchStart').onclick = () => {
  const form = $('scratchDesignForm');
  const opening = form.hidden;
  if (!opening) return resetScratchForm();
  $('sourceStart').setAttribute('aria-pressed', String(!opening));
  form.hidden = !opening;
  $('scratchStart').setAttribute('aria-expanded', String(opening));
  if (opening) $('scratchTitle').focus();
};
window.addEventListener('hashchange', () => {
  if (['#setup', '#project'].includes(location.hash)) resetScratchForm();
});
$('scratchFile').addEventListener('change', () => {
  $('scratchTitle').value = '';
  $('scratchPurpose').value = '';
  $('scratchFeedback').textContent = '';
  $('scratchUploadFeedback').textContent = '';
});
$('scratchInspectUpload').onclick = async () => {
  const file = $('scratchFile').files?.[0];
  if (!file) { $('scratchUploadFeedback').textContent = tr('请先选择一个脚本文件。', 'Choose a script file first.'); return; }
  const button = $('scratchInspectUpload');
  button.disabled = true;
  $('scratchUploadProgress').hidden = false;
  $('scratchUploadFeedback').textContent = tr('正在临时分析文件…文件不会保存在服务器。', 'Analyzing temporarily… the file will not be stored on the server.');
  try {
    const result = await api('/projects/inspect-upload', {method: 'POST', headers: {'Content-Type': 'application/octet-stream', 'X-Frontloom-Filename': encodeURIComponent(file.name)}, body: file});
    if (!$('scratchTitle').value.trim()) $('scratchTitle').value = result.title;
    if (result.suggestion && (!$('scratchPurpose').value.trim() || await frontloomConfirm(tr(`使用提取的用途替换已填写内容？\n${result.suggestion}`, `Replace the existing purpose?\n${result.suggestion}`)))) $('scratchPurpose').value = result.suggestion;
    $('scratchUploadFeedback').textContent = tr(`产物：已提取页面线索，原文件已丢弃。仅静态检查、未执行上传代码、未经真实渲染验证。${result.route_count ? `识别到 ${result.route_count} 个页面入口。` : ''}`, `Page hints extracted; the original file was discarded. Static analysis only; uploaded code was not executed or rendered.${result.route_count ? ` Found ${result.route_count} routes.` : ''}`);
  } catch (error) {
    $('scratchUploadFeedback').textContent = userError(error, tr('文件分析失败，请核对文件后重试。', 'Check the file and retry.'));
  } finally {
    $('scratchUploadProgress').hidden = true;
    button.disabled = false;
    $('scratchFile').value = '';
  }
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
    resetScratchForm();
    location.hash = 'spec';
    updateBriefsNavigation();
  } catch (error) {
    $('scratchFeedback').textContent = userError(error, tr('暂时无法开始，请检查设置后重试。', 'Could not start. Check settings and try again.'));
  } finally { button.disabled = false; }
};
$('projectNext').onclick = () => {
  if (ws.projectConnecting || !['readable', 'scratch'].includes(projectSourceState(ws.project))) return;
  location.hash = scratchProject() && ws.project.analysis.inventory_confirmed ? 'spec' : 'inventory';
  updateBriefsNavigation();
  $('briefs').focus();
};

$('targetPage').oninput = $('analysisNotes').oninput = renderAvailability;

const designRoutes = new Set(['#design', '#designPanel', '#canvasViewport', '#batchDesign', '#design-review', '#designPageReview', '#orphanDesignArchive']);
function updateBriefsNavigation() {
  const navs = {setup: 'setupNav', inventory: 'inventoryNav', spec: 'specNav', design: 'designNav', write: 'implementationNav'};
  for (const id of Object.values(navs)) $(id).removeAttribute('aria-current');
  const hash = location.hash;
  document.body.toggleAttribute('data-workspace-home', hash === '');
  const stage = ['', '#workspace', '#setup', '#project', '#connectPanel', '#projectHistory'].includes(hash) ? 'setup'
    : ['#spec', '#briefs', '#specHeading', '#briefsSharedPanel', '#briefsPagePanel'].includes(hash) ? 'spec'
      : ['#design-review', '#designPageReview', '#orphanDesignArchive'].includes(hash) ? 'review'
        : designRoutes.has(hash) ? 'design'
          : ['#implementation', '#handoff', '#implementationReview'].includes(hash) ? 'write' : 'inventory';
  const enteringDocs = stage === 'spec' && document.body.dataset.workspaceStage !== 'spec';
  document.body.dataset.workspaceStage = stage;
  if (hash === '#connectPanel') $('switchProject').setAttribute('aria-expanded', 'true');
  document.body.dataset.projectConnected = String(Boolean(ws.project));
  const delivery = ws.project && projectSourceState(ws.project) !== 'readable';
  document.body.dataset.sourceState = projectSourceState(ws.project);
  $('inventoryNav').firstElementChild.textContent = scratchProject() ? tr('范围', 'Scope') : tr('盘点', 'Inventory');
  $('implementationNav').firstElementChild.textContent = delivery ? tr('交付', 'Export') : tr('实现与验证', 'Implement & verify');
  $('briefsTitle').textContent = scratchProject() ? tr('确认设计范围', 'Confirm design scope') : tr('源码盘点', 'Source inventory');
  const implementing = !delivery && stage === 'write';
  const deliveryCard = $('designDelivery');
  if (deliveryCard.dataset.mode !== document.body.dataset.sourceState) {
    deliveryCard.dataset.mode = document.body.dataset.sourceState;
    deliveryCard.open = !!delivery;
  }
  $('implementationPlan').hidden = !implementing;
  $('implementationReviewView').hidden = $('implementationReviewView').inert = !implementing;
  $('implementation').setAttribute('aria-labelledby', delivery ? 'implementationExportTitle' : 'implementationPlanTitle');
  if (!implementing && $('implementationConfirm').open) $('implementationConfirm').close();
  if (implementing) {
    loadEligibility();
    updateImplementationControls();
  }
  $('pagesPanel').setAttribute('aria-labelledby', stage === 'spec' ? 'specHeading' : 'briefsTitle');
  if (ws.project && enteringDocs) {
    renderPages();
    renderBriefsNext();
  }
  if (!ws.project && stage !== 'setup') {
    const labels = {
      inventory: tr('盘点源码', 'Inventory source files'), spec: tr('编写文档', 'Write briefs'),
      design: tr('查看设计稿', 'View designs'), review: tr('审阅设计稿', 'Review designs'),
      write: tr('实现与验证', 'Implement & verify'),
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
    $('archiveDrawer').close();
    archiveHost.append(archive);
    (reviewing ? $('reviewLinkReceipt') : archiveHost).append($('designLinkResult'));
  }
  if (reviewing && previousStage !== stage) {
    ws.reviewComparison = undefined;
    setReviewFit(false);
  }
  renderVersionReview();
  renderDesignHandoff(stage);
  if (ws.project && previousStage !== document.body.dataset.visibleDesignStage) renderAvailability();
  const mainStage = reviewing ? 'design' : stage;
  $(navs[mainStage]).setAttribute('aria-current', 'step');
  const pages = ws.project?.pages || [];
  const selected = pages.filter(page => page.selected);
  const readyBriefs = selected.filter(page => page.document?.trim()).length;
  const designs = selected.filter(hasCurrentDesign).length;
  const approved = selected.filter(page => ws.project?.artifacts?.some(item => item.page_id === page.id && isCurrentApproval(item))).length;
  const states = {
    inventoryStageStatus: inventoryBusy() ? tr('进行中', 'In progress') : ws.project?.inventory_job?.status === 'discovered' ? tr('已发现候选', 'Candidates found') : ws.project?.inventory_job?.status === 'ready' ? tr('完成', 'Complete') : ws.project?.inventory_job?.status === 'failed' ? tr('未完成', 'Incomplete') : tr('未开始', 'Not started'),
    specStageStatus: !ws.project || !selected.length ? tr('未开始', 'Not started') : ws.project.analysis?.design_brief?.trim() && readyBriefs === selected.length ? tr('完成', 'Complete') : tr('进行中', 'In progress'),
    designStageStatus: (approved === selected.length && selected.length) ? tr('完成', 'Complete') : designs ? tr('待审阅', 'Awaiting review') : ws.project?.artifacts?.length ? tr('进行中', 'In progress') : tr('未开始', 'Not started'),
    writeStageStatus: implementationStageLabel(),
  };
  const currentStatus = {inventory: 'inventoryStageStatus', spec: 'specStageStatus', design: 'designStageStatus', write: 'writeStageStatus'}[mainStage];
  for (const [id, text] of Object.entries(states)) {
    const label = id === currentStatus ? tr('当前', 'Current') : text;
    if ($(id).textContent !== label) $(id).textContent = label;
  }
}
function focusDesignRoute(restoringDesign = false) {
  let target = $(location.hash.slice(1));
  if (document.body.dataset.workspaceStage === 'review') {
    const pending = ws.project && (restoringDesign || !$('designTarget').value) && (handoffPages().find(page => !handoffApproval(page) && pageDesigns(page.id).length) || handoffPages()[0]);
    if (pending) selectDesignTarget(pending.id, true);
    if (location.hash === '#orphanDesignArchive' && !$('reviewUnlinked').hidden) {
      $('reviewUnlinked').open = true;
      $('openArchive').click();
    } else $(location.hash === '#designPageReview' ? 'reviewVersionsTitle' : 'versionReviewTitle').focus();
    return;
  }
  if (restoringDesign && ws.project?.plan_run?.status === 'failed' && location.hash === '#batchDesign') target = $('batchDesign');
  const details = target.closest('details');
  if (details) details.open = true;
  if (target.disabled && details) details.querySelector('summary').focus();
  else target.focus();
}
window.addEventListener('hashchange', () => {
  updateBriefsNavigation();
  if (document.body.dataset.workspaceStage === 'review') { focusDesignRoute(); return; }
  if (ws.project && designRoutes.has(location.hash)) focusDesignRoute();
  if (['#setup', '#project'].includes(location.hash)) $('projectTitle').focus();
  else if (!ws.project && document.body.dataset.workspaceStage !== 'setup') $('disconnectedStageTitle').focus();
  else if (location.hash === '#inventory' && document.activeElement !== $('briefs')) $('briefs').focus();
  else if (['#spec', '#briefs'].includes(location.hash)) $('specHeading').focus();
  else if (ws.project && document.body.dataset.workspaceStage === 'write') {
    const diff = onImplementationReview() && !!ws.implementation;
    if (diff) {
      deliveryView.setDiffOpen(true);
      renderImplementationReview(updateImplementationControls());
    }
    if (diff) $('implementationReview').focus();
    else if (document.activeElement?.matches(':focus-visible') && document.activeElement !== document.body) $('implementationPlanTitle').focus();
    else $('implementationPlanTitle').scrollIntoView({block:'start'});
  }
});

function serverModelConfigured(kind) {
  return Boolean(kind === 'image' ? ws.config?.image_configured || ws.config?.ai_configured : ws.config?.ai_configured);
}
function renderAvailability() {
  const textOk = serverModelConfigured('text') || relayReady('text');
  const sourceReadable = projectSourceState(ws.project) === 'readable';
  $('activeTextModel').parentElement.classList.toggle('hidden', !ws.project || !relayReady('text'));
  $('activeImageModel').parentElement.classList.toggle('hidden', !relayReady('image'));
  const imageOk = serverModelConfigured('image') || relayReady('image');
  for (const [kind, title, ready] of [['text', tr('文本模型', 'Text model'), textOk], ['image', tr('图片模型', 'Image model'), imageOk]]) {
    const state = !ws.config ? tr('状态未知', 'Status unknown') : ready ? tr('已就绪', 'Ready') : !relayConnected(kind) ? tr('缺少渠道', 'Channel missing') : tr('未选模型', 'No model selected');
    const model = relayReady(kind) ? relay[`${kind}Model`] : serverModelConfigured(kind) ? tr('服务端配置', 'Server configuration') : '';
    const header = $(`${kind}HeaderStatus`);
    const symbol = $(`${kind}StateSymbol`);
    const pill = $(`${kind}ModelPill`);
    const summary = !ws.config ? tr('尚未检查', 'Not checked') : ready ? tr('已就绪', 'Ready') : tr('未就绪', 'Not ready');
    const headerText = tr(`${title} ${summary}`, `${title}: ${summary}`);
    const check = $(`project${kind === 'text' ? 'Text' : 'Image'}Check`);
    check.dataset.state = ready ? 'ready' : ws.config ? 'attention' : 'idle';
    implementationText(check.id, summary);
    implementationText(`${check.id}Help`, ready ? model : !ws.config ? tr('等待读取工作区模型配置。', 'Waiting for workspace model configuration.') : kind === 'text'
      ? tr(`${state}。自动盘点需要文本模型。`, `${state}. Automated inventory requires a text model.`)
      : tr(`${state}。生成设计稿需要图片模型。`, `${state}. Generating designs requires an image model.`));
    $(`project${kind === 'text' ? 'Text' : 'Image'}Settings`).hidden = kind === 'image' || !ws.config || (textOk && imageOk);
    if (header.textContent !== headerText) header.textContent = headerText;
    if ($(`${kind}State`).textContent !== state) $(`${kind}State`).textContent = state;
    if (pill.textContent !== model) pill.textContent = model;
    pill.classList.toggle('hidden', !model);
    header.dataset.ready = symbol.dataset.ready = String(ready);
    const mark = ready ? '✓' : ws.config ? '!' : '…';
    if (symbol.textContent !== mark) symbol.textContent = mark;
  }
  $('modelEditable').classList.toggle('hidden', !ws.config?.channel_configurable);
  const textHint = $('textModelHint');
  textHint.classList.toggle('hidden', !ws.project || textOk);
  $('inventoryModelSettings').classList.toggle('hidden', !ws.project || textOk);
  $('inventorySharedModelHelp').textContent = ws.project && !textOk ? tr('生成总纲需要文本模型；可在工作区顶部的模型设置中配置。', 'Generating the shared brief requires a text model. Configure it in Model settings.') : '';
  textHint.dataset.ready = String(textOk);
  const textMessage = textOk ? tr('文本模型可用，可进行源码盘点与文档起草。', 'Text model ready for source inventory and brief drafting.') : ws.config?.channel_configurable
    ? tr('文本模型未就绪。请检查模型设置；仍可手写、编辑和保存文档。', 'The text model is not ready. Check Model settings. You can still write, edit, and save briefs.')
    : tr('文本模型未就绪。请联系管理员；仍可手写、编辑和保存文档。', 'The text model is not ready. Contact your administrator. You can still write, edit, and save briefs.');
  if (textHint.textContent !== textMessage) textHint.textContent = textMessage;
  const designScopeCount = ws.project?.pages.filter(page => page.selected).length || 0;
  const stageLabel = document.body.dataset.workspaceStage === 'review' ? tr('阶段：审阅', 'Stage: Review') : tr('阶段：设计', 'Stage: Design');
  const sourceState = projectSourceState(ws.project);
  const sourceLabel = scratchProject() ? noSourceLabel() : sourceState === 'readable' ? tr('源码可读', 'Source readable')
    : sourceState === 'unreadable' ? tr('源码不可读', 'Source unreadable') : tr('源码可读性未核实', 'Source readability unverified');
  const writeLabel = typeof ws.project?.writable === 'boolean'
    ? tr(`项目写权限：${projectAccessLabel(ws.project.writable)}`, `Project write access: ${projectAccessLabel(ws.project.writable)}`)
    : tr('项目写权限未核实', 'Project write access unverified');
  implementationText('designProjectContext', [stageLabel, sourceLabel, writeLabel].join(' · '));
  renderDesignHandoff();
  $('designQuickActions').classList.toggle('hidden', !ws.project);
  $('designTextState').textContent = textOk ? tr('文本：可用', 'Text: ready') : tr('文本：未就绪', 'Text: unavailable');
  $('designModelState').textContent = imageOk ? tr('✓ 图片模型已就绪', '✓ Image model ready') : tr('图片生成未就绪', 'Image generation unavailable');
  $('designModelState').dataset.ready = String(imageOk);
  $('imageModelHint').classList.toggle('hidden', !ws.project || imageOk);
  $('imageModelHint').textContent = ws.config?.channel_configurable
    ? tr('生图暂不可用。请在「模型设置」配置图片渠道和模型后再生成；导入已有图片是可选操作。', 'Generation is unavailable. Configure the image channel and model in Model settings; importing existing images is optional.')
    : tr('生图暂不可用，请联系管理员配置图片模型；导入已有图片是可选操作。', 'Generation is unavailable. Contact your administrator to configure an image model; importing existing images is optional.');
  $('relayStatus').classList.toggle('hidden', !ws.config?.channel_configurable);
  const storage = ws.relayStorageAvailable
    ? tr('配置已保存在此浏览器。清空输入框可删除对应配置。', 'Settings are saved in this browser. Clear a field to remove its saved value.')
    : tr('浏览器无法保存配置，当前工作区仍可使用。', 'This browser could not save your settings. The workspace remains usable.');
  if ($('relayStatus').textContent !== storage) $('relayStatus').textContent = storage;
  if (!designScopeCount) implementationText('canvasEmptyMessage', tr('尚未选入代表模板。请返回「盘点」调整设计范围。', 'No representative templates selected. Return to Inventory to adjust the design scope.'));
  $('briefsEditor').firstElementChild?.refreshBrief?.();
  renderPageBriefBatch();
  renderPageSelectionActions();
  const hasSharedBrief = Boolean(ws.project?.analysis?.design_brief?.trim());
  const pageNotes = $('designNotes').value.trim();
  const selectedPage = ws.project?.pages.find(page => page.id === $('designTarget').value);
  const imageBlock = designView.imageBlock([selectedPage]);
  const canGenerate = imageOk && hasSharedBrief && !imageBlock;
  const missingNotes = ws.designMode === 'refine' && !pageNotes;
  const sharedStyleText = ws.project?.analysis?.design_system?.mood || ws.project?.analysis?.design_brief || '';
  const styleTokens = sharedStyleText.toLowerCase().match(/#[0-9a-f]{3,8}|\b(?:minimal|playful|formal|warm|冷淡|简约|活泼|正式|温暖|克制|渐变|圆角)\b/g) || [];
  const conflictTokens = pageNotes.toLowerCase().match(/#[0-9a-f]{3,8}|\b(?:minimal|playful|formal|warm|冷淡|简约|活泼|正式|温暖|克制|渐变|圆角)\b/g) || [];
  const conflicts = conflictTokens.filter(token => styleTokens.includes(token));
  $('designStyleSummary').textContent = hasSharedBrief ? tr(`全局总纲生效；当前内容单元补充仅影响「${selectedPage?.title || ''}」，旧稿不会自动重绘。`, `The shared brief applies globally; these notes affect only “${selectedPage?.title || ''}”. Existing drafts are not redrawn.`) : tr('先保存全局总纲；当前内容单元说明仅作为当前内容单元补充。', 'Save the shared brief first; these notes are limited to this content unit.');
  $('designStyleConflict').classList.toggle('hidden', !conflicts.length);
  $('designStyleConflict').textContent = conflicts.length ? tr(`可能与总纲中的风格关键词冲突：${[...new Set(conflicts)].join('、')}。请明确当前内容单元是否作为例外继续。`, `Possible style conflict with shared brief: ${[...new Set(conflicts)].join(', ')}. Explicitly treat this content unit as an exception before continuing.`) : '';

  $('sharedBriefDesignHint').textContent = hasSharedBrief
    ? tr('单页和批量均使用已保存的共享方向与目标页面简报。', 'Single and batch generation use saved briefs and direction.')
    : tr('请先在「内容单元与功能文档」生成或保存共享设计总纲，再开始生图。', 'Draft or save the shared design brief in Content units and briefs before generating images.');
  $('sharedBriefDesignHint').classList.toggle('warning', !hasSharedBrief);
  const singleScope = currentAnalysisScope() === 'single';
  const targetNeeded = singleScope && (!$('targetPage').value.trim() || !$('analysisNotes').value.trim());
  const operationBusy = Boolean(ws.analysisRun || ws.briefWrite || ws.sharedBriefBusy || ws.pageBriefBatchBusy || ws.pageSelectionBusy || ws.analysisAdding);
  $('analyzeBtn').disabled = !sourceReadable || ws.projectConnecting || !textOk || targetNeeded || operationBusy;
  $('analyzeBtn').setAttribute('aria-busy', String(inventoryBusy()));
  $('analysisScope').disabled = inventoryBusy();
  $('scopeFull').disabled = inventoryBusy();
  $('scopeSingle').disabled = inventoryBusy();
  $('targetPage').disabled = !singleScope || inventoryBusy();
  $('analysisNotes').readOnly = inventoryBusy();
  const blocker = !ws.project ? tr('连接项目后可盘点。', 'Connect a project to start an inventory.')
    : ws.projectConnecting || operationBusy ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
      : !sourceReadable ? tr('请返回接入，核对服务器目录及源码读取权限。', 'Return to Setup and verify the server directory and source read permissions.')
      : targetNeeded ? tr('单内容单元模式需要目标内容单元及改版描述。', 'Single-unit mode requires a target and a redesign goal.') : '';
  if ($('inventoryBlocker').textContent !== blocker) $('inventoryBlocker').textContent = blocker;
  $('inventoryReadRecovery').hidden = scratchProject() || !ws.project || sourceReadable || ws.projectConnecting || operationBusy;
  renderInventoryOverview();
  $('generateBtn').textContent = ws.designMode === 'refine' ? tr('按参考图细修', 'Refine reference') : tr('生成设计稿', 'Generate design');
  $('generateBtn').setAttribute('aria-busy', String(ws.generating));
  $('saveDesignNotes').hidden = $('saveDesignNotes').disabled = !selectedPage || $('designNotes').value === (selectedPage.design_notes || '');
  const hasTarget = Boolean(selectedPage?.selected && selectedPage.document?.trim());
  const detectedExisting = Boolean(ws.project?.source?.indexed_files > 0 && ws.project?.pages?.length);
  if (ws.designScenario === 'auto') setDesignScenario(detectedExisting ? 'iterate' : 'new');
  const directionMissing = ws.designScenario === 'new' && !$('designDirectionChoices').querySelector('input[name=designDirection]:checked');
  $('generateBtn').disabled = !ws.project || !canGenerate || ws.generating || missingNotes || directionMissing || (ws.designMode === 'refine' && !ws.referenceId) || !Boolean(selectedPage?.selected && selectedPage.document?.trim());
  const needsScope = !scratchProject() && ws.project?.analysis?.inventory_confirmed === false;
  const importing = Boolean(ws.designImportJob);
  $('importDesign').disabled = $('pickDesignFile').disabled = $('designInspectorImport').disabled = needsScope || !hasTarget || importing;
  $('pickDesignFile').setAttribute('aria-busy', String(importing));
  const importScope = importing ? tr(`正在导入：${ws.designImportJob.title}`, `Importing: ${ws.designImportJob.title}`)
    : hasTarget ? tr(`导入目标：${selectedPage.title} · 将新增版本，无需图片模型。`, `Import into ${selectedPage.title} as a new version. No image model needed.`)
      : selectedPage ? tr(`导入前请保存「${selectedPage.title}」的功能文档。`, `Save the functional brief for “${selectedPage.title}” before importing.`)
        : tr('请先选择要导入图片的内容单元。', 'Select a content unit to import an image into.');
  $('designImportScope').hidden = !importing;
  $('confirmDesignScope').hidden = !needsScope;
  const needsDirection = !needsScope && !hasSharedBrief && !!selectedPage;
  $('completeSharedDirection').hidden = !needsDirection;
  $('completeDesignBrief').hidden = needsScope || needsDirection || !selectedPage || hasTarget;
  $('designPanel').toggleAttribute('data-needs-input', needsScope || needsDirection || !!selectedPage && !hasTarget);
  for (const id of ['designImportScope', 'designInspectorImportHelp']) {
    if ($(id).textContent !== importScope) $(id).textContent = importScope;
  }
  $('regenerateCurrentDesign').classList.toggle('hidden', !selectedPage || !pageDesigns(selectedPage.id).length);
  $('regenerateCurrentDesign').disabled = ws.generating || !canGenerate || !hasTarget;
  renderCoverage();
  renderPlanProgress();
  $('designProviderNotice').textContent = designProviderNotice();
  const hasReference = Boolean(ws.project?.artifacts.some(item => item.page_id === $('designTarget').value && ws.project.pages.some(page => page.id === item.page_id && page.selected && page.document?.trim())));
  if (!hasReference && ws.designMode === 'refine') {
    ws.designMode = 'create';
    $('designModeCreate').checked = true;
    $('designModeRefine').checked = false;
  }
  $('designModeRefine').disabled = !hasReference;
  $('designRefineAvailability').textContent = hasReference ? tr('可选择已有设计稿作为底稿', 'An existing design can be used as a reference') : tr('当前目标暂无设计稿，可先生成或导入。', 'No design exists for the current target. Generate or import one first.');
  $('designModeRefine').closest('.design-mode-card').classList.toggle('is-disabled', !hasReference);
  $('designModeRefine').closest('.design-mode-card').title = hasReference ? '' : tr('当前目标暂无设计稿，可先生成或导入。', 'No design exists for the current target. Generate or import one first.');
  $('designScenarioRecommendation').textContent = detectedExisting ? tr('已检测到现有源码，推荐迭代；可切换到全新设计。', 'Existing source detected; iteration recommended. You can switch to new design.') : tr('未发现现有页面，推荐全新设计。', 'No existing pages found; new design recommended.');
  $('designModeHelp').textContent = ws.designScenario === 'iterate' && ws.designMode === 'create'
    ? tr('迭代改版：没有已保存设计稿可作底图，将依据现有页面简报和保留规则设计新版。', 'Iteration mode: no saved design image is available as a base, so the new draft follows the existing page brief and preservation rules.')
    : ws.designMode === 'create'
      ? tr('全新设计：不会引用已有设计稿。', 'New design: no existing design image will be used.')
    : ws.referenceId ? tr('细修模式已选择底稿。', 'Refinement mode has a reference selected.')
    : tr('当前目标暂无可用设计稿，可先生成或导入。', 'No usable design exists for the current target. Generate or import one first.');
  $('designGenerateHelp').textContent = !ws.project ? tr('请先接入目标项目。', 'Connect a project first.')
    : !selectedPage?.selected ? tr('请先选择目标内容单元。', 'Select a target content unit first.')
    : imageBlock ? imageBlock
    : directionMissing ? tr('请先生成并选中一个设计方向，再生成设计稿。', 'Generate and select a direction before creating a design.')
    : !imageOk ? $('imageModelHint').textContent : !hasSharedBrief ? $('sharedBriefDesignHint').textContent
      : ws.generating ? tr('已有生图任务，请等待完成。', 'Wait for the current design task to finish.')
        : missingNotes ? tr('请输入细修要求。', 'Enter revision instructions.') : '';
  $('editDesignRequirements').disabled = !hasTarget;
  const planBusy = Boolean(ws.submittingPlan || planActive(ws.project?.plan_run) || ws.watchingPlan?.unknown);
  const generationBusy = ws.generating || planBusy;
  $('openDesignRevision').disabled = !hasTarget || !canGenerate || generationBusy;
  $('openDesignRevision').setAttribute('aria-busy', String(generationBusy));
  $('generateBtn').disabled ||= planBusy;
  $('regenerateCurrentDesign').disabled ||= planBusy;
  implementationText('designActiveTask', generationBusy
    ? (ws.submittingPlan ? tr('正在提交生图任务…', 'Submitting generation task…') : $('generationProgressText').textContent) : '');
  $('designSidebarBase').disabled = !hasTarget;
  const reviewed = ws.project && findArtifact(ws.reviewedDesignId);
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
  const previewed = ws.project && findArtifact(ws.designPreviewId);
  updateReviewApproval($('imageReviewApprove'), previewed);
  $('imageReviewRefine').disabled = !previewed || !hasTarget || previewed.page_id !== selectedPage?.id;
  $('imageReviewModel').textContent = !previewed ? '' : !hasTarget ? $('designGenerateHelp').textContent : imageOk
    ? tr(`图片模型：${designProvider('image')}`, `Image model: ${designProvider('image')}`) : $('imageModelHint').textContent;
  const previewState = previewed ? designApprovalHelp(previewed) : '';
  if ($('imageReviewState').textContent !== previewState) $('imageReviewState').textContent = previewState;
  renderDesignTask();
  renderVersionReview();
  $('addPageBtn').disabled = !ws.project || ws.projectConnecting || inventoryBusy() || ws.analysisAdding || ws.sharedBriefBusy || ws.pageSelectionBusy || Boolean(ws.briefWrite) || ws.pageBriefBatchBusy;
  renderSharedDesignBrief();
  renderBriefsNext();
  updateImplementationControls();
  const pending = handoffPages().filter(page => !handoffApproval(page));
  const count = handoffPages().length - pending.length;
  $('exportBtn').disabled = !count || ws.project?.analysis?.inventory_confirmed === false;
  implementationText('exportBtn', deliveryLabel(count, pending.length));
  implementationText('deliveryGuide', ws.project && !sourceReadable ? deliveryGuide() : '');
  $('exportAllBtn').disabled = !ws.project;
  implementationText('implementationExportHelp', !ws.project ? tr('先连接项目。', 'Connect a project first.') : ws.project.analysis?.inventory_confirmed === false ? tr('请先确认设计范围。', 'Confirm the page selection first.')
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
  if (!ws.project) {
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
  updateBriefsDocumentView();
  renderProjectForm();
  renderProjectHistory();
  for (const update of translateModelLists) update();
  renderAvailability();
}

const projectAccessLabel = writable => writable ? tr('可写', 'Writable') : tr('只读', 'Read-only');
let projectListState = 'loading';

function scratchProject() { return projectSourceState(ws.project) === 'scratch'; }
function noSourceLabel() { return tr('无源码 · 可设计和导出', 'No source · Design and export'); }
function deliveryGuide() {
  if (scratchProject()) return tr('无源码项目以导出批准稿收尾。下载后请检查资料包，无需生成代码或写回。', 'Export approved designs to finish this no-source project. Check the download. No code generation or write-back is needed.');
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
  if (data.id === ws.invalidatedSourceProject || data.source?.readable === false) return 'unreadable';
  if (data.source?.readable === true) return 'readable';
  return 'unknown';
}

async function listProjects() {
  projectListState = 'loading';
  renderProjectHistory();
  try {
    const records = await api('/projects', {cache: 'no-store'});
    if (!Array.isArray(records)) throw new Error('Expected saved project records');
    ws.savedProjects = records;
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
  $('projectHistoryEmpty').hidden = projectListState !== 'ready' || Boolean(ws.savedProjects?.length);
  $('retryStartup').hidden = projectListState !== 'error';
  implementationText('startupStatus', projectListState === 'loading' ? tr('正在读取已保存项目…', 'Loading saved projects…')
    : projectListState === 'error' ? tr('无法读取已保存项目。', 'Could not load saved projects.') : '');
  list.replaceChildren(...(ws.savedProjects || []).map(item => {
    const row = node('li', '');
    const current = ws.project?.id === item.id ? ws.project : undefined;
    row.dataset.current = String(Boolean(current));
    const icon = $('chooseProjectFolder').querySelector('svg').cloneNode(true);
    const details = node('div', '');
    const path = current?.path || item.path;
    const name = item.name || path || tr('保存的项目', 'Saved project');
    details.append(node('strong', name));
    if (path && !current && path !== name) details.append(node('code', path));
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
  if (focused && !ws.projectConnecting) {
    const replacement = [...list.querySelectorAll('button')].find(control => control.dataset.savedProject === focused);
    (replacement || $('projectHistoryTitle')).focus({preventScroll: true});
  } else if (retryFocused && $('retryStartup').hidden) $('projectHistoryTitle').focus({preventScroll: true});
}

function renderProjectOpenButtons() {
  for (const control of $('projectHistoryList').querySelectorAll('button')) {
    const opening = ws.projectConnecting && control.dataset.savedProject === String(ws.projectRequest.saved?.id);
    const label = opening ? tr('正在打开…', 'Opening…') : tr('打开', 'Open');
    control.disabled = ws.projectConnecting;
    control.textContent = label;
    control.setAttribute('aria-label', `${label} · ${control.dataset.projectName}`);
  }
}

function renderProjectForm() {
  const state = ws.projectRequest?.state;
  const pathInput = $('projectPath');
  const draftEmpty = !pathInput.value.trim();
  const sourceState = projectSourceState(ws.project);
  const readable = sourceState === 'readable';
  const retrySource = tr('请核对目录及读取权限后重试。', 'Check the directory and source read permissions, then retry.');
  for (const id of ['projectPath', 'projectWritable', 'chooseProjectFolder']) $(id).disabled = ws.projectConnecting;
  $('submitProject').disabled = ws.projectConnecting || draftEmpty;
  $('submitProject').classList.toggle('quiet', readable);
  $('submitProject').classList.toggle('primary', !readable);
  implementationText('submitProjectLabel', ws.projectConnecting && !ws.projectRequest.saved
    ? tr('正在连接…', 'Connecting…') : tr('连接项目', 'Connect project'));
  renderProjectOpenButtons();

  const fieldError = state === 'outside' && !ws.projectRequest.saved;
  if (fieldError) pathInput.setAttribute('aria-invalid', 'true');
  else pathInput.removeAttribute('aria-invalid');
  $('projectPathError').dataset.state = fieldError ? 'error' : 'hint';
  implementationText('projectPathError', fieldError
    ? tr('该目录不在服务器允许范围内，请浏览并选择允许的目录。', 'This directory is outside the allowed server paths. Browse and select an allowed directory.')
    : '');

  const currentName = ws.project?.name || ws.project?.path || '';
  $('headerProjectName').title = currentName;
  implementationText('headerProjectName', currentName || tr('未连接项目', 'No project connected'));
  const connectionLabel = ws.project ? tr('已连接', 'Connected') : tr('未连接', 'Not connected');
  implementationText('headerProjectConnection', connectionLabel);
  implementationText('homeProjectStatus', connectionLabel);
  $('homeProjectStatus').dataset.state = ws.project ? 'ready' : 'idle';
  implementationText('homeProjectName', currentName);
  $('homeProjectName').hidden = !currentName;
  implementationText('connectedProjectName', currentName);
  $('connectedProjectName').hidden = !ws.project;
  $('projectConnectedPathLine').hidden = !ws.project?.path || currentName === ws.project.path;
  implementationText('connectedProjectPath', ws.project?.path || '');
  $('projectCurrentTitle').dataset.state = ws.project ? 'connected' : 'idle';
  $('repositoryStatusMark').textContent = ws.project ? '✓' : '○';
  implementationText('projectConnectionLabel', ws.project ? tr('已连接项目：', 'Connected project:') : tr('尚未连接项目', 'No project connected yet'));
  const count = sourceState === 'unreadable' ? undefined : ws.project?.source?.indexed_files;
  implementationText('connectedProjectCount', Number.isFinite(count)
    ? count >= 5000 ? tr('5,000+（达到扫描上限）', '5,000+ (scan limit reached)') : tr(`${count.toLocaleString('zh-CN')} 个文件`, `${count.toLocaleString('en')} ${count === 1 ? 'file' : 'files'}`)
    : '—');
  const unchecked = tr('尚未检查', 'Not checked');
  $('projectSourceCheck').dataset.state = readable ? 'ready' : ws.project ? 'attention' : 'idle';
  implementationText('projectSourceCheck', scratchProject() ? noSourceLabel() : readable ? tr('源码可读', 'Readable') : sourceState === 'unreadable' ? tr('源码不可读', 'Unreadable') : ws.project ? tr('尚未核实', 'Unverified') : unchecked);
  implementationText('projectSourceCheckHelp', scratchProject() ? deliveryGuide() : readable ? tr('可以读取项目源码。', 'The project source can be read.')
    : ws.project ? (count === 0 ? tr(`未扫描到源码文件。${retrySource}`, `No source files were indexed. ${retrySource}`) : retrySource) : '');
  const accessKnown = Boolean(ws.project && sourceState !== 'unreadable' && typeof ws.project.writable === 'boolean');
  $('connectedProjectAccess').dataset.state = accessKnown && ws.project.writable ? 'ready' : 'idle';
  implementationText('connectedProjectAccess', accessKnown ? projectAccessLabel(ws.project.writable) : unchecked);
  $('requestWriteAccess').hidden = !readable || ws.project?.writable !== false || !ws.project?.write_access?.available;
  $('requestWriteAccess').disabled = ws.projectConnecting;
  implementationText('projectWriteCheckHelp', accessKnown
    ? (ws.project.writable
      ? tr('可按需查看差异，写回前必须明确确认。', 'Viewing the diff is optional. Confirm before writing.')
    : !readable ? tr('当前无法读取项目源码，暂不能写回。', 'Source unreadable. Write-back is unavailable.')
      : ws.project.write_access?.available === false ? tr('服务器未开放该目录写入，当前为只读。', 'This directory is read-only.')
        : tr('当前只读，需要写回时可申请写入权限。', 'Request write access to apply changes.'))
    : '');
  $('projectNext').lastElementChild.textContent = scratchProject() ? tr('继续设计', 'Continue design') : tr('继续当前项目', 'Continue project');
  $('projectNext').disabled = ws.projectConnecting || !(readable || scratchProject());
  implementationText('projectNextHelp', ws.projectConnecting ? tr('请等待本次连接检查完成。', 'Wait for the connection checks to finish.')
    : readable || scratchProject() ? '' : ws.project ? retrySource : tr('请连接项目并确认源码可读。', 'Connect a project and verify source readability.'));

  const target = [ws.projectRequest?.saved?.name, ws.projectRequest?.path].filter(Boolean).join(' · ');
  const feedback = $('projectFeedback');
  const failed = ['outside', 'source-error', 'server-error', 'error'].includes(state);
  feedback.dataset.state = failed ? 'error' : state || '';
  let message = '';
  if (state === 'busy') message = ws.projectRequest.saved ? tr(`正在打开… ${target}`, `Opening… ${target}`) : tr(`正在连接… ${target}`, `Connecting… ${target}`);
  if (state === 'source-error') message = tr(`无法读取此项目源码（${target}），请核对目录及读取权限后重试。`, `Cannot read the source for ${target}. ${retrySource}`);
  if (state === 'error') {
    const action = ws.projectRequest.saved ? tr('请重试打开项目。', 'Try opening the project again.') : tr('请检查路径与权限后重试。', 'Check the path and permissions, then retry.');
    message = tr(`无法${ws.projectRequest.saved ? '打开' : '连接'}项目（${target}）。${ws.projectRequest.error} ${action}`, `Could not ${ws.projectRequest.saved ? 'open' : 'connect'} ${target}. ${ws.projectRequest.error} ${action}`);
  }
  if (state === 'outside') message = tr(`目录不在服务器允许范围内（${target}）。请浏览并选择允许的目录。`, `The directory is outside allowed server paths (${target}). Browse and choose an allowed directory.`);
  if (state === 'server-error') message = tr('服务暂时无法处理请求，请稍后重试。', 'The service cannot process this request right now. Please try again later.');
  if (failed && ws.project) message += tr(` 当前项目：${currentName}。`, ` Current project: ${currentName}.`);
  implementationText(feedback.id, message);
  implementationText('inventoryProjectLink', ws.project ? tr('切换项目', 'Change project') : tr('连接或打开项目', 'Connect or open project'));
  renderInventoryOverview();
}

$('requestWriteAccess').onclick = () => run($('requestWriteAccess'), async () => {
  const project = ws.project;
  if (!project?.write_access?.available || project.writable || ws.projectConnecting) return;
  const result = await api(`/projects/${enc(project.id)}/access`, json('POST', {writable:true}));
  if (ws.project !== project) return;
  Object.assign(project, {writable:result.writable, write_access:result.write_access, deployment:result.deployment});
  renderProjectForm();
  renderAvailability();
  void listProjects();
}, $('accessFeedback'));
$('switchProject').onclick = () => {
  const control = $('switchProject');
  const opening = control.getAttribute('aria-expanded') !== 'true';
  control.setAttribute('aria-expanded', String(opening));
  if (!opening && !$('scratchDesignForm').hidden) $('sourceStart').click();
};
$('projectOptionsToggle').onclick = () => {
  const options = $('projectOptions');
  options.hidden = !options.hidden;
  $('projectOptionsToggle').setAttribute('aria-expanded', String(!options.hidden));
};

$('projectPath').oninput = () => {
  ws.projectRequest = undefined;
  $('projectPath').removeAttribute('aria-invalid');
  $('projectWritable').checked = false;
  renderProjectForm();
};
let folderRequest;
let folderLoading = false;
let folderFailed = false;

function updateFolderSelection() {
  const candidate = ws.selectedFolder || (!folderFailed && !folderLoading ? ws.folderStack.at(-1)?.path : '');
  $('connectFolder').disabled = !candidate;
  implementationText('folderSelection', candidate
    ? tr(`${ws.selectedFolder ? '已选择' : '可使用当前位置'}：${candidate}`, `${ws.selectedFolder ? 'Selected' : 'Use current location'}: ${candidate}`)
    : folderLoading ? tr('请等待目录读取完成。', 'Wait for the directory list to finish loading.') : tr('请选择允许访问的目录。', 'Choose an allowed directory.'));
  for (const row of $('folderItems').querySelectorAll('[data-folder-path]')) {
    const active = row.dataset.folderPath === ws.selectedFolder;
    row.classList.toggle('selected', active);
    const control = row.querySelector('.folder-select');
    control.setAttribute('aria-pressed', String(active));
    control.textContent = active ? tr('✓ 已选择', '✓ Selected') : tr('选择', 'Select');
    control.setAttribute('aria-label', tr(`${control.textContent} ${row.dataset.folderName}`, `${control.textContent} ${row.dataset.folderName}`));
  }
}

$('chooseProjectFolder').onclick = () => {
  if (ws.projectConnecting) return;
  $('folderDialog').showModal();
  renderFolderColumns([]);
};
$('folderUp').onclick = () => {
  if (ws.folderStack.length) renderFolderColumns(ws.folderStack.slice(0, -1));
};
$('retryFolder').onclick = () => renderFolderColumns(ws.folderStack);

async function renderFolderColumns(stack) {
  const dialog = $('folderDialog');
  const host = $('folderItems');
  const request = folderRequest = {};
  const restoreFocus = dialog.contains(document.activeElement) && document.activeElement !== dialog.querySelector('[autofocus]');
  ws.folderStack = stack;
  const path = stack.at(-1)?.path;
  folderLoading = true;
  folderFailed = false;
  ws.selectedFolder = undefined;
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
        ws.selectedFolder = ws.selectedFolder === item.path ? undefined : item.path;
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
  const candidate = ws.selectedFolder || ws.folderStack.at(-1)?.path;
  if (!candidate || $('connectFolder').disabled) return;
  $('projectPath').value = candidate;
  $('projectPath').oninput();
  $('folderDialog').close();
};
$('folderDialog').addEventListener('close', () => {
  folderRequest = undefined;
  ws.selectedFolder = undefined;
  ws.folderStack = [];
  $('connectFolder').disabled = true;
  $('chooseProjectFolder').focus({preventScroll: true});
});

$('projectConnectForm').onsubmit = event => {
  event.preventDefault();
  if (ws.projectConnecting) return;
  const path = $('projectPath').value.trim();
  if (!path) {
    renderProjectForm();
    return;
  }
  $('projectPath').removeAttribute('aria-invalid');
  const writable = $('projectWritable').checked;
  const saved = writable ? undefined : ws.savedProjects?.find(item => item.path === path);
  connectProject({saved, path, writable}, $('submitProject'));
};

async function connectProject({saved, path, writable, restoringDesign = false}, trigger) {
  if (ws.projectConnecting) return;
  ws.projectRequest = {saved, path: saved?.path || path, state: 'busy'};
  ws.projectConnecting = true;
  renderProjectForm();
  renderAvailability();
  try {
    const data = saved
      ? await api(`/projects/${enc(saved.id)}`, {cache: 'no-store', signal: AbortSignal.timeout(30000)})
      : await api('/projects', json('POST', {path, writable}));
    ws.projectRequest.path = data.path || ws.projectRequest.path;
    const sameProject = ws.project && ws.project.id === data.id;
    const reviewRestore = restoringDesign && document.body.dataset.workspaceStage === 'review';
    if (reviewRestore && (String(data.id) !== String(saved.id) || !Array.isArray(data.artifacts) || !Array.isArray(data.pages))) {
      throw new UserError(tr('项目响应缺少可核查的设计版本。', 'The project response did not include verifiable design records.'));
    }
    if (!reviewRestore && !saved && projectSourceState(data) === 'unknown') {
      ws.projectRequest.state = 'source-error';
      if (sameProject) ws.invalidatedSourceProject = ws.project.id;
    } else {
      if (ws.invalidatedSourceProject === data.id) ws.invalidatedSourceProject = undefined;
      const scan = !saved && !restoringDesign && projectSourceState(data) === 'readable' && !data.analysis?.scope && !data.pages?.length && data.inventory_job?.status !== 'running';
      openProject(scan ? await api(`/projects/${enc(data.id)}/candidates`, json('POST', {})) : data);
      ws.projectRequest.state = 'success';
      try { localStorage.setItem(lastInventoryProjectKey, String(ws.project.id)); } catch { /* Storage is optional. */ }
    }
  } catch (error) {
    if (error.status >= 500 && !saved) {
      ws.projectRequest.state = 'server-error';
      return;
    }
    const detail = error.detail || '';
    const outside = error.status === 403 && !/WRITABLE_PROJECT_ROOTS|read.only/i.test(detail)
      && /outside|allowed (?:path|director|root)|PROJECT_ROOTS/i.test(detail);
    const sourceFailure = /(?:source|project directory).*(?:unreadable|not readable|no longer exists|removed)|(?:cannot|could not|unable to) read.*(?:source|project directory)/i.test(detail);
    ws.projectRequest.state = outside ? 'outside' : sourceFailure ? 'source-error' : 'error';
    ws.projectRequest.error = userError(error);
    if (sourceFailure && ws.project && (saved ? saved.id === ws.project.id : path === ws.project.path)) ws.invalidatedSourceProject = ws.project.id;
  } finally {
    ws.projectConnecting = false;
    renderProjectForm();
    renderProjectHistory();
    renderAvailability();
    if (ws.projectRequest.state === 'success') $('switchProject').setAttribute('aria-expanded', 'false');
    if (!saved && ws.projectRequest.state === 'success') void listProjects();
    if (restoringDesign && ws.projectRequest.state === 'success' && designRoutes.has(location.hash)) focusDesignRoute(true);
    if (trigger && document.activeElement === document.body && document.body.dataset.workspaceStage === 'setup') {
      const replacement = saved && [...$('projectHistoryList').querySelectorAll('button')].find(control => control.dataset.savedProject === String(saved.id));
      const target = replacement || (saved ? $('projectHistoryTitle') : $('submitProject'));
      target.focus({preventScroll: true});
    }
  }
}
function openProject(data) {
  filterInventoryHistory(data);
  if (ws.project?.id !== data.id) {
    $('archiveDrawer').close();
    $('implementationReceiptDetails').open = false;
    document.querySelector('.check-details').open = false;
    $('accessFeedback').textContent = '';
    briefsView.rememberSpec();
    ws.designRulesSave = {projectId: data.id, pending: undefined, inFlight: false, revision: 0};
    updateBriefsDocumentView('shared', ws.sharedBriefDrafts.has(data.id));
    for (const id of ['specPageToolsToggle']) {
      const toggle = $(id);
      $(toggle.getAttribute('aria-controls')).hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
    }
    ws.inventoryCategory = 'page';
    ws.inventoryExpanded = false;
    ws.pageBriefBatchOptions = undefined;
    $('inventorySearch').value = '';
    $('analysisScope').value = data.analysis?.scope === 'single' ? 'single' : 'full';
    $('targetPage').value = data.analysis?.target_page || '';
    $('analysisNotes').value = typeof data.analysis?.instructions === 'string' ? data.analysis.instructions : '';
    $('analysisNotes').closest('details').open = currentAnalysisScope() === 'single';
    $('sharedDesignBriefError').textContent = '';
    $('sharedDesignBriefError').classList.add('hidden');
    updateAnalysisScope();
    ws.overviewPageCount = (data.pages || []).filter(page => page.selected).length;
    ws.overview = false;
    ws.compareDesignId = undefined;
    for (const id of ['designImportFeedback', 'designApprovalFeedback', 'designLinkFeedback', 'designLinkResult']) implementationText(id, '');
    ws.designQueuePageIds = new Set((data.pages || []).filter(page => page.selected).map(page => page.id));
    ws.designQueueKnownPageIds = new Set(ws.designQueuePageIds);
    ws.implementation = undefined;
    ws.implementationView = 'diff';
    ws.implementationFile = 0;
    $('handoff').open = false;
    if ($('implementationConfirm').open) $('implementationConfirm').close();
    $('implementationDeployFeedback').classList.add('hidden');
    ws.implementationRecoveryEnabled = false;
    ws.implementationReceipt = data.write_receipt;
    ws.deploymentJob = undefined;
    try { if (data.deployment?.target !== '8795') ws.implementationReceipt ??= JSON.parse(localStorage.getItem(`frontloom-write:${data.id}`)); }
    catch { /* The receipt stays available during this session. */ }
    $('implementationFeedback').classList.add('hidden');
    $('implementationProgress').classList.add('hidden');
    ws.referenceId = undefined;
    ws.designScenario = 'auto';
    ws.designMode = 'create';
    $('designModeCreate').checked = true;
    $('designModeRefine').checked = false;
    clearDesignDirections();
    ws.reviewedDesignId = undefined;
    ws.reviewComparison = undefined;
    ws.singleDesign = true;
    ws.designFailure = undefined;
    designFailures.clear();
    ws.designJob = undefined;
    $('designFeedback').classList.add('hidden');
    $('generationProgress').classList.add('hidden');
    setDesignInspector(false);
    $('designTarget').value = '';
    $('designNotes').value = '';
    clearPrompt();
  }
  if (ws.watchingPlan && (ws.watchingPlan.id !== data.id || ws.watchingPlan.version !== data.analysis?.plan_id || ws.watchingPlan.runId !== data.plan_run?.run_id || !planActive(data.plan_run))) stopPlanWatch();
  if (ws.project?.analysis?.plan_id !== data.analysis?.plan_id) $('generationProgress').classList.add('hidden');
  if (ws.project?.id !== data.id) {
    $('deliveryStatus').textContent = '';
    $('sharedDesignBriefError').textContent = '';
    $('sharedDesignBriefError').classList.add('hidden');
    clearInterval(ws.analysisRun?.timer);
    ws.analysisRun = undefined;
    $('briefsElapsed').textContent = '';
  }
  briefsView.restoreSpec(data, ws.project?.id !== data.id);
  if (ws.project?.id !== data.id || !ws.project?.pages?.length || ws.analysisRun) {
    $('scanSettings').open = !data.pages?.length || ['failed', 'incomplete', 'running'].includes(data.inventory_job?.status);
  }
  ws.project = data;
  syncInventoryDraft();
  const job = data.inventory_job;
  if (job?.status === 'failed') ws.analysisOutcome = {owner: data, state: 'error', error: userError(job.detail), titleError: /^模型汇总候选第 \d+ 条，字段 title：/.test(job.detail)};
  else if (job?.status === 'incomplete') ws.analysisOutcome = {owner: data, state: 'incomplete', progress: job.progress};
  else if (job?.status === 'cancelled') ws.analysisOutcome = {owner: data, state: 'cancelled', progress: job.progress};
  if (projectSourceState(data) === 'readable' && job?.status === 'running' && !inventoryBusy()) {
    const task = {id: data.id, state: 'running', scope: job.scope, target: job.target, progress: job.progress};
    ws.analysisRun = task;
    watchInventory(task);
  }
  if (planActive(data.plan_run)) watchPlan(data.id, data.analysis.plan_id);
  renderWorkspace();
  if (projectSourceState(data) === 'readable' && !ws.implementationBusy && !ws.implementation && !ws.implementationLookup && ws.implementationGenerationIssue?.id !== data.id) restoreImplementation(data.id);
}
function renderWorkspace() {
  if (!ws.project) return;
  const selectedPageCount = ws.project.pages.filter(page => page.selected).length;
  if (selectedPageCount > ws.overviewPageCount) ws.overview = selectedPageCount > 1;
  ws.overviewPageCount = selectedPageCount;
  renderProjectForm();
  const journeyDetails = Array.isArray(ws.project.analysis?.journeys) ? ws.project.analysis.journeys.map(journey => `${journey.title || ''}: ${Array.isArray(journey.steps) ? journey.steps.map(step => `${step.page || ''} — ${step.action || ''}`).join(' → ') : ''}`).filter(Boolean).join('\n') : '';
  const productBrief = typeof ws.project.analysis?.product_brief === 'string' ? ws.project.analysis.product_brief : ws.project.analysis?.product_brief ? JSON.stringify(ws.project.analysis.product_brief, null, 2) : '';
  const scopeNote = ws.project.analysis?.scope === 'single'
    ? tr(`本次局部设计目标：${ws.project.analysis.target_page || ''}`, `Focused redesign target: ${ws.project.analysis.target_page || ''}`)
    : ws.project.analysis?.scope === 'full' ? tr('本次分析范围：整个前端', 'Analysis scope: full frontend') : '';
  const summary = ws.project.analysis?.summary || '';
  const fragments = Array.isArray(ws.project.analysis?.summary_fragments) ? ws.project.analysis.summary_fragments
    .map(fragment => `${tr(`第 ${fragment.batch} 批摘要${fragment.paths?.length ? `（${fragment.paths.join('、')}）` : ''}`, `Summary batch ${fragment.batch}${fragment.paths?.length ? ` (${fragment.paths.join(', ')})` : ''}`)}：${fragment.summary}`)
    .join('\n') : '';
  const fragmentNote = fragments ? tr(`部分摘要（仅覆盖成功批次）：\n${fragments}`, `Partial summaries (successful batches only):\n${fragments}`) : '';
  const designRecommendation = ws.project.analysis?.scope === 'full' && ws.project.analysis?.design_recommendation ? tr(`系统首轮设计建议：${ws.project.analysis.design_recommendation}`, `System recommendation for the first design pass: ${ws.project.analysis.design_recommendation}`) : '';
  const repaired = ws.project.analysis?.repaired_title_count;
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

$('languageBtn').onclick = () => {
  ws.language = tr('en', 'zh');
  try { localStorage.setItem('frontloom-lang', ws.language); } catch { /* Keep the language for this session. */ }
  translate();
  renderWorkspace();
};

async function loadWorkspaceConfig() {
  try {
    ws.config = await api('/config');
  } catch {
    // Leave readiness unverified when the configuration could not be loaded.
  }
  renderAvailability();
}

async function initializeWorkspace() {
  translate();
  const loadingConfig = loadWorkspaceConfig();
  await listProjects();
  ws.specStartup = projectListState === 'ready' ? 'ready' : 'error';
  let lastId;
  try { lastId = localStorage.getItem(lastInventoryProjectKey); } catch { /* Storage is optional. */ }
  const last = projectListState === 'ready' && ws.savedProjects?.find(item => String(item.id) === lastId);
  const restoringDesign = designRoutes.has(location.hash);
  if (!ws.project && !ws.projectConnecting && last && (restoringDesign || ['', '#workspace', '#setup', '#briefs', '#inventory', '#spec', '#implementation', '#implementationReview', '#handoff'].includes(location.hash))) {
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
  ws.specStartup = projectListState === 'ready' ? 'ready' : 'error';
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
Object.assign(views, {
  workspace: {updateBriefsNavigation, focusDesignRoute, serverModelConfigured, renderAvailability,
  projectAccessLabel, scratchProject, noSourceLabel, deliveryGuide, deliveryLabel,
  projectSourceState, openProject, renderWorkspace, initializeWorkspace},
  briefs: briefsView,
  design: designView,
  review: reviewView,
  delivery: deliveryView,
});

publishTestBridge({
  state: {
    project: {get: () => ws.project, set: value => { ws.project = value; }},
    projectConnecting: {get: () => ws.projectConnecting, set: value => { ws.projectConnecting = value; }},
    config: {get: () => ws.config, set: value => { ws.config = value; }},
    analysisOutcome: {get: () => ws.analysisOutcome, set: value => { ws.analysisOutcome = value; }},
    projectListState: {get: () => projectListState, set: value => { projectListState = value; }},
    implementation: {get: () => ws.implementation, set: value => { ws.implementation = value; }},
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

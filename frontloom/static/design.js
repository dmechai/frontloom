import {$, ws, UserError, userError, designFailures, designCanvas, relay, relayReady, relayHeaders, notice, tr, enc,
  json, api, frontloomConfirm, frontloomNotice, startLongWait, stopLongWait, node,
  button, run, views} from './core.js?v=118';
import {briefDrafts, briefFocus, briefKey, renderInventoryOverview, updateBriefsDocumentView,
  planActive, imagePlanFor, planMessage, sourcePending} from './inventory.js?v=118';
import {renderPages, renderSharedDesignBrief, savePage} from './briefs.js?v=118';

function renderDesignTargets() {
  const picker = $('designTarget');
  const previous = picker.value;
  picker.replaceChildren();
  for (const page of ws.project.pages) {
    if (page.selected) picker.add(new Option(page.title, page.id));
  }
  if (!picker.options.length) picker.add(new Option(tr('尚未选择内容单元', 'No content units selected'), ''));
  if ([...picker.options].some(option => option.value === previous)) picker.value = previous;
  else {
    const pages = ws.project.pages.filter(page => page.id && page.selected);
    const fromDocs = pages.find(page => page.id === briefFocus.get(ws.project.id));
    const recommended = pages.find(page => page.recommended && page.document?.trim());
    picker.value = (fromDocs || recommended || (pages.length === 1 ? pages[0] : undefined))?.id || '';
    if (previous && !picker.value) $('designTargetRecommendation').textContent = tr('原目标已不在当前范围。请返回调整范围，或明确更换目标。', 'Previous target is outside the current scope. Adjust scope or explicitly choose another target.');
  }
  picker.disabled = !picker.value;
  if (previous !== picker.value) $('designNotes').value = ws.project.pages.find(page => page.id === picker.value)?.design_notes || '';
  const targetPage = ws.project.pages.find(page => page.id === picker.value);
  $('designTargetName').textContent = targetPage?.title || tr('尚未选择内容单元', 'No content unit selected');
  $('designTargetRecommendation').textContent = targetPage?.recommended ? tr('★ AI 推荐目标 · 可随时更换', '★ AI-recommended target · change any time') : targetPage ? tr('当前设计范围中的目标', 'Target in the current scope') : previous ? tr('原目标已不在当前范围。请返回调整范围，或明确更换目标。', 'Previous target is outside the current scope. Adjust scope or explicitly choose another target.') : tr('尚无 AI 推荐目标；请先完成文档并明确选择目标。', 'No AI-recommended target yet. Complete briefs and explicitly choose a target.');
  if (findArtifact(ws.referenceId)?.page_id !== picker.value) ws.referenceId = undefined;
  if (!picker.value) setDesignInspector(false);
  clearPrompt();
  renderArtifacts();
}
let designTargetTrigger;
function openDesignTargetChoices() {
  designTargetTrigger = $('changeDesignTarget');
  const options = $('designTargetOptions');
  const pages = ws.project?.pages.filter(page => page.selected && page.id) || [];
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
  const match = ws.project.pages.find(page => page.selected && page.id === id);
  if (!match) {
    $('designTargetRecommendation').textContent = tr('原目标已不在当前设计范围，请先调整范围或明确选择其他目标。', 'The previous target is outside the current scope. Adjust scope or explicitly choose another target.');
    return;
  }
  if ($('designNotes').dataset.pageId && $('designNotes').dataset.pageId !== id && !$('saveDesignNotes').hidden && !window.confirm(tr('本页要求尚未保存，放弃修改并切换页面？', 'Discard unsaved page requirements and switch pages?'))) return;
  if (!preserveOverview) ws.overview = false;
  if ($('designNotes').dataset.pageId !== id) {
    ws.compareDesignId = undefined;
    for (const noticeId of ['designImportFeedback', 'designApprovalFeedback']) views.delivery.implementationText(noticeId, '');
  }
  $('designTarget').value = id;
  if ($('designNotes').dataset.pageId !== id) {
    $('designNotes').value = ws.project.pages.find(page => page.id === id)?.design_notes || '';
    ws.referenceId = undefined;
    ws.designScenario = 'auto';
    ws.designMode = 'create';
    $('designModeCreate').checked = true;
    $('designModeRefine').checked = false;
    clearDesignDirections();
    ws.reviewedDesignId = undefined;
  }
  $('designFeedback').classList.add('hidden');
  renderDesignTargets();
  views.workspace.renderAvailability();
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
    ws.designInspectorReturn = trigger;
    $('designInspectorFeedback').classList.add('hidden');
    dialog.showModal();
  }
  $('designModeCreate').focus();
}
$('canvasInspector').addEventListener('close', () => {
  const trigger = ws.designInspectorReturn;
  ws.designInspectorReturn = undefined;
  if (document.activeElement === document.body || $('canvasInspector').contains(document.activeElement)) restoreDesignFocus(trigger);
});
function openCanvasSettings(id, preserveOverview = false) {
  const trigger = document.activeElement;
  if (![...$('designTarget').options].some(option => option.value === id)) return;
  selectDesignTarget(id, preserveOverview);
  setDesignInspector(true, trigger);
}
function setDesignMode(mode) {
  ws.designMode = mode === 'refine' ? 'refine' : 'create';
  if (ws.designMode === 'create') ws.referenceId = undefined;
  $('designModeCreate').checked = ws.designMode === 'create';
  $('designModeRefine').checked = ws.designMode === 'refine';
  views.workspace.renderAvailability();
}
$('designModeCreate').onchange = () => setDesignMode('create');
$('designModeRefine').onchange = () => { if ($('designModeRefine').disabled) return; setDesignMode('refine'); };
function clearDesignDirections() {
  ws.directionContext++;
  $('designDirectionChoices').replaceChildren(node('legend', tr('选择一个设计方向', 'Choose a design direction')));
  $('designDirectionsStatus').textContent = '';
  $('generateDesignDirections').textContent = tr('生成设计方向', 'Generate design directions');
}
function setDesignScenario(scenario) {
  if (scenario !== ws.designScenario) clearDesignDirections();
  ws.designScenario = scenario;
  const iterate = scenario === 'iterate';
  $('designScenarioNew').checked = !iterate;
  $('designScenarioIterate').checked = iterate;
  $('designDirectionChoices').hidden = iterate;
  $('generateDesignDirections').hidden = iterate;
}
$('designScenarioNew').onchange = () => { setDesignScenario('new'); setDesignMode('create'); };
$('generateDesignDirections').onclick = () => run($('generateDesignDirections'), async () => {
  const pageId = $('designTarget').value;
  if (!pageId || !ws.project?.pages.find(page => page.id === pageId)?.document?.trim()) throw new UserError(tr('请先选择目标页面并保存页面简报。', 'Select a target page and save its brief first.'));
  const control = $('generateDesignDirections');
  control.textContent = tr('生成设计方向', 'Generate design directions');
  notice($('designDirectionsStatus'), tr('正在生成设计方向…', 'Generating design directions…'));
  const controller = new AbortController();
  ws.generationAbort = controller;
  const context = ws.directionContext;
  const directionsStarted = Date.now();
  clearTimeout(ws.directionWaitTimeout);
  const waitTimeout = setTimeout(() => { if (ws.generationAbort === controller) startLongWait('design-directions', directionsStarted); }, 300000);
  ws.directionWaitTimeout = waitTimeout;
  let result;
  try {
    result = await api(`/projects/${enc(ws.project.id)}/design-directions`, {...json('POST', {page_id: pageId, language: ws.language}), signal: controller.signal}, 'text');
    if (!Array.isArray(result?.directions) || !result.directions.length) {
      throw new UserError(tr('没有收到可用的设计方向。', 'No usable directions were returned.'));
    }
  } catch (error) {
    if (context !== ws.directionContext) return;
    control.textContent = tr('重试生成设计方向', 'Retry generating directions');
    if (controller.signal.aborted) throw new UserError(tr('已取消生成设计方向。', 'Direction generation canceled.'));
    const reason = error instanceof TypeError ? tr('网络连接中断，请检查连接。', 'Check your network connection.')
      : error.status === 502 && !error.detail ? tr('模型服务暂时无法响应。', 'The model service is unavailable.') : userError(error);
    throw new UserError(tr(`设计方向生成失败：${reason}`, `Could not generate directions: ${reason}`));
  } finally {
    clearTimeout(waitTimeout);
    if (ws.directionWaitTimeout === waitTimeout) ws.directionWaitTimeout = undefined;
    if (ws.generationAbort === controller) ws.generationAbort = undefined;
    if (ws.longWaitKind === 'design-directions') stopLongWait();
  }
  if (context !== ws.directionContext) return;
  const choices = $('designDirectionChoices');
  choices.replaceChildren(node('legend', tr('选择一个 AI 设计方向', 'Choose an AI design direction')));
  result.directions.forEach((direction, index) => {
    const label = node('label', '', 'design-direction-option');
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'designDirection'; radio.value = direction.prompt; radio.checked = index === 0;
    label.append(radio, node('span', `${direction.name} · ${direction.style}\n${direction.layout}\n${tr('适合：', 'Suitable for: ')}${direction.suitable_for}`));
    choices.append(label);
  });
  choices.hidden = false;
  choices.onchange = views.workspace.renderAvailability;
  views.workspace.renderAvailability();
  views.delivery.implementationText('designDirectionsStatus', tr('方向已生成。选定后再生成完整设计稿。', 'Directions are ready. Select one before generating the full design.'));
}, $('designDirectionsStatus'));
$('designScenarioIterate').onchange = () => { setDesignScenario('iterate'); setDesignMode($('designModeRefine').disabled ? 'create' : 'refine'); };
function queueRules() {
  const state = ws.designRulesSave;
  ws.ruleDraftProject = ws.project.id;
  state.dirty = true;
  $('designRulesFeedback').classList.remove('hidden');
  $('designRulesFeedback').textContent = tr('有改动', 'Changed');
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    if (state === ws.designRulesSave) persistDesignRules().catch(() => {});
  }, 450);
}
$('designStrictness').onchange = $('preservationRules').oninput = $('creativeFreedom').oninput = queueRules;
$('retryDesignRules').onclick = () => persistDesignRules().catch(() => {});
async function persistDesignRules() {
  if (!ws.project?.id || !ws.project.analysis) return;
  const id = ws.project.id;
  if (ws.designRulesSave.projectId !== id) {
    ws.designRulesSave = {projectId: id, pending: undefined, inFlight: false, revision: 0};
  }
  const saveState = ws.designRulesSave;
  clearTimeout(saveState.timer);
  if (saveState.inFlight) return saveState.inFlight;
  if (!saveState.dirty) return;
  saveState.inFlight = flushRules(saveState, id);
  try { await saveState.inFlight; }
  finally { saveState.inFlight = null; }
}
async function flushRules(saveState, id) {
  while (saveState.dirty && ws.designRulesSave === saveState) {
    saveState.dirty = false;
    $('designRulesFeedback').textContent = tr('正在保存', 'Saving');
    try {
      const rules = await api(`/projects/${enc(id)}/design-rules`, json('PATCH', {
        preservation_rules: $('preservationRules').value.split(/\n/).map(value => value.trim()).filter(Boolean),
        creative_freedom: $('creativeFreedom').value.trim(), strictness: $('designStrictness').value,
      }));
      if (ws.designRulesSave !== saveState || ws.project?.id !== id) return;
      if (!saveState.dirty) {
        Object.assign(ws.project.analysis, {preservation_rules: rules.preservation_rules, design_strictness: rules.design_strictness, creative_freedom: $('creativeFreedom').value.trim()});
        ws.ruleDraftProject = undefined;
        $('designRulesFeedback').textContent = tr('已保存', 'Saved');
        $('retryDesignRules').hidden = true;
      }
    } catch (error) {
      if (ws.designRulesSave !== saveState || ws.project?.id !== id) return;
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
  const direction = ws.designScenario === 'new' ? document.querySelector('input[name=designDirection]:checked')?.value || '' : '';
  const scenario = ws.designScenario === 'iterate' ? 'Iteration mode: redesign the selected existing page while preserving its specified existing elements and interactions; modify only the selected page or region.' : 'New design mode: create a coherent page from the selected direction.';
  const preservation = $('preservationRules').value.trim();
  const freedom = $('creativeFreedom').value.trim();
  const prompt = [scenario, direction && `Design direction: ${direction}`, preservation && `Preservation rules: ${preservation}`, freedom && `Creative freedom: ${freedom}`, $('designNotes').value.trim()].filter(Boolean).join('\n\n');
  return {project_id: ws.project.id, page_id: $('designTarget').value, prompt, ...(ws.designMode === 'refine' && ws.referenceId ? {base_artifact_id: ws.referenceId} : {})};
}
function findArtifact(id) {
  return ws.project.artifacts.find(item => item.id === id);
}
function designPage(artifact) {
  return ws.project.pages.find(page => page.id === artifact.page_id);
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
  return Boolean(!page?.document_stale && page?.document?.trim() && (artifact.reviewed_revision ?? artifact.brief_revision) === page.brief_revision);
}
function imageURL(artifact) {
  return `/api/artifacts/${enc(ws.project.id)}/${enc(artifact.filename)}`;
}
function previewImage(artifact, title, review = false, magnify = false) {
  const previewDialog = $('imageDialog');
  previewDialog.dataset.reviewPreview = String(magnify);
  $('reviewImageTools').hidden = !magnify;
  $('imagePreviewFrame').tabIndex = magnify ? 0 : -1;
  $('imagePreviewFrame').setAttribute('role', 'region');
  $('imagePreviewFrame').setAttribute('aria-labelledby', 'imageTitle');
  views.review.fitReviewImage();
  $('imageTitle').textContent = title;
  $('largeImage').src = imageURL(artifact);
  $('largeImage').alt = title;
  $('openImage').href = imageURL(artifact);
  ws.designPreviewReturn = document.activeElement;
  ws.designPreviewId = review ? artifact.id : undefined;
  $('imageReviewActions').classList.toggle('hidden', !review);
  $('imageReviewFeedback').classList.add('hidden');
  if (review) views.workspace.renderAvailability();
  $('imageDialog').showModal();
  $('imageDialog').querySelector('[data-close]').focus();
}
function previewReviewVersion(item) {
  if (!item) return;
  previewImage(item, `${designPage(item).title} · ${designVersionName(item)}`, true);
}
$('imageDialog').addEventListener('close', () => {
  const trigger = ws.designPreviewReturn;
  const next = ws.designPreviewNext;
  ws.designPreviewReturn = ws.designPreviewNext = ws.designPreviewId = undefined;
  if (next && ws.project?.id === next.projectId && findArtifact(next.itemId)) chooseReference(next.itemId, trigger);
  else if (document.body.dataset.workspaceStage === 'review') restoreDesignFocus(trigger, $('versionReviewTitle'));
  else restoreDesignFocus(trigger, $('designTools').classList.contains('hidden') ? null : $('designHint'));
});
$('imageReviewRefine').onclick = () => {
  if (!ws.project || !ws.designPreviewId || $('imageReviewRefine').disabled) return;
  ws.designPreviewNext = {projectId: ws.project.id, itemId: ws.designPreviewId};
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
  if (artifact && !ws.project.pages.some(page => page.id === artifact.page_id && page.selected && page.document?.trim())) return;
  if (artifact && $('designTarget').value !== artifact.page_id) selectDesignTarget(artifact.page_id, true);
  ws.designMode = 'refine';
  $('designModeRefine').checked = true;
  ws.referenceId = id;
  if (artifact) ws.reviewedDesignId = artifact.id;
  renderArtifacts();
  views.workspace.renderAvailability();
  if (artifact || $('canvasInspector').open) setDesignInspector(true, trigger);
}
async function confirmDesign(artifact) {
  const id = ws.project.id;
  const page = designPage(artifact);
  const reviewRevision = page?.brief_revision;
  const comparedRevision = artifact.reviewed_revision ?? artifact.brief_revision;
  if (!designCanApprove(artifact)) return false;
  const version = designVersionName(artifact);
  const decision = tr(`批准「${page.title}」的${version}作为实现参考？写回源码需要另行确认。`, `Approve ${version} of “${page.title}” as the implementation reference? Writing source requires separate confirmation.`);
  const reviewNotice = reviewRevision !== comparedRevision || page.document_stale
    ? tr('请先核对当前已保存的页面简报与共享设计方向。', 'Check the currently saved page brief and shared direction before approving.') : '';
  if (!await frontloomConfirm([decision, reviewNotice].filter(Boolean).join('\n\n'))) return false;
  const result = await views.review.submitDesignApproval(id, artifact.id, reviewRevision);
  if (ws.project?.id !== id) return false;
  for (const item of pageDesigns(artifact.page_id)) item.approved = item.id === artifact.id;
  Object.assign(findArtifact(artifact.id) || artifact, result);
  clearPrompt();
  renderArtifacts();
  views.delivery.renderHandoff();
  notice($('designApprovalFeedback'), tr(`✓ 「${page.title}」· ${version}已批准为实现参考。`, `✓ “${page.title}” · ${version} approved as the implementation reference.`));
  views.workspace.updateBriefsNavigation();
  return true;
}
const pageDesigns = id => ws.project.artifacts.filter(item => item.page_id === id);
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
  control.disabled = ws.approvalBusy || !designCanApprove(item);
  control.setAttribute('aria-busy', String(ws.approvalBusy));
  control.textContent = approved ? tr('✓ 此版本已批准', '✓ This version is approved')
    : tr('批准此版本作为实现参考', 'Approve this version as implementation reference');
}
function designApprovalHelp(item) {
  const page = item ? designPage(item) : ws.project?.pages.find(entry => entry.id === $('designTarget').value);
  if (!page) return tr('请先选择已保存功能文档的内容单元。', 'Choose a content unit with a saved functional brief first.');
  if (page.document_stale) return tr('请先复核并保存本页简报。','Review and save this page brief first.');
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
  ws.reviewedDesignId = item.id;
  renderArtifacts();
  views.workspace.renderAvailability();
}
function locateDesignPage(page, preserveOverview = false) {
  if (page?.selected && (page.document?.trim() || pageDesigns(page.id).length)) {
    selectDesignTarget(page.id, preserveOverview);
    if (!preserveOverview) $('designHint').focus();
    return;
  }
  if (!page) return;
  briefFocus.set(ws.project.id, page.id);
  renderPages();
  views.workspace.renderAvailability();
  location.hash = 'specHeading';
  views.workspace.updateBriefsNavigation();
  updateBriefsDocumentView('page');
  $('briefsMarkdown')?.focus();
}
function renderDesignHandoff(stage = document.body.dataset.workspaceStage) {
  const pages = ws.project?.pages.filter(page => page.selected) || [];
  const approved = pages.filter(views.delivery.handoffApproval).length;
  const canPlan = approved > 0;
  const firstPending = pages.find(page => !views.delivery.handoffApproval(page));
  const next = $('designNextLink');
  views.delivery.implementationText('designNextTitle', tr('下一步', 'Next step'));
  views.delivery.implementationText('designNextHelp', !pages.length
    ? tr('尚无选中的内容单元。请先返回内容单元盘点并选择设计范围。', 'No content units are selected. Return to inventory and choose a design scope first.')
    : canPlan
      ? tr(`已确认 ${approved}/${pages.length} 页。下一步可选单页或多页生成代码方案。`, `${approved}/${pages.length} approved. Choose one or more pages to implement.`)
      : tr(`已确认 ${approved}/${pages.length}。${firstPending.document?.trim() ? `「${firstPending.title}」的最新版尚未确认。` : `「${firstPending.title}」尚无可确认的设计稿。`}请继续审阅后再进入写回。`, `${approved}/${pages.length} approved. ${firstPending.document?.trim() ? `The latest design for “${firstPending.title}” is not approved.` : `“${firstPending.title}” has no design to approve yet.`} Continue review before entering write-back.`));
  const pendingLink = $('designPendingLink');
  const pendingReview = pages.find(page => !views.delivery.handoffApproval(page) && pageDesigns(page.id).length);
  pendingLink.hidden = !canPlan || !pendingReview || stage === 'review';
  pendingLink.onclick = event => {
    if (!pendingReview) return;
    selectDesignTarget(pendingReview.id, true);
    if ($('designTarget').value !== pendingReview.id) event.preventDefault();
  };
  next.hidden = !pages.length || stage === 'review';
  next.href = canPlan ? '#implementation' : '#design-review';
  views.delivery.implementationText('designNextLink', canPlan ? tr('前往代码方案 →', 'Open code proposal →') : tr('继续审阅 →', 'Continue review →'));
  next.onclick = canPlan || !pages.length ? null : event => {
    event.preventDefault();
    if (location.hash === '#design-review') views.workspace.focusDesignRoute();
    else location.hash = 'design-review';
  };
  $('designExportApproved').hidden = !approved;
  if (ws.project && views.workspace.projectSourceState(ws.project) !== 'readable') {
    views.delivery.implementationText('designNextHelp', tr(`已批准 ${approved}/${pages.length} 页。`, `${approved}/${pages.length} approved. `) + views.workspace.deliveryGuide());
    if (canPlan) views.delivery.implementationText('designNextLink', tr('前往交付 →', 'Open delivery →'));
  }
}
$('designCompareWith').onchange = () => {
  ws.compareDesignId = $('designCompareWith').value;
  renderArtifacts();
  views.workspace.renderAvailability();
};
$('completeDesignBrief').onclick = $('designBriefLink').onclick = () => {
  const pageId = $('designTarget').value;
  if (ws.project && pageId) {
    briefFocus.set(ws.project.id, pageId);
    updateBriefsDocumentView('page');
    renderPages();
    views.workspace.renderAvailability();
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
    const metadata = views.review.reviewMetadata(item);
    if (metadata) copy.append(node('small', metadata, 'design-version-meta'));
    copy.append(designReviewBadge(item));
    if (item === selected) copy.append(node('span', tr('◎ 当前预览', '◎ Current preview'), 'workspace-badge'));
    const open = node('button', tr('预览', 'Preview'), 'quiet workspace-control');
    open.type = 'button';
    open.dataset.designFocus = `version:${item.id}`;
    open.setAttribute('aria-label', tr(`预览 ${page.title} · ${name}`, `Preview ${page.title} · ${name}`));
    open.setAttribute('aria-pressed', String(item === selected));
    open.onclick = () => {
      if (ws.overview) {
        ws.overview = false;
        ws.singleDesign = true;
      }
      selectReviewVersion(item);
    };
    row.append(thumb, copy, open);
    choices.append(row);
  }
  const latest = versions.at(-1);
  const base = $('designSidebarBase');
  const baseContext = JSON.stringify([ws.project.id, page?.id, selected?.id]);
  const baseOptions = JSON.stringify([ws.language, versions.map(item => item.id)]);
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
  views.delivery.implementationText('designCurrentTitle', page ? [page.title, selected && designVersionName(selected, versions)].filter(Boolean).join(' · ') : tr('请选择页面', 'Choose a page'));
  $('designTargetPath').hidden = !page?.path;
  views.delivery.implementationText('designTargetPath', page?.path || '');
  const savedInput = (available, dirty) => {
    if (!available) return dirty ? tr('● 有草稿，尚需保存', '● Draft needs saving') : tr('○ 尚未保存', '○ Not saved');
    return dirty ? tr('● 有未保存的修改；设计使用已保存内容', '● Unsaved changes; design uses saved inputs') : tr('✓ 已保存', '✓ Saved');
  };
  views.delivery.implementationText('designPageInput', page ? `${tr('内容单元文档：', 'Content-unit brief: ')}${savedInput(page.document?.trim(), briefDrafts.has(briefKey(ws.project.id, page.id)))}` : tr('尚未选入设计内容单元，请先调整设计范围。', 'No content units selected for design. Adjust the design scope first.'));
  views.delivery.implementationText('designSharedInput', `${tr('共享设计方向：', 'Shared design direction: ')}${savedInput(ws.project.analysis?.design_brief?.trim(), ws.sharedBriefDrafts.has(ws.project.id))}`);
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
$('openArchive').onclick = () => $('archiveDrawer').showModal();
function renderOrphanDesignArchive() {
  const orphans = ws.project.artifacts.filter(item => !ws.project.pages.some(page => page.id === item.page_id));
  const archive = $('orphanDesignArchive');
  archive.classList.toggle('hidden', !orphans.length);
  if (!orphans.length) $('archiveDrawer').close();
  $('openArchive').textContent = tr(`待关联 ${orphans.length}`, `Unlinked (${orphans.length})`);
  const selections = new Map([...archive.querySelectorAll('input:checked')].map(input => [input.name, input.value]));
  const targets = ws.project.pages.filter(page => page.selected && page.document?.trim());
  $('orphanDesignList').replaceChildren(...orphans.map((item, index) => {
    const row = node('li', '', 'orphan-design-item');
    const oldPage = ws.project.archived_pages?.find(page => page.id === item.page_id);
    const title = oldPage?.title || item.page_title || tr(`历史稿 ${index + 1}`, `Legacy draft ${index + 1}`);
    const thumb = node('img', '');
    thumb.alt = title;
    thumb.loading = 'lazy';
    thumb.src = imageURL(item);
    row.append(thumb, node('strong', title), node('time', item.created_at?.slice(0, 10) || ''));
    row.append(button(tr('预览', 'Preview'), () => previewImage(item, title, false, document.body.dataset.workspaceStage === 'review'), 'quiet workspace-control'));
    const select = document.createElement('fieldset');
    select.className = 'orphan-design-targets';
    select.setAttribute('aria-label', tr(`将「${title}」关联到内容单元`, `Link “${title}” to a page`));
    select.append(node('legend', tr('关联到页面', 'Destination page')));
    for (const page of targets) {
      const option = node('label', '', 'orphan-design-target');
      const radio = document.createElement('input'); radio.type = 'radio'; radio.name = `orphan-target-${item.id}`; radio.value = page.id;
      radio.checked = selections.get(radio.name) === page.id;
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
      const owner = ws.project;
      const targetId = row.querySelector('input:checked')?.value;
      const target = targets.find(page => page.id === targetId);
      if (!target) {
        views.delivery.implementationText('designLinkFeedback', tr('请选择要关联的内容单元。', 'Choose a destination page.'));
        return;
      }
      orphanLinks.add(item);
      select.disabled = link.disabled = true;
      views.delivery.implementationText('designLinkFeedback', tr('◷ 正在重新关联…', '◷ Relinking…'));
      views.delivery.implementationText('designLinkResult', '');
      try {
        const saved = await api(`/artifacts/${enc(owner.id)}/${enc(item.id)}/link`, json('POST', {page_id: target.id}));
        if (ws.project !== owner) return;
        const restore = document.activeElement === link || document.activeElement === document.body;
        $('archiveDrawer').close();
        Object.assign(item, saved, {approved: false});
        views.delivery.implementationText('designLinkFeedback', '');
        if (restore) selectDesignTarget(target.id);
        else renderArtifacts();
        views.delivery.renderHandoff();
        views.workspace.renderAvailability();
        views.workspace.updateBriefsNavigation();
        views.delivery.implementationText('designLinkResult', tr(`已关联到「${target.title}」，尚未批准。`, `Linked to “${target.title}” · approval pending.`));
        const stage = document.body.dataset.workspaceStage;
        if (restore && stage === 'review') $('reviewVersionsTitle').focus({preventScroll: true});
        else if (restore && stage === 'design') $('designHint').focus({preventScroll: true});
      } catch (error) {
        if (ws.project === owner) {
          views.delivery.implementationText('designLinkFeedback', tr(`重新关联失败：${userError(error)}`, `Relinking failed: ${userError(error)}`));
          link.textContent = tr('重试关联', 'Retry relinking');
        }
      } finally {
        orphanLinks.delete(item);
        if (link.isConnected) select.disabled = link.disabled = false;
        else if (ws.project === owner && owner.artifacts.includes(item) && !designPage(item)) renderOrphanDesignArchive();
      }
    };
    row.append(label, link);
    if (!targets.length) row.append(node('small', tr('关联前请选入内容单元并保存其文档。', 'Select a content unit and save its brief before linking.'), 'design-help'));
    return row;
  }));
}
function renderArtifacts() {
  const focusKey = document.activeElement?.dataset.designFocus;
  const pages = ws.project.pages.filter(page => page.selected);
  const page = pages.find(item => item.id === $('designTarget').value);
  const versions = page ? pageDesigns(page.id) : [];
  const selected = versions.find(item => item.id === ws.reviewedDesignId) || versions.at(-1);
  ws.reviewedDesignId = selected?.id;
  const reference = versions.find(item => item.id === ws.referenceId);
  if (pages.length < 2) ws.overview = false;
  $('designNotes').dataset.pageId = page?.id || '';
  if (ws.ruleDraftProject && ws.ruleDraftProject !== ws.project?.id) {
    ws.ruleDraftProject = undefined;
    $('designRulesFeedback').textContent = '';
    $('retryDesignRules').hidden = true;
  }
  if (!ws.ruleDraftProject && !['preservationRules', 'creativeFreedom', 'designStrictness'].includes(document.activeElement?.id)) {
    $('preservationRules').value = (ws.project?.analysis?.preservation_rules ?? page?.preservation_rules ?? []).join('\n');
    $('creativeFreedom').value = ws.project?.analysis?.creative_freedom || '';
    $('designStrictness').value = ws.project?.analysis?.design_strictness || 'standard';
  }
  $('canvasInspectorTitle').textContent = page ? tr(`当前内容单元设置：${page.title}`, `Content-unit settings: ${page.title}`) : tr('当前内容单元设置', 'Current content-unit settings');
  const alternatives = [...versions].reverse().filter(item => item !== selected);
  const compared = alternatives.find(item => item.id === ws.compareDesignId) || alternatives[0];
  const compare = !ws.overview && !ws.singleDesign && Boolean(compared);
  const mode = ws.overview ? 'overview' : compare ? 'compare' : 'single';
  $('canvasPanel').dataset.view = mode;
  const onCanvas = ws.overview ? pages.map(entry => ({entry, artifact: pageDesigns(entry.id).at(-1)}))
    : (compare ? [selected, compared] : [selected].filter(Boolean)).map(artifact => ({entry: page, artifact}));
  $('canvasOverview').classList.toggle('hidden', pages.length < 2);
  $('canvasCompare').hidden = true;
  for (const id of ['designCompareFromList', 'designCompareFromDecision']) {
    const control = $(id);
    control.hidden = !compared;
    control.setAttribute('aria-pressed', String(compare));
    views.delivery.implementationText(id, compare ? tr('退出比较', 'Exit comparison') : tr('比较版本', 'Compare versions'));
  }
  $('canvasSingle').hidden = !selected || mode === 'single';
  for (const [id, active] of [['canvasCompare', compare], ['canvasSingle', mode === 'single' && Boolean(selected)], ['canvasOverview', ws.overview]]) {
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
  views.delivery.implementationText('designCompareHelp', page && !ws.overview && !compared ? (selected
    ? tr('当前只有一个版本。生成或导入新稿后即可比较。', 'There is only one version. Generate or import another to compare.')
    : tr('生成或导入至少两个版本后即可比较。', 'Generate or import at least two versions to compare.')) : '');
  for (const id of ['canvasPan', 'canvasZoomOut', 'canvasZoomIn', 'canvasFit', 'canvasFitCurrent']) $(id).disabled = !onCanvas.length;
  $('canvasEmpty').classList.toggle('hidden', Boolean(onCanvas.length));
  if (pages.length) views.delivery.implementationText('canvasEmptyMessage', page
    ? !page.document?.trim() ? tr('尚无设计稿', 'No design yet') : designApprovalHelp(undefined)
    : tr('请选择页面。', 'Choose a page.'));
  const count = onCanvas.filter(item => item.artifact).length;
  const hint = ws.overview ? tr(`多内容单元画布 · ${count}/${pages.length} 个内容单元有设计稿`, `Multi-unit canvas · ${count}/${pages.length} content units have designs`)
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
    const title = ws.overview || !artifact ? entry.title : `${entry.title} · ${name}`;
    const active = entry === page && (artifact ? artifact === selected : true);
    const card = node('article', '', artifact ? 'artifact' : 'artifact design-placeholder');
    card.classList.toggle('design-overview-card', ws.overview || !artifact);
    card.dataset.canvasId = ws.overview || !artifact ? `page:${entry.id}` : artifact.id;
    card.dataset.reviewPage = entry.id;
    card.dataset.reviewState = !artifact ? 'empty' : isCurrentApproval(artifact) ? 'approved' : designNeedsReview(artifact) ? 'stale' : 'pending';
    card.classList.toggle('selected-artifact', active);
    const status = node('div', '', 'version-status');
    status.dataset.cardHandle = '';
    status.dataset.designFocus = `handle:${card.dataset.canvasId}`;
    status.tabIndex = 0;
    status.setAttribute('role', 'group');
    status.setAttribute('aria-label', tr(`移动 ${title}，使用方向键`, `Move ${title} with arrow keys`));
    const cardTitle = node('strong', title, ws.overview || !artifact ? 'design-card-title' : undefined);
    if (active) {
      status.setAttribute('aria-current', 'true');
      if (artifact) status.append(node('span', tr('◎ 当前预览', '◎ Current preview'), 'design-preview-tag'));
    }
    status.append(cardTitle);
    const taskState = node('span', '', 'design-working');
    taskState.hidden = true;
    status.append(taskState);
    if (ws.overview || !artifact) {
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
      const owner = ws.project.id;
      meta.append(button(tr('查看生成说明', 'View generation prompt'), async () => {
        const text = artifact.prompt || (await api(`/artifacts/${enc(owner)}/${enc(artifact.id)}/prompt`, {cache: 'no-store'})).prompt;
        if (ws.project?.id === owner) showPrompt(text || tr('这份稿件的生成说明已缺失。', 'The generation prompt is unavailable.'));
      }));
    }
    const image = imageButton(artifact, title, () => previewReviewVersion(artifact));
    image.setAttribute('aria-label', tr(`查看大图：${title}`, `View full-size image: ${title}`));
    image.setAttribute('aria-haspopup', 'dialog');
    card.append(status, image, meta);
    return card;
  });
  if (ws.overview) {
    const tile = node('div', '', 'artifact design-placeholder design-scope-tile');
    tile.dataset.canvasId = 'scope-link';
    const link = node('a', '', 'design-placeholder-control');
    link.href = '#inventory';
    link.dataset.designFocus = 'scope-link';
    const icon = node('span', '+', 'design-placeholder-icon');
    icon.setAttribute('aria-hidden', 'true');
    link.append(icon, node('strong', tr('调整设计范围', 'Adjust design scope')));
    link.onclick = () => $('briefs').focus({preventScroll: true});
    tile.append(link);
    cards.push(tile);
  }
  designCanvas.render(JSON.stringify([ws.project.id, mode, ws.overview ? null : page?.id, ws.overview ? null : selected?.id, compare ? compared.id : null]), cards);
  markWorkingDesignPage();
  if (focusKey) {
    const control = [...$('designTools').querySelectorAll('[data-design-focus]')].find(item => item.dataset.designFocus === focusKey);
    (control || $('designHint')).focus({preventScroll: true});
  }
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
  if (!ws.project || $('openDesignRevision').disabled) return;
  setDesignMode('create');
  renderArtifacts();
  setDesignInspector(true, event.currentTarget);
};
$('designRefineCurrent').onclick = event => {
  if (!ws.project || $('designRefineCurrent').disabled) return;
  chooseReference($('designSidebarBase').value || ws.reviewedDesignId, event.currentTarget);
};
$('designInspectorImport').onclick = () => {
  if (!$('importDesign').disabled) $('importDesign').click();
};
$('designPreviewBtn').onclick = () => previewReviewVersion(findArtifact(ws.reviewedDesignId));
function advanceAfterApproval(item) {
  const pages = views.delivery.handoffPages();
  if (!['design', 'review'].includes(document.body.dataset.workspaceStage)
      || $('designTarget').value !== item.page_id || ws.project.analysis?.inventory_confirmed === false
      || views.workspace.projectSourceState(ws.project) !== 'readable') return false;
  if (!pages.some(page => views.delivery.handoffApproval(page)?.id === item.id)
      || !pages.every(views.delivery.handoffApproval)) return false;
  location.hash = 'implementation';
  return true;
}
async function approveReviewedVersion(item, control, inPreview = false) {
  if (ws.approvalBusy || !designCanApprove(item)) return;
  ws.approvalBusy = true;
  await run(control, async () => {
    if (await confirmDesign(item)) {
      if (inPreview && $('imageDialog').open) $('imageDialog').close();
      advanceAfterApproval(item);
    }
  }, $(inPreview ? 'imageReviewFeedback' : 'designApprovalFeedback'));
  ws.approvalBusy = false;
  views.workspace.renderAvailability();
  if (document.activeElement === document.body) {
    if (inPreview && $('imageDialog').open) $('imageDialog').querySelector('[data-close]').focus();
    else if (!inPreview) (control.disabled ? $('designPreviewBtn') : control).focus({preventScroll: true});
  }
}
$('approveDesignVersion').onclick = () => approveReviewedVersion(findArtifact(ws.reviewedDesignId), $('approveDesignVersion'));
$('imageReviewApprove').onclick = () => approveReviewedVersion(findArtifact(ws.designPreviewId), $('imageReviewApprove'), true);
$('designNotes').oninput = () => { clearPrompt(); views.workspace.renderAvailability(); };
$('saveDesignNotes').onclick = () => run($('saveDesignNotes'), async () => {
  const page = ws.project.pages.find(item => item.id === $('designTarget').value);
  if (!page) return;
  await savePage(page, {design_notes: $('designNotes').value});
  notice($('designInspectorFeedback'), tr('当前内容单元设计要求已保存。', 'Page design notes saved.'));
  renderArtifacts();
  views.workspace.renderAvailability();
}, $('designInspectorFeedback'));
function clearPrompt() {
  // Prompt preview UI was removed; keep legacy design event handlers safe.
}
function showPrompt(text) {
  if (typeof text === 'string' && text.trim()) frontloomNotice(text);
}

$('regenerateCurrentDesign').onclick = () => run($('regenerateCurrentDesign'), () => {
  const page = ws.project?.pages.find(item => item.id === $('designTarget').value);
  if (!page || !pageDesigns(page.id).length) return;
  const payload = {project_id: ws.project.id, page_id: page.id, prompt: $('designNotes').value};
  ws.referenceId = undefined;
  views.workspace.renderAvailability();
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
  return views.workspace.serverModelConfigured(kind) ? tr('服务端配置的服务商（未公开名称）', 'Server-configured provider (name not exposed)') : tr('尚未配置', 'Not configured');
}
function designProviderNotice() {
  const provider = designProvider('image');
  return tr(`将向 ${provider} 发送所选源码片段、提示词及相关设计输入，不发送整个仓库。细修还会发送所选底稿。服务商可能收费。`, `Selected source excerpts, prompts, and related design inputs go to ${provider}, not the entire repository. Refinements also send the selected base image. Provider charges may apply.`);
}
function markWorkingDesignPage() {
  const current = ws.designJob?.id === ws.project?.id && ws.generating ? ws.designJob?.current : undefined;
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
  const singleRetry = $('designSingleRetry');
  singleRetry.replaceChildren();
  $('designOperationError').textContent = '';
  if (!ws.project) return;
  const pages = ws.project.pages.filter(page => page.selected);
  const job = ws.designJob?.id === ws.project.id ? ws.designJob : undefined;
  const currentDrafts = pages.filter(hasCurrentDesign).length;
  const coverage = pages.length ? tr(`已有当前稿 ${currentDrafts}/${pages.length} 个内容单元`, `Current drafts: ${currentDrafts}/${pages.length} selected content units`) : tr('尚未选入设计内容单元', 'No content units selected for design');
  if ($('designDraftCoverage').textContent !== coverage) $('designDraftCoverage').textContent = coverage;
  const counts = {approved: 0, pending: 0, stale: 0, empty: 0};
  for (const page of pages) {
    const item = pageDesigns(page.id).at(-1);
    counts[!item ? 'empty' : isCurrentApproval(item) ? 'approved' : designNeedsReview(item) ? 'stale' : 'pending']++;
  }
  const failures = pages.flatMap(page => designFailures.has(page.id) ? [{page, failure: designFailures.get(page.id)}] : []);
  const run = ws.project.plan_run;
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
  const scope = !job && ws.project.plan_run ? '' : job ? tr(`涉及内容单元：${job.pages.join('、')}`, `Task content units: ${job.pages.join(', ')}`) : tr('暂无生成任务。补稿与细修均需手动启动。', 'No generation task. Start batch fill or refinement manually.');
  if ($('designTaskScope').textContent !== scope) $('designTaskScope').textContent = scope;
  const list = $('designFailureList');
  const focus = document.activeElement?.dataset.failureControl;
  const focusedRow = document.activeElement?.dataset.failedPage;
  list.replaceChildren(...failures.map(({page, failure}) => {
    const row = node('li', '');
    row.dataset.failedPage = page.id;
    row.tabIndex = -1;
    row.append(node('span', `${page.title}：${userError(failure.reason)}`));
    const locate = node('button', tr('定位内容单元', 'Locate content unit'), 'quiet');
    locate.type = 'button';
    locate.dataset.failureControl = `locate:${page.id}`;
    locate.onclick = () => locateDesignPage(page);
    const retry = node('button', tr('单内容单元重试', 'Retry this content unit'), 'quiet');
    retry.type = 'button';
    retry.dataset.failureControl = `retry:${page.id}`;
    const imageReady = views.workspace.serverModelConfigured('image') || relayReady('image');
    const textReady = Boolean(ws.config?.ai_configured || relayReady('text'));
    const blocked = !imageReady ? $('imageModelHint').textContent
      : !ws.project.analysis?.design_brief?.trim() ? $('sharedBriefDesignHint').textContent
        : !page.document?.trim() && (!failure.batch || !textReady) ? tr('请先补齐当前内容单元功能文档。', 'Complete this content unit’s functional brief first.') : '';
    retry.disabled = ws.generating || ws.pageSelectionBusy || Boolean(blocked);
    retry.onclick = () => run(retry, () => generateDesign(failure.payload), $('designFeedback'));
    row.append(locate);
    if (page.id === $('designTarget').value && !ws.generating && !ws.submittingPlan && !planActive(run) && !ws.watchingPlan?.unknown) {
      const action = failure.payload.base_artifact_id ? tr('细修', 'Refinement') : tr('生成', 'Generation');
      $('designOperationError').textContent = designFailureMessage(page.title, action, failure.reason, '0/1');
      retry.setAttribute('aria-describedby', 'designOperationError');
      singleRetry.append(retry);
    } else row.append(retry);
    if (blocked) row.append(node('small', blocked));
    return row;
  }));
  if (focus) {
    const control = [...singleRetry.children, ...list.querySelectorAll('button')].find(item => item.dataset.failureControl === focus && !item.disabled);
    (control || $('designTaskTitle')).focus({preventScroll: true});
  } else if (focusedRow) {
    ([...list.children].find(row => row.dataset.failedPage === focusedRow) || $('designTaskTitle')).focus({preventScroll: true});
  }
  markWorkingDesignPage();
}
function startDesignJob(id, pages) {
  ws.designFailure = undefined;
  ws.generating = true;
  ws.designJob = {id, pages: pages.map(page => page.title), current: pages[0].id};
  $('generationProgress').classList.remove('hidden', 'complete');
  const meter = $('generationProgress').querySelector('progress');
  meter.max = pages.length;
  if (pages.length > 1) meter.value = 0;
  else meter.removeAttribute('value');
  const started = Date.now();
  ws.designStartedAt = started;
  clearTimeout(ws.longWaitTimer);
  setTimeout(() => { if (ws.generating && ws.designStartedAt === started) startLongWait('design-request', started); }, 300000);
  const tick = () => {
    if (ws.project?.id !== id) return;
    const seconds = Math.floor((Date.now() - started) / 1000);
    $('generationElapsed').textContent = tr(`已等待 ${seconds} 秒`, `${seconds}s elapsed`);
  };
  tick();
  views.workspace.renderAvailability();
  return setInterval(tick, 1000);
}
function finishDesignJob(id, timer, message, failed) {
  clearInterval(timer);
  ws.generationAbort = undefined;
  if (ws.longWaitKind === 'design-request') stopLongWait();
  ws.generating = false;
  if (ws.project?.id === id) {
    $('generationProgress').classList.add('complete');
    $('generationProgressText').textContent = message;
    if (ws.designJob?.id === id) ws.designJob.current = undefined;
  }
  views.workspace.renderAvailability();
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
function imageBlock(pages) {
  const project = ws.project, a = project?.analysis;
  if (!project || a?.inventory_confirmed === false || !pages.length || pages.some(p => !p?.selected)) return tr('请先确认页面范围。','Confirm the page selection.');
  if (ws.analysisRun || ws.sharedBriefBusy || ws.briefWrite || ws.pageBriefBatchBusy || pages.some(p => sourcePending(p))) return tr('请等待源码核查和文档任务完成。','Wait for source checks and document jobs.');
  if (a?.design_brief_stale) return tr('请到文档页刷新共享方向的源码依据。','Refresh the source basis in Documents.');
  if (!a?.design_brief?.trim()) return tr('请先保存共享方向。','Save the shared direction.');
  const missing = pages.filter(p => !p.document?.trim() || p.document_stale);
  return missing.length ? tr(`请复核并保存页面简报：${missing.map(p=>p.title).join('、')}`, `Review and save briefs: ${missing.map(p=>p.title).join(', ')}`) : '';
}
function imageVersionNotice(pages) {
  const changes = pages.filter(p => briefDrafts.has(briefKey(ws.project.id,p.id))).map(p => p.title);
  if (ws.sharedBriefDrafts.has(ws.project.id)) changes.unshift(tr('共享方向','Shared direction'));
  return changes.length ? tr(`本次使用已保存版本，不包含未保存修改：${changes.join('、')}`, `Using saved versions only. Excluding edits to ${changes.join(', ')}`) : '';
}
async function generateDesign(payload = ws.project && designPayload()) {
  if (!ws.project || !payload || payload.project_id !== ws.project.id || ws.generating || ws.submittingPlan || planActive(ws.project.plan_run) || ws.watchingPlan?.unknown || !(views.workspace.serverModelConfigured('image') || relayReady('image')) || !ws.project.analysis?.design_brief?.trim()) return;
  const selectedPage = ws.project.pages.find(page => page.id === payload.page_id && page.selected);
  if (imageBlock([selectedPage]) || (payload.base_artifact_id && !payload.prompt.trim())) return;
  const base = payload.base_artifact_id && findArtifact(payload.base_artifact_id);
  if (payload.base_artifact_id && base?.page_id !== selectedPage.id) return;
  const message = base ? tr(`细修「${selectedPage.title}」的${designVersionName(base)}？`, `Refine ${designVersionName(base)} for “${selectedPage.title}”?`)
    : tr(`为「${selectedPage.title}」生成一张图？`, `Generate one image for “${selectedPage.title}”?`);
  if (!await confirmDesignAction({title: base ? tr('确认细修设计稿', 'Confirm design refinement') : tr('确认启动生图', 'Confirm image generation'), summary: [message, imageVersionNotice([selectedPage])].filter(Boolean).join('\n'), details: base ? `${tr('细修底稿：', 'Reference: ')}${designVersionName(base)}` : '', provider: designProviderNotice()})) return;
  const id = payload.project_id;
  setDesignInspector(false);
  $('generationProgressText').textContent = base ? tr(`正在细修：${selectedPage.title}`, `Refining: ${selectedPage.title}`) : tr(`正在生成：${selectedPage.title}`, `Generating: ${selectedPage.title}`);
  const timer = startDesignJob(id, [selectedPage]);
  let failed = false;
  try {
    await persistDesignRules();
    if (ws.project?.id !== id || selectedPage !== ws.project.pages.find(p => p.id === payload.page_id)) return;
    ws.generationAbort = new AbortController();
    const artifact = await api('/designs/generate', {...json('POST', payload), signal: ws.generationAbort.signal}, 'image');
    if (ws.project?.id === id) designFailures.delete(payload.page_id);
    addDesignVersion(payload, artifact);
  } catch (error) {
    failed = true;
    if (ws.project?.id === id) {
      ws.designFailure = {projectId: id, pageId: payload.page_id, baseId: payload.base_artifact_id};
      designFailures.set(payload.page_id, {payload, reason: userError(error)});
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
  if (!file || !ws.project || ws.designImportJob) return;
  const payload = designPayload();
  const page = ws.project.pages.find(item => item.id === payload.page_id && item.selected);
  if (!page?.document?.trim()) return;
  const inInspector = $('canvasInspector').open;
  const feedback = () => inInspector && $('canvasInspector').open && $('designTarget').value === payload.page_id
    ? $('designInspectorFeedback') : $('designImportFeedback');
  views.delivery.implementationText('designImportFeedback', '');
  feedback().classList.remove('hidden');
  feedback().dataset.state = 'busy';
  views.delivery.implementationText(feedback().id, tr(`◷ 正在导入 ${file.name}…`, `◷ Importing ${file.name}…`));
  ws.designImportJob = {title: page.title};
  views.workspace.renderAvailability();
  try {
    const query = new URLSearchParams({notes: payload.prompt});
    if (payload.base_artifact_id) query.set('base_artifact_id', payload.base_artifact_id);
    const artifact = await api(`/designs/import/${enc(payload.project_id)}/${enc(payload.page_id)}?${query}`, {method: 'POST', body: file});
    if (ws.project?.id !== payload.project_id) return;
    addDesignVersion(payload, artifact);
    feedback().dataset.state = 'success';
    notice(feedback(), tr(`✓ 图片已导入「${page.title}」：${designVersionName(artifact)}，待审。`, `✓ Image imported into “${page.title}” as ${designVersionName(artifact)}. Pending review.`));
  } catch (error) {
    if (ws.project?.id === payload.project_id) {
      feedback().dataset.state = 'error';
      notice(feedback(), tr(`导入「${page.title}」的 ${file.name} 失败：${userError(error)}。请重新选择图片后重试。`, `Could not import ${file.name} into “${page.title}”: ${userError(error)}. Choose an image to retry.`));
    }
  } finally {
    ws.designImportJob = undefined;
    views.workspace.renderAvailability();
    if (ws.project?.id === payload.project_id && (document.activeElement === document.body || document.activeElement === $('canvasInspector'))) {
      const trigger = inInspector && $('canvasInspector').open ? $('designInspectorImport') : $('pickDesignFile');
      restoreDesignFocus(trigger, $('designTaskTitle'));
    }
  }
};
function addDesignVersion(payload, artifact) {
  if (ws.project.id !== payload.project_id) return;
  if (artifact.retired_ids) ws.project.artifacts = ws.project.artifacts.filter(item => !artifact.retired_ids.includes(item.id));
  ws.project.artifacts.push(artifact);
  if ($('designTarget').value === payload.page_id) ws.reviewedDesignId = artifact.id;
  renderArtifacts();
  views.delivery.renderHandoff();
  renderPages();
  renderInventoryOverview();
  views.workspace.updateBriefsNavigation();
}
function designFailureMessage(title, action, reason, progress, image = true) {
  const advice = image ? tr('请核对或更换图片模型，或稍后重试。', 'Check or change the image model, or retry later.')
    : tr('请检查文档和文本模型，或稍后重试。', 'Check the brief and text model, or retry later.');
  const message = userError(reason);
  return tr(`「${title}」${action}失败 · 已完成 ${progress} · ${message} ${advice}`,
    `${action} failed for “${title}” · Completed ${progress} · ${message} ${advice}`);
}
function batchFailureMessage(run) {
  const plan = imagePlanFor(ws.project);
  const row = plan[run.current - 1];
  const shared = run.step === 'shared_brief';
  const title = shared ? tr('共享设计说明', 'Shared brief') : ws.project.pages.find(p => p.id === run.page_id)?.title
    || row?.title || tr('设计任务', 'Design task');
  const image = !shared && run.step !== 'page_document';
  const action = image ? tr('出图', 'Image generation') : tr('准备文档', 'Brief preparation');
  const reason = run.failure_reason || Object.values(run.errors || {})[0] || tr('生成中断', 'Generation interrupted');
  return designFailureMessage(title, action, reason, `${Object.keys(run.completed || {}).length}/${run.total || plan.length || '?'}`, image);
}
function renderCoverage() {
  const pages = ws.project?.pages.filter(p => p.selected) || [];
  const counts = [0, 0, 0, 0];
  const queue = [];
  for (const page of pages) {
    const designs = pageDesigns(page.id);
    if (!designs.length) queue.push(node('li', page.title));
    counts[!designs.length ? 0 : designs.some(isCurrentApproval) ? 3 : hasCurrentDesign(page) ? 1 : 2]++;
  }
  const [missing, pending, stale, approved] = counts;
  $('designQueueCount').textContent = tr(`待出稿 ${missing}`, `${missing} missing`);
  $('designQueueTargets').replaceChildren(...queue);
  const summary = pages.length < 2 ? '' : tr(`未出稿 ${missing} · 待批准 ${pending} · 需复核 ${stale} · 已批准 ${approved}`, `Missing ${missing} · Pending ${pending} · Recheck ${stale} · Approved ${approved}`);
  for (const id of ['designCoverage','reviewCoverage']) views.delivery.implementationText(id, summary);
  const retry = ws.project?.plan_run?.status === 'failed';
  const busy = ws.generating || ws.watchingPlan?.unknown || ws.submittingPlan || planActive(ws.project?.plan_run);
  views.delivery.implementationText('designBatchFailure', retry && !busy ? batchFailureMessage(ws.project.plan_run) : '');
  $('batchDesign').closest('.design-batch').hidden = pages.length < 2 && !retry;
  const block = imageBlock(pages) || (!retry && !ws.project?.analysis?.inventory_confirmed ? tr('请先确认页面范围。','Confirm page selection.')
    : !retry && !missing ? tr('所有页面已有设计稿。','All pages have designs.')
    : !(views.workspace.serverModelConfigured('image') || relayReady('image')) ? tr('请先配置图片模型。','Configure the image model first.')
    : busy ? tr('正在处理出图任务…','Processing designs…') : '');
  $('designBatchHelp').classList.remove('hidden');
  if (block || ws.submittingPlan || $('designBatchHelp').dataset.blocked) {
    $('designBatchHelp').textContent = ws.submittingPlan ? tr('正在核查源码与页面版本…','Checking source and page versions…') : block;
    $('designBatchHelp').dataset.blocked = block || ws.submittingPlan ? '1' : '';
  }
  $('batchDesign').disabled = Boolean(busy || block);
  $('batchDesign').textContent = retry ? tr('重试未完成的图', 'Retry unfinished designs') : tr(`一键生成缺少的 ${missing} 张图`, `Generate ${missing} missing designs`);
}
$('batchDesign').onclick = () => run($('batchDesign'), runDesignBatch, $('designBatchHelp'));
async function runDesignBatch() {
  const owner = ws.project;
  await persistDesignRules();
  if (owner !== ws.project || ws.submittingPlan || ws.watchingPlan?.unknown || planActive(owner.plan_run)) return;
  const retry = owner.plan_run?.status === 'failed' && imagePlanFor(owner).length > 0;
  const targets = owner.pages.filter(p => p.selected);
  const feedback = document.body.dataset.workspaceStage === 'inventory' ? $('inventoryHandoffHelp') : $('designBatchHelp');
  if (!(views.workspace.serverModelConfigured('image') || relayReady('image'))) { feedback.textContent = tr('请先配置图片模型，出图建议已保留。', 'Configure the image model first. Your plan is saved.'); return; }
  const reason = imageBlock(targets);
  if (reason) { feedback.textContent = reason; return; }
  const warning = imageVersionNotice(targets);
  if (warning && !await frontloomConfirm(warning)) return;
  if (owner !== ws.project || ws.submittingPlan || imageBlock(targets)) return;
  stopPlanWatch();
  const a = owner.analysis;
  ws.submittingPlan = 'preparing';
  let submissionError, submitted = false;
  views.workspace.renderAvailability();
  try {
    if (!retry) {
      const selected_page_ids = targets.map(p => p.id);
      const result = await api(`/projects/${enc(owner.id)}/image-plan`, json('POST', {selected_page_ids}));
      if (owner !== ws.project) return;
      Object.assign(a, result);
      owner.plan_run = null;
    }
    const plan = imagePlanFor(owner);
    ws.submittingPlan = a.plan_id;
    submitted = true;
    const options = json('POST', {plan_id: a.plan_id, selected_page_ids: plan.flatMap(row => row.page_ids), language: ws.language, retry: owner.plan_run?.status === 'failed'});
    if (relayReady('text')) Object.assign(options.headers, relayHeaders('text'));
    const state = await api(`/projects/${enc(owner.id)}/image-plan/run`, options, 'image');
    if (ws.project?.id !== owner.id || ws.project.analysis?.plan_id !== a.plan_id) return;
    ws.project.plan_run = state;
    ws.designJob = undefined;
    location.hash = 'design';
    watchPlan(owner.id, a.plan_id);
  } catch (e) {
    if (ws.project?.id !== owner.id || ws.project.analysis?.plan_id !== a.plan_id) return;
    if (submitted && (!e.status || e.status >= 500)) watchPlan(owner.id, a.plan_id, true);
    else submissionError = userError(e);
  } finally {
    ws.submittingPlan = undefined;
    views.workspace.renderAvailability();
    if (submissionError) feedback.textContent = submissionError;
  }
}
function renderPlanProgress() {
  const run = ws.project?.plan_run, unknown = ws.watchingPlan?.unknown;
  const detailsFailed = ws.watchingPlan?.detailsFailed;
  $('planQueryNow').hidden = !(unknown || detailsFailed);
  if (!run && !unknown && !ws.designJob) $('generationProgress').classList.add('hidden');
  if ((!run && !unknown) || (ws.designJob && !planActive(run) && !unknown)) return;
  const area = $('generationProgress');
  area.classList.remove('hidden');
  area.classList.toggle('complete', !unknown && !planActive(run));
  const progress = detailsFailed ? tr('任务已结束，最新稿件尚未载入。请重新查询以刷新画布。', 'Task finished. Query again to load the latest designs.') : planMessage(run);
  views.delivery.implementationText('generationProgressText', [progress, unknown && tr('连接中断，正在重新查询。', 'Connection interrupted. Reconnecting.')].filter(Boolean).join(' · '));
  views.delivery.implementationText('generationElapsed', '');
  const meter = area.querySelector('progress');
  meter.max = run?.total || 1;
  meter.value = Object.keys(run?.completed || {}).length;
}
function stopPlanWatch() {
  clearTimeout(ws.watchingPlan?.timer);
  if (ws.longWaitKind === 'plan') stopLongWait();
  ws.watchingPlan = undefined;
}
function watchPlan(id, version, unknown = false) {
  const runId = ws.project.plan_run?.run_id;
  if (ws.watchingPlan?.id === id && ws.watchingPlan.version === version && ws.watchingPlan.runId === runId) return;
  stopPlanWatch();
  const watch = ws.watchingPlan = {id, version, runId, unknown, started: Date.now()};
  const watchStarted = watch.started;
  clearTimeout(ws.longWaitTimer);
  setTimeout(() => { if (ws.watchingPlan === watch && planActive(ws.project?.plan_run)) startLongWait('plan', watchStarted); }, 300000);
  const current = () => ws.watchingPlan === watch && ws.project?.id === id && ws.project.analysis?.plan_id === version && ws.project.plan_run?.run_id === watch.runId;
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
        if (current()) views.workspace.openProject(latest);
        return;
      }
      watch.unknown = false;
      delay = 1000;
      watch.runId = state.run_id;
      ws.project.plan_run = state.status ? state : null;
      views.workspace.renderAvailability();
      if (!planActive(state)) {
        watch.terminal = state;
        const latest = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
        if (!current()) return;
        stopPlanWatch();
        if (latest.analysis?.plan_id === version && latest.plan_run?.run_id === state.run_id) views.workspace.openProject({...latest, plan_run: state.status ? state : null});
        else views.workspace.openProject(latest);
        return;
      }
    } catch {
      if (!current()) return;
      if (watch.terminal) watch.detailsFailed = true;
      else watch.unknown = true;
      views.workspace.renderAvailability();
      next = delay;
      delay = Math.min(delay * 2, 8000);
    } finally {
      querying = false;
      if (current() && !watch.terminal) watch.timer = setTimeout(watch.query, next);
    }
  };
  watch.query();
}
$('planQueryNow').onclick = () => ws.watchingPlan?.query();
window.addEventListener('online', () => ws.watchingPlan?.query());
document.addEventListener('visibilitychange', () => { if (!document.hidden) ws.watchingPlan?.query(); });

export {imageBlock, renderDesignTargets, selectDesignTarget, setDesignInspector, setDesignMode,
  clearDesignDirections, setDesignScenario, findArtifact, hasCurrentDesign,
  hasStaleDesign, isCurrentApproval, imageURL, previewImage, previewReviewVersion,
  pageDesigns, designVersionName, designNeedsReview, designCanApprove,
  updateReviewApproval, advanceAfterApproval, designApprovalHelp, selectReviewVersion, locateDesignPage,
  renderDesignHandoff, renderArtifacts, clearPrompt, designProvider,
  designProviderNotice, renderDesignTask, generateDesign, renderCoverage,
  renderPlanProgress, stopPlanWatch, watchPlan};

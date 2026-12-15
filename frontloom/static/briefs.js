import {$, ws, relayReady, notice, tr, enc, json, api, frontloomConfirm, node, views} from './core.js?v=104';
import {briefDrafts, briefFocus, pageBriefGenerating, pageBriefBatchReports, briefKey,
  inventoryEvidenceOpen, inventoryBriefErrors, openInventoryBrief, showInventoryDraft,
  renderInventoryOverview, updateBriefsInventoryFilter, updateBriefsDocumentView,
  renderBriefsPreview, renderInventoryNext, chooseSpecPage, renderBriefsNext,
  selectionLocked, sourcePending, inventoryBusy, inventorySourceEvidence,
  inventoryEmptyMessage, currentAnalysisScope, syncInventoryDraft} from './inventory.js?v=104';

function updateBriefsSelection() {
  const count = ws.project?.pages.filter(page => page.selected).length || 0;
  const total = ws.project?.pages.length || 0;
  const text = total ? tr(`共 ${total} 个候选，已选 ${count} 个`, `${count} of ${total} candidates selected`) : '';
  if ($('briefsSelectedCount').textContent !== text) $('briefsSelectedCount').textContent = text;
  renderInventoryNext();
  updateBriefsInventoryFilter();
}
function draftBlock(page) {
  if (!page?.selected) return tr('未入选', 'Not selected');
  if (ws.project?.brief_jobs?.[page.id]?.status === 'running') return tr('后台起草中','Drafting');
  if (page.document?.trim()) return tr('已有简报', 'Already saved');
  if (briefDrafts.has(briefKey(ws.project.id, page.id))) return tr('有未保存草稿', 'Unsaved draft');
  if (ws.project.analysis?.inventory_confirmed === false) return tr('请先确认范围', 'Confirm scope first');
  if (sourcePending(page)) return tr('源码未就绪', 'Source pending');
  if (!sharedDirectionReady()) return tr('请先保存共享方向', 'Save shared direction first');
  if (!(ws.config?.ai_configured || relayReady('text'))) return tr('文本模型未就绪', 'Text model unavailable');
  return '';
}
function specBatchPages() {
  const missing = ws.project?.pages.filter(page => page.id && page.selected && !page.document?.trim()) || [];
  const eligible = missing.filter(page => !draftBlock(page));
  return {missing, eligible};
}
$('headerToggle').onclick = event => {
  const button = event.currentTarget;
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
};
function sharedDirectionReady() {
  return Boolean(ws.project?.analysis?.design_brief?.trim()) && !ws.sharedBriefDrafts.has(ws.project.id);
}
function renderPageBriefBatch() {
  const button = $('draftMissingPageBriefs');
  const retry = $('specRetryBatch');
  const {missing, eligible} = specBatchPages();
  const report = pageBriefBatchReports.get(ws.project?.id);
  const textReady = Boolean(ws.config?.ai_configured || relayReady('text'));
  const sharedReady = sharedDirectionReady();
  const selectedCount = ws.project?.pages.filter(page => page.id && page.selected).length || 0;
  $('specBatchActions').hidden = selectedCount <= 1;
  const blocked = !ws.project || ws.projectConnecting || ws.pageSelectionBusy || ws.pageBriefBatchBusy || ws.briefWrite || inventoryBusy() || ws.sharedBriefBusy || ws.analysisAdding;
  const hasPages = Boolean(ws.project?.pages.some(page => page.id && page.selected));
  button.disabled = Boolean(blocked || !eligible.length || !textReady || !sharedReady);
  retry.hidden = !eligible.some(page => report?.get(page.id)?.state === 'failed');
  retry.textContent = tr('继续起草未完成的简报', 'Continue unfinished briefs');
  retry.disabled = button.disabled;
  $('specModelSettings').hidden = !missing.length || textReady;
  views.delivery.implementationText(button.id, ws.pageBriefBatchBusy
    ? tr(`正在起草（${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal}）`, `Drafting (${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal})`)
    : eligible.length ? tr(`批量生成 ${eligible.length} 份缺失的页面简报`, `Draft ${eligible.length} missing page briefs`)
      : tr('批量生成页面简报', 'Batch draft page briefs'));
  views.delivery.implementationText('inventoryBatchHelp', !missing.length ? '' : !sharedReady
    ? tr('请先保存「① 共享方向」，再批量生成「② 页面简报」。', 'Save the shared direction before drafting page briefs.')
    : !textReady ? tr('文本模型未就绪，仍可手写并保存。', 'The text model is not ready. Manual editing and saving are available.') : '');
  views.delivery.implementationText('pageBriefCoverage', ws.projectConnecting || !hasPages ? '' : ws.pageBriefBatchBusy ? ws.pageBriefBatchProgress
    : !missing.length ? tr('所有入选页面均已有简报。', 'All selected pages have briefs.')
      : !sharedReady || !textReady ? tr(`${missing.length} 个页面缺少简报`, `${missing.length} missing briefs`)
      : missing.filter(page => !eligible.includes(page)).map(page => `${page.title} · ${draftBlock(page)}`).join('；'));
  const results = $('specBatchResults');
  const entries = [...(report?.values() || [])];
  const signature = JSON.stringify([ws.language, entries]);
  if (results.dataset.signature !== signature) {
    results.dataset.signature = signature;
    results.replaceChildren(...entries.map(({title, state, reason}) => node('li', `${title} · ${state === 'saved' ? tr('已起草并保存，请复核', 'Drafted and saved, review needed') : state === 'skipped' ? tr('已跳过', 'Skipped') : tr('起草失败', 'Drafting failed')}${reason ? ` · ${reason}` : ''}`)));
  }
  results.hidden = !entries.length;
}
async function requestPageBrief(projectId, pageId) {
  const url = `/pages/${enc(projectId)}/${enc(pageId)}/document`;
  let result = await api(url, json('POST', {language: ws.language}), 'text');
  while (result.job_id) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    try {
      result = await api(`${url}/jobs/${enc(result.job_id)}`, {cache: 'no-store'});
    } catch (error) {
      if (error.status === 404 || error.message.includes('任务中断')) {
        throw new Error(tr('服务可能已重启，任务中断。已保存的简报保留，可继续起草。', 'Service may have restarted. Saved briefs are safe. Resume drafting.'));
      }
      throw error;
    }
  }
  return result;
}

async function draftSpecBatch(failedOnly, control) {
  renderPageBriefBatch();
  if (control.disabled || control.hidden) return;
  const owner = ws.project;
  const {missing, eligible} = specBatchPages();
  const previous = pageBriefBatchReports.get(owner.id);
  const targets = failedOnly ? eligible.filter(page => previous?.get(page.id)?.state === 'failed') : eligible;
  if (!targets.length || !await frontloomConfirm(tr(`将向已配置的文本模型发送 ${targets.length} 个页面的相关输入，并保存生成的简报。继续？`, `Send relevant inputs for ${targets.length} pages to the configured text model and save the generated briefs?`))) return;
  const report = failedOnly ? new Map(previous) : new Map();
  if (!failedOnly) for (const page of missing) {
    if (!eligible.includes(page)) report.set(page.id, {title: page.title, state: 'skipped', reason: draftBlock(page)});
  }
  pageBriefBatchReports.set(owner.id, report);
  ws.pageBriefBatchBusy = true;
  ws.pageBriefBatchCompleted = 0;
  ws.pageBriefBatchTotal = targets.length;
  for (const page of targets) pageBriefGenerating.add(page.id);
  const queue = targets.values();
  async function worker() {
    for (const page of queue) {
      if (ws.project !== owner) break;
      const current = owner.pages.find(item => item.id === page.id && item.selected);
      const reason = draftBlock(current);
      if (reason) {
        report.set(page.id, {title: page.title, state: 'skipped', reason});
      } else {
        ws.pageBriefBatchProgress = tr(`正在起草 ${ws.pageBriefBatchCompleted + 1}/${ws.pageBriefBatchTotal}：${page.title}`, `Drafting ${ws.pageBriefBatchCompleted + 1}/${ws.pageBriefBatchTotal}: ${page.title}`);
        views.workspace.renderAvailability();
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
      localSpec(owner.id, 'report', [...report]);
      ws.pageBriefBatchCompleted++;
      if (ws.project === owner) views.workspace.renderAvailability();
    }
  }
  try {
    await Promise.all([worker(), worker()]);
  } finally {
    ws.pageBriefBatchBusy = false;
    ws.pageBriefBatchProgress = '';
    for (const page of targets) pageBriefGenerating.delete(page.id);
    if (ws.project === owner) {
      renderPages();
      views.design.renderDesignTargets();
      views.delivery.renderHandoff();
      views.workspace.updateBriefsNavigation();
    }
    views.workspace.renderAvailability();
    if (ws.project === owner && document.body.dataset.workspaceStage === 'spec' && document.activeElement === document.body) {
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
  const pages = ws.project?.pages || [];
  const editable = pages.filter(page => page.id && page.selected);
  updateBriefsSelection();
  if (!pages.length) {
    area.replaceChildren(node('p', inventoryEmptyMessage(), 'briefs-empty inventory-only'), node('p', tr('暂无内容单元类型。可返回盘点分析源码，或手动补充内容单元。', 'No content-unit types yet. Return to Inventory to analyze the source, or add content units manually.'), 'briefs-empty docs-only'));
    editor.replaceChildren(node('p', tr('有内容单元类型后，即可在此编写或编辑 Markdown 功能文档。', 'Once there are content-unit types, write or edit their Markdown briefs here.'), 'briefs-empty'));
    renderPageBriefBatch();
    return;
  }
  const id = ws.project.id;
  const active = editable.find(page => page.selected && page.id === briefFocus.get(id))
    || editable.find(page => page.selected && !page.document?.trim()) || editable.find(page => page.selected) || editable[0];
  if (active) briefFocus.set(id, active.id);
  else briefFocus.delete(id);
  const body = node('ul', '', 'briefs-column-list');
  for (const page of pages) {
    const row = node('li', '', 'inventory-type');
    body.append(row);
    row.dataset.selected = String(Boolean(page.selected));
    row.dataset.open = String(page === active && ws.briefsDocumentView === 'page');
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
    if (ws.project.analysis?.scope === 'single') type.append(node('small', page.selected ? tr('设计目标', 'Design target') : tr('参考内容单元', 'Reference page'), 'briefs-page-role'));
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
    const versions = views.design.pageDesigns(page.id);
    const latest = versions.at(-1);
    const approved = Boolean(latest && views.design.isCurrentApproval(latest));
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
    choice.disabled = !page.id || selectionLocked() || ws.pageSelectionBusy;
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
      const owner = ws.project;
      const selected = choice.checked;
      const error = $('briefsSelectionError');
      error.textContent = '';
      choice.setAttribute('aria-busy', 'true');
      ws.pageSelectionBusy = true;
      if (currentAnalysisScope() === 'single') {
        syncInventoryDraft().selected = selected ? page.id : undefined;
        for (const item of ws.project.pages) item.selected = selected && item.id === page.id;
        ws.pageSelectionBusy = false;
        choice.removeAttribute('aria-busy');
        views.briefs.renderPages();
        views.workspace.renderAvailability();
        return;
      }
      const previousSelection = page.selected;
      const optimistic = document.body.dataset.workspaceStage === 'inventory';
      if (optimistic) {
        page.selected = selected;
        row.dataset.selected = String(selected);
        updateBriefsSelection();
      }
      for (const input of area.querySelectorAll('input[type="checkbox"]')) input.disabled = true;
      views.workspace.renderAvailability();
      try {
        // Selection responses may also include document fields; do not overwrite a concurrent brief edit.
        const saved = await api(`/pages/${enc(id)}/${enc(page.id)}`, json('PATCH', {selected}));
        if (ws.project?.id !== id) return;
        const current = ws.project.pages.find(item => item.id === page.id);
        if (!current) return;
        current.selected = Boolean(saved.selected);
        if (ws.project.analysis?.scope) {
          ws.project.analysis.inventory_confirmed = false;
          delete ws.project.analysis.confirmed_page_ids;
        }
        if (current.selected) ws.designQueuePageIds.add(page.id);
        else ws.designQueuePageIds.delete(page.id);
        ws.designQueueKnownPageIds.add(page.id);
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
        const count = ws.project.pages.filter(item => item.selected).length;
        if (count > ws.overviewPageCount) ws.overview = count > 1;
        ws.overviewPageCount = count;
        views.design.renderDesignTargets();
        views.delivery.renderHandoff();
      } catch (failure) {
        if (ws.project === owner) error.textContent = tr(`未能保存内容单元选择：${failure.message}`, `Could not save the selection: ${failure.message}`);
        if (optimistic && ws.project === owner) {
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
        ws.pageSelectionBusy = false;
        for (const input of area.querySelectorAll('input[type="checkbox"]')) input.disabled = input.dataset.selectable !== 'true' || selectionLocked();
        views.workspace.renderAvailability();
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
  const id = ws.project.id;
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
  trackEditor(text, id, ['cursor',page.id]);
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
  const restore = node('button', tr('恢复上一版到编辑框', 'Load previous version'), 'quiet workspace-control');
  restore.type = 'button';
  restore.onclick = () => {
    if (restore.disabled || !page.previous_document) return;
    text.value = page.previous_document;
    text.oninput();
    text.focus();
  };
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
  const busy = () => ws.briefWrite?.key === key;
  function update() {
    const dirty = text.value !== (page.document || '');
    const locked = ws.project?.brief_jobs?.[page.id]?.status === 'running' || inventoryBusy() || ws.sharedBriefBusy || ws.pageBriefBatchBusy || ws.projectConnecting
      || ws.pageSelectionBusy || ws.analysisAdding || ws.project?.analysis?.inventory_confirmed === false;
    const sharedReady = sharedDirectionReady();
    save.disabled = !sharedReady || sourcePending(page) || (!dirty && !page.document_stale) || locked || Boolean(ws.briefWrite);
    save.textContent = busy() && !ws.briefWrite.asDraft ? tr('保存中…', 'Saving…') : inventoryBriefErrors.has(key) && dirty ? tr('重试保存', 'Retry save') : page.document_stale ? tr('确认复核并保存','Confirm review and save') : tr('保存本页简报', 'Save this page brief');
    save.setAttribute('aria-busy', String(busy() && !ws.briefWrite.asDraft));
    const textReady = Boolean(ws.config?.ai_configured || relayReady('text'));
    const hasSavedBrief = Boolean(page.document?.trim());
    restore.hidden = !page.previous_document;
    restore.disabled = Boolean(locked || ws.briefWrite || dirty);
    draft.hidden = hasSavedBrief;
    const interrupted = ws.project?.brief_jobs?.[page.id]?.status === 'interrupted' || inventoryBriefErrors.get(key)?.includes('任务中断');
    draft.textContent = busy() && ws.briefWrite.asDraft ? tr('正在起草…', 'Drafting…') : interrupted ? tr('继续起草', 'Resume drafting') : tr('起草本页简报', 'Draft this page brief');
    draft.disabled = Boolean(locked || ws.briefWrite || dirty || draftBlock(page));
    draftHelp.textContent = hasSavedBrief ? '' : sourcePending(page) ? draftBlock(page)
      : dirty ? tr('已保留手工草稿，可继续编辑或保存。', 'Your manual draft is kept. Continue editing or save it.')
        : !textReady ? tr('文本模型未就绪，可打开模型设置，或继续手写。', 'Open Model settings to check the text model, or continue writing manually.')
          : !sharedReady ? tr('自动起草需先保存共享方向。', 'AI drafting needs a saved shared direction.')
            : tr('自动起草会保存生成的简报，请复核正文。', 'AI drafting saves its result. Review the generated brief.');
    text.readOnly = ws.projectConnecting || inventoryBusy() || (busy() && ws.briefWrite.asDraft) || pageBriefGenerating.has(page.id);
    for (const control of tools.children) control.disabled = text.readOnly;
    status.dataset.state = busy() || locked ? 'busy' : inventoryBriefErrors.has(key) ? 'error' : dirty ? 'dirty' : page.document?.trim() ? 'saved' : 'empty';
    const message = busy() ? (ws.briefWrite.asDraft ? tr('正在起草…', 'Drafting…') : tr('正在保存…', 'Saving…'))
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
    if (busy() && !ws.briefWrite.asDraft) briefDrafts.set(key, text.value);
    keepPage(id, page);
    inventoryBriefErrors.delete(key);
    error.textContent = '';
    update();
    renderInventoryOverview();
    renderBriefsNext();
    renderPageBriefBatch();
  };
  async function write(asDraft, control) {
    if (ws.briefWrite || ws.sharedBriefBusy || ws.pageBriefBatchBusy || inventoryBusy() || ws.project?.id !== id) return;
    if (asDraft && draft.disabled) return;
    if (!asDraft && save.disabled) return;
    if (!sharedDirectionReady() || sourcePending(page) || (asDraft && draftBlock(page))) {
      error.textContent = tr('请先保存共享设计方向，再自动起草内容单元文档。', 'Save the shared direction before drafting a content-unit brief with AI.');
      return;
    }
    if (asDraft && !await frontloomConfirm(text.value.trim()
      ? tr('向配置的文本模型发送此内容单元的相关输入，替换当前内容并保存 AI 草稿？', 'Send relevant content-unit inputs to the configured text model, replace the current content, and save the AI draft?')
      : tr('向配置的文本模型发送此内容单元的相关输入，并保存 AI 草稿？', 'Send relevant content-unit inputs to the configured text model and save the AI draft?'))) return;
    if (ws.project?.id !== id || (asDraft && draftBlock(page))) return;
    if (!asDraft && pageBases.has(key) && pageBases.get(key) !== (page.document || '')) {
      if (!await frontloomConfirm(tr(`已保存版本有更新。保留手稿并替换以下版本？\n${page.document}`, `Replace the updated version?\n${page.document}`)) || ws.project?.id !== id) return;
      pageBases.set(key, page.document || '');
      keepPage(id, page);
    }
    const submitted = text.value;
    ws.briefWrite = {key, asDraft};
    error.textContent = '';
    update();
    views.workspace.renderAvailability();
    try {
      const url = `/pages/${enc(id)}/${enc(page.id)}`;
      const result = asDraft ? await requestPageBrief(id, page.id)
        : await api(url, json('PATCH', {document: submitted, expected_document: pageBases.get(key) ?? page.document ?? ''}));
      const pending = briefDrafts.get(key);
      if (asDraft || pending === submitted || pending === result.document) briefDrafts.delete(key);
      else pageBases.set(key, result.document);
      keepPage(id, page);
      inventoryBriefErrors.delete(key);
      if (ws.project?.id !== id) return;
      const current = ws.project.pages.find(item => item.id === page.id);
      if (!current) return;
      // A brief write must not revert a selection that completed while it was pending.
      const selected = current.selected;
      Object.assign(current, result, {selected});
      text.value = briefDrafts.get(key) ?? current.document ?? '';
      views.design.renderDesignTargets();
      views.delivery.renderHandoff();
      views.workspace.updateBriefsNavigation();
    } catch (failure) {
      if (!asDraft && failure.status === 409 && ws.project?.id === id) {
        const latest = await api(`/projects/${enc(id)}`, {cache:'no-store', signal:AbortSignal.timeout(15000)}).catch(() => null);
        if (latest?.id === id && ws.project?.id === id) views.workspace.openProject(latest);
      }
      const failureText = tr(`文档未保存：${failure.message}。请检查后重试。`, `Brief not saved: ${failure.message}. Check the issue and retry.`);
      inventoryBriefErrors.set(key, failureText);
      error.textContent = failureText;
    } finally {
      if (asDraft) pageBriefGenerating.delete(page.id);
      ws.briefWrite = undefined;
      if (ws.project?.id === id) renderPages();
      views.workspace.renderAvailability();
      if (ws.project?.id === id && briefFocus.get(id) === page.id && document.body.dataset.workspaceStage === 'spec' && document.activeElement === document.body) {
        const replacement = [...$('briefsEditor').querySelectorAll('button')].find(item => item.dataset.briefControl === control.dataset.briefControl && !item.disabled && !item.hidden);
        (replacement || $('briefsMarkdown'))?.focus({preventScroll: true});
      }
    }
  }
  save.onclick = () => write(false, save);
  draft.onclick = () => write(true, draft);
  const actions = node('div', '', 'button-row');
  actions.append(draft, restore, save);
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
  const page = ws.project?.pages.find(item => item.id === pageId);
  const latest = views.design.pageDesigns(pageId).at(-1);
  if (!page || !latest) return;
  location.hash = 'design';
  views.design.selectDesignTarget(pageId);
  views.design.selectReviewVersion(latest);
  $('designHint').focus({preventScroll: true});
}
function openDesignRevision(pageId) {
  const page = ws.project?.pages.find(item => item.id === pageId);
  if (!page?.selected || !page.document?.trim()) return;
  location.hash = 'design';
  views.design.selectDesignTarget(pageId);
  views.design.setDesignInspector(true);
  $('designNotes').focus({preventScroll: true});
  $('designNotes').scrollIntoView({block: 'center'});
}
const draftBases = new Map();
const pageBases = new Map();
const specKey = (id, part) => `frontloom:spec:${JSON.stringify([id, part])}`;
function localSpec(id, part, value) {
  const key = specKey(id, part);
  try {
    if (arguments.length === 2) return JSON.parse(sessionStorage.getItem(key));
    if (value == null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    $('specStorageWarning').hidden = false;
  }
}
function keepPage(id, page) {
  const key = briefKey(id, page.id);
  if (!briefDrafts.has(key)) pageBases.delete(key);
  else if (!pageBases.has(key)) pageBases.set(key, page.document || '');
  localSpec(id, ['page',page.id], briefDrafts.has(key) ? {text:briefDrafts.get(key), base:pageBases.get(key)} : null);
}
function keepShared(id) {
  localSpec(id, 'shared', ws.sharedBriefDrafts.has(id) ? {text:ws.sharedBriefDrafts.get(id), base:draftBases.get(id)} : null);
}
function rememberSpec() {
  if (!ws.project) return;
  const id = ws.project.id;
  localSpec(id, 'view', {page:briefFocus.get(id), edit:ws.briefsSharedEditing, view:ws.briefsDocumentView,
    tools:!$('specPageTools').hidden, refine:$('sharedStyleNotes').closest('details').open});
}
function trackEditor(field, id, part) {
  field._cursor?.abort();
  field._cursor = new AbortController();
  const position = localSpec(id, part);
  if (Number.isInteger(position?.start)) {
    field.setSelectionRange(position.start, position.end);
    field.scrollTop = position.scroll || 0;
  }
  const remember = () => {
    if (id !== ws.project?.id) return;
    localSpec(id, part, {start:field.selectionStart, end:field.selectionEnd, scroll:field.scrollTop});
    rememberSpec();
  };
  for (const event of ['keyup','click','select','input','scroll','blur']) field.addEventListener(event, remember, {signal:field._cursor.signal});
}
async function followBrief(owner, page, job) {
  const url = `/pages/${enc(owner.id)}/${enc(page.id)}/document/jobs/${enc(job.id)}`;
  for (let failures = 0; ws.project === owner && job.status === 'running';) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    if (ws.project !== owner) return;
    try {
      const result = await api(url, {cache:'no-store', signal:AbortSignal.timeout(15000)});
      if (result.job_id) { failures = 0; continue; }
    } catch (error) {
      if (![404,409].includes(error.status) && ++failures < 3) continue;
    }
    if (ws.project !== owner) return;
    const latest = await api(`/projects/${enc(owner.id)}`, {cache:'no-store', signal:AbortSignal.timeout(15000)}).catch(() => null);
    if (ws.project !== owner) return;
    if (latest?.id === owner.id && latest.brief_jobs?.[page.id]?.status !== 'running') views.workspace.openProject(latest);
    else {
      job.status = 'unknown';
      inventoryBriefErrors.set(briefKey(owner.id,page.id), tr('无法核对起草结果，请刷新查看。','Refresh to check drafting status.'));
      renderPages();
    }
    return;
  }
}
function restoreSpec(data, switched) {
  const id = data.id;
  const view = localSpec(id, 'view');
  const shared = localSpec(id, 'shared');
  if (typeof shared?.text === 'string' && typeof shared.base === 'string') {
    if (shared.text !== (data.analysis?.design_brief || '')) {
      ws.sharedBriefDrafts.set(id, shared.text);
      draftBases.set(id, shared.base);
    } else {
      ws.sharedBriefDrafts.delete(id);
      draftBases.delete(id);
      keepShared(id);
    }
  }
  const rows = localSpec(id, 'report');
  const report = new Map(Array.isArray(rows) ? rows.filter(row => Array.isArray(row) && row[1]?.state) : []);
  for (const page of data.pages || []) {
    const draft = localSpec(id, ['page',page.id]);
    const key = briefKey(id, page.id);
    if (typeof draft?.text === 'string' && typeof draft.base === 'string') {
      if (draft.text !== (page.document || '')) {
        briefDrafts.set(key, draft.text);
        pageBases.set(key, draft.base);
      } else {
        briefDrafts.delete(key);
        keepPage(id, page);
      }
    }
    const job = data.brief_jobs?.[page.id];
    if (job?.status === 'running') requestAnimationFrame(() => followBrief(data, page, job));
    if (page.document?.trim()) report.delete(page.id);
    else if (['failed','interrupted'].includes(job?.status)) report.set(page.id, {title:page.title, state:'failed', reason:job.status === 'interrupted' ? tr('服务重启或起草中断，可继续起草','Draft interrupted, resume available') : report.get(page.id)?.reason});
  }
  if (!ws.pageBriefBatchBusy) pageBriefBatchReports.set(id, report);
  if (switched) requestAnimationFrame(() => {
    if (ws.project?.id === id) trackEditor($('sharedDesignBrief'), id, 'sharedCursor');
  });
  if (!switched) return;
  if (view?.page) briefFocus.set(id, view.page);
  updateBriefsDocumentView(view?.view === 'page' ? 'page' : 'shared', view?.edit ?? ws.sharedBriefDrafts.has(id));
  $('specPageTools').hidden = !view?.tools;
  $('specPageToolsToggle').setAttribute('aria-expanded', String(Boolean(view?.tools)));
  $('sharedStyleNotes').closest('details').open = Boolean(view?.refine);
}
window.addEventListener('pagehide', rememberSpec);
$('sharedStyleNotes').closest('details').addEventListener('toggle', rememberSpec);
for (const id of ['specPageToolsToggle','briefsEditMode','briefsPreviewMode']) $(id).addEventListener('click', rememberSpec);
const pendingChecks = new Map();
const sharedRevision = analysis => analysis?.shared_revision || analysis?.design_brief || '';
function renderSharedDesignBrief() {
  const textarea = $('sharedDesignBrief');
  if (!textarea) return;
  const id = ws.project?.id;
  if (id && textarea.dataset.projectId !== String(id)) textarea._cursor?.abort();
  const saved = ws.project?.analysis?.design_brief || '';
  const value = id ? ws.sharedBriefDrafts.get(id) ?? saved : '';
  if ((textarea.dataset.projectId !== String(id ?? '') || document.activeElement !== textarea) && textarea.value !== value) textarea.value = value;
  textarea.dataset.projectId = String(id ?? '');
  const dirty = Boolean(id && textarea.value !== saved);
  const locked = ws.projectConnecting || inventoryBusy() || ws.pageBriefBatchBusy || ws.pageSelectionBusy
    || Boolean(ws.briefWrite) || ws.analysisAdding || ws.project?.analysis?.inventory_confirmed === false;
  const failed = Boolean($('sharedDesignBriefError').textContent && !$('sharedDesignBriefError').classList.contains('hidden'));
  textarea.readOnly = Boolean(!ws.project || ws.projectConnecting || inventoryBusy() || ws.sharedBriefBusy === 'draft');
  $('briefsEditMode').disabled = !ws.project || ws.projectConnecting;
  $('sharedDesignBriefStatus').dataset.state = ws.sharedBriefBusy ? 'busy' : failed ? 'error' : dirty ? 'dirty' : saved.trim() ? 'saved' : 'empty';
  const checking = pendingChecks.has(id);
  $('checkSharedResult').hidden = !checking;
  $('checkSharedResult').disabled = Boolean(ws.sharedBriefBusy);
  $('briefsEditMode').textContent = saved.trim() ? tr('编辑', 'Edit') : tr('手动填写', 'Write manually');
  $('briefsPreviewMode').hidden = !ws.briefsSharedEditing;
  const stale = Boolean(ws.project?.analysis?.design_brief_stale);
  $('saveSharedDesignBrief').hidden = !ws.briefsSharedEditing && !dirty && !stale;
  $('briefsSharedPreview').hidden = !value.trim();
  if (!ws.briefsSharedEditing) $('briefsSharedPreview').textContent = value.trim().slice(0, 180) + (value.trim().length > 180 ? '…' : '');
  const affected = (ws.project?.pages || []).filter(page => ws.project.artifacts.some(item => item.page_id === page.id && (item.approved ? !views.design.isCurrentApproval(item) : item.brief_revision != null && item.brief_revision !== page.brief_revision)));
  $('briefsReviewNotice').classList.toggle('hidden', !affected.length);
  const review = tr(`${affected.length} 个内容单元需复审：共享总纲或逐个内容单元文档已更新，不必自动重新生成。`, `${affected.length} content units need review: the shared or content-unit brief changed. Regeneration is not required.`);
  if ($('briefsReviewSummary').textContent !== review) $('briefsReviewSummary').textContent = review;
  const reviewList = $('briefsReviewPages');
  const reviewKey = JSON.stringify([id, ws.language, affected.map(page => [page.id, page.title, page.selected, Boolean(page.document?.trim()), page.brief_revision, views.design.pageDesigns(page.id).map(item => [item.id, views.design.designNeedsReview(item)])])]);
  if (reviewList.dataset.pages !== reviewKey) {
    reviewList.dataset.pages = reviewKey;
    reviewList.replaceChildren(...affected.map(page => {
      const item = node('li', '', 'briefs-review-item');
      item.append(node('span', page.title));
      const versions = views.design.pageDesigns(page.id);
      const names = versions.filter(views.design.designNeedsReview).map(version => views.design.designVersionName(version, versions));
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
  $('draftSharedDesignBrief').disabled = checking || dirty || sourcePending() || !id || !ws.project.analysis || !ws.project.pages.length || locked || ws.sharedBriefBusy || !(ws.config?.ai_configured || relayReady('text'));
  const briefAutoFailed = ws.project?.analysis?.design_brief_status === 'failed';
  const failureNotice = $('sharedBriefAutoFailure');
  failureNotice.hidden = !briefAutoFailed;
  if (briefAutoFailed) {
    $('sharedBriefAutoFailureText').textContent = saved.trim()
      ? tr('盘点已完成，但新版设计总纲自动生成失败。当前旧总纲仍会继续用于设计与生图；重试可按最新盘点结果更新。', 'Inventory completed, but automatic brief generation failed. The existing brief remains active for design and image generation; retry to update it from the latest inventory.')
      : tr('盘点已完成，但设计总纲自动生成失败。目前没有可供设计与生图使用的总纲；请重试生成。', 'Inventory completed, but automatic brief generation failed. No shared brief is available for design or image generation; retry to generate one.');
  }
  $('draftSharedDesignBrief').textContent = ws.sharedBriefBusy === 'draft' ? tr('正在生成…', 'Generating…')
    : saved.trim() ? tr('AI 精修共享方向', 'Refine shared direction') : tr('AI 生成共享方向并保存', 'Generate and save with AI');
  $('saveSharedDesignBrief').disabled = Boolean(!id || (!dirty && !stale) || !value.trim() || sourcePending() || locked || ws.sharedBriefBusy);
  $('saveSharedDesignBrief').textContent = ws.sharedBriefBusy === 'save' ? tr('核查依据并保存中…', 'Verifying inputs and saving…') : stale ? tr('刷新源码依据并保存','Refresh source and save') : failed ? tr('重试保存共享方向', 'Retry saving shared direction') : tr('保存共享方向', 'Save shared direction');
  $('saveSharedDesignBrief').setAttribute('aria-busy', String(ws.sharedBriefBusy === 'save'));
  views.delivery.implementationText('sharedDesignBriefStatus', !ws.project ? tr('○ 连接项目后可编辑共享方向。', '○ Connect a project to edit the shared direction.')
    : checking ? (ws.sharedBriefBusy ? tr('生成可能仍在继续，正在自动核对保存结果…', 'Generation may still be running. Checking for a save…')
      : tr('结果待核对，请稍后点击「核对保存结果」。', 'Check the saved version again shortly.'))
    : ws.sharedBriefBusy ? (ws.sharedBriefBusy === 'save' ? tr('◷ 正在保存共享方向…', '◷ Saving shared direction…') : tr('◷ 正在起草共享方向…', '◷ Drafting shared direction…'))
      : failed && dirty ? tr('修改已保留，请查看保存提示。', 'Edits kept. Check the save message.')
        : dirty ? tr('共享方向有未保存修改', 'Shared direction has unsaved changes')
          : saved.trim() ? tr('共享方向已保存', 'Shared direction saved')
            : tr('尚未填写共享方向。', 'No shared direction yet.'));
  if (ws.project?.analysis?.inventory_confirmed === false) views.delivery.implementationText('inventorySharedModelHelp', tr('请先确认页面范围。', 'Confirm page scope first.'));
  else if (ws.project && (!ws.project.analysis || !ws.project.pages.length)) views.delivery.implementationText('inventorySharedModelHelp', tr('自动起草需要可用的盘点结果。', 'AI drafting requires inventory results.'));
  else if (locked || ws.sharedBriefBusy) views.delivery.implementationText('inventorySharedModelHelp', tr('请等待当前操作完成。', 'Wait for the current operation to finish.'));
  $('sharedDesignBriefError').textContent ||= '';
}
$('sharedDesignBrief').oninput = () => {
  if (!ws.project) return;
  if (ws.sharedBriefBusy !== 'save' && $('sharedDesignBrief').value === (ws.project.analysis?.design_brief || '')) ws.sharedBriefDrafts.delete(ws.project.id);
  else ws.sharedBriefDrafts.set(ws.project.id, $('sharedDesignBrief').value);
  if (ws.sharedBriefDrafts.has(ws.project.id)) {
    if (!draftBases.has(ws.project.id)) draftBases.set(ws.project.id, sharedRevision(ws.project.analysis));
  } else draftBases.delete(ws.project.id);
  keepShared(ws.project.id);
  $('sharedDesignBriefError').textContent = '';
  $('sharedDesignBriefError').classList.add('hidden');
  views.workspace.renderAvailability();
};
async function saveSharedDesignBrief(value, refresh = false) {
  const id = ws.project?.id;
  if (!id) return;
  await api(`/projects/${enc(id)}/design-brief`, json('PATCH', {design_brief: value, ...(refresh ? {refresh_source:true} : {}), expected_revision: draftBases.get(id) ?? sharedRevision(ws.project.analysis)}));
  if (ws.project?.id !== id) return;
  const data = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
  if (ws.project?.id !== id) return;
  if (data.id !== id || data.analysis?.design_brief !== value) throw new Error(tr('项目版本已变化，请核对后重试。', 'Check the latest project version.'));
  const pending = ws.sharedBriefDrafts.get(id);
  if (pending === value || pending === data.analysis?.design_brief) {
    ws.sharedBriefDrafts.delete(id);
    draftBases.delete(id);
    pendingChecks.delete(id);
    updateBriefsDocumentView('page', false);
  } else if (pending !== undefined) draftBases.set(id, sharedRevision(data.analysis));
  keepShared(id);
  const field = $('sharedDesignBrief');
  field.value = ws.sharedBriefDrafts.get(id) ?? data.analysis?.design_brief ?? '';
  views.workspace.openProject(data);
}
$('saveSharedDesignBrief').onclick = async () => {
  if ($('saveSharedDesignBrief').disabled || ws.sharedBriefBusy) return;
  const id = ws.project.id;
  const errorArea = $('sharedDesignBriefError');
  errorArea.textContent = '';
  errorArea.classList.add('hidden');
  const refresh = Boolean(ws.project.analysis?.design_brief_stale);
  if (refresh && (!await frontloomConfirm(tr('将按当前源码重新核查并保存共享方向。请确认已核对变化，已有简报和设计稿会保留。','Verify current source and save the shared direction? Existing briefs and designs are kept.')) || ws.project?.id !== id)) return;
  ws.sharedBriefBusy = 'save';
  views.workspace.renderAvailability();
  try {
    await saveSharedDesignBrief($('sharedDesignBrief').value, refresh);
  } catch (error) {
    if (ws.project?.id !== id) return;
    if (error.status === 409) {
      const latest = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)}).catch(() => null);
      if (latest?.id === id && ws.project?.id === id) {
        if (latest.analysis?.design_brief_stale && sharedRevision(latest.analysis) === (draftBases.get(id) ?? sharedRevision(ws.project.analysis))) {
          views.workspace.openProject(latest);
          notice(errorArea, error.message);
          return;
        }
        const saved = latest.analysis?.design_brief || '';
        const accept = await frontloomConfirm(tr(`共享方向已更新。保留手稿并以此版本为基础继续编辑？下次保存会替换该版本。\n\n${saved}`, `Keep your draft and edit against this newer version? Saving will replace it.\n\n${saved}`));
        if (ws.project?.id !== id) return;
        if (accept) {
          draftBases.set(id, sharedRevision(latest.analysis));
          keepShared(id);
          views.workspace.openProject(latest);
          notice(errorArea, tr('手稿已保留，请核对后手动保存。', 'Draft kept. Review before saving.'));
          return;
        }
      }
    }
    if (ws.project?.id === id) notice(errorArea, error.message);
  } finally {
    ws.sharedBriefBusy = false;
    views.workspace.renderAvailability();
    if (ws.project?.id === id && document.activeElement === document.body && ws.briefsDocumentView === 'shared' && ws.briefsSharedEditing) {
      ($('saveSharedDesignBrief').disabled ? $('sharedDesignBrief') : $('saveSharedDesignBrief')).focus({preventScroll: true});
    }
  }
};
async function verifyShared(id, requestId, automatic = false) {
  if (!requestId) return;
  // 代理断开后，后端可能还在分批起草。只读核对，不重发生成请求。
  const deadline = Date.now() + 180000;
  let data;
  while (ws.project?.id === id && pendingChecks.get(id) === requestId) {
    data = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
    if (ws.project?.id !== id || pendingChecks.get(id) !== requestId) return;
    if (data.id !== id) throw new Error(tr('无法核对保存结果', 'Cannot check save'));
    if (data.analysis?.shared_request_id === requestId) break;
    if (!automatic || Date.now() >= deadline || sharedRevision(data.analysis) !== sharedRevision(ws.project.analysis)) {
      if (automatic && sharedRevision(data.analysis) === sharedRevision(ws.project.analysis)) return;
      pendingChecks.delete(id);
      views.workspace.openProject(data);
      throw new Error(tr('最新版本与本次请求不匹配，请检查共享方向后再决定是否重新生成。', 'Review the latest direction before regenerating.'));
    }
    renderSharedDesignBrief();
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  if (ws.project?.id !== id || pendingChecks.get(id) !== requestId) return;
  pendingChecks.delete(id);
  $('sharedStyleNotes').value = '';
  $('sharedDesignBriefError').textContent = '';
  $('sharedDesignBriefError').classList.add('hidden');
  if (!ws.sharedBriefDrafts.has(id)) updateBriefsDocumentView('page', false);
  views.workspace.openProject(data);
}
$('checkSharedResult').onclick = async () => {
  const id = ws.project.id;
  try { await verifyShared(id, pendingChecks.get(id)); }
  catch (error) { if (ws.project?.id === id) notice($('sharedDesignBriefError'), error.message); }
  views.workspace.renderAvailability();
};
$('draftSharedDesignBrief').onclick = async () => {
  if ($('draftSharedDesignBrief').disabled || ws.sharedBriefBusy) return;
  const existing = Boolean(ws.project?.analysis?.design_brief?.trim());
  const dirty = ws.sharedBriefDrafts.has(ws.project.id);
  const send = tr('将把最新盘点结果、现有总纲及你的修改想法发送给文本模型，生成并保存新版总纲。', 'Send the latest inventory, existing brief, and your refinement ideas to the text model.');
  const owner = ws.project;
  const replacement = existing || dirty ? tr('成功后替换共享方向，相关设计稿须复核，不覆盖页面简报。', 'Replacing the shared direction requires design review and keeps page briefs.') : '';
  if (!await frontloomConfirm([send, replacement].filter(Boolean).join('\n\n')) || owner !== ws.project || $('draftSharedDesignBrief').disabled) return;
  const id = ws.project.id;
  const notes = $('sharedStyleNotes').value.trim();
  ws.sharedBriefBusy = 'draft';
  $('sharedDesignBriefError').textContent = '';
  $('sharedDesignBriefError').classList.add('hidden');
  const requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  views.workspace.renderAvailability();
  try {
    try {
      await api(`/projects/${enc(id)}/design-brief`, json('POST', {language: ws.language, style_notes: notes,
        expected_revision: sharedRevision(owner.analysis), request_id: requestId}), 'text');
    } catch (error) {
      if (error.status && (error.status < 500 || error.detail)) throw error;
    }
    pendingChecks.set(id, requestId);
    await verifyShared(id, requestId, true);
  } catch (error) {
    if (ws.project?.id === id) notice($('sharedDesignBriefError'), pendingChecks.has(id)
      ? tr('生成结果待核对，请检查连接后点击「核对保存结果」。', 'Reconnect and check the saved version.') : error.message);
  } finally {
    ws.sharedBriefBusy = false;
    renderSharedDesignBrief();
    views.workspace.renderAvailability();
  }
};
async function savePage(page, changes) {
  Object.assign(page, await api(`/pages/${enc(ws.project.id)}/${enc(page.id)}`, json('PATCH', changes)));
  if (Object.hasOwn(changes, 'selected') && ws.project?.analysis?.scope) {
    ws.project.analysis.inventory_confirmed = false;
    delete ws.project.analysis.confirmed_page_ids;
  }
}

$('retryDesignBriefFromInventory').onclick = () => {
  location.hash = '#briefsSharedPanel';
  updateBriefsDocumentView('shared', true);
  renderSharedDesignBrief();
  $('draftSharedDesignBrief').click();
};

export {rememberSpec, restoreSpec, renderPageBriefBatch, renderPages, renderSharedDesignBrief, savePage};

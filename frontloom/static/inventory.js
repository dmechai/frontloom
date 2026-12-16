import {$, ws, UserError, userError, notice, tr, enc, json, api, frontloomConfirm, node, run, views} from './core.js?v=125';

const briefDrafts = new Map();
const briefFocus = new Map();

const pageBriefGenerating = new Set();
const pageBriefBatchReports = new Map();

const briefKey = (projectId, pageId) => JSON.stringify([projectId, pageId]);
const currentAnalysisScope = () => $('analysisScope').value;
const activeCandidate = page => page.discovery !== 'legacy_excluded' && !page.merged_into;

function filterInventoryHistory(project) {
  // 服务端已统一分档；只为旧版响应保留兼容过滤。
  if (project.inventory_history_resolved) return;
  const excluded = new Set([...(project.inventory_skipped_routes || []), ...(project.inventory_skipped_panels || [])]
    .filter(item => !item.kind || ['route_alias', 'action', 'anchor'].includes(item.kind))
    .map(item => item.path).filter(Boolean));
  project.pages = (project.pages || []).filter(page => activeCandidate(page) &&
    (page.priority === 'manual' || page.identity_confirmed || !excluded.has(page.path || page.route)));
}

function syncInventoryDraft() {
  const project = ws.project;
  if (!project || currentAnalysisScope() !== 'single') {
    ws.inventorySelectionDraft = undefined;
    return;
  }
  if (ws.inventorySelectionDraft?.projectId !== project.id) {
    const original = new Set(project.pages.filter(p => p.id && p.selected).map(p => p.id));
    ws.inventorySelectionDraft = {projectId: project.id, original, selected: original.size === 1 ? [...original][0] : undefined};
  }
  const {selected} = ws.inventorySelectionDraft;
  for (const page of project.pages) page.selected = Boolean(selected && selected === page.id);
  return ws.inventorySelectionDraft;
}
function restoreInventorySelectionDraft() {
  const draft = ws.inventorySelectionDraft;
  if (!draft || draft.projectId !== ws.project?.id) return;
  for (const page of ws.project.pages) page.selected = draft.original.has(page.id);
  ws.inventorySelectionDraft = undefined;
}
async function setAnalysisScope(scope) {
  if (scope === 'single' && currentAnalysisScope() !== 'single' && ws.project) {
    const selected = ws.project.pages.filter(page => page.id && page.selected);
    if (selected.length > 1 && !await frontloomConfirm(tr('切换到单页分析后，请重新选择一个页面。切回全站分析可恢复原选择。是否继续？', 'Choose one page after switching. Switching back restores the whole-site selection. Continue?'))) return;
  } else if (scope !== 'single') restoreInventorySelectionDraft();
  $('analysisScope').value = scope === 'single' ? 'single' : 'full';
  syncInventoryDraft();
  updateAnalysisScope();
  views.briefs.renderPages();
  views.workspace.renderAvailability();
}
$('scopeFull').onclick = () => setAnalysisScope('full');
$('scopeSingle').onclick = () => setAnalysisScope('single');

const inventoryInitialLimit = 4;

const inventoryEvidenceOpen = new Set();
const inventoryBriefErrors = new Map();
const lastInventoryProjectKey = 'frontloom-last-project';

function openInventoryBrief(pageId) {
  briefFocus.set(ws.project.id, pageId);
  updateBriefsDocumentView('page');
  views.briefs.renderPages();
  views.workspace.renderAvailability();
  $('briefsMarkdown')?.focus();
}
function showInventoryDraft(pageId) {
  const page = ws.project?.pages.find(item => item.id === pageId);
  const latest = page && views.design.pageDesigns(pageId).at(-1);
  if (!latest) return;
  if (page.selected && page.document?.trim()) {
    views.design.selectDesignTarget(pageId);
    views.design.previewReviewVersion(latest);
  } else views.design.previewImage(latest, `${page.title} · ${views.design.designVersionName(latest)}`);
}
function inventoryAction(label, action, page, reviewId = '') {
  const owner = ws.project;
  const control = node('button', label, 'quiet workspace-control');
  control.type = 'button';
  control.disabled = inventoryBusy() || Boolean(ws.pageSelectionBusy);
  control.onclick = () => run(control, async () => {
    if (owner !== ws.project || ws.pageSelectionBusy || ws.briefWrite) return;
    if (action === 'replace' && !await frontloomConfirm(tr('将当前同入口档案移入历史，改用这份原档？两边的简报和稿件各自保留，请重新勾选。',
      'Archive the current record and restore this one? Both histories are kept. Select the restored page again.'))) return;
    if (action === 'refresh') {
      if (ws.sharedBriefDrafts.has(owner.id) || owner.pages.some(p => briefDrafts.has(briefKey(owner.id, p.id)))) {
        throw new UserError(tr('请先保存未完成的简报修改。', 'Save your brief edits first.'));
      }
      if (!await frontloomConfirm(tr(`将「${page.title}」的源码片段发送给已配置的文本模型？核对后才会应用。`,
        `Send source excerpts for ${page.title} to the configured text provider for review?`))) return;
      if (owner !== ws.project) return;
      control.textContent = tr('正在核查此页…', 'Checking this page…');
    }
    const result = await api(`/projects/${enc(owner.id)}/inventory-decision`, json('POST', {
      action, page_id: page?.id || '', review_id: reviewId, language: ws.language,
      suggested_title: page?.suggested_title || '', scope_version: owner.analysis?.scope_version ?? null,
    }), action === 'refresh' ? 'text' : undefined);
    if (owner !== ws.project) return;
    views.workspace.openProject(result);
    if (action === 'refresh') {
      const review = $('inventoryCategories').querySelector('[data-target]');
      review?.scrollIntoView({block: 'center'});
    }
  }).finally(() => { control.textContent = label; });
  return control;
}

function legacyInventory(pages = []) {
  const scanned = (pages || []).filter(p => activeCandidate(p) && p.priority !== 'manual');
  return !views.workspace.scratchProject() && scanned.length > 0 && !scanned.some(p => p.category);
}

function renderPageIdentity(page, identity) {
  const line = node('div', '', 'inventory-only page-actions');
  if (page.document_stale) line.append(node('p', tr('简报待复核', 'Brief needs review'), 'briefs-warning'));
  const child = ['dialog', 'state'].includes(page.category);
  const parent = ws.project.pages.find(item => (page.parent_id && item.id === page.parent_id) || (page.parent_path && item.path === page.parent_path));
  if (child) {
    const owner = parent && inventoryTitle(parent);
    line.append(node('small', [owner && !owner.startsWith('/#') ? owner : tr('所属页面待核对', 'Page unknown'), page.trigger].filter(Boolean).join(' · ')));
  }
  if (ws.project.inventory_reviews?.some(review => !review.facts && review.matches?.includes(page.id))) {
    line.append(node('span', tr('待核对', 'Check record'), 'workspace-badge'));
  }
  if (ws.project.source_mode === 'scratch') {
    identity.append(line);
    return;
  }
  if (page.suggested_title) line.append(node('p', tr(`建议名称：${page.suggested_title}`, `Suggested: ${page.suggested_title}`)),
    inventoryAction(tr('采用新名称', 'Adopt name'), 'adopt', page),
    inventoryAction(tr('保留原名', 'Keep name'), 'keep_name', page));
  if (page.path || page.route) line.append(inventoryAction(tr('只更新此页', 'Refresh only this page'), 'refresh', page));
  identity.append(line);
}

function inventoryTitle(page) {
  const key = page.panelId || page.path?.split('#')[1];
  if (['dialog', 'state'].includes(page.category) && page.title === key && /^[a-zA-Z_$][\w$]*$/.test(key)) {
    return page.category === 'dialog' ? tr('用途待核对的弹窗', 'Unidentified dialog') : tr('用途待核对的状态', 'Unidentified state');
  }
  return page.title;
}

function inventoryRecord(page, archived) {
  const block = node('div', '', 'inventory-record');
  block.append(node('strong', `${inventoryTitle(page)} · ${page.path || page.route || '—'}`));
  const designs = (ws.project.artifacts || []).filter(a => a.page_id === page.id || a.page_ids?.includes(page.id));
  const approved = new Set(designs.filter(a => a.approved).map(a => a.id)).size;
  const latest = designs.at(-1);
  const date = [page.updated_at, page.created_at, latest?.created_at, latest?.file_modified_at].find(value => typeof value === 'string' && value);
  const status = archived ? tr('历史归档', 'Archived') : tr('当前活跃档', 'Active');
  const dateLabel = page.updated_at || page.created_at ? tr('档案', 'Record') : latest?.created_at ? tr('最近稿件', 'Last draft') : tr('稿件文件', 'Draft file');
  block.append(node('strong', status), node('small', [date ? `${dateLabel} ${date.slice(0,10)}` : tr('日期未记录', 'Date unknown'),
    tr(`简报 ${page.document?.trim() ? 1 : 0} · 已确认稿 ${approved}`, `Briefs ${page.document?.trim() ? 1 : 0} · Approved ${approved}`)].join(' · ')));
  if (page.document) {
    const brief = node('details', '');
    brief.append(node('summary', tr('原简报', 'Previous brief')), node('p', page.document));
    block.append(brief);
  }
  if (designs.length) {
    const view = node('button', tr(`查看原稿（${designs.length}）`, `View draft (${designs.length})`), 'quiet');
    view.type = 'button';
    view.onclick = () => views.design.previewImage(designs.at(-1), page.title);
    block.append(view);
  }
  return block;
}

function categoryLabels() {
  return {page: tr('独立页面', 'Pages'), dialog: tr('弹窗', 'Dialogs'), state: tr('状态', 'States'), all: tr('全部条目', 'All items')};
}

function renderCategories(pages) {
  const area = $('inventoryCategories');
  const disclosures = $('inventoryDisclosures');
  const expanded = disclosures.querySelector('.pending-reviews')?.open;
  const historyOpen = Boolean(disclosures.querySelector('.inventory-history')?.open);
  disclosures.querySelectorAll('.pending-reviews,.inventory-history').forEach(el => el.remove());
  area.replaceChildren();
  const project = ws.project;
  if (!project || !pages.length && !project.inventory_reviews?.length && !project.archived_pages?.length) {
    area.append(disclosures);
    return;
  }
  const archived = project.archived_pages || [];
  const reviews = project.inventory_reviews || [];
  const labels = categoryLabels();
  if (legacyInventory(pages)) {
    area.append(node('small', tr('上次盘点结果，重新盘点后将按页面/弹窗/状态分类', 'Previous results. Rescan to classify pages, dialogs and states.')));
    labels.page = tr('上次结果', 'Previous results');
  }
  if (pages.length && !pages.some(p => (p.category || 'page') === (ws.inventoryCategory || 'page')) && ws.inventoryCategory !== 'all') ws.inventoryCategory = pages[0].category || 'page';
  const currentCategory = $('inventorySearch').value.trim() ? 'all' : ws.inventoryCategory || 'page';
  for (const [key, label] of Object.entries(labels)) {
    const group = pages.filter(p => key === 'all' || (p.category || 'page') === key);
    if (!group.length || key === 'all' && pages.every(p => (p.category || 'page') === 'page')) continue;
    const picked = group.filter(p => p.selected).length;
    const tab = node('button', key === 'all' ? label : tr(`${label}已选 ${picked}/${group.length}`, `${label} ${picked}/${group.length}`), 'quiet workspace-control');
    tab.type = 'button';
    tab.dataset.category = key;
    tab.setAttribute('aria-pressed', String(currentCategory === key));
    tab.onclick = () => {
      ws.inventoryCategory = key;
      $('inventorySearch').value = '';
      renderCategories(pages);
      updateBriefsInventoryFilter();
    };
    area.append(tab);
  }
  area.append(disclosures);
  const pending = node('details', '', 'pending-reviews');
  pending.append(node('summary', tr(`待核对 ${reviews.length}`, `Review ${reviews.length}`)));
  pending.open = expanded || reviews.some(r => r.target_id || r.lookup);
  for (const review of reviews) {
    const row = node('div', '', 'inventory-compare');
    if (review.target_id) row.dataset.target = review.target_id;
    const previous = node('div', '');
    const candidate = review.candidate;
    const options = [...pages, ...archived].filter(p => review.matches.includes(p.id));
    const original = pages.find(p => p.id === review.target_id);
    for (const page of options) {
      const history = archived.includes(page);
      const record = inventoryRecord(page, history);
      const conflicting = history && options.some(other => !archived.includes(other));
      if (!review.facts) record.append(node('small', conflicting ? tr('如需改用此档，请在历史档案中恢复；当前档会归档。', 'Restore from history to archive the active record.')
        : history ? tr('恢复为当前档，保留原简报和稿件。', 'Restore with its brief and drafts.')
          : tr('本次发现将归入此档，保留原名、简报和稿件。', 'Link to this record without changing its name, brief or drafts.')));
      if (!review.facts && !conflicting) record.append(history ? inventoryAction(tr('恢复原档', 'Restore'), 'restore', page)
        : inventoryAction(tr('对应这项', 'Match this'), 'match', page, review.id));
      previous.append(record);
    }
    if (!options.length) {
      const choose = node('details', '');
      choose.append(node('summary', tr('与原档对照', 'Compare with saved pages')));
      for (const page of pages) {
        const record = inventoryRecord(page, false);
        record.append(inventoryAction(tr('对应这项', 'Match this'), 'match', page, review.id));
        choose.append(record);
      }
      previous.append(choose);
    }
    const proposed = node('div', '', 'inventory-record');
    const duplicate = options.length === 2 && options[0].path && options[0].path === options[1].path;
    if (review.facts && original) {
      const labels = {purpose: tr('用途', 'Purpose'), features: tr('功能', 'Features'), interactions: tr('交互', 'Interactions'), states: tr('状态', 'States'), flows: tr('流程', 'Flows')};
      const changes = {...review.facts, title: candidate.model_title || candidate.title, path: candidate.path};
      for (const [key, label] of Object.entries({title: tr('名称', 'Name'), path: tr('路径', 'Path'), ...labels})) {
        if (!(key in changes)) continue;
        const text = value => Array.isArray(value) ? value.join(' · ') : value || '';
        const before = text(original[key]), after = text(changes[key]);
        if (before === after) continue;
        if (before && key in labels) previous.append(node('p', `${label}：${before}`));
        proposed.append(node('p', `${label}：${after || tr('移除', 'Removed')}`));
      }
      if (review.facts.source_fingerprint !== original.source_fingerprint) proposed.append(node('small', tr('源码已变化，原简报与稿件需复核。', 'Source changed. Review existing briefs and drafts.')));
      if (!proposed.childElementCount) proposed.append(node('small', tr('未发现变化', 'No changes')));
      proposed.append(inventoryAction(tr('应用到此页', 'Apply to this page'), 'apply', original, review.id));
    } else {
      proposed.append(node('strong', `${inventoryTitle({...candidate, title:candidate.model_title || candidate.title})} · ${candidate.path}`),
        node('small', duplicate ? tr('存在两份同路径历史档案，请确认保留哪一份', 'Two records share this path. Choose which one to keep.') : review.reason),
        node('code', (candidate.sources || []).join(', ')));
    }
    if (review.lookup && !options.length) {
      proposed.append(node('small', tr('如需新增，请使用全站发现或手工补页。', 'To add a page, use site discovery or add it manually.')));
    } else if (!review.target_id && !options.length) {
      proposed.append(inventoryAction(tr('新建独立档案', 'Create record'), 'new', null, review.id));
    }
    proposed.append(inventoryAction(tr('保留原档，忽略建议', 'Keep original'), 'dismiss', null, review.id));
    previous.prepend(node('h4', tr('原档', 'Saved')));
    proposed.prepend(node('h4', tr('本次发现', 'Discovered')));
    row.append(previous, proposed);
    pending.append(row);
  }
  if (reviews.length) disclosures.prepend(pending);
  if (archived.length) {
    const history = node('details', '', 'inventory-history');
    history.open = historyOpen;
    history.append(node('summary', tr(`历史档案 ${archived.length}`, `Archived ${archived.length}`)));
    for (const page of archived) {
      const record = inventoryRecord(page, true);
      const conflicts = pages.filter(p => (p.path && p.path === page.path) || (p.stable_key && p.stable_key === page.stable_key));
      if (!conflicts.length) record.append(inventoryAction(tr('恢复原档', 'Restore'), 'restore', page));
      else if (conflicts.length === 1) record.append(inventoryAction(tr(`改用此档，归档「${conflicts[0].title}」`,
        `Restore instead of ${conflicts[0].title}`), 'replace', page, conflicts[0].id));
      history.append(record);
    }
    disclosures.insertBefore(history, $('inventorySkippedPanels'));
  }
}

function renderInventoryOverview() {
  const pages = ws.project?.pages || [];
  renderCategories(pages);
  const selected = pages.filter(page => page.selected);
  const picked = selected.length;
  const counts = {
    inventoryProjectName: ws.project?.name || '—', inventoryProjectPath: ws.project?.path || '',
    inventoryConnection: views.workspace.projectSourceState(ws.project) === 'readable' ? tr('可读', 'Readable') : '',
    inventoryAccess: ws.project ? views.workspace.projectAccessLabel(ws.project.writable) : '—',
    inventoryFileCount: $('connectedProjectCount').textContent,
    inventoryTypeCount: ws.project ? String(pages.length) : '—',
    inventorySelectedCount: ws.project ? String(picked) : '—',
    inventoryProgressTypes: pages.length || ws.project?.inventory_job?.status === 'ready' ? String(pages.length) : '—',
    inventoryProgressSelected: ws.project ? String(picked) : '—',
    inventoryProgressBriefs: picked ? `${selected.filter(page => page.document?.trim()).length}/${picked}` : '—',
    inventoryProgressDrafts: picked ? `${selected.filter(views.design.hasCurrentDesign).length}/${picked}` : '—',
    inventoryProgressApproved: picked ? `${selected.filter(views.delivery.handoffApproval).length}/${picked}` : '—',
  };
  for (const [id, value] of Object.entries(counts)) if ($(id).textContent !== value) $(id).textContent = value;
  $('inventoryPathLine').hidden = !ws.project?.path;
  const projectName = ws.project?.name || ws.project?.path || tr('未连接项目', 'No project connected');
  views.delivery.implementationText('inventoryScopeProject', projectName);
  views.delivery.implementationText('inventoryScopeDirectory', ws.project?.path || '');
  $('inventoryScopeDirectoryLine').hidden = !ws.project?.path;
  views.delivery.implementationText('inventorySummaryProject', projectName);
  const source = views.workspace.projectSourceState(ws.project);
  const unchecked = tr('未检查', 'Not checked');
  views.delivery.implementationText('inventoryReadState', source === 'readable' ? tr('可读', 'Readable') : source === 'unreadable' ? tr('不可读', 'Unreadable') : unchecked);
  views.delivery.implementationText('inventoryWriteState', typeof ws.project?.writable === 'boolean' ? views.workspace.projectAccessLabel(ws.project.writable) : unchecked);
  const panels = ws.project?.inventory_skipped_panels || [];
  const routes = ws.project?.inventory_skipped_routes || [];
  const skipped = [...panels, ...routes];
  const skippedDetails = $('inventorySkippedPanels');
  skippedDetails.hidden = skipped.length === 0;
  const excluded = panels.filter(item => ['action', 'anchor'].includes(item.kind)).length;
  const panelCount = panels.length - excluded;
  const breakdown = [
    panelCount && tr(`${panelCount} 个页内面板`, `${panelCount} in-page panels`),
    excluded && tr(`${excluded} 个操作或锚点`, `${excluded} actions or anchors`),
    routes.length && tr(`${routes.length} 个冗余入口`, `${routes.length} redundant entries`),
  ].filter(Boolean).join(' · ');
  $('inventorySkippedSummary').replaceChildren(node('span', tr(`已跳过 ${skipped.length}`, `Skipped ${skipped.length}`)), node('span', ` · ${breakdown}`));
  $('inventorySkippedList').replaceChildren(...skipped.map(item => {
    const row = node('li', '');
    const reason = /默认入口已合并/.test(item.reason) ? tr('上次盘点记录，首页与项目接入分别建档', 'Previous scan; home and setup are separate') : item.reason;
    row.append(node('span', `${item.title} · ${item.path}`), node('span', ` · ${reason}`));
    if (![...pages, ...(ws.project.archived_pages || [])].some(p => p.path === item.path)) {
      row.append(inventoryAction(tr('单独建档', 'Keep as page'), 'promote', null, item.path));
    }
    return row;
  }));
  const list = $('inventoryDocumentList');
  const documents = selected.map(page => {
    const key = briefKey(ws.project.id, page.id);
    return [page.id, page.title, inventoryBriefErrors.has(key) ? 'error' : briefDrafts.has(key) ? 'dirty' : page.document?.trim() ? 'saved' : 'empty'];
  });
  const signature = JSON.stringify([ws.project?.id, ws.language, documents]);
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
  const pages = ws.project?.pages || [];
  const query = $('inventorySearch').value.trim().toLocaleLowerCase();
  $('inventorySearchField').hidden = !pages.length;

  const recommendedCount = pages.filter(page => page.id && page.recommended && !page.selected).length;
  const recommend = $('selectRecommendedPages');
  recommend.classList.toggle('hidden', !recommendedCount);
  recommend.disabled = Boolean(currentAnalysisScope() === 'single' || ws.pageSelectionBusy || selectionLocked() || ws.analysisAdding || ws.sharedBriefBusy);
  recommend.textContent = tr(`选入其余 ${recommendedCount} 个推荐项`, `Select ${recommendedCount} remaining recommendations`);
  let matches = 0;
  for (const row of $('pageList').querySelectorAll('.inventory-type')) {
    const category = ws.inventoryCategory || 'page';
    const included = !query || row.dataset.search.includes(query);
    const inCategory = query || category === 'all' || row.dataset.category === category;
    row.hidden = !included || !inCategory || (++matches > inventoryInitialLimit && !ws.inventoryExpanded);
  }
  renderPageSelectionActions();
  const empty = pages.length > 0 && matches === 0;
  $('pageList').classList.toggle('hidden', empty);
  $('inventoryColumnLabels').hidden = matches === 0;
  $('briefsFilteredEmpty').classList.toggle('hidden', !empty);
  views.delivery.implementationText('briefsFilteredEmpty', !empty ? '' : tr('没有符合当前搜索条件的候选。', 'No candidates match the current search.'));
  $('inventoryClearFilter').hidden = !empty;
  views.delivery.implementationText('inventoryClearFilter', tr('查看全部候选', 'Show all candidates'));
  const more = $('inventoryMore');
  more.hidden = matches <= inventoryInitialLimit;
  more.setAttribute('aria-expanded', String(ws.inventoryExpanded));
  more.textContent = ws.inventoryExpanded ? tr('收起', 'Show fewer')
    : tr(`再显示 ${matches - inventoryInitialLimit} 项`, `Show ${matches - inventoryInitialLimit} more`);
}
$('inventoryMore').onclick = () => {
  ws.inventoryExpanded = !ws.inventoryExpanded;
  updateBriefsInventoryFilter();
  if (ws.inventoryExpanded) {
    const rows = [...$('pageList').querySelectorAll('.inventory-type:not([hidden])')];
    rows[inventoryInitialLimit]?.querySelector('input:not(:disabled),button:not(:disabled)')?.focus();
  }
};
$('inventorySearch').oninput = () => {
  const category = $('inventorySearch').value.trim() ? 'all' : ws.inventoryCategory || 'page';
  for (const tab of $('inventoryCategories').querySelectorAll('button[data-category]')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.category === category));
  }
  updateBriefsInventoryFilter();
};
$('inventoryClearFilter').onclick = () => {
  ws.inventoryCategory = 'all';
  renderCategories(ws.project?.pages || []);
  $('inventorySearch').value = '';
  updateBriefsInventoryFilter();
  $('inventorySearch').focus();
};
async function savePageSelection(projectId, pageIds, selected) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const result = await api(`/projects/${enc(projectId)}/page-selection`, {...json('POST', {page_ids: pageIds, selected}), signal: controller.signal});
    if (ws.project?.id === projectId && ws.project.analysis) ws.project.analysis.scope_version = result.scope_version;
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new UserError(tr('批量保存选择超时，请检查连接后重试。', 'Saving the selection timed out. Check the connection and retry.'));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
function setSelectionStatus(message = '') {
  $('briefsSelectionError').textContent = message;
}
$('selectRecommendedPages').onclick = async () => {
  if (!ws.project || ws.pageSelectionBusy) return;
  const id = ws.project.id;
  const targets = ws.project.pages.filter(page => page.recommended && !page.selected && page.id);
  if (!targets.length) return;
  let failure = false;
  ws.pageSelectionBusy = true;
  setSelectionStatus(tr(`正在批量保存 ${targets.length} 个推荐内容单元…`, `Saving ${targets.length} recommended content units…`));
  views.briefs.renderPages();
  try {
    await savePageSelection(id, targets.map(page => page.id), true);
    if (ws.project?.id !== id) return;
    for (const page of targets) {
      page.selected = true;
      ws.designQueuePageIds.add(page.id);
      ws.designQueueKnownPageIds.add(page.id);
    }
  } catch (error) {
    failure = true;
    if (ws.project?.id === id) setSelectionStatus(tr(`未能批量保存推荐内容单元选择：${userError(error)}`, `Could not save recommended content-unit selections: ${userError(error)}`));
  } finally {
    ws.pageSelectionBusy = false;
    if (ws.project?.id === id && !failure) setSelectionStatus('');
    views.briefs.renderPages(); views.design.renderDesignTargets(); views.delivery.renderHandoff(); views.workspace.renderAvailability();
  }
};
function updateBriefsDocumentView(view = ws.briefsDocumentView, edit = ws.briefsSharedEditing) {
  ws.briefsDocumentView = view;
  ws.briefsSharedEditing = edit;
  $('briefsPreviewMode').setAttribute('aria-pressed', String(!edit));
  $('briefsEditMode').setAttribute('aria-pressed', String(edit));
  $('briefsSharedPreview').classList.toggle('hidden', edit);
  $('briefsSharedEdit').classList.toggle('hidden', !edit);
}
$('specPageToolsToggle').onclick = event => {
  const toggle = event.currentTarget;
  const panel = $(toggle.getAttribute('aria-controls'));
  panel.hidden = !panel.hidden;
  toggle.setAttribute('aria-expanded', String(!panel.hidden));
};
$('briefsPreviewMode').onclick = () => { updateBriefsDocumentView('shared', false); views.briefs.renderSharedDesignBrief(); };
$('briefsEditMode').onclick = () => { updateBriefsDocumentView('shared', true); views.briefs.renderSharedDesignBrief(); $('sharedDesignBrief').focus(); };
function renderBriefsPreview(value, preview = $('briefsSharedPreview')) {
  const shared = preview === $('briefsSharedPreview');
  const key = JSON.stringify([ws.language, value]);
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

const planActive = run => ['preparing', 'generating'].includes(run?.status);
function imagePlanFor(owner) {
  return owner?.analysis?.image_plan || [];
}
function planMessage(run) {
  if (!run) return '';
  if (run.status === 'done') return tr('设计图已生成，可进入审阅。', 'Designs are ready for review.');
  if (run.status === 'failed' && !run.step) {
    const completed = Object.keys(run.completed || {}).length;
    const total = run.total || imagePlanFor(ws.project).length;
    const count = total ? `${completed}/${total}` : String(completed);
    const reason = userError(run.failure_reason || Object.values(run.errors || {})[0]);
    return tr(`${reason} · 已完成 ${count}，可重试剩余设计图。`, `${reason} · Completed ${count}. Retry the remaining designs.`);
  }
  const position = `${run.current}/${run.total}`;
  const title = ws.project?.pages.find(p => p.id === run.page_id)?.title || '';
  const step = run.step === 'page_document' ? tr(`第 ${position} 张的页面文档：${title}`, `page brief for image ${position}: ${title}`)
    : run.step === 'image' || run.status === 'generating' ? tr(`第 ${position} 张设计图`, `image ${position}`)
    : tr('共享设计说明', 'shared design brief');
  if (run.status === 'failed') return `${step} · ${userError(run.failure_reason || Object.values(run.errors || {})[0])}`;
  return tr(`正在${run.step === 'image' ? '生成' : '准备'}${step}`, `Preparing ${step}`) + (run.part ? ` (${run.part}${run.parts ? '/' + run.parts : ''})` : '');
}
function renderInventoryNext() {
  const pages = ws.project?.pages || [];
  const total = pages.length;
  const selected = pages.filter(page => page.id && page.selected).length;
  const busy = ws.projectConnecting || ws.pageSelectionBusy || selectionLocked();
  $('manualCandidate').disabled = busy || ws.analysisAdding;
  $('scopeTally').textContent = tr(`合计已选 ${selected} 项`, `${selected} selected in total`);
  const analyzed = $('analysisProgress').dataset.state === 'ready';
  const tally = total && selected === total
    ? tr(`全部 ${total} 个候选均已选。`, `All ${total} candidates are selected.`)
    : total ? tr(`共 ${total} 个候选，已选 ${selected} 个。`, `${selected} of ${total} candidates selected.`) : '';
  const noResults = analyzed && total === 0;
  const help = busy ? tr('请等待盘点或选择更新完成。', 'Wait for the scan or selection update to finish.')
    : selected ? tr('确认后将自动进入文档页。', 'Opens Docs after confirmation.')
      : noResults ? tr('本次分析没有返回可用候选。', 'This analysis returned no usable candidates.')
        : total ? (currentAnalysisScope() === 'single'
          ? tr('请勾选 1 个页面以启用确认。', 'Select one page to enable confirmation.')
          : tr('请先勾选页面。', 'Select a page first.'))
          : tr('请先发现候选页面。', 'Discover candidate pages first.');
  $('rangeAddPage').hidden = !views.workspace.scratchProject();
  $('rangeAddPage').disabled = busy || ws.analysisAdding;
  $('confirmInventoryScope').textContent = views.workspace.scratchProject() ? tr('确认范围', 'Confirm scope')
    : tr(`分析所选${pages.some(page => page.selected && page.category && page.category !== 'page') ? '条目' : '页面'}（${selected}）`, `Analyze selection (${selected})`);
  $('confirmInventoryScope').title = views.workspace.scratchProject() ? '' : tr('确认范围并启动源码分析', 'Confirm scope and start source analysis');
  $('confirmInventoryScope').disabled = Boolean(busy || !selected || (currentAnalysisScope() === 'single' && selected !== 1));
  const count = $('inventoryCandidateTally');
  count.hidden = !total;
  views.delivery.implementationText(count.id, total ? tr(`合计已选 ${selected} 项`, `${selected} selected in total`) : '');
  views.delivery.implementationText('inventoryHandoffHelp', help || tally);
}
$('confirmInventoryScope').onclick = async () => {
  renderInventoryNext();
  if ($('confirmInventoryScope').disabled || !ws.project) return;
  const owner = ws.project;
  const selected_page_ids = owner.pages.filter(page => page.id && page.selected).map(page => page.id);
  if (currentAnalysisScope() === 'single' && selected_page_ids.length !== 1) {
    views.delivery.implementationText('inventoryHandoffHelp', tr('单页模式请选择且仅选择一个页面。', 'Select exactly one page in single-page mode.'));
    return;
  }
  let failure = '';
  ws.pageSelectionBusy = true;
  views.briefs.renderPages();
  renderInventoryNext();
  try {
    const result = await api(`/projects/${enc(owner.id)}/inventory-scope`, {
      ...json('POST', {selected_page_ids, language: ws.language, scope_version: owner.analysis?.scope_version ?? null, scope: currentAnalysisScope(), instructions: $('analysisNotes').value}),
      signal: AbortSignal.timeout(30000),
    }, 'text');
    if (ws.project !== owner) return;
    owner.analysis = {...(owner.analysis || {}), inventory_confirmed: true, confirmed_page_ids: result.selected_page_ids, scope_version: result.scope_version};
    if (result.analyzing) {
      delete owner.analysis.image_plan;
      delete owner.analysis.plan_id;
      owner.plan_run = null;
      owner.pages.filter(p => p.selected).forEach(p => p.analysis_status = 'pending');
      clearInterval(ws.analysisRun?.timer);
      ws.analysisRun = {id: owner.id, scope: 'selected', state: 'running'};
      watchInventory(ws.analysisRun);
    }
    location.hash = 'spec';
    views.workspace.updateBriefsNavigation();
    $('specHeading').focus();
  } catch (error) {
    if (!error.status && ws.project === owner) {
      ws.analysisOutcome = {owner, state: 'error', disconnected: true, error: tr('范围确认结果未知，请重连核对。', 'Reconnect to verify scope.')};
    }
    failure = userError(error, tr('无法确认页面范围，请重试。', 'Could not confirm the selected pages. Please try again.'));
  } finally {
    ws.pageSelectionBusy = false;
    if (ws.project?.id === owner.id) {
      views.briefs.renderPages();
      renderInventoryNext();
      views.workspace.renderAvailability();
      if (failure) views.delivery.implementationText('inventoryHandoffHelp', failure);
    }
  }
};
function specPageState(page) {
  const key = briefKey(ws.project.id, page.id);
  if (ws.briefWrite?.key === key || pageBriefGenerating.has(page.id)) return ['busy', tr('◷ 处理中', '◷ Working')];
  if (inventoryBriefErrors.has(key)) return ['error', tr('! 保存失败', '! Save failed')];
  if (briefDrafts.has(key)) return ['dirty', tr('● 未保存', '● Unsaved')];
  const state = ws.project.brief_jobs?.[page.id]?.status;
  if (state === 'running') return ['busy', tr('◷ 后台起草中', 'Drafting')];
  if (!page.document && ['interrupted','failed'].includes(state)) return ['error', state === 'interrupted' ? tr('已中断，可重试','Interrupted, retry') : tr('起草失败，可重试','Failed, retry')];
  if (page.document?.trim() && page.document_stale) return ['review', tr('已保存 · 待复核', 'Saved · Review needed')];
  return page.document?.trim() ? ['saved', tr('已保存', 'Saved')] : ['empty', tr('缺稿', 'Brief needed')];
}
function chooseSpecPage(id) {
  if (!ws.project || !ws.project.pages.some(page => page.id === id && page.selected)) return false;
  if (id === briefFocus.get(ws.project.id)) return true;
  briefFocus.set(ws.project.id, id);
  updateBriefsDocumentView('page');
  views.briefs.renderPages();
  views.workspace.renderAvailability();
  return true;
}
window.addEventListener('beforeunload', event => {
  if (!briefDrafts.size && !ws.sharedBriefDrafts.size) return;
  event.preventDefault();
  event.returnValue = '';
});
$('toggleSpecPages').onclick = event => {
  const control = event.currentTarget;
  control.setAttribute('aria-expanded', String(control.getAttribute('aria-expanded') !== 'true'));
};
function renderSpecPages() {
  const pages = ws.project?.pages.filter(page => page.id && page.selected) || [];
  const reading = ws.projectConnecting || (!ws.project && ws.specStartup === 'loading');
  const failed = !ws.project && (ws.specStartup === 'error' || ws.projectRequest?.state === 'error');
  const analysisFailed = ws.project && ws.analysisOutcome?.owner === ws.project && ws.analysisOutcome.state === 'error';
  const current = ws.project && briefFocus.get(ws.project.id);
  const source = views.workspace.projectSourceState(ws.project);
  views.delivery.implementationText('specHeaderRead', views.workspace.scratchProject() ? views.workspace.noSourceLabel() : ws.project ? tr('源码：', 'Source: ') + (source === 'readable' ? tr('可读', 'Readable') : source === 'unreadable' ? tr('不可读', 'Unreadable') : tr('尚未核实', 'Unverified')) : '');
  views.delivery.implementationText('specHeaderWrite', ws.project && !views.workspace.scratchProject() ? tr('写权限：', 'Write permission: ') + (typeof ws.project.writable === 'boolean' ? views.workspace.projectAccessLabel(ws.project.writable) : tr('尚未核实', 'Unverified')) : '');
  const loaded = Boolean(ws.project && !reading && (pages.length || !inventoryBusy()));
  const missing = pages.filter(page => !page.document?.trim()).length;
  $('specPageCount').hidden = !loaded;
  $('specMissingCount').hidden = true;
  $('briefsPagePanel').hidden = !ws.project?.analysis?.design_brief?.trim() || !loaded || !pages.some(page => page.id === current);
  views.delivery.implementationText('specPageCount', loaded ? tr(`已保存 ${pages.length - missing}/${pages.length}`, `${pages.length - missing}/${pages.length} saved`) : '');
  views.delivery.implementationText('specMissingCount', loaded ? tr(`缺稿 ${missing} 个页面`, `${missing} without a saved brief`) : '');
  views.delivery.implementationText('specPageMessage', reading ? tr('正在读取入选页面…', 'Loading selected pages…')
    : pages.length ? '' : failed ? tr('无法读取项目，请返回接入后重试。', 'Could not load the project. Return to Setup to retry.')
      : !ws.project ? tr('尚未连接项目。', 'No project connected.')
        : inventoryBusy() ? tr('正在等待盘点结果…', 'Waiting for the inventory…')
          : analysisFailed ? tr('盘点未完成，请返回盘点查看错误并重试。', 'Inventory did not finish. Return to Inventory to see the error and retry.')
            : tr('尚未选择页面。', 'No pages selected yet.'));
  const recovery = $('specPageRecovery');
  const needsScope = ws.project?.analysis?.inventory_confirmed === false;
  recovery.dataset.required = String(needsScope);
  recovery.hidden = reading || !ws.project;
  views.delivery.implementationText('specPageRecovery', needsScope ? tr('返回盘点确认范围', 'Confirm scope in Inventory') : pages.length ? tr('调整范围', 'Adjust scope') : tr('返回盘点选择页面', 'Return to Inventory to select pages'));
  const choices = $('specPageChoices');
  const rows = reading ? [] : pages.map(page => [page.id, page.title, page.path || '', specPageState(page)]);
  const signature = JSON.stringify([ws.project?.id, ws.language, current, rows]);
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
  const selected = ws.project?.pages.filter(page => page.id && page.selected) || [];
  const current = selected.find(page => page.id === briefFocus.get(ws.project?.id));
  const pageSaved = Boolean(current?.document?.trim() && !current.document_stale);
  const sharedSaved = Boolean(ws.project?.analysis?.design_brief?.trim());
  const pageDirty = Boolean(current && briefDrafts.has(briefKey(ws.project.id, current.id)));
  const sharedDirty = ws.sharedBriefDrafts.has(ws.project?.id);
  $('specSteps').textContent = sharedDirty ? tr('共享方向未保存', 'Unsaved shared direction') : '';
  renderSourceTask();
  const otherBusy = ws.projectConnecting || ws.pageSelectionBusy || Boolean(ws.briefWrite)
    || ws.sharedBriefBusy || ws.pageBriefBatchBusy || ws.analysisAdding;
  const checkingSaved = inventoryBusy() && ws.analysisRun.scope === 'selected' && pageSaved && sharedSaved && !current.document_stale;
  const busy = otherBusy || ws.project?.analysis?.design_brief_stale || (!checkingSaved && (inventoryBusy() || sourcePending(current))) || ws.project?.analysis?.inventory_confirmed === false;
  views.delivery.implementationText('specRequestScope', current ? tr(`当前目标：${current.title}`, `Current target: ${current.title}`) + (current.path ? ` · ${current.path}` : '') : tr('尚未选择页面。', 'No page selected.'));
  const pageState = pageDirty ? tr('本页简报有未保存修改', 'Page brief has unsaved changes') : pageSaved ? tr('本页简报已保存', 'Page brief saved') : tr('本页缺稿', 'Page brief needed');
  const sharedState = sharedDirty ? tr('共享方向有未保存修改', 'Shared direction has unsaved changes') : sharedSaved ? tr('共享方向已保存', 'Shared direction saved') : tr('共享方向尚未填写', 'Shared direction needed');
  views.delivery.implementationText('specRequestDirection', current ? `${pageState} · ${sharedState}` : sharedState);
  const handoffHelp = !current ? tr('请在盘点中选择页面。', 'Choose pages in Inventory.')
    : ws.project.analysis?.inventory_confirmed === false ? tr('请先确认页面范围。', 'Confirm page scope first.')
    : !sharedSaved || sharedDirty ? tr('保存共享方向后即可编写页面简报。', 'Save the shared direction to write page briefs.')
    : ws.project.analysis?.design_brief_stale ? tr('请刷新共享方向的源码依据。','Refresh the shared direction source basis.')
    : current.document_stale ? tr('源码已变化，请复核本页简报。','Review this brief after source changes.')
    : !pageSaved || pageDirty ? tr('请先保存当前页简报。', 'Save this page brief first.')
    : busy ? tr('请等待当前操作完成或核对源码状态。', 'Wait or check source status.')
    : checkingSaved ? tr('源码核查中，可先查看已保存版本。', 'Checking source. You can view the saved version.') : '';
  views.delivery.implementationText('briefsNextHelp', handoffHelp);
  $('specFixBrief').hidden = Boolean(busy || !sharedSaved || !current || pageSaved);
  $('specFixBrief').onclick = () => $('briefsMarkdown')?.focus();
  $('specFixDirection').hidden = Boolean(busy || !current || sharedSaved);
  $('specFixDirection').onclick = () => $('briefsEditMode').click();
  $('briefsContinue').disabled = Boolean(busy || !current || !pageSaved || !sharedSaved || pageDirty || sharedDirty);
  views.delivery.implementationText('specAddHelp', !ws.project ? tr('接入项目后可补充内容单元。', 'Connect a project before adding a content unit.') : $('addPageBtn').disabled ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.') : '');
}
$('briefsContinue').onclick = () => {
  renderBriefsNext();
  if ($('briefsContinue').disabled) return;
  views.design.selectDesignTarget(briefFocus.get(ws.project.id));
  location.hash = 'design';
  views.workspace.updateBriefsNavigation();
  notice($('designFeedback'), tr('已进入设计阶段。尚未启动设计稿生成。', 'Design stage opened. Draft generation has not started.'));
  $('design').focus();
};
const selectionLocked = () => inventoryBusy() && ws.analysisRun.scope !== 'selected' && !ws.project.pages.every(p => p.confidence === 'discovered');
const sourcePending = page => {
  const project = ws.project;
  if (!project || project.source_mode === 'scratch' || !project.analysis?.on_demand) return false;
  const notReady = item => item.analysis_status !== 'ready' || Boolean(item.analysis_error);
  return !project.analysis.inventory_confirmed || (page ? notReady(page) : project.pages.some(p => p.selected && notReady(p)));
};
const inventoryBusy = () => ws.analysisRun?.id === ws.project?.id && Boolean(ws.analysisRun);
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
  $('analysisNotesHelp').textContent = single ? tr('写明本页要改的组件或状态。', 'Describe components or states to change on this page.') : tr('写明要关注的用户目标或流程。', 'Describe the user goal or flow to focus on.');
  $('analysisNotes').placeholder = single ? tr('例如：只调整商品详情页；突出价格和规格选择，把加入购物车按钮固定在移动端底部。', 'Example: Change only product details; emphasize price and options, and pin Add to cart to the bottom on mobile.') : tr('例如：检查用户能否跨内容单元完成查找商品、加入购物车，并从错误状态恢复。', 'For example: Check whether users can find a product, add it to a cart, and recover from errors across multiple content units.');
}
$('analysisScope').onchange = () => setAnalysisScope(currentAnalysisScope());

updateAnalysisScope();

function toggleInventorySummary(open) {
  const details = $('briefsAnalysisResult');
  details.hidden = !open;
  details.classList.toggle('hidden', !open);
  $('inventorySummaryToggle').setAttribute('aria-expanded', String(open));
}
$('inventorySummaryToggle').onclick = () => toggleInventorySummary($('briefsAnalysisResult').hidden);
const inventorySourceEvidence = page => (page.evidence?.length ? page.evidence : page.sources || []).filter(item => typeof item === 'string' && item.trim());
function inventoryEmptyMessage() {
  if (!ws.project) return tr('请先接入项目，盘点后可在这里核对代表模板及源码证据。', 'Connect a project first. Its representative templates and source evidence will appear here after analysis.');
  if (inventoryBusy()) return tr('正在从源码归纳代表模板，结果将在这里显示。', 'Identifying representative templates from source. Results will appear here.');
  const outcome = ws.analysisOutcome?.owner === ws.project ? ws.analysisOutcome.state : '';
  if (outcome === 'incomplete') return tr('不完整候选未加入可选范围；请重试分析补齐。', 'Incomplete candidates are not selectable; retry analysis to fill the gaps.');
  if (outcome === 'error') return tr('本次分析未完成，请查看上方错误提示。', 'Analysis did not complete. See the error above.');
  if (outcome === 'ready' || ws.project.inventory_job?.status === 'ready') return tr('分析未返回可用候选。可重新分析，或返回「接入」检查服务器目录和读取权限。', 'Analysis returned no usable candidates. Run it again, or return to Setup to check the server directory and read access.');
  return tr('尚无盘点结果。请发现候选页面或手动添加。', 'Discover pages or add one manually.');
}
function discoveryMessage(project) {
  if (legacyInventory(project.pages)) return tr('上次盘点结果，重新盘点后将按页面/弹窗/状态分类', 'Previous results. Rescan to classify pages, dialogs and states.');
  const count = project.pages?.filter(page => (page.category || 'page') === 'page').length || 0;
  const date = project.last_analysis_at && new Date(project.last_analysis_at);
  const time = date && Number.isFinite(date.getTime()) ? date.toLocaleString() : tr('时间未记录', 'Time not recorded');
  const next = count ? ''
    : tr('请检查分析范围后重新发现候选。', 'Check the scope and retry discovery.');
  return tr(`已发现 ${count} 个独立页面（${time}）。`, `Found ${count} pages (${time}). `) + next;
}
function renderInventoryStatus() {
  $('briefsSidebarStatus').textContent = ws.project ? tr('✓ 已接入', '✓ Connected') : tr('尚未连接项目', 'No project connected');
  $('briefsSidebarDetails').classList.toggle('hidden', !ws.project);
  $('briefsSidebarPath').textContent = ws.project?.path || '—';
  const indexed = ws.project?.source?.indexed_files;
  $('briefsSidebarFiles').textContent = Number.isFinite(indexed) ? indexed >= 5000 ? '5,000+' : indexed.toLocaleString(tr('zh-CN', 'en')) : '—';
  $('briefsSidebarAccess').textContent = ws.project ? views.workspace.projectAccessLabel(ws.project.writable) : '—';
  const context = ws.project ? tr(`当前项目：${ws.project.name} · 源码盘点`, `Project: ${ws.project.name} · source inventory`) : tr('尚未连接项目', 'No project connected');
  if ($('briefsProjectContext').textContent !== context) $('briefsProjectContext').textContent = context;
  const lastSuccess = ws.project?.last_analysis_success_at;
  const lastState = ws.project?.last_analysis_status || '';
  const statusLabels = {success: tr('成功', 'Succeeded'), failed: tr('失败', 'Failed'), cancelled: tr('中断', 'Interrupted'), incomplete: tr('部分完成', 'Partially complete'), running: tr('进行中', 'Running'), discovered: tr('仅发现候选，尚未完成源码分析', 'Candidates discovered; source analysis not completed')};
  const parsedSuccess = lastSuccess ? new Date(lastSuccess) : null;
  const successText = parsedSuccess && !Number.isNaN(parsedSuccess.getTime()) ? parsedSuccess.toLocaleString() : tr('暂无成功时间记录', 'No successful run recorded');
  const shownState = lastState === 'running' && ws.project?.inventory_job?.status === 'failed' ? 'cancelled' : lastState;
  const statusText = statusLabels[shownState] || tr('尚无分析记录', 'No analysis recorded');
  $('inventoryLastAnalysis').textContent = `${tr('上次源码分析成功时间', 'Last successful source analysis')}: ${successText} · ${tr('最近状态', 'Latest status')}: ${statusText}`;
  const task = inventoryBusy() ? ws.analysisRun : ws.analysisOutcome?.owner === ws.project ? ws.analysisOutcome : null;
  const jobStatus = ws.project?.inventory_job?.status;
  const state = task?.state || (['ready', 'discovered', 'incomplete', 'cancelled'].includes(jobStatus) ? jobStatus : 'idle');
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
  const incompleteCount = ws.project?.inventory_incomplete_candidates?.length || ws.project?.analysis?.incomplete_candidates?.length || 0;
  const failedCount = progress?.failed || ws.project?.inventory_job?.failed_count || 0;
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
      ? tr(` · 已处理 ${progress.completed || 0}/${progress.total || 0} 个候选（不完整 ${progress.incomplete || 0}，失败 ${progress.failed || 0}） · 源码块 ${progress.source_chunks_completed || 0}/${progress.source_chunks_total || 0}（请求 ${progress.source_requests || 0}，缓存复用 ${progress.source_cache_hits || 0}，共享等待 ${progress.source_shared_waits || 0}） · 正在分析 ${progress.active || 0} 个${progress.source_eta_seconds != null ? ` · 预计还需约 ${Math.ceil(progress.source_eta_seconds / 60)} 分钟` : progress.eta_seconds != null ? ` · 预计还需约 ${Math.ceil(progress.eta_seconds / 60)} 分钟` : progress.source_chunks_total > 0 && (progress.source_sampled_chunks || 0) < 3 ? ' · 正在收集源码块耗时样本' : ' · 正在估算剩余时间'}`, ` · ${progress.completed || 0}/${progress.total || 0} candidates handled (${progress.incomplete || 0} incomplete, ${progress.failed || 0} failed) · source chunks ${progress.source_chunks_completed || 0}/${progress.source_chunks_total || 0} (requests ${progress.source_requests || 0}, cache reuse ${progress.source_cache_hits || 0}, shared waits ${progress.source_shared_waits || 0}) · analyzing ${progress.active || 0}${progress.active === 1 ? ' candidate' : ' candidates'}${progress.source_eta_seconds != null ? ` · about ${Math.ceil(progress.source_eta_seconds / 60)} min remaining` : progress.eta_seconds != null ? ` · about ${Math.ceil(progress.eta_seconds / 60)} min remaining` : progress.source_chunks_total > 0 && (progress.source_sampled_chunks || 0) < 3 ? ' · collecting source chunk timing samples' : ' · estimating remaining time'}`)
      : '';
  const message = task?.reconnecting ? tr('正在重新连接，等待服务端确认盘点状态…', 'Reconnecting to check inventory status…') : state === 'running' && progress?.stage === 'page_discovery' ? tr('正在发现候选页面…', 'Discovering candidate pages…') : state === 'running' ? (['summarizing', 'merging', 'image_plan'].includes(progress?.stage) ? `${scope}${runningDetail}` : tr(`正在分析源码 · ${scope}${runningDetail}`, `Analyzing source · ${scope}${runningDetail}`))
    : state === 'incomplete' && failedCount && !incompleteCount ? tr(`深度分析未能完成，${failedCount} 个候选失败。请检查下方列表并重新盘点。`, `Analysis incomplete for ${failedCount} candidates. Check the list and retry.`)
    : state === 'incomplete' ? tr(`已返回 ${incompleteCount} 个不完整候选${failedCount ? `，另有 ${failedCount} 个候选失败` : ''}；已读事实和缺失区间见上方列表。`, `${incompleteCount} incomplete candidate(s) returned${failedCount ? `; ${failedCount} candidate(s) failed` : ''}. Verified facts and missing ranges are listed above.`)
    : state === 'cancelled' ? tr(`已中断 · 已完成 ${task?.progress?.completed || 0}/${task?.progress?.total || 0} 个候选，已完成内容已保留。`, `Interrupted · ${task?.progress?.completed || 0}/${task?.progress?.total || 0} candidates complete; completed results were kept.`)
    : state === 'error' ? tr('盘点未完成', 'Inventory did not complete')
    : state === 'discovered' ? discoveryMessage(ws.project)
    : state === 'ready' ? tr('✓ 分析完成', '✓ Analysis complete')
    : ws.project ? tr('尚未盘点。请选择分析范围并启动。', 'Not yet analyzed. Choose a scope and start the inventory.')
    : tr('连接项目后，选择分析范围并启动盘点。', 'Connect a project, choose an analysis scope, and start the inventory.');
  const briefFailed = state === 'ready' && ws.project?.analysis?.design_brief_status === 'failed';
  const titleError = state === 'error' && task.titleError;
  const error = titleError ? tr('未能补全候选标题。请重试，已有盘点结果和编辑内容均已保留。', 'A candidate title could not be filled in. Please retry. Your previous inventory and edits are preserved.')
    : state === 'error' ? [task.error, tr('现有编辑内容仍保留。', 'Existing edits are still available.')].join(' ')
    : task?.stopError ? tr(`停止请求失败：${task.stopError}`, `Stop request failed: ${task.stopError}`)
    : briefFailed ? tr('分析已完成，设计总纲未更新。', 'Analysis complete; the shared design brief was not updated.') : '';
  if (error || !$('inventoryPageChangeNotice').hidden || ['running', 'stopping', 'incomplete'].includes(state)) $('scanSettings').open = true;
  renderSourceTask(message);
  if ($('analysisProgressText').textContent !== message) $('analysisProgressText').textContent = message;
  if ($('briefsAnalysisError').textContent !== error) $('briefsAnalysisError').textContent = error;
  $('retryDesignBriefFromInventory').classList.toggle('hidden', !briefFailed);
  $('stopAnalysis').onclick = async () => {
  const task = ws.analysisRun;
  if (!task || task.state !== 'running') return;
  task.state = 'stopping';
  renderInventoryStatus();
  try {
    await api(`/analyze/jobs/${enc(task.id)}/cancel`, {...json('POST', {}), signal: AbortSignal.timeout(15000)});
    if (task !== ws.analysisRun) return;
    task.state = 'cancelled';
    ws.analysisOutcome = {owner: ws.project, state: 'cancelled', progress: task.progress};
  } catch (error) {
    if (task !== ws.analysisRun) return;
    task.state = 'running';
    task.stopError = userError(error);
    $('briefsAnalysisError').textContent = tr(`未能停止盘点：${userError(error)}`, `Could not stop inventory: ${userError(error)}`);
  }
  renderInventoryStatus();
};

  const pages = ws.project?.pages || [];
  const priorCandidates = pages.length > 0;
  $('briefsAnalyzeLabel').textContent = state === 'running'
    ? (ws.analysisRun?.progress?.stage === 'page_discovery' ? tr('发现中…', 'Discovering…') : tr('分析中…', 'Analyzing…'))
    : priorCandidates || state !== 'idle' ? tr('重新发现候选', 'Rediscover candidates') : tr('发现候选', 'Discover candidates');
  const analysis = ws.project?.analysis;
  const choosing = analysis?.on_demand && !analysis.inventory_confirmed;
  const activeStep = !ws.project ? 'inventoryStepProject'
    : ['running', 'stopping', 'error', 'cancelled'].includes(state) ? 'inventoryStepAnalysis'
      : analysis?.inventory_confirmed ? 'inventoryStepConfirm'
        : priorCandidates || ['ready', 'incomplete', 'discovered'].includes(state) ? 'inventoryStepCandidates'
          : 'inventoryStepAnalysis';
  for (const id of ['inventoryStepProject', 'inventoryStepAnalysis', 'inventoryStepCandidates', 'inventoryStepConfirm']) {
    const step = $(id);
    if (!step) continue;
    if (id === activeStep) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  }
  // Static candidates get their source evidence only after scope confirmation.
  const missing = pages.filter(page => !(choosing && page.confidence === 'discovered') && !inventorySourceEvidence(page).length).length;
  const provisional = pages.length > 0 && pages.every(page => page.confidence === 'discovered');
  const coverage = analysis?.scanned_snippet_count;
  const analyze = $('analyzeBtn');
  const secondary = pages.some(page => page.id && page.selected) && state !== 'error';
  analyze.classList.toggle('quiet', secondary);
  analyze.classList.toggle('primary', !secondary);
  const incompleteCandidates = ws.project?.inventory_incomplete_candidates?.length ? ws.project.inventory_incomplete_candidates
    : analysis?.incomplete_candidates || pages.filter(page => page.analysis_status === 'incomplete');
  const incompleteList = $('inventoryIncompleteCandidates');
  const incompleteRows = incompleteCandidates.map(candidate => {
    const files = candidate.source_coverage?.files || {};
    const readCount = Object.values(files).reduce((total, file) => total + (file.read || []).length, 0);
    const missing = candidate.source_coverage?.missing_ranges || candidate.missing_ranges || [];
    const item = node('li', `${candidate.inventory_position ? `第 ${candidate.inventory_position} 页 · ` : ''}${candidate.title || '未命名页面'} · ${candidate.user_message || '本轮未能完成，暂时无法确认具体原因。'}`);
    if (missing.length) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = tr('查看缺失源码范围', 'Show missing source ranges');
      const evidence = document.createElement('ul');
      for (const range of missing) evidence.append(node('li', `${range.path} [${range.range?.[0]}, ${range.range?.[1]})`));
      details.append(summary, evidence);
      item.append(details);
    }
    if (readCount) item.dataset.readRanges = String(readCount);
    return item;
  });
  // Older inventory runs saved failed statuses on the selectable pages only.
  const failedCandidates = ws.project?.inventory_failed_candidates?.length ? ws.project.inventory_failed_candidates
    : pages.filter(page => page.analysis_status === 'failed');
  const failedRows = failedCandidates.map((candidate, index) => {
    const position = candidate.inventory_position || index + 1;
    const saved = pages.find(page => candidate.stable_key
      ? page.stable_key === candidate.stable_key : page.title === candidate.title);
    return node('li', tr(
      `第 ${position} 页『${candidate.title || '未命名页面'}』：${saved?.retry_user_message || '本轮未能完成，暂时无法确认具体原因。'}`,
      `Page ${position} “${candidate.title || 'Untitled page'}”: ${saved?.retry_user_message || 'This attempt could not be completed.'}`));
  });
  const phaseGapRows = (ws.project?.inventory_gaps || []).map(gap => node('li', gap.kind === 'summary'
    ? tr('部分摘要生成失败，请重新盘点。', 'Some summaries failed. Retry inventory.')
    : tr('出图计划未完成，请重新盘点。', 'The image plan is incomplete. Retry inventory.')));
  incompleteRows.push(...failedRows, ...phaseGapRows);
  if (failedCount && !failedRows.length) incompleteRows.push(node('li', tr(`${failedCount} 个候选分析失败。`, `${failedCount} candidate(s) failed analysis.`)));
  const clean = state === 'ready' && pages.length > 0 && !missing && !incompleteRows.length;
  const awaitingScope = (clean && choosing) || (state === 'discovered' && pages.length > 0);
  const ready = clean && !awaitingScope && !provisional;
  incompleteList.replaceChildren(...incompleteRows);
  incompleteList.hidden = incompleteRows.length === 0;
  const legacyNotice = analysis?.inventory_legacy_notice;
  const mark = $('inventorySummaryMark');
  const tone = awaitingScope || (legacyNotice && !incompleteRows.length) ? 'neutral' : ready ? 'ready'
    : ['error', 'ready', 'incomplete'].includes(state) ? 'attention' : 'idle';
  $('inventorySummaryPanel').dataset.state = mark.dataset.state = tone;
  views.delivery.implementationText(mark.id, awaitingScope ? tr('待选范围', 'Select scope')
    : state === 'incomplete' ? tr('部分完成', 'Partially complete')
    : state === 'ready' ? (ready ? tr('分析完成', 'Analysis complete') : pages.length ? tr('结果需核对', 'Results need verification') : tr('无可用候选', 'No usable candidates'))
      : state === 'running' ? tr('分析中', 'Analyzing')
        : state === 'cancelled' ? tr('已中断', 'Interrupted')
          : state === 'error' ? tr('未完成', 'Not complete') : tr('待分析', 'Not analyzed'));
  if (state === 'ready' && !ready) views.delivery.implementationText('analysisProgressText', mark.textContent);
  $('inventorySummaryPanel').hidden = !ws.project;
  const analyzedScope = analysis?.scope === 'single' && analysis.target_page
    ? tr(`目标页面：${analysis.target_page}。`, `Target page: ${analysis.target_page}.`)
    : analysis?.scope === 'full' ? tr('全站', 'Whole site') : '';
  const lead = [analysis?.scope === 'single' || Number.isInteger(coverage) ? analyzedScope : '', legacyNotice || '',
    Number.isInteger(coverage) && coverage >= 0 ? tr(`覆盖 ${coverage} 个文件片段。`, `Covered ${coverage} file excerpts.`) : '',
    missing ? tr(`${missing} 项缺少源码证据`, `${missing} missing source evidence`) : '',
    provisional && !awaitingScope ? tr('源码待核查', 'Source check pending') : ''
  ].filter(Boolean).join(' · ');
  const coverageAvailable = state === 'ready' || state === 'incomplete' || Boolean(analyzedScope || Number.isInteger(coverage));
  const priorCoverage = coverageAvailable && (state === 'running' || state === 'error');
  views.delivery.implementationText('inventorySummaryLead', coverageAvailable
    ? `${priorCoverage ? tr('以下为已保存的分析覆盖信息。', 'Showing previously saved coverage. ') : ''}${lead}`
    : '');
  $('inventorySummaryLead').hidden = !lead;
  const resultLine = $('inventoryResultLine');
  resultLine.hidden = !pages.length || awaitingScope || !provisional && !['running', 'error'].includes(state);
  resultLine.dataset.state = ready ? 'ready' : 'neutral';
  views.delivery.implementationText(resultLine.id, awaitingScope
    ? tr('待确认范围', 'Awaiting scope confirmation')
    : pages.length ? (provisional ? tr(`已发现 ${pages.length} 个候选，源码核查尚未完成。`, `Found ${pages.length} candidates. Source verification is pending.`)
    : state === 'running' || state === 'error' ? tr(`当前显示已有的 ${pages.length} 个候选，不代表本次分析已完成。`, `Showing ${pages.length} existing candidates; this does not indicate that the current scan finished.`)
      : tr(`共 ${pages.length} 个可选项。${missing ? `其中 ${missing} 个缺少可核查的源码证据。` : ''}`, `${pages.length} representative template candidates.${missing ? ` ${missing} lack verifiable source evidence.` : ''}`)) : '');
  const hasDetails = Boolean((pages.length || state === 'ready') && $('analysisSummary').textContent.trim());
  renderInventoryNext();
  $('inventorySummaryToggle').classList.toggle('hidden', !hasDetails);
  if (!hasDetails) toggleInventorySummary(false);
}
function filteredInventoryPages() {
  const query = $('inventorySearch').value.trim().toLocaleLowerCase();
  const category = ws.inventoryCategory || 'page';
  const matches = new Set([...$('pageList').querySelectorAll('.inventory-type')]
    .filter(row => row.dataset.search.includes(query)).map(row => row.dataset.pageId));
  return (ws.project?.pages || []).filter(page => page.id && activeCandidate(page) &&
    (query ? matches.has(page.id) : category === 'all' || (page.category || 'page') === category));
}
function renderPageSelectionActions() {
  const button = $('selectAllPageTypes');
  if (!button) return;
  const selectable = filteredInventoryPages();
  const selectAll = selectable.some(page => !page.selected);
  const group = $('inventorySearch').value.trim() ? tr('搜索结果', 'search results')
    : (ws.inventoryCategory || 'page') === 'page' && legacyInventory(ws.project?.pages)
      ? tr('上次结果', 'previous results') : categoryLabels()[ws.inventoryCategory || 'page'];
  button.textContent = ws.pageSelectionBusy ? tr('正在更新选择…', 'Updating selection…')
    : selectAll ? tr(`全选${group}（${selectable.length}）`, `Select ${group} (${selectable.length})`)
      : tr(`取消全选${group}`, `Clear ${group}`);
  button.disabled = currentAnalysisScope() === 'single' || !selectable.length || ws.pageSelectionBusy || selectionLocked() || ws.analysisAdding || ws.sharedBriefBusy;
}
$('selectAllPageTypes').onclick = async () => {
  if (!ws.project || ws.pageSelectionBusy || selectionLocked() || ws.sharedBriefBusy) return;
  const id = ws.project.id;
  const selectable = filteredInventoryPages();
  const select = selectable.some(page => !page.selected);
  const targets = selectable.filter(page => Boolean(page.selected) !== select);
  if (!targets.length) return;
  let failure = false;
  ws.pageSelectionBusy = true;
  setSelectionStatus(tr(`正在批量保存选择（${targets.length} 个）…`, `Saving selection (${targets.length} items)…`));
  views.briefs.renderPages();
  views.workspace.renderAvailability();
  try {
    await savePageSelection(id, targets.map(page => page.id), select);
    if (ws.project?.id !== id) return;
    for (const page of targets) {
      page.selected = select;
      if (select) ws.designQueuePageIds.add(page.id);
      else ws.designQueuePageIds.delete(page.id);
      ws.designQueueKnownPageIds.add(page.id);
    }
  } catch (error) {
    failure = true;
    if (ws.project?.id === id) setSelectionStatus(tr(`未能批量保存内容单元选择：${userError(error)}`, `Could not save content-unit selections: ${userError(error)}`));
  } finally {
    ws.pageSelectionBusy = false;
    if (ws.project?.id === id) {
      ws.overviewPageCount = ws.project.pages.filter(page => page.selected).length;
      ws.overview = ws.overviewPageCount > 1;
      if (!failure) setSelectionStatus('');
    }
    views.briefs.renderPages();
    views.design.renderDesignTargets();
    views.delivery.renderHandoff();
    views.workspace.renderAvailability();
  }
};

$('manualCandidate').onclick = openPageDialog;
$('analyzeBtn').onclick = async () => {
  if (!ws.project || $('analyzeBtn').disabled || ws.analysisRun || ws.briefWrite || ws.analysisAdding) return;
  const scope = currentAnalysisScope();
  const target = scope === 'single' ? $('targetPage').value.trim() : '';
  const showError = error => {
    ws.analysisOutcome = {owner: ws.project, state: 'error', error};
    renderInventoryStatus();
  };
  if (scope === 'single' && (!target || !$('analysisNotes').value.trim())) {
    showError(tr('请填写目标内容单元及改版描述。', 'Enter both the target page and the redesign goal.'));
    $('analysisNotes').closest('details').open = true;
    $(target ? 'analysisNotes' : 'targetPage').focus();
    return;
  }
  if (ws.sharedBriefDrafts.has(ws.project.id) || ws.project.pages.some(page => briefDrafts.has(briefKey(ws.project.id, page.id)))) {
    showError(tr('请先保存未完成的文档修改，再启动盘点。', 'Save your unsaved brief changes before starting the inventory.'));
    return;
  }
  if ($('pageList').querySelector('[aria-busy="true"]')) {
    showError(tr('请等待内容单元选择保存。', 'Wait for the content-unit selection to finish saving.'));
    return;
  }
  if (!await frontloomConfirm(tr('将筛选出的源码路径、代码片段与本次分析要求发送给已配置的文本模型？', 'Send selected source paths, code excerpts, and your instructions to the configured text provider?'))) return;
  const id = ws.project.id;
  const previousPages = ws.project.pages.filter(page => page.id && views.design.pageDesigns(page.id).length)
    .map(page => ({id: page.id, title: page.title}));
  const task = {id, scope, target, state: 'running', progress: {stage: 'page_discovery'}};
  ws.analysisRun = task;
  ws.analysisOutcome = undefined;
  views.briefs.renderPages();
  views.workspace.renderAvailability();
  renderInventoryStatus();
  try {
    await api('/analyze/jobs', {
      ...json('POST', {project_id: id, scope_version: ws.project.analysis?.scope_version ?? null, discovery_only: true, scope, target_page: target, instructions: $('analysisNotes').value, language: ws.language}),
      signal: AbortSignal.timeout(30000),
    }, 'text');
  } catch (error) {
    if (ws.analysisRun === task) {
      ws.analysisRun = undefined;
      ws.analysisOutcome = {owner: ws.project, state: 'error', error: userError(error), disconnected: !error.status};
      views.workspace.renderWorkspace();
    }
    return;
  }
  await watchInventory(task, previousPages);
};

let loadingClock;
function renderSourceTask(message) {
  const project = ws.project;
  const task = inventoryBusy() ? ws.analysisRun : null;
  const reading = ws.projectConnecting || (!project && ws.specStartup === 'loading');
  const outcome = project && ws.analysisOutcome?.owner === project ? ws.analysisOutcome : null;
  const disconnected = !task && outcome?.disconnected;
  const scratch = project?.source_mode === 'scratch';
  const pending = sourcePending();
  const failed = !task && ['incomplete', 'error', 'cancelled'].includes(outcome?.state);
  const next = project?.analysis?.design_brief?.trim() ? tr('请继续编写页面简报。', 'Continue with page briefs.') : tr('请先生成或填写共享方向。', 'Set the shared direction first.');
  const selected = project?.pages.filter(p => p.selected) || [];
  const completed = selected.filter(p => p.analysis_status === 'ready').length;
  const partial = pending && selected.length ? tr(`已核查 ${completed}/${selected.length} 页。`, `${completed}/${selected.length} pages checked. `) : '';
  const detail = message || $('analysisProgressText').textContent;
  $('specTask').dataset.state = reading || task ? 'busy' : disconnected || failed || (pending && project?.analysis?.inventory_confirmed !== false) ? 'warning' : 'ready';
  $('sourcePreparation').textContent = reading ? tr('正在读取项目和已保存的文档，读取完成后即可操作。', 'Loading project and saved briefs…')
    : !project ? tr('请先接入项目。', 'Connect a project first.')
    : scratch ? tr('根据项目描述设计，无需核查源码。', 'No source check required. ') + (project.analysis?.inventory_confirmed === false ? tr('请先确认页面范围。', 'Confirm scope first.') : next)
    : task ? [tr('正在核查源码', 'Checking source'), detail, task.stopError, tr('完成后解锁文档操作。', 'Editing unlocks when complete.')].filter(Boolean).join(' · ')
    : disconnected ? outcome.error
    : project.analysis?.inventory_confirmed === false ? tr('请返回盘点确认页面范围。', 'Confirm page scope in Inventory.')
    : pending || failed ? [partial, outcome?.error, tr('核查未完成，请重试或调整范围。', 'Source check incomplete. Retry or adjust scope.')].filter(Boolean).join(' ')
    : !project.analysis?.inventory_confirmed ? tr('请返回盘点确认范围。', 'Confirm scope in Inventory.')
    : '';
  if (reading && !loadingClock) {
    const start = Date.now();
    loadingClock = setInterval(() => {
      const elapsed = Math.floor((Date.now() - start) / 1000);
      $('specElapsed').textContent = tr(`已等待 ${elapsed} 秒`, `${elapsed}s elapsed`);
    }, 1000);
  } else if (!reading) {
    clearInterval(loadingClock);
    loadingClock = undefined;
    if (!task) $('specElapsed').textContent = '';
  }
  $('refreshSource').hidden = !task && !disconnected && !failed && (!pending || project?.analysis?.inventory_confirmed === false);
  $('refreshSource').textContent = disconnected ? tr('重连', 'Reconnect') : tr('刷新状态', 'Refresh status');
  $('reconnectInventory').hidden = !disconnected;
  $('cancelSource').hidden = !task && !disconnected;
  $('cancelSource').disabled = task?.state === 'stopping';
  $('retrySource').hidden = Boolean(scratch || task || disconnected || project?.analysis?.inventory_confirmed === false || !(failed || pending));
 $('retrySource').textContent = tr('补跑未完成页', 'Retry unfinished pages');
 $('retrySource').disabled = Boolean(project?.pages?.some(page => page.selected &&
   page.retry_reason_category === 'auth_or_provider_config' && (page.retry_attempts || 0) >= 2));
}
const inventoryRead = path => api(path, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
$('refreshSource').onclick = $('reconnectInventory').onclick = () => {
  if (!ws.project) return;
  const previous = ws.analysisRun;
  clearInterval(previous?.timer);
  ws.analysisRun = {id: ws.project.id, state: 'running', scope: previous?.scope || ws.project.inventory_job?.scope,
    progress: previous?.progress, started: previous?.started, previousPages: previous?.previousPages};
  views.workspace.renderAvailability();
  watchInventory(ws.analysisRun);
};
$('cancelSource').onclick = () => {
  if (!inventoryBusy()) $('refreshSource').click();
  $('stopAnalysis').click();
};
$('retrySource').onclick = async () => {
  const project = ws.project;
  if (!project) return;
  const retryPages = (project.pages || []).filter(page => page.id && page.selected &&
    (page.analysis_status !== 'ready' || page.retry_reason_category));
  if (retryPages.length && project.analysis?.inventory_confirmed) {
    if (!await frontloomConfirm(tr(`将只补跑 ${retryPages.length} 个未完成页面，已完成结果会保留。`,
      `Retry only ${retryPages.length} unfinished pages; completed results will be kept.`))) return;
    const task = {id: project.id, state: 'running', scope: 'selected', progress: {stage: 'page_analysis'}};
    ws.analysisRun = task;
    ws.analysisOutcome = undefined;
    renderInventoryStatus();
    try {
      await api('/analyze/jobs', {...json('POST', {
        project_id: project.id, scope_version: project.analysis.scope_version,
        retry_page_ids: retryPages.map(page => page.id), scope: project.analysis.scope || 'full', language: ws.language,
      }), signal: AbortSignal.timeout(30000)}, 'text');
      await watchInventory(task);
    } catch (error) {
      ws.analysisRun = undefined;
      ws.analysisOutcome = {owner: project, state: 'error', error: userError(error)};
      renderInventoryStatus();
    }
    return;
  }
  location.hash = 'inventory';
  if (project.analysis?.on_demand) $('confirmInventoryScope').click();
  else $('analyzeBtn').click();
};
async function watchInventory(task, previousPages = task.previousPages || []) {
  task.previousPages = previousPages;
  const {id} = task;
  const current = () => ws.analysisRun === task && ws.project?.id === id;
  const started = task.started ??= Date.now();
  let lastChange = started, signature, failures = 0;
  const timer = task.timer = setInterval(() => {
    if (!current()) return;
    const start = task.progress?.started_at || started / 1000;
    const elapsed = Math.max(0, Math.floor(Date.now() / 1000 - start));
    $('specElapsed').textContent = $('briefsElapsed').textContent = tr(`已等待 ${elapsed} 秒`, `${elapsed}s elapsed`);
  }, 1000);
  try {
    while (current()) {
      if (Date.now() - lastChange >= 300000 || Date.now() - started >= 1920000) {
        throw new UserError(tr('核查长时间未更新，请重连确认后台状态。', 'No recent progress. Reconnect to check status.'));
      }
      let job;
      try {
        job = await inventoryRead(`/analyze/jobs/${enc(id)}`);
        if (!job.status) throw new Error('Missing inventory status');
        const p = job.progress || {};
        const next = JSON.stringify([job.candidate_key, job.candidate_count, p.stage, p.completed, p.source_chunks_completed, p.source_requests, p.summary_completed, p.merge_round, p.image_plan_completed]);
        if (next !== signature) lastChange = Date.now();
        signature = next;
        task.progress = job.progress || task.progress;
        if (!current()) return;
        if (job.status === 'cancelled') {
          task.state = 'cancelled';
          ws.analysisOutcome = {owner: ws.project, state: 'cancelled', progress: task.progress};
          break;
        }
        if (job.status !== 'running') break;
        if (job.candidate_count !== ws.project.pages.length || job.candidate_key !== ws.project.inventory_job?.candidate_key) {
          const data = await inventoryRead(`/projects/${enc(id)}`);
          if (data.id !== id) throw new Error('Invalid project');
          if (current()) views.workspace.openProject(data);
        }
        failures = 0;
        task.reconnecting = false;
      } catch {
        if (!current()) return;
        if (++failures >= 4) throw new UserError(tr('连续四次无法获取进度，后台可能仍在运行，请重连。', 'Four failed checks. Reconnect to check the job.'));
        task.reconnecting = true;
      }
      renderInventoryStatus();
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (current()) {
      const data = await inventoryRead(`/projects/${enc(id)}`);
      if (data.id !== id || data.inventory_job?.status === 'running') throw new UserError(tr('请重连核对任务状态。', 'Reconnect to check status.'));
      if (current()) {
        const newPageIds = new Set((data.pages || []).map(page => page.id));
        const removedPages = previousPages.filter(page => page.id && !newPageIds.has(page.id));
        const pageChangeNotice = $('inventoryPageChangeNotice');
        pageChangeNotice.hidden = removedPages.length === 0;
        pageChangeNotice.textContent = removedPages.length
          ? tr(`内容单元列表已更新。以下旧内容单元稿将转入「未关联的历史设计稿」归档区：${removedPages.map(page => page.title).join('、')}。`, `The content-unit list changed. Designs for these previous content units will move to “Unlinked historical designs”: ${removedPages.map(page => page.title).join(', ')}.`)
          : '';
        views.workspace.openProject(data);
      }
    }
  } catch (error) {
    if (current()) ws.analysisOutcome = {owner: ws.project, state: 'error', disconnected: true, error: userError(error)};
  } finally {
    clearInterval(timer);
    if (current()) {
      $('briefsElapsed').textContent = '';
      ws.analysisRun = undefined;
      views.workspace.renderWorkspace();
    }
    views.workspace.renderAvailability();
    if (!$('analyzeBtn').disabled && ws.project?.id === id && document.body.dataset.workspaceStage === 'inventory' && document.activeElement === document.body) $('analyzeBtn').focus({preventScroll: true});
  }
}
function syncPageFields() {
  const child = $('pageCategory').value !== 'page';
  for (const field of [$('pageParent'), $('pageTrigger')]) {
    field.required = child;
    field.closest('label').hidden = !child;
  }
}
function openPageDialog() {
  $('addPageForm').reset();
  $('pageError').textContent = '';
  const parents = ws.project.pages.filter(p => p.id && (!p.category || p.category === 'page'));
  $('pageParent').replaceChildren(...parents.map(p => new Option([p.title, p.path].filter(Boolean).join(' · '), p.id)));
  for (const option of $('pageCategory').options) option.disabled = option.value !== 'page' && !parents.length;
  syncPageFields();
  $('pageDialog').showModal();
}
$('pageCategory').onchange = syncPageFields;
$('rangeAddPage').onclick = $('addPageBtn').onclick = openPageDialog;
$('pageDialog').addEventListener('close', () => {
  if (!$('addPageBtn').disabled && document.activeElement === document.body) $('addPageBtn').focus();
});
$('addPageForm').onsubmit = event => {
  event.preventDefault();
  if (!ws.project || inventoryBusy() || ws.analysisAdding) return;
  const owner = ws.project;
  ws.analysisAdding = true;
  views.workspace.renderAvailability();
  run(event.submitter, async () => {
    try {
      const category = $('pageCategory').value;
      const page = await api('/pages', json('POST', {
        project_id: owner.id, title: $('pageTitle').value.trim(), path: $('pagePath').value, description: $('pagePurpose').value,
        category, ...(category === 'page' ? {} : {parent_id: $('pageParent').value, trigger: $('pageTrigger').value.trim()}),
      }));
      if (ws.project?.id !== owner.id) return;
      if (ws.project.analysis) ws.project.analysis.scope_version = page.scope_version;
      ws.project.pages.push(page);
      ws.inventoryCategory = category;
      $('inventorySearch').value = '';
      ws.inventoryExpanded = true;
      if (ws.project.analysis) ws.project.analysis.inventory_confirmed = false;
      if (views.workspace.scratchProject()) {
        ws.project.analysis.inventory_confirmed = false;
        ws.project.plan_run = null;
        location.hash = 'inventory';
      }
      if (page.selected) ws.designQueuePageIds.add(page.id);
      ws.designQueueKnownPageIds.add(page.id);
      briefFocus.set(owner.id, page.id);
      $('pageDialog').close();
      $('addPageForm').reset();
      updateBriefsDocumentView('page');
      views.workspace.renderWorkspace();
      $('briefsMarkdown')?.focus();
    } finally {
      ws.analysisAdding = false;
    }
  }, $('pageError'));
};

export {briefDrafts, briefFocus, pageBriefGenerating, pageBriefBatchReports, briefKey,
  renderPageIdentity, currentAnalysisScope, filterInventoryHistory, syncInventoryDraft, inventoryEvidenceOpen, inventoryBriefErrors,
  lastInventoryProjectKey, openInventoryBrief, showInventoryDraft,
  inventoryTitle, renderInventoryOverview, updateBriefsInventoryFilter, updateBriefsDocumentView,
  renderBriefsPreview, planActive, imagePlanFor, planMessage, renderInventoryNext,
  specPageState, chooseSpecPage, renderBriefsNext, selectionLocked, sourcePending,
  inventoryBusy, updateAnalysisScope, inventorySourceEvidence, inventoryEmptyMessage,
  renderInventoryStatus, renderPageSelectionActions, watchInventory};

import {$, ws, UserError, userError, relayReady, notice, tr, enc, json, api, frontloomConfirm, frontloomChoiceDialog, node, views} from './core.js?v=136';
import {briefDrafts, briefFocus, pageBriefGenerating, pageBriefBatchReports, briefKey,
  inventoryEvidenceOpen, inventoryBriefErrors, openInventoryBrief, showInventoryDraft,
  renderInventoryOverview, updateBriefsInventoryFilter, updateBriefsDocumentView,
  renderBriefsPreview, renderInventoryNext, chooseSpecPage, renderBriefsNext,
  selectionLocked, sourcePending, inventoryBusy, inventorySourceEvidence,
  inventoryTitle, inventoryEmptyMessage, currentAnalysisScope, syncInventoryDraft, planActive, renderPageIdentity} from './inventory.js?v=136';

const inventoryBriefNotices = new Map();

function isScratchProject() {
  return Boolean(views.workspace?.scratchProject?.() || ws.project?.source_mode === 'scratch');
}
function isSourceUnreadable() {
  if (!ws.project || isScratchProject()) return false;
  return views.workspace?.projectSourceState?.(ws.project) === 'unreadable';
}
function isUnboundManualPage(page) {
  return Boolean(
    page && page.priority === 'manual'
    && !String(page.path || '').trim()
    && !(page.sources?.length)
    && !(page.evidence?.length)
    && !(page.evidence_refs?.length)
  );
}
function isManualOrLegacyBrief(page) {
  return Boolean(page?.document?.trim()) && page.document_origin !== 'ai';
}
function briefSourceBlocked(page) {
  const project = ws.project;
  if (!project || isScratchProject() || !project.analysis?.on_demand) return false;
  if (!project.analysis.inventory_confirmed) return true;
  if (!page) return false;
  if (isUnboundManualPage(page)) return false;
  if (page.analysis_status === 'failed' || page.analysis_status === 'incomplete') return false;
  return page.analysis_status !== 'ready';
}
function specMutexReason() {
  if (!ws.project) return tr('尚未连接项目。', 'No project connected.');
  if (ws.projectConnecting) return tr('正在读取项目，请稍候。', 'Loading project…');
  if (planActive(ws.project.plan_run) || ws.submittingPlan || ws.watchingPlan?.unknown) {
    return tr('批量出图运行中，请等待完成或先停止出图后再更新简报。', 'Batch image generation is running. Wait or stop it before updating briefs.');
  }
  if (ws.implementationBusy) {
    return tr('实现方案生成或写入进行中，请等待完成后再更新简报。', 'Implementation generation or write-back is running. Wait for it to finish before updating briefs.');
  }
  if (inventoryBusy()) {
    return tr('源码分析进行中，请等待完成后再更新简报。', 'Source analysis is running. Wait for it to finish.');
  }
  if (ws.generating || ws.sharedBriefBusy || ws.pageSelectionBusy || ws.analysisAdding) {
    return tr('请等待当前操作完成后再重新生成简报。', 'Wait for the current operation to finish before regenerating briefs.');
  }
  return '';
}
function hasApprovedDesign(page) {
  if (!page?.id) return false;
  const versions = views.design?.pageDesigns?.(page.id) || [];
  const latest = versions.at(-1);
  return Boolean(latest && views.design?.isCurrentApproval?.(latest));
}
function hasReadyImplementation() {
  return Boolean(ws.implementation && ws.implementation.projectId === ws.project?.id && !ws.implementation.invalid);
}

function directionShortcut(button, needed, pageId, batch = false) {
  button.hidden = !needed || sharedDirectionReady();
  button.textContent = ws.sharedBriefDrafts.has(ws.project?.id) ? tr('去保存修改', 'Save changes')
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
  const target = pageId ? $('briefsEditor').querySelector('[data-draft-brief]') : $('draftMissingPageBriefs');
  const fallback = $('specHeading');
  const focus = target?.getClientRects().length ? (target.disabled ? target.parentElement : target) : fallback;
  if (!focus) return;
  if (focus === target?.parentElement) focus.tabIndex = -1;
  focus.scrollIntoView({block: 'center'});
  focus.focus({preventScroll: true});
};

function updateBriefsSelection() {
  const count = ws.project?.pages.filter(page => page.selected).length || 0;
  const total = ws.project?.pages.length || 0;
  const text = total ? tr(`共 ${total} 个候选，已选 ${count} 个`, `${count} of ${total} candidates selected`) : '';
  if ($('briefsSelectedCount').textContent !== text) $('briefsSelectedCount').textContent = text;
  renderInventoryNext();
  updateBriefsInventoryFilter();
}
function draftBlock(page, {allowExisting = false, allowDirty = false} = {}) {
  if (!page?.selected) return tr('未入选', 'Not selected');
  if (ws.project?.brief_jobs?.[page.id]?.status === 'running') return tr('后台起草中', 'Drafting');
  if (!allowExisting && page.document?.trim()) return tr('已有简报', 'Already saved');
  if (!allowDirty && briefDrafts.has(briefKey(ws.project.id, page.id))) return tr('有未保存草稿', 'Unsaved draft');
  if (ws.project.analysis?.inventory_confirmed === false) return tr('请先确认范围', 'Confirm scope first');
  if (isSourceUnreadable()) return tr('项目源码目录不可读', 'Project source directory unreadable');
  if (briefSourceBlocked(page)) return tr('源码未就绪', 'Source pending');
  if (!sharedDirectionReady()) return tr('请先保存共享方向', 'Save shared direction first');
  if (!(ws.config?.ai_configured || relayReady('text'))) return tr('文本模型未就绪', 'Text model unavailable');
  return '';
}
function specBatchPages() {
  const selected = ws.project?.pages.filter(page => page.id && page.selected) || [];
  const missing = selected.filter(page => !page.document?.trim());
  const saved = selected.filter(page => Boolean(page.document?.trim()));
  const eligibleMissing = missing.filter(page => !draftBlock(page));
  const eligibleAll = selected.filter(page => !draftBlock(page, {allowExisting: true}));
  return {selected, missing, saved, eligible: eligibleMissing, eligibleAll};
}
$('headerToggle').onclick = event => {
  const button = event.currentTarget;
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
};
function sharedDirectionReady() {
  return Boolean(ws.project?.analysis?.design_brief?.trim()) && !ws.sharedBriefDrafts.has(ws.project.id);
}
function briefReceiptText(result, {hadExisting, scratch, unbound}) {
  const restoreHint = hadExisting && result.previous_document
    ? tr('，不满意可点「恢复上一版」。', '. Click “Restore previous version” to undo.')
    : tr('。', '.');
  if (scratch) {
    return hadExisting
      ? tr('已重新生成本页简报', 'Page brief regenerated') + restoreHint
      : tr('已起草并保存本页简报，请复核。', 'Page brief drafted and saved. Please review.');
  }
  if (unbound || result.no_source_bound) {
    return tr('此单元未绑定源码，已按共享方向与页面说明重新生成。', 'This unit has no bound source; regenerated from shared direction and page description.');
  }
  const changedCount = Array.isArray(result.changed_files) ? result.changed_files.length : 0;
  if (result.source_refreshed && changedCount > 0) {
    return tr(`已重读 ${changedCount} 个变更文件并更新简报`, `Re-read ${changedCount} changed source file(s) and updated brief`) + restoreHint;
  }
  if (hadExisting) {
    return tr('源码未变化，已基于当前代码证据与共享方向重新生成简报。', 'Source unchanged; regenerated brief from current source evidence and shared direction.');
  }
  return tr('已基于当前代码证据与共享方向起草并保存简报，请复核。', 'Drafted and saved from current source evidence and shared direction. Please review.');
}
async function confirmBriefGeneration({isBatch, isRegenerate, targets, unsavedPages = [], manualPages = [], approvedPages = [], hasImplementation = false, sharedStale = false, scratch = false}) {
  const warnings = [];
  if (!isBatch && unsavedPages.length) {
    warnings.push({
      tone: 'danger',
      text: tr('当前编辑框有未保存修改，继续重新生成将丢弃这些未保存内容（如需保留请先取消并保存）。', 'You have unsaved edits in the editor. Continuing will discard them (cancel and save first to keep them).'),
    });
  } else if (isBatch && unsavedPages.length) {
    warnings.push({
      tone: 'warning',
      text: tr(`${unsavedPages.length} 个页面有未保存草稿，本次将自动跳过以防丢失。`, `${unsavedPages.length} page(s) have unsaved drafts and will be skipped automatically.`),
    });
  }
  if (isRegenerate) {
    if (!isBatch && manualPages.length) {
      warnings.push({
        tone: 'warning',
        text: tr('本页包含人工编辑内容。覆盖前会自动备份当前版本，完成后可随时点击「恢复上一版」找回。', 'This page contains manual edits. The current version will be backed up automatically and can be restored anytime.'),
      });
    } else if (!isBatch) {
      warnings.push({
        tone: 'info',
        text: tr('覆盖前会自动备份当前版本，完成后可随时点击「恢复上一版」找回。', 'The current version will be backed up automatically and can be restored anytime.'),
      });
    } else if (manualPages.length) {
      const sample = manualPages.slice(0, 3).map(p => p.title).join(tr('、', ', ')) + (manualPages.length > 3 ? tr(' 等', '…') : '');
      warnings.push({
        tone: 'warning',
        text: tr(`其中 ${manualPages.length} 个页面含人工编辑内容（如：${sample}），覆盖前均会自动备份。`, `${manualPages.length} page(s) contain manual edits (e.g. ${sample}). Current versions will be backed up automatically.`),
      });
    }
  }
  if (approvedPages.length) {
    warnings.push({
      tone: 'info',
      text: tr(`更新简报不会删除历史设计稿；这 ${approvedPages.length} 个页面的已批准设计稿将自动转为「待复审」，其余未改动页面不受影响。`, `Existing designs are kept; approved designs for ${approvedPages.length} page(s) will move to “Needs review”, leaving untouched pages unaffected.`),
    });
  }
  if (hasImplementation) {
    warnings.push({
      tone: 'info',
      text: tr('更新简报后，已有实现方案需在设计复审完成后重新准备。', 'After updating briefs, the existing implementation proposal must be prepared again once designs are re-approved.'),
    });
  }
  if (sharedStale && !scratch) {
    warnings.push({
      tone: 'info',
      text: tr('检测到项目源码有变更；如本次代码改动涉及全局视觉或共享规范，建议先核对或刷新「① 共享方向」。', 'Project source changes were detected. If they affect shared tokens or global styles, review or refresh “① Shared direction” as well.'),
    });
  }

  const modes = isRegenerate ? (scratch ? [
    {
      value: 'rewrite',
      label: tr('按最新共享方向重写（推荐）', 'Rewrite from latest shared direction (recommended)'),
      description: tr('基于当前共享方向与页面目标重新组织整份简报。', 'Reorganize the entire brief from the current shared direction and page goal.'),
    },
    {
      value: 'refine',
      label: tr('保留手稿要点精修', 'Refine keeping manual points'),
      description: tr('尽量保留你手动编写的要点，按共享方向润色与补全结构。', 'Preserve your manually written points while polishing and completing the structure.'),
    },
  ] : [
    {
      value: 'rewrite',
      label: tr('按最新代码重写（推荐）', 'Rewrite from latest code (recommended)'),
      description: tr('先核对并重读最新源码，以当前代码事实与共享方向为主体重写简报；彻底消除过时描述。', 'Check and re-read changed source files first, then rewrite the brief from current code facts and shared direction.'),
    },
    {
      value: 'refine',
      label: tr('在现有简报基础上同步更新', 'Sync updates onto existing brief'),
      description: tr('先重读最新源码，尽量保留你手动补充的业务说明和设计要求，仅同步代码变化部分。', 'Re-read changed source files while preserving your manual business notes and syncing only what changed.'),
    },
  ]) : [];

  const defaultMode = isRegenerate
    ? (scratch && manualPages.length > 0 ? 'refine' : 'rewrite')
    : 'rewrite';

  const title = isBatch
    ? (isRegenerate
      ? tr(`批量重新生成全部（${targets.length} 页）`, `Regenerate all (${targets.length} pages)`)
      : tr(`批量生成 ${targets.length} 份缺失简报`, `Draft ${targets.length} missing briefs`))
    : (isRegenerate
      ? tr('重新生成本页简报', 'Regenerate this page brief')
      : tr('起草本页简报', 'Draft this page brief'));

  const message = isBatch
    ? (scratch
      ? tr(`将向已配置的文本模型发送 ${targets.length} 个页面的需求与共享方向，并保存生成的简报。`, `Send requirements and shared direction for ${targets.length} pages to the text model and save the briefs.`)
      : tr(`将先核对最新源码（仅重读变更文件），再为 ${targets.length} 个页面生成并保存简报。`, `Check latest source (re-reading changed files only) and generate briefs for ${targets.length} pages.`))
    : (scratch
      ? tr('将向已配置的文本模型发送本页需求与共享方向，并保存生成的简报。', 'Send this page’s requirements and shared direction to the text model and save the brief.')
      : tr('将先核对并增量重读本页最新源码，再生成并保存简报。', 'Check and incrementally re-read latest source for this page, then generate and save the brief.'));

  const checkbox = isBatch && isRegenerate && manualPages.length > 0
    ? {label: tr(`跳过这 ${manualPages.length} 个已人工编辑的页面`, `Skip these ${manualPages.length} manually edited page(s)`), checked: false}
    : null;

  if (typeof frontloomChoiceDialog === 'function') {
    const choice = await frontloomChoiceDialog({
      title,
      message,
      modes,
      defaultMode,
      warnings,
      checkbox,
      confirmText: isRegenerate ? tr('确认重新生成', 'Regenerate') : tr('确认生成', 'Generate'),
    });
    return choice?.confirmed ? {mode: choice.mode || defaultMode, skipManual: Boolean(choice.checked)} : null;
  }
  const summary = [message, ...warnings.map(item => item.text)].filter(Boolean).join('\n\n');
  const ok = await frontloomConfirm(summary);
  return ok ? {mode: defaultMode, skipManual: false} : null;
}

function renderPageBriefBatch() {
  const missingBtn = $('draftMissingPageBriefs');
  const regenBtn = $('regenerateAllPageBriefs');
  const approveBtn = $('approveAllPageBriefs');
  const retry = $('specRetryBatch');
  const sourceRecovery = $('specSourceRecoveryLink');
  const {selected, missing, saved, eligible, eligibleAll} = specBatchPages();
  const report = pageBriefBatchReports.get(ws.project?.id);
  const textReady = Boolean(ws.config?.ai_configured || relayReady('text'));
  const sharedReady = sharedDirectionReady();
  const selectedCount = selected.length;
  directionShortcut($('batchDirection'), eligible.length, undefined, true);
  const scratch = isScratchProject();
  const unreadable = isSourceUnreadable();
  const mutexReason = specMutexReason();
  $('specBatchActions').hidden = selectedCount <= 1;
  const blocked = Boolean(!ws.project || mutexReason || ws.pageBriefBatchBusy || ws.briefWrite || unreadable);
  const hasPages = selectedCount > 0;

  const runningMissing = ws.pageBriefBatchBusy && ws.pageBriefBatchMode === 'missing';
  const runningAll = ws.pageBriefBatchBusy && ws.pageBriefBatchMode === 'all';
  missingBtn.hidden = (!missing.length && !runningMissing) || runningAll;
  missingBtn.disabled = Boolean(blocked || !eligible.length || !textReady || !sharedReady);
  views.delivery.implementationText(missingBtn.id, runningMissing
    ? tr(`正在生成（${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal}）`, `Generating (${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal})`)
    : tr(`批量生成 ${missing.length} 份缺失简报`, `Draft ${missing.length} missing briefs`));

  if (approveBtn) {
    const approvable = selected.filter(page => page.document?.trim());
    approveBtn.hidden = selected.length <= 1 || !approvable.length;
    approveBtn.disabled = Boolean(blocked || !approvable.length);
    views.delivery.implementationText(approveBtn.id, ws.pageBriefBatchMode === 'approve'
      ? tr(`正在确认（${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal}）`, `Approving (${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal})`)
      : tr(`一键批准全部文稿（${approvable.length}）`, `Approve all briefs (${approvable.length})`));
  }
  if (regenBtn) {
    regenBtn.hidden = selectedCount <= 1 || (!saved.length && !runningAll) || runningMissing;
    regenBtn.disabled = Boolean(blocked || !eligibleAll.length || !textReady || !sharedReady);
    views.delivery.implementationText(regenBtn.id, runningAll
      ? tr(`正在重新生成（${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal}）`, `Regenerating (${ws.pageBriefBatchCompleted}/${ws.pageBriefBatchTotal})`)
      : tr(`批量重新生成全部（${selectedCount} 页）`, `Regenerate all (${selectedCount} pages)`));
  }

  const lastScope = ws.pageBriefBatchOptions?.scope || (missing.length ? 'missing' : 'all');
  const retryPool = lastScope === 'all' ? eligibleAll : eligible;
  const retryTargets = retryPool.filter(page => report?.get(page.id)?.state === 'failed');
  retry.hidden = !retryTargets.length;
  retry.textContent = tr(`仅重试 ${retryTargets.length} 份失败项`, `Retry ${retryTargets.length} failed`);
  retry.disabled = Boolean(blocked || !retryTargets.length || !textReady || !sharedReady);

  if (sourceRecovery) sourceRecovery.hidden = !unreadable;
  $('specModelSettings').hidden = !hasPages || textReady;
  views.delivery.implementationText('inventoryBatchHelp', unreadable ? ''
    : mutexReason ? ''
      : !sharedReady ? tr('请先保存「① 共享方向」，再批量生成「② 页面简报」。', 'Save the shared direction before drafting page briefs.')
        : !textReady ? tr('文本模型未就绪，仍可手写并保存。', 'The text model is not ready. Manual editing and saving are available.') : '');

  const blockedMissingSummary = missing.filter(page => !eligible.includes(page)).map(page => `${page.title} · ${draftBlock(page)}`).join('；');
  const coverageText = ws.projectConnecting || !hasPages ? ''
    : ws.pageBriefBatchBusy ? ws.pageBriefBatchProgress
      : unreadable ? tr('项目源码目录当前不可读，请返回「项目接入」检查目录与权限。', 'Project source directory is unreadable. Return to Setup to check path and permissions.')
        : mutexReason ? mutexReason
          : !sharedReady || !textReady ? (missing.length ? tr(`${missing.length} 个页面缺少简报`, `${missing.length} missing briefs`) : '')
            : blockedMissingSummary ? blockedMissingSummary
              : !scratch && saved.length ? tr('重新生成会先核对并重读最新代码。', 'Regenerating checks and re-reads the latest code first.')
                : !missing.length ? tr('所有入选页面均已有简报。', 'All selected pages have briefs.')
                  : tr(`${missing.length} 个页面缺少简报`, `${missing.length} missing briefs`);
  views.delivery.implementationText('pageBriefCoverage', coverageText);

  const results = $('specBatchResults');
  const entries = [...(report?.values() || [])];
  const signature = JSON.stringify([ws.language, entries]);
  if (results.dataset.signature !== signature) {
    results.dataset.signature = signature;
    results.replaceChildren(...entries.map(({title, state, reason, detail}) => {
      const statusLabel = state === 'saved'
        ? (detail || tr('已起草并保存，请复核', 'Drafted and saved, review needed'))
        : state === 'skipped' ? tr('已跳过', 'Skipped')
          : tr('生成失败', 'Generation failed');
      const hint = state === 'failed' ? userError(reason) : reason;
      return node('li', `${title} · ${statusLabel}${hint ? ` · ${hint}` : ''}`);
    }));
  }
  results.hidden = !entries.length;
}
async function requestPageBrief(projectId, pageId, options = {}) {
  const url = `/pages/${enc(projectId)}/${enc(pageId)}/document`;
  const payload = {
    language: ws.language,
    mode: options.mode || 'rewrite',
    refresh_source: options.refreshSource ?? true,
    skip_structure_scan: Boolean(options.skipStructureScan),
  };
  if (options.batchId) payload.batch_id = options.batchId;
  let result = await api(url, json('POST', payload), 'text');
  while (result.job_id) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    try {
      result = await api(`${url}/jobs/${enc(result.job_id)}`, {cache: 'no-store'});
    } catch (error) {
      if (error.status === 404 || error.message.includes('任务中断')) {
        throw new UserError(tr('服务可能已重启，任务中断。已保存的简报保留，可继续起草。', 'Service may have restarted. Saved briefs are safe. Resume drafting.'));
      }
      throw error;
    }
  }
  return result;
}

async function draftSpecBatch(scope, failedOnly, control) {
  renderPageBriefBatch();
  if (control.disabled || control.hidden) return;
  const owner = ws.project;
  const scratch = isScratchProject();
  const {selected, missing, eligible, eligibleAll} = specBatchPages();
  const previous = pageBriefBatchReports.get(owner.id);
  const lastOptions = ws.pageBriefBatchOptions;
  const effectiveScope = failedOnly ? (lastOptions?.scope || scope) : scope;
  const isRegenerate = effectiveScope === 'all';
  const pool = isRegenerate ? selected : missing;
  const eligiblePool = isRegenerate ? eligibleAll : eligible;
  let targets = failedOnly
    ? eligiblePool.filter(page => previous?.get(page.id)?.state === 'failed')
    : eligiblePool;
  if (!targets.length) return;

  const unsavedPages = failedOnly ? [] : pool.filter(page => briefDrafts.has(briefKey(owner.id, page.id)));
  const manualPages = targets.filter(isManualOrLegacyBrief);
  let mode = failedOnly ? (lastOptions?.mode || 'rewrite') : 'rewrite';
  let skipManual = failedOnly ? Boolean(lastOptions?.skipManual) : false;

  if (!failedOnly) {
    const approvedPages = targets.filter(hasApprovedDesign);
    const decision = await confirmBriefGeneration({
      isBatch: true,
      isRegenerate,
      targets,
      unsavedPages,
      manualPages,
      approvedPages,
      hasImplementation: hasReadyImplementation(),
      sharedStale: Boolean(owner.analysis?.design_brief_stale),
      scratch,
    });
    if (!decision || ws.project !== owner) return;
    mode = decision.mode;
    skipManual = decision.skipManual;
  }

  const skippedByManual = skipManual ? targets.filter(isManualOrLegacyBrief) : [];
  if (skipManual) {
    targets = targets.filter(page => !isManualOrLegacyBrief(page));
  }
  const report = failedOnly ? new Map(previous) : new Map();
  if (!failedOnly) {
    for (const page of pool) {
      if (!eligiblePool.includes(page)) {
        report.set(page.id, {title: page.title, state: 'skipped', reason: draftBlock(page, {allowExisting: isRegenerate})});
      }
    }
    for (const page of skippedByManual) {
      report.set(page.id, {title: page.title, state: 'skipped', reason: tr('已人工编辑（按选择跳过）', 'Manually edited (skipped)')});
    }
  }
  pageBriefBatchReports.set(owner.id, report);
  ws.pageBriefBatchOptions = {scope: effectiveScope, mode, skipManual};
  if (!targets.length) {
    localSpec(owner.id, 'report', [...report]);
    renderPageBriefBatch();
    return;
  }

  ws.pageBriefBatchBusy = true;
  ws.pageBriefBatchMode = effectiveScope;
  ws.pageBriefBatchCompleted = 0;
  ws.pageBriefBatchTotal = targets.length;
  for (const page of targets) pageBriefGenerating.add(page.id);

  let batchId;
  let refreshFailed = false;
  if (!scratch && targets.some(page => !isUnboundManualPage(page))) {
    ws.pageBriefBatchProgress = tr('正在核对并刷新项目源码指纹…', 'Checking and refreshing source fingerprints…');
    views.workspace.renderAvailability();
    try {
      const refreshed = await api(`/projects/${enc(owner.id)}/source-index/refresh`, json('POST', {}));
      batchId = refreshed.batch_id;
    } catch (error) {
      refreshFailed = true;
      for (const page of targets) {
        report.set(page.id, {title: page.title, state: 'failed', reason: userError(error)});
        pageBriefGenerating.delete(page.id);
      }
      localSpec(owner.id, 'report', [...report]);
    }
  }

  const queue = targets.values();
  async function worker() {
    for (const page of queue) {
      if (ws.project !== owner) break;
      const current = owner.pages.find(item => item.id === page.id && item.selected);
      const reason = draftBlock(current, {allowExisting: isRegenerate});
      if (reason) {
        report.set(page.id, {title: page.title, state: 'skipped', reason});
      } else {
        const unbound = isUnboundManualPage(current);
        ws.pageBriefBatchProgress = scratch || unbound
          ? tr(`正在生成 ${ws.pageBriefBatchCompleted + 1}/${ws.pageBriefBatchTotal}：${page.title}`, `Generating ${ws.pageBriefBatchCompleted + 1}/${ws.pageBriefBatchTotal}: ${page.title}`)
          : tr(`正在核对代码并生成 ${ws.pageBriefBatchCompleted + 1}/${ws.pageBriefBatchTotal}：${page.title}`, `Checking code and generating ${ws.pageBriefBatchCompleted + 1}/${ws.pageBriefBatchTotal}: ${page.title}`);
        views.workspace.renderAvailability();
        try {
          const hadExisting = Boolean(current.document?.trim());
          const result = await requestPageBrief(owner.id, page.id, {
            mode,
            refreshSource: !scratch && !unbound,
            skipStructureScan: Boolean(batchId),
            batchId,
          });
          if (!result.document?.trim()) throw new UserError(tr('服务未返回非空简报', 'The service returned no brief'));
          Object.assign(current, result, {selected: current.selected});
          inventoryBriefErrors.delete(briefKey(owner.id, page.id));
          inventoryBriefNotices.set(briefKey(owner.id, page.id), briefReceiptText(result, {hadExisting, scratch, unbound}));
          const changedCount = Array.isArray(result.changed_files) ? result.changed_files.length : 0;
          const detail = !scratch && !unbound && result.source_refreshed && changedCount > 0
            ? tr(`已重读 ${changedCount} 个变更文件并更新`, `Re-read ${changedCount} changed file(s) and updated`)
            : hadExisting
              ? (!scratch && !unbound ? tr('源码未变化，已重新生成', 'Source unchanged; regenerated') : tr('已重新生成', 'Regenerated'))
              : tr('已起草并保存，请复核', 'Drafted and saved, review needed');
          report.set(page.id, {title: page.title, state: 'saved', detail});
        } catch (error) {
          if (error.message?.includes('待复核')) current.document_stale = true;
          report.set(page.id, {title: page.title, state: 'failed', reason: userError(error)});
        }
      }
      pageBriefGenerating.delete(page.id);
      localSpec(owner.id, 'report', [...report]);
      ws.pageBriefBatchCompleted++;
      if (ws.project === owner) views.workspace.renderAvailability();
    }
  }
  try {
    if (!refreshFailed) await Promise.all([worker(), worker()]);
  } finally {
    ws.pageBriefBatchBusy = false;
    ws.pageBriefBatchMode = '';
    ws.pageBriefBatchProgress = '';
    for (const page of targets) pageBriefGenerating.delete(page.id);
    if (ws.project === owner) {
      renderPages();
      views.design?.renderDesignTargets?.();
      views.delivery?.renderHandoff?.();
      views.workspace?.updateBriefsNavigation?.();
    }
    views.workspace?.renderAvailability?.();
    if (ws.project === owner && document.body.dataset.workspaceStage === 'spec' && document.activeElement === document.body) {
      const retry = $('specRetryBatch');
      (!retry.hidden && !retry.disabled ? retry : $('specPageChoices').querySelector('input:checked') || $('specHeading')).focus({preventScroll: true});
    }
  }
}
$('draftMissingPageBriefs').onclick = event => draftSpecBatch('missing', false, event.currentTarget);
if ($('regenerateAllPageBriefs')) $('regenerateAllPageBriefs').onclick = event => draftSpecBatch('all', false, event.currentTarget);
$('approveAllPageBriefs').onclick = async event => {
  const owner = ws.project;
  const control = event.currentTarget;
  if (!owner || control.disabled || ws.pageBriefBatchBusy || ws.briefWrite) return;
  const targets = owner.pages.filter(page => page.selected && page.document?.trim());
  const drafts = targets.filter(page => briefDrafts.has(briefKey(owner.id, page.id)));
  const skipped = owner.pages.filter(page => page.selected && !page.document?.trim());
  if (!targets.length || drafts.length) {
    notice($('briefsBatchOutcome'), drafts.length
      ? tr(`有 ${drafts.length} 份文稿存在未保存修改，请逐份保存或撤销后再试。`, `${drafts.length} brief(s) have unsaved edits. Save or discard them individually first.`)
      : tr('没有可批准的已生成文稿。', 'There are no generated briefs to approve.'));
    $('briefsBatchOutcome').hidden = false;
    return;
  }
  if (!await frontloomConfirm(tr(`将确认并保存 ${targets.length} 份已生成文稿；跳过 ${skipped.length} 个缺稿页面。`, `Confirm and save ${targets.length} generated briefs; skip ${skipped.length} pages without briefs.`)) || ws.project !== owner) return;
  ws.pageBriefBatchBusy = true;
  ws.pageBriefBatchMode = 'approve';
  ws.pageBriefBatchCompleted = 0;
  ws.pageBriefBatchTotal = targets.length;
  const report = new Map();
  pageBriefBatchReports.set(owner.id, report);
  views.workspace.renderAvailability();
  try {
    for (const page of targets) {
      if (ws.project !== owner) break;
      try {
        const expected = pageBases.get(briefKey(owner.id, page.id)) ?? page.document ?? '';
        const result = await api(`/pages/${enc(owner.id)}/${enc(page.id)}`, json('PATCH', {document: page.document, expected_document: expected}));
        Object.assign(page, result, {selected: page.selected});
        report.set(page.id, {title: page.title, state: 'saved', detail: tr('已批准并保存', 'Approved and saved')});
      } catch (error) {
        report.set(page.id, {title: page.title, state: 'failed', reason: userError(error)});
        if (error.status === 409) break;
      }
      ws.pageBriefBatchCompleted++;
      localSpec(owner.id, 'report', [...report]);
      views.workspace.renderAvailability();
    }
    const failed = [...report.values()].filter(item => item.state === 'failed').length;
    const success = [...report.values()].filter(item => item.state === 'saved').length;
    const skippedCount = skipped.length + targets.length - report.size;
    notice($('briefsBatchOutcome'), tr(`已批准并保存 ${success} 份；失败 ${failed} 份；跳过 ${skippedCount} 个缺稿页面。`, `Approved and saved ${success}; ${failed} failed; skipped ${skippedCount} pages without briefs.`));
    $('briefsBatchOutcome').hidden = false;
  } finally {
    ws.pageBriefBatchBusy = false;
    ws.pageBriefBatchMode = '';
    renderPageBriefBatch();
    views.workspace.renderAvailability();
  }
};
$('specRetryBatch').onclick = event => draftSpecBatch(ws.pageBriefBatchOptions?.scope || 'missing', true, event.currentTarget);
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
    row.dataset.pageId = page.id;
    row.dataset.category = page.category || 'page';
    row.dataset.search = [page.title, page.path, page.suggested_title, page.parent_path,
      ...(page.aliases || []), ...(page.name_history || []), ...(page.previous_paths || [])].join(' ').toLocaleLowerCase();
    const type = node('div', '', 'inventory-type-body inventory-row-grid');
    const title = node('h4', '');
    title.id = `inventory-type-title-${body.children.length}`;
    const name = node('label', inventoryTitle(page), 'inventory-name');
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
    const child = ['dialog', 'state'].includes(page.category);
    if (!child && page.path) identity.append(node('code', page.path, 'briefs-route'));
    renderPageIdentity(page, identity);
    type.append(identity);
    if (ws.project.analysis?.scope === 'single') type.append(node('small', page.selected ? tr('设计目标', 'Design target') : tr('参考内容单元', 'Reference page'), 'briefs-page-role'));
    const recommendation = node('div', '', 'inventory-recommendation');
    recommendation.append(node('span', page.recommended ? tr('AI 推荐', 'AI recommended') : tr('未推荐', 'Not recommended'), 'workspace-badge'));
    if (page.recommended) recommendation.firstElementChild.dataset.state = 'ready';
    if (!Array.isArray(page.evidence) || !page.evidence.length || Number(page.confidence) < 0.6) type.append(node('small', tr('推断 · 需核实', 'Inference · verify'), 'briefs-warning'));
    if (page.document_stale) type.append(node('small', tr('源码已更新。可重新生成文档，或手动检查并更新内容。', 'Source updated. Regenerate the brief or manually review and update it.'), 'briefs-warning'));
    if (page.purpose) type.append(node('small', page.purpose, 'docs-only'));
    const flows = Array.isArray(page.flows) ? page.flows.filter(flow => typeof flow === 'string') : [];
    if (!child && flows.length) type.append(node('small', tr(`主要功能：${flows.join(' · ')}`, `Key functions: ${flows.join(' · ')}`)));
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
    if (files.length || (child && page.path)) {
      const evidenceKey = JSON.stringify([id, page.id, page.path, page.title]);
      const disclosure = node('button', tr('查看来源', 'View source'), 'quiet workspace-control workspace-disclosure');
      disclosure.type = 'button';
      disclosure.dataset.briefControl = `evidence:${page.id || title.id}`;
      disclosure.setAttribute('aria-label', tr(`源码证据：${page.title}`, `Source evidence for ${page.title}`));
      const list = inventoryEvidenceList(page);
      if (child && page.path) list.prepend(node('li', page.path));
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
        if (ws.project.analysis) ws.project.analysis.scope_version = saved.scope_version;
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
        if (ws.project === owner) error.textContent = tr(`未能保存内容单元选择：${userError(failure)}`, `Could not save the selection: ${userError(failure)}`);
        if (optimistic && ws.project === owner) {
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
const editingBriefs = new WeakSet();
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
  const showPreview = open => {
    if (open) renderBriefsPreview(text.value, previewArea);
    previewArea.hidden = !open;
    tools.hidden = text.hidden = open;
    preview.setAttribute('aria-pressed', String(open));
    preview.textContent = open ? tr('编辑', 'Edit') : tr('预览', 'Preview');
  };
  preview.onclick = () => {
    const open = previewArea.hidden;
    if (open) editingBriefs.delete(page);
    else editingBriefs.add(page);
    showPreview(open);
    if (!open) text.focus();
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
  const receipt = node('p', inventoryBriefNotices.get(key) || '', 'brief-editor-receipt');
  receipt.id = 'inventoryBriefReceipt';
  receipt.setAttribute('role', 'status');
  receipt.hidden = !inventoryBriefNotices.get(key);
  const restore = node('button', tr('恢复上一版', 'Restore previous version'), 'quiet workspace-control');
  restore.type = 'button';
  restore.dataset.briefControl = `restore:${page.id}`;
  restore.title = tr('载入编辑框，保存后生效', 'Loads into the editor; click Save to apply');
  restore.onclick = async () => {
    if (restore.disabled || !page.previous_document) return;
    const dirty = text.value !== (page.document || '');
    if (dirty && !await frontloomConfirm(tr('丢弃未保存修改并载入上一版？', 'Discard unsaved edits and load the previous version?'))) return;
    if (ws.project?.id !== id) return;
    editingBriefs.add(page);
    showPreview(false);
    text.value = page.previous_document;
    text.oninput();
    inventoryBriefNotices.set(key, tr('已载入上一版，请点击「保存本页简报」生效。', 'Previous version loaded. Click “Save this page brief” to apply.'));
    receipt.textContent = inventoryBriefNotices.get(key);
    receipt.hidden = false;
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
    const mutexReason = specMutexReason();
    const unreadable = isSourceUnreadable();
    const scratch = isScratchProject();
    const unbound = isUnboundManualPage(page);
    const locked = Boolean(ws.project?.brief_jobs?.[page.id]?.status === 'running' || mutexReason || ws.pageBriefBatchBusy
      || ws.project?.analysis?.inventory_confirmed === false);
    const sharedReady = sharedDirectionReady();
    const saveBlockedSource = briefSourceBlocked(page);
    save.disabled = !sharedReady || saveBlockedSource || (!dirty && !page.document_stale) || locked || Boolean(ws.briefWrite);
    save.textContent = busy() && !ws.briefWrite.asDraft ? tr('保存中…', 'Saving…') : inventoryBriefErrors.has(key) && dirty ? tr('重试保存', 'Retry save') : page.document_stale ? tr('确认复核并保存', 'Confirm review and save') : tr('保存本页简报', 'Save this page brief');
    save.setAttribute('aria-busy', String(busy() && !ws.briefWrite.asDraft));
    const textReady = Boolean(ws.config?.ai_configured || relayReady('text'));
    const hasSavedBrief = Boolean(page.document?.trim());
    restore.hidden = !page.previous_document;
    restore.disabled = Boolean(locked || ws.briefWrite || text.value === page.previous_document);
    draft.hidden = false;
    const interrupted = ws.project?.brief_jobs?.[page.id]?.status === 'interrupted' || inventoryBriefErrors.get(key)?.includes('任务中断');
    const singleBlock = draftBlock(page, {allowExisting: true, allowDirty: true});
    draft.textContent = busy() && ws.briefWrite.asDraft
      ? (!scratch && !unbound ? tr('正在重读代码并生成…', 'Re-reading code and generating…') : tr('正在生成…', 'Generating…'))
      : hasSavedBrief ? tr('重新生成本页简报', 'Regenerate this page brief')
        : interrupted ? tr('继续起草', 'Resume drafting') : tr('起草本页简报', 'Draft this page brief');
    draft.disabled = Boolean(locked || ws.briefWrite || singleBlock);
    draftHelp.textContent = unreadable ? tr('项目源码目录当前不可读，请返回「项目接入」检查目录与权限。', 'Project source directory is unreadable. Return to Setup to check path and permissions.')
      : mutexReason ? mutexReason
        : briefSourceBlocked(page) ? singleBlock
          : !textReady ? tr('文本模型未就绪，可打开模型设置，或继续手写。', 'Open Model settings to check the text model, or continue writing manually.')
            : !sharedReady ? tr('自动起草或重新生成需先保存共享方向。', 'AI drafting or regeneration needs a saved shared direction.')
              : hasSavedBrief
                ? (scratch || unbound ? tr('重新生成前会自动备份当前版本，完成后可随时「恢复上一版」。', 'The current version is backed up automatically before regenerating.')
                  : tr('重新生成会先核对并增量重读本页最新代码，覆盖前自动备份上一版。', 'Regenerating checks and re-reads changed source files for this page, backing up the previous version.'))
                : dirty ? tr('已保留手工草稿，可继续编辑、保存或重新生成。', 'Your manual draft is kept. Continue editing, save, or regenerate.')
                  : tr('自动起草会保存生成的简报，请复核正文。', 'AI drafting saves its result. Review the generated brief.');
    const noticeText = inventoryBriefNotices.get(key) || '';
    receipt.textContent = noticeText;
    receipt.hidden = !noticeText;
    text.readOnly = Boolean(ws.projectConnecting || inventoryBusy() || ws.pageBriefBatchBusy || (busy() && ws.briefWrite.asDraft) || pageBriefGenerating.has(page.id));
    for (const control of tools.children) control.disabled = text.readOnly;
    status.dataset.state = busy() || locked ? 'busy' : inventoryBriefErrors.has(key) ? 'error' : dirty ? 'dirty' : page.document?.trim() ? 'saved' : 'empty';
    const message = busy()
      ? (ws.briefWrite.asDraft ? (!scratch && !unbound ? tr('正在重读最新代码并生成简报…', 'Re-reading latest source and generating brief…') : tr('正在生成简报…', 'Generating brief…')) : tr('正在保存…', 'Saving…'))
      : pageBriefGenerating.has(page.id) ? tr('等待批量生成完成…', 'Waiting for batch generation…')
        : inventoryBriefErrors.has(key) ? tr('操作未完成，原简报已保留。', 'Operation failed. Existing brief is kept.')
          : dirty ? tr('有未保存修改', 'Unsaved changes')
            : page.document?.trim() ? tr('本页简报已保存', 'Page brief saved') : tr('缺稿', 'Brief needed');
    if (status.textContent !== message) status.textContent = message;
    save.title = save.disabled ? (mutexReason || (dirty && !busy() ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.') : message)) : '';
    draft.title = draft.disabled ? (mutexReason || singleBlock || '') : '';
  }
  editor.refreshBrief = update;
  text.oninput = () => {
    if (text.value === (page.document || '')) briefDrafts.delete(key);
    else briefDrafts.set(key, text.value);
    if (busy() && !ws.briefWrite.asDraft) briefDrafts.set(key, text.value);
    keepPage(id, page);
    inventoryBriefErrors.delete(key);
    inventoryBriefNotices.delete(key);
    error.textContent = '';
    update();
    renderInventoryOverview();
    renderBriefsNext();
    renderPageBriefBatch();
  };
  async function write(asDraft, control) {
    if (ws.briefWrite || ws.pageBriefBatchBusy || specMutexReason() || ws.project?.id !== id) return;
    if (asDraft && draft.disabled) return;
    if (!asDraft && save.disabled) return;
    const singleBlock = asDraft ? draftBlock(page, {allowExisting: true, allowDirty: true}) : '';
    if (!sharedDirectionReady() || (!asDraft && briefSourceBlocked(page)) || (asDraft && singleBlock)) {
      error.textContent = singleBlock || tr('请先保存共享设计方向，再自动起草内容单元文档。', 'Save the shared direction before drafting a content-unit brief with AI.');
      return;
    }
    const scratch = isScratchProject();
    const unbound = isUnboundManualPage(page);
    const hadExisting = Boolean(page.document?.trim());
    let mode = 'rewrite';
    if (asDraft) {
      const dirty = text.value !== (page.document || '');
      const decision = await confirmBriefGeneration({
        isBatch: false,
        isRegenerate: hadExisting,
        targets: [page],
        unsavedPages: dirty ? [page] : [],
        manualPages: isManualOrLegacyBrief(page) ? [page] : [],
        approvedPages: hasApprovedDesign(page) ? [page] : [],
        hasImplementation: hasReadyImplementation(),
        sharedStale: Boolean(ws.project.analysis?.design_brief_stale),
        scratch: scratch || unbound,
      });
      if (!decision || ws.project?.id !== id || draftBlock(page, {allowExisting: true, allowDirty: true})) return;
      mode = decision.mode;
    }
    if (!asDraft && pageBases.has(key) && pageBases.get(key) !== (page.document || '')) {
      if (!await frontloomConfirm(tr(`已保存版本有更新。保留手稿并替换以下版本？\n${page.document}`, `Replace the updated version?\n${page.document}`)) || ws.project?.id !== id) return;
      pageBases.set(key, page.document || '');
      keepPage(id, page);
    }
    const submitted = text.value;
    ws.briefWrite = {key, asDraft};
    error.textContent = '';
    inventoryBriefNotices.delete(key);
    update();
    views.workspace.renderAvailability();
    try {
      const url = `/pages/${enc(id)}/${enc(page.id)}`;
      const result = asDraft
        ? await requestPageBrief(id, page.id, {mode, refreshSource: !scratch && !unbound, skipStructureScan: false})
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
      if (asDraft) {
        inventoryBriefNotices.set(key, briefReceiptText(result, {hadExisting, scratch, unbound}));
      }
      text.value = briefDrafts.get(key) ?? current.document ?? '';
      views.design?.renderDesignTargets?.();
      views.delivery?.renderHandoff?.();
      views.workspace?.updateBriefsNavigation?.();
    } catch (failure) {
      if (!asDraft && failure.status === 409 && ws.project?.id === id) {
        const latest = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)}).catch(() => null);
        if (latest?.id === id && ws.project?.id === id) views.workspace.openProject(latest);
      }
      if (asDraft && failure.message?.includes('待复核') && ws.project?.id === id) {
        const current = ws.project.pages.find(item => item.id === page.id);
        if (current) current.document_stale = true;
      }
      const failureText = asDraft
        ? userError(failure, tr('重新生成简报失败，原简报已保留。', 'Regeneration failed. Existing brief is kept.'))
        : tr(`文档未保存：${userError(failure)}。请检查后重试。`, `Brief not saved: ${userError(failure)}. Check the issue and retry.`);
      inventoryBriefErrors.set(key, failureText);
      error.textContent = failureText;
    } finally {
      if (asDraft) pageBriefGenerating.delete(page.id);
      ws.briefWrite = undefined;
      if (ws.project?.id === id) renderPages();
      views.workspace?.renderAvailability?.();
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
  editor.append(help, frame, footer, receipt, error, draftHelp);
  update();
  if (page.document?.trim() && !briefDrafts.has(key) && !editingBriefs.has(page)) showPreview(true);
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
    if (job?.status === 'ready') report.delete(page.id);
    else if (['failed', 'interrupted'].includes(job?.status)) report.set(page.id, {title: page.title, state: 'failed', reason: job.status === 'interrupted' ? tr('服务重启或任务中断，可继续重试', 'Interrupted, retry available') : report.get(page.id)?.reason});
    else if (page.document?.trim() && report.get(page.id)?.state !== 'failed') report.delete(page.id);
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
const checkRunning = new Set();
const sharedRevision = analysis => analysis?.shared_revision || analysis?.design_brief || '';
function renderSharedBriefRecovery() {
  const recovery = ws.project?.analysis?.shared_brief_recovery;
  const panel = $('sharedBriefRecovery');
  panel.hidden = !recovery;
  if (!recovery) {
    $('sharedBriefRecoveryConfirmed').checked = false;
    $('sharedBriefRecoveryConfirmed').dataset.recoveryId = '';
    $('sharedBriefRecoveryDetails').hidden = false;
    $('sharedBriefRecoverySources').hidden = true;
    $('sharedBriefRecoverySources').textContent = '';
    return;
  }
  const check = $('sharedBriefRecoveryConfirmed');
  if (check.dataset.recoveryId !== recovery.id) {
    check.dataset.recoveryId = recovery.id;
    check.checked = false;
  }
  const count = recovery.fragments?.length || 0;
  const contentAvailable = recovery.content_available !== false;
  const stale = Boolean(ws.project.analysis.shared_brief_recovery_stale);
  const statusParts = [];
  if (!contentAvailable) statusParts.push(tr('分片正文超过安全保留上限，系统没有截断或保存正文；只保存了防止误重发的恢复标记。请依据当前页面资料手动核对，不要重新请求模型。', 'The fragments exceeded the safe storage limit, so their text was not saved or truncated. A recovery marker prevents accidental resubmission. Review the current page evidence manually; do not resend the model request.'));
  if (stale) statusParts.push(tr('对应的项目范围或源码已变化，请先核对当前版本；源码变化时保存需明确刷新依据。', 'The project scope or source has changed. Check the current version; saving after source changes requires an explicit source refresh.'));
  else if (contentAvailable) statusParts.push(tr(`已保留 ${count} 份分片结果，生成已停止；继续核对不会请求模型。`, `${count} fragments are saved. Generation has stopped; reviewing them will not call a model.`));
  $('sharedBriefRecoveryStatus').textContent = statusParts.join(' ');
  $('sharedBriefRecoveryDetails').hidden = !contentAvailable;
  $('sharedBriefRecoverySources').hidden = contentAvailable;
  $('sharedBriefRecoverySources').textContent = (recovery.source_fields || []).length
    ? tr(`涉及的输入字段：${recovery.source_fields.join(' · ')}${recovery.source_fields_truncated ? ' · …' : ''}`, `Input fields involved: ${recovery.source_fields.join(' · ')}${recovery.source_fields_truncated ? ' · …' : ''}`)
    : '';
  $('sharedBriefRecoverySummary').textContent = tr(`查看 ${count} 份已保留的分片材料（不代表已核实共识）`, `Review ${count} saved fragments (not yet verified consensus)`);
  $('sharedBriefRecoveryConfirmationText').textContent = contentAvailable
    ? tr('我已逐项核对材料，只保存有证据支持的共同规则；未知项和必需冲突保持未决。', 'I reviewed each fragment and will save only evidence-backed common rules; unknowns and required conflicts remain unresolved.')
    : tr('我已依据当前页面资料重新核对，只保存有证据支持的共同规则；未知项和必需冲突保持未决。', 'I reviewed the current page evidence and will save only evidence-backed common rules; unknowns and required conflicts remain unresolved.');
  const list = $('sharedBriefRecoveryItems');
  const signature = JSON.stringify([recovery.id, ws.language]);
  if (list.dataset.recoverySignature !== signature) {
    list.dataset.recoverySignature = signature;
    list.replaceChildren(...(recovery.fragments || []).map((fragment, index) => {
      const item = node('li', '');
      const details = node('details', '');
      const source = (fragment.source_fields || []).join(' · ');
      details.append(node('summary', tr(`材料 ${index + 1}${source ? ` · 输入来源：${source}` : ''}`, `Fragment ${index + 1}${source ? ` · input fields: ${source}` : ''}`)));
      const content = node('pre', fragment.content || '');
      content.className = 'shared-brief-recovery-content';
      details.append(content);
      item.append(details);
      return item;
    }));
  }
  $('resumeSharedBriefRecovery').onclick = () => {
    updateBriefsDocumentView('shared', true);
    $('sharedDesignBrief').focus();
  };
  check.onchange = () => views.workspace.renderAvailability();
}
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
  const locked = Boolean(ws.projectConnecting || inventoryBusy() || ws.pageBriefBatchBusy || ws.pageSelectionBusy
    || ws.briefWrite || ws.analysisAdding || ws.project?.analysis?.inventory_confirmed === false
    || planActive(ws.project?.plan_run) || ws.submittingPlan || ws.watchingPlan?.unknown || ws.implementationBusy || ws.generating);
  const failed = Boolean($('sharedDesignBriefError').textContent && !$('sharedDesignBriefError').classList.contains('hidden'));
  renderSharedBriefRecovery();
  textarea.readOnly = Boolean(!ws.project || ws.projectConnecting || inventoryBusy() || ws.sharedBriefBusy === 'draft');
  $('briefsEditMode').disabled = !ws.project || ws.projectConnecting;
  $('sharedDesignBriefStatus').dataset.state = ws.sharedBriefBusy ? 'busy' : failed ? 'error' : dirty ? 'dirty' : saved.trim() ? 'saved' : 'empty';
  const checking = pendingChecks.has(id);
  $('checkSharedResult').hidden = !checking;
  $('checkSharedResult').disabled = Boolean(ws.sharedBriefBusy || checkRunning.has(id));
  $('briefsEditMode').textContent = saved.trim() ? tr('编辑', 'Edit') : tr('手动填写', 'Write manually');
  $('briefsPreviewMode').hidden = !ws.briefsSharedEditing;
  const stale = Boolean(ws.project?.analysis?.design_brief_stale || ws.project?.analysis?.shared_brief_recovery_stale);
  $('saveSharedDesignBrief').hidden = !ws.briefsSharedEditing && !dirty && !stale;
  $('briefsSharedPreview').hidden = !value.trim();
  if (!ws.briefsSharedEditing) renderBriefsPreview(value);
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
  const hasRecovery = Boolean(ws.project?.analysis?.shared_brief_recovery);
  $('draftSharedDesignBrief').disabled = checking || dirty || hasRecovery || sourcePending() || !id || !ws.project.analysis || !ws.project.pages.length || locked || ws.sharedBriefBusy || !(ws.config?.ai_configured || relayReady('text'));
  const briefAutoFailed = ws.project?.analysis?.design_brief_status === 'failed';
  const failureNotice = $('sharedBriefAutoFailure');
  failureNotice.hidden = !briefAutoFailed;
  if (briefAutoFailed) {
    const failureText = $('sharedBriefAutoFailureText');
    const failureAction = $('retrySharedBriefAutoFailure');
    if (saved.trim()) {
      failureText.textContent = tr('盘点已完成，但新版设计总纲自动生成失败。当前旧总纲仍会继续用于设计与生图；可稍后在下方核对后再决定是否用 AI 更新。', 'Inventory completed, but the updated shared brief could not be generated. The existing brief remains active; review it below before deciding whether to update it with AI.');
      failureAction.textContent = tr('查看现有共享方向', 'Review current shared direction');
    } else {
      failureText.textContent = tr('盘点已完成，但共享方向自动生成失败。可依据现有盘点分析，手动填写已核实的共同规则；请保留页面差异，必需冲突保持未决，不自动裁决。不要重试生成。', 'Inventory completed, but automatic shared-direction generation failed. Use the existing inventory analysis to manually enter verified shared rules. Preserve page-specific differences and leave required conflicts unresolved; do not decide them automatically or retry generation.');
      failureAction.textContent = tr('依据分析手动填写', 'Write manually from analysis');
    }
    failureAction.onclick = () => {
      updateBriefsDocumentView('shared', true);
      $('sharedDesignBrief').focus();
    };
  }
  $('draftSharedDesignBrief').textContent = ws.sharedBriefBusy === 'draft' ? tr('正在生成…', 'Generating…')
    : saved.trim() ? tr('AI 精修共享方向', 'Refine shared direction') : tr('AI 生成共享方向并保存', 'Generate and save with AI');
  $('saveSharedDesignBrief').disabled = Boolean(!id || (!dirty && !stale) || !value.trim() || sourcePending() || locked || ws.sharedBriefBusy || (hasRecovery && !$('sharedBriefRecoveryConfirmed').checked));
  $('saveSharedDesignBrief').textContent = ws.sharedBriefBusy === 'save' ? tr('核查依据并保存中…', 'Verifying inputs and saving…') : stale ? tr('刷新源码依据并保存','Refresh source and save') : failed ? tr('重试保存共享方向', 'Retry saving shared direction') : tr('保存共享方向', 'Save shared direction');
  $('saveSharedDesignBrief').setAttribute('aria-busy', String(ws.sharedBriefBusy === 'save'));
  views.delivery.implementationText('sharedDesignBriefStatus', !ws.project ? tr('○ 连接项目后可编辑共享方向。', '○ Connect a project to edit the shared direction.')
    : checking ? (checkRunning.has(id) ? tr('◷ 正在核对保存结果…', '◷ Checking for the saved version…')
      : ws.sharedBriefBusy ? tr('生成可能仍在继续，正在自动核对保存结果…', 'Generation may still be running. Checking for a save…')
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
  if (ws.project.analysis?.shared_brief_recovery) $('sharedBriefRecoveryConfirmed').checked = false;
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
  await api(`/projects/${enc(id)}/design-brief`, json('PATCH', {design_brief: value, recovery_confirmed: Boolean($('sharedBriefRecoveryConfirmed').checked), ...(refresh ? {refresh_source:true} : {}), expected_revision: draftBases.get(id) ?? sharedRevision(ws.project.analysis)}));
  if (ws.project?.id !== id) return;
  const data = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
  if (ws.project?.id !== id) return;
  if (data.id !== id || data.analysis?.design_brief !== value) throw new UserError(tr('项目版本已变化，请核对后重试。', 'Check the latest project version.'));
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
  const refresh = Boolean(ws.project.analysis?.design_brief_stale || ws.project.analysis?.shared_brief_recovery_stale);
  if (refresh && (!await frontloomConfirm(tr('将按当前源码重新核查并保存共享方向。请确认已核对变化，已有简报和设计稿会保留。','Verify current source and save the shared direction? Existing briefs and designs are kept.')) || ws.project?.id !== id)) return;
  ws.sharedBriefBusy = 'save';
  views.workspace.renderAvailability();
  try {
    await saveSharedDesignBrief($('sharedDesignBrief').value, refresh);
  } catch (error) {
    if (ws.project?.id !== id) return;
    if (error.status === 409 && /恢复材料对应的源码已变化|恢复材料已变化|项目或页面范围已变化|核查期间项目已变化|源码已变化/.test(error.detail || '')) {
      const latest = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)}).catch(() => null);
      if (latest?.id === id && ws.project?.id === id) views.workspace.openProject(latest);
      notice(errorArea, userError(error));
      return;
    }
    if (error.status === 409) {
      const latest = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)}).catch(() => null);
      if (latest?.id === id && ws.project?.id === id) {
        if (latest.analysis?.design_brief_stale && sharedRevision(latest.analysis) === (draftBases.get(id) ?? sharedRevision(ws.project.analysis))) {
          views.workspace.openProject(latest);
          notice(errorArea, userError(error));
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
    if (ws.project?.id === id) notice(errorArea, userError(error));
  } finally {
    ws.sharedBriefBusy = false;
    views.workspace.renderAvailability();
    if (ws.project?.id === id && document.activeElement === document.body && ws.briefsDocumentView === 'shared' && ws.briefsSharedEditing) {
      ($('saveSharedDesignBrief').disabled ? $('sharedDesignBrief') : $('saveSharedDesignBrief')).focus({preventScroll: true});
    }
  }
};
async function verifyShared(id, requestId) {
  if (!requestId) return;
  // 生成与保存可能晚于浏览器断开：自动与手动核对都只读同一请求标识，既不认领旧结果，也不重发。
  const deadline = Date.now() + 180000;
  let data;
  while (ws.project?.id === id && pendingChecks.get(id) === requestId) {
    data = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
    if (ws.project?.id !== id || pendingChecks.get(id) !== requestId) return;
    if (data.id !== id) throw new UserError(tr('无法核对保存结果', 'Cannot check save'));
    if (data.analysis?.shared_request_id === requestId) break;
    if (sharedRevision(data.analysis) !== sharedRevision(ws.project.analysis)) {
      // 版本已变成别的保存，不是本次结果：不认领，也不要求重发。
      pendingChecks.delete(id);
      views.workspace.openProject(data);
      throw new UserError(tr('共享方向已被其他保存更新，这不是本次生成的结果；请核对最新内容。', 'Another save replaced the shared direction. This is not the result of this request; review the latest text.'));
    }
    renderSharedDesignBrief();
    if (Date.now() >= deadline) {
      throw new UserError(tr('仍未查到本次保存，生成可能仍在进行。待核对状态已保留，稍后可再点「核对保存结果」；不会自动重新发送。', 'This save is not visible yet and generation may still be running. The pending check is kept for a later "Check saved version"; nothing is resent automatically.'));
    }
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
  const id = ws.project?.id;
  const requestId = pendingChecks.get(id);
  if (!id || !requestId || ws.sharedBriefBusy || checkRunning.has(id)) return;
  $('sharedDesignBriefError').textContent = '';
  $('sharedDesignBriefError').classList.add('hidden');
  checkRunning.add(id);
  renderSharedDesignBrief();
  try { await verifyShared(id, requestId); }
  catch (error) { if (ws.project?.id === id) notice($('sharedDesignBriefError'), userError(error)); }
  finally {
    checkRunning.delete(id);
    if (ws.project?.id === id) renderSharedDesignBrief();
    views.workspace.renderAvailability();
  }
};
$('draftSharedDesignBrief').onclick = async () => {
  if ($('draftSharedDesignBrief').disabled || ws.sharedBriefBusy) return;
  const existing = Boolean(ws.project?.analysis?.design_brief?.trim());
  const dirty = ws.sharedBriefDrafts.has(ws.project.id);
  const cleanRegenerate = Boolean($('excludeExistingSharedBrief')?.checked);
  const send = cleanRegenerate
    ? tr('将仅使用最新盘点结果和本次想法生成新版共享方向，不把当前方向作为输入。', 'Generate a clean shared direction from the latest inventory and these ideas, without using the current direction as input.')
    : tr('将把最新盘点结果、现有总纲及你的修改想法发送给文本模型，生成并保存新版总纲。', 'Send the latest inventory, existing brief, and your refinement ideas to the text model.');
  const owner = ws.project;
  const replacement = existing || dirty ? tr('成功后替换共享方向，旧原文保留备查；相关设计稿须复核，不覆盖页面简报。', 'On success, replace the shared direction while preserving its previous text for reference; designs require review and page briefs stay unchanged.') : '';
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
        expected_revision: sharedRevision(owner.analysis), request_id: requestId,
        exclude_existing: Boolean($('excludeExistingSharedBrief')?.checked)}), 'text');
    } catch (error) {
      if (error.status && (error.status < 500 || error.detail)) throw error;
    }
    pendingChecks.set(id, requestId);
    await verifyShared(id, requestId);
  } catch (error) {
    if (ws.project?.id === id && /共享方向未能安全合并|已保存防止误重发的恢复标记/.test(error.detail || '')) {
      const latest = await api(`/projects/${enc(id)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)}).catch(() => null);
      if (latest?.id === id && ws.project?.id === id) views.workspace.openProject(latest);
    }
    if (ws.project?.id === id) notice($('sharedDesignBriefError'), error instanceof UserError ? userError(error)
      : pendingChecks.has(id) ? tr('生成结果待核对，请检查连接后点击「核对保存结果」。', 'Reconnect and check the saved version.') : userError(error));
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

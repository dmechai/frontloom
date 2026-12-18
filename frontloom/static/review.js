import {$, ws, UserError, userError, designFailures, relayReady, tr, enc, json, api, frontloomConfirm, node, views} from './core.js?v=137';
import {briefKey, planActive} from './inventory.js?v=137';
import {findArtifact, isCurrentApproval, imageURL, previewImage, pageDesigns,
  designCanApprove, selectReviewVersion, locateDesignPage, renderArtifacts,
  generateDesign} from './design.js?v=137';

let reviewZoom = 1;
const reviewDecisions = new Map();
const reviewVersionName = (item, versions) => `v${String(versions.indexOf(item) + 1).padStart(2, '0')}`;
const reviewBriefVersion = revision => Number.isInteger(revision) && revision >= 0 ? `r${String(revision).padStart(2, '0')}` : typeof revision === 'string' && revision.trim() ? revision : '—';

function reviewContext() {
  const page = ws.project?.pages.find(item => item.selected && item.id === $('designTarget').value);
  const versions = page ? pageDesigns(page.id) : [];
  const candidate = versions.find(item => item.id === ws.reviewedDesignId) || versions.at(-1);
  const approved = [...versions].reverse().find(item => item.approved === true);
  const key = page ? briefKey(ws.project.id, page.id) : undefined;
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
  const signature = JSON.stringify([ws.language, context.key, candidate?.id, ws.approvalBusy, versions.map(item => [item.id, item.filename, reviewStatus(item), item.brief_revision, reviewMetadata(item)])]);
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
    radio.disabled = ws.approvalBusy;
    radio.setAttribute('aria-controls', 'reviewPreviews reviewDecision');
    radio.onchange = () => {
      if (!radio.checked || ws.approvalBusy) return;
      if (ws.reviewComparison?.id === item.id) ws.reviewComparison.id = candidate.id;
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
    if (versions.length > 1 && item === candidate) row.setAttribute('aria-current', 'true');
    const metadata = reviewMetadata(item);
    if (metadata) copy.append(node('small', metadata));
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
  const loading = ws.projectConnecting || (!ws.project && ws.specStartup === 'loading');
  const loadError = !ws.project && !loading && (ws.specStartup === 'error' || ['error', 'outside', 'source-error'].includes(ws.projectRequest?.state));
  const ready = Boolean(candidate && !loading);
  const version = ready ? reviewVersionName(candidate, versions) : '';
  $('reviewContext').hidden = !page;
  views.delivery.implementationText('reviewPageName', page?.title || '');
  views.delivery.implementationText('reviewPagePath', page?.path || '');
  $('reviewPagePath').hidden = !page?.path;
  $('reviewBack').hidden = !ready;
  $('reviewCurrentVersion').closest('div').hidden = versions.length < 2 || !ready || Boolean(approved && candidate === approved);
  $('reviewApprovedVersion').closest('div').hidden = versions.length < 2 || (!ready && !approved);
  views.delivery.implementationText('reviewCurrentVersion', version || '—');
  views.delivery.implementationText('reviewApprovedVersion', approved ? reviewVersionName(approved, versions) : tr('无', 'None'));
  const placeholder = $('reviewLoadState');
  placeholder.hidden = ready;
  $('reviewLoadMessage').dataset.state = loadError ? 'error' : '';
  views.delivery.implementationText('reviewLoadMessage', ready ? '' : loading ? tr('正在加载设计版本…', 'Loading design versions…')
    : loadError ? tr(`无法读取设计版本。${ws.projectRequest?.error || ''}`, `Could not load design versions. ${ws.projectRequest?.error || ''}`)
      : !ws.project ? tr('请先接入项目以查看设计版本。', 'Connect a project to view its designs.')
        : page ? tr('此页面还没有设计版本。', 'This page has no design versions yet.') : tr('尚未选择审阅页面。', 'Choose a page to review.'));
  $('reviewRetryLoad').hidden = !loadError;
  const recovery = $('reviewRecovery');
  recovery.hidden = loading || ready;
  recovery.href = ws.project ? '#design' : '#setup';
  views.delivery.implementationText(recovery.id, !ws.project ? tr('连接或打开项目', 'Connect or open a project') : page ? tr('返回画布生成或导入', 'Generate or import on the canvas') : tr('返回画布选择页面', 'Choose a page on the canvas'));
  renderReviewChoices(loading ? {...context, versions: [], candidate: undefined} : context);
  const options = versions.filter(item => item !== candidate).reverse();
  const comparing = ready && options.length > 0 && ws.reviewComparison?.key === key;
  const comparison = comparing ? options.find(item => item.id === ws.reviewComparison.id) || options[0] : undefined;
  const toggle = $('reviewCompareToggle');
  toggle.hidden = !ready || !options.length;
  toggle.disabled = ws.approvalBusy || !options.length;
  toggle.setAttribute('aria-pressed', String(Boolean(comparison)));
  views.delivery.implementationText(toggle.id, comparison ? tr('退出比较', 'Exit comparison') : tr('比较版本', 'Compare versions'));
  setReviewFit($('reviewPreviews').dataset.fit === 'width');
  $('reviewCompareField').hidden = !comparison;
  const picker = $('reviewCompareVersion');
  const optionsKey = JSON.stringify([key, options.map(item => item.id), candidate?.id]);
  if (picker.dataset.options !== optionsKey) {
    picker.dataset.options = optionsKey;
    picker.replaceChildren(...options.map(item => new Option(reviewVersionName(item, versions), item.id)));
  }
  if (comparison) picker.value = comparison.id;
  picker.disabled = ws.approvalBusy;
  const previews = $('reviewPreviews');
  previews.hidden = $('reviewPreviewActions').hidden = $('reviewDetails').hidden = !ready;
  const signature = JSON.stringify([ws.language, key, ready && page.title, ready && candidate.id, ready && candidate.filename, version, comparison?.id, comparison?.filename]);
  if (previews.dataset.signature !== signature) {
    previews.dataset.signature = signature;
    previews.replaceChildren(...(ready ? [...(comparison ? [reviewFigure(comparison, context, true)] : []), reviewFigure(candidate, context, false)] : []));
  }
  $('reviewUnlinked').hidden = !ws.project || $('orphanDesignArchive').classList.contains('hidden');
  $('reviewDecision').hidden = !ready;
  if (ready) renderReviewDecision(context, version);
  else $('reviewPrepare').hidden = true;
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
  views.delivery.implementationText('reviewDecisionTitle', versions.length === 1 ? reviewStatus(candidate) : `${page.title} · ${version}`);
  renderReviewFacts('reviewBasis', [[tr('稿件依据', 'Draft brief'), draftBasis, true], [tr('当前简报', 'Current brief'), currentBasis, true]]);
  const metadata = reviewMetadata(candidate);
  renderReviewFacts('reviewVersionFacts', [
    [tr('页面', 'Page'), page.title], [tr('版本', 'Version'), version, true], [tr('状态', 'Status'), reviewStatus(candidate)],
    ...(metadata ? [[tr('来源及时间', 'Origin and time'), metadata]] : []),
    ...(candidate.reviewed_revision != null ? [[tr('批准时核对的简报', 'Brief reviewed at approval'), reviewBriefVersion(candidate.reviewed_revision), true]] : []),
  ]);
  $('reviewBasisNote').dataset.state = mismatch ? 'mismatch' : '';
  views.delivery.implementationText('reviewBasisNote', !comparable ? tr('无法核对简报版本。', 'Brief revisions could not be verified.')
    : mismatch ? tr('简报已变更，请在版本详情中核对依据。', 'Brief changed. Check the inputs in version details.')
      : tr('稿件依据与当前简报版本一致。', 'The draft and current brief revisions match.'));
  const uncertain = decision?.state === 'unknown';
  const submitting = ws.approvalBusy && decision?.state === 'busy';
  const sourceReadable = views.workspace.projectSourceState(ws.project) === 'readable';
  const remaining = views.delivery.handoffPages().filter(item => !views.delivery.handoffApproval(item));
  const replace = approved && approved !== candidate ? reviewVersionName(approved, versions) : '';
  const help = submitting ? '' : uncertain ? tr('请重新核对批准记录。', 'Recheck the approval record.')
    : !savedBrief ? tr('请先在文档阶段保存本页简报。', 'Save this page brief in Docs first.')
      : currentApproval ? !sourceReadable ? tr('准备方案前，请在接入阶段核对源码读取权限。', 'Check source readability in Setup before preparing a proposal.')
        : remaining.length ? tr(`已确认 ${views.delivery.handoffPages().length - remaining.length} 页，可先选择单页或多页生成代码方案。`, 'Choose one or more approved pages to implement now.')
          : tr('进入代码方案后，由你另行启动生成。', 'Start generation separately in Code proposal.')
        : candidate !== latest ? tr(`当前批准流程要求最新版。请选择 ${reviewVersionName(latest, versions)}。`, `The approval workflow requires the latest version. Select ${reviewVersionName(latest, versions)}.`)
          : replace ? tr(`批准后，${version} 将替换 ${replace} 作为本页的实现依据。`, `Approval replaces ${replace} with ${version} as this page’s implementation reference.`)
            : tr('批准将此版本设为本页实现依据。代码方案和写回各有独立操作。', 'Approval sets this version as the implementation reference. Proposal generation and write-back have separate controls.');
  views.delivery.implementationText('reviewDecisionHelp', help);
  if (decision?.state === 'success' && !versions.some(item => item.id === decision.itemId && item.approved)) reviewDecisions.delete(key);
  views.delivery.implementationText('reviewReceipt', submitting ? tr(`正在批准 ${decision.version}…`, `Approving ${decision.version}…`)
    : decision?.state === 'success' && reviewDecisions.has(key) ? tr(`已批准 ${decision.version}。`, `${decision.version} approved.`) : '');
  views.delivery.implementationText('reviewApprovalError', !submitting && (uncertain || decision?.state === 'failed' && decision.itemId === candidate.id) ? decision.reason : '');
  const approve = $('reviewApprove');
  approve.hidden = currentApproval && !uncertain;
  approve.disabled = ws.approvalBusy || (!uncertain && !designCanApprove(candidate));
  approve.setAttribute('aria-busy', String(submitting));
  views.delivery.implementationText(approve.id, submitting ? tr(`正在批准 ${decision.version}…`, `Approving ${decision.version}…`)
    : uncertain ? tr('重新核对批准记录', 'Recheck approval record')
      : decision?.state === 'failed' && decision.itemId === candidate.id ? tr(`重试批准 ${version}`, `Retry approving ${version}`)
        : versions.length === 1 ? tr('批准此稿作为实现依据', 'Approve for implementation')
          : tr(`批准 ${version} 作为实现依据`, `Approve ${version} for implementation`));
  const exportOnly = !sourceReadable && currentApproval;
  const nextPage = remaining[0];
  $('reviewContinue').hidden = !currentApproval || !nextPage || uncertain;
  if (nextPage) {
    const hasDesign = pageDesigns(nextPage.id).length;
    views.delivery.implementationText('reviewContinue', hasDesign ? tr(`继续审阅「${nextPage.title}」`, `Review ${nextPage.title}`) : tr(`设计「${nextPage.title}」`, `Design ${nextPage.title}`));
    $('reviewContinue').onclick = () => {
      locateDesignPage(nextPage);
      if (!hasDesign && nextPage.document?.trim()) location.hash = 'design';
    };
  }
  if (exportOnly) {
    const count = views.delivery.handoffPages().length - remaining.length;
    views.delivery.implementationText('reviewPrepare', views.workspace.deliveryLabel(count, remaining.length));
    views.delivery.implementationText('reviewDecisionHelp', (remaining.length ? tr(`暂不包含：${remaining.map(p => p.title).join('、')}。`, `Excluded: ${remaining.map(p => p.title).join(', ')}. `) : '') + views.workspace.deliveryGuide());
  } else views.delivery.implementationText('reviewPrepare', tr('选择实现目标', 'Choose implementation targets'));
  $('reviewPrepare').hidden = (!currentApproval && (!sourceReadable || remaining.length === views.delivery.handoffPages().length)) || uncertain;
  $('reviewPrepare').disabled = ws.approvalBusy || ws.project.analysis?.inventory_confirmed === false;
  $('reviewSetupLink').hidden = sourceReadable || views.workspace.scratchProject() || !currentApproval;
  const regeneration = $('reviewRegenerate');
  const failure = designFailures.get(page.id);
  const active = ws.generating && ws.designJob?.id === ws.project.id && ws.designJob.current === page.id;
  regeneration.hidden = !mismatch && !failure && !active;
  const generationBlock = regeneration.hidden ? '' : active || ws.generating || ws.submittingPlan || planActive(ws.project.plan_run) || ws.watchingPlan?.unknown || ws.approvalBusy
    ? tr('请等待当前操作完成。', 'Wait for the current operation to finish.')
    : views.design.imageBlock([page]) || (!views.workspace.serverModelConfigured('image') && !relayReady('image') ? tr('图片模型未就绪，请查看模型设置。', 'The image model is unavailable. Check Model settings.') : '');
  regeneration.disabled = Boolean(generationBlock);
  views.delivery.implementationText('reviewGenerationHelp', generationBlock);
  views.delivery.implementationText('reviewGenerationState', active ? $('generationProgressText').textContent : failure ? tr(`生成失败：${userError(failure.reason)}`, `Generation failed: ${userError(failure.reason)}`) : '');
}

function submitDesignApproval(projectId, itemId, revision, signal) {
  return api(`/artifacts/${enc(projectId)}/${enc(itemId)}/approve`, {
    ...json('POST', {brief_revision: revision}),
    signal,
  });
}

async function checkReviewApproval(projectId, decision) {
  const data = await api(`/projects/${enc(projectId)}`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
  if (String(data.id) !== String(projectId) || !Array.isArray(data.artifacts)) throw new UserError(tr('批准记录不可用。', 'Approval records are unavailable.'));
  const records = data.artifacts.filter(item => item.page_id === decision.pageId);
  const saved = records.find(item => item.id === decision.itemId);
  if (!saved || typeof saved.approved !== 'boolean') throw new UserError(tr('未找到可核查的版本记录。', 'No verifiable version record was found.'));
  if (ws.project?.id === projectId) {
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
  if (!candidate || ws.approvalBusy) return;
  const projectId = ws.project.id;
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
  ws.approvalBusy = true;
  views.workspace.renderAvailability();
  try {
    let verified = false;
    if (!recheck) {
      const result = await submitDesignApproval(projectId, decision.itemId, decision.revision, AbortSignal.timeout(15000)).catch(error => {
        if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
        return undefined;
      });
      verified = result?.id === decision.itemId && result.page_id === decision.pageId && result.approved === true
        && (result.reviewed_revision ?? result.brief_revision) === decision.revision;
      if (verified && ws.project?.id === projectId) {
        for (const item of pageDesigns(decision.pageId)) item.approved = item.id === decision.itemId;
        Object.assign(findArtifact(decision.itemId), result);
      }
    }
    if (!verified) {
      try {
        verified = await checkReviewApproval(projectId, decision);
      } catch (error) {
        decision.state = 'unknown';
        decision.reason = tr(`未能确认 ${decision.version} 的批准结果：${userError(error)}`, `Could not verify approval of ${decision.version}: ${userError(error)}`);
        return;
      }
    }
    decision.state = verified ? 'success' : 'failed';
    decision.reason = verified ? '' : tr(`批准未完成。记录未显示 ${decision.version} 已按提交的简报版本获批。`, `Approval did not complete. The record does not show ${decision.version} approved for the submitted brief revision.`);
  } catch (error) {
    decision.state = 'failed';
    decision.reason = tr(`批准 ${decision.version} 失败：${userError(error)}`, `Could not approve ${decision.version}: ${userError(error)}`);
  } finally {
    ws.approvalBusy = false;
    if (ws.project?.id === projectId) {
      renderArtifacts();
      views.delivery.renderHandoff();
      views.workspace.updateBriefsNavigation();
    }
    views.workspace.renderAvailability();
    if (ws.project?.id === projectId && document.body.dataset.workspaceStage === 'review' && reviewContext().key === key) {
      const advanced = decision.state === 'success' && views.design.advanceAfterApproval(candidate);
      if (!advanced && document.activeElement === document.body) {
        const next = decision.state === 'success' ? $('reviewPrepare') : $('reviewApprove');
        (next.disabled || next.hidden ? $('reviewVersionsTitle') : next).focus({preventScroll: true});
      }
    }
  }
}

$('reviewApprove').onclick = approveVersionFromReview;
$('reviewPrepare').onclick = () => {
  renderVersionReview();
  if ($('reviewPrepare').hidden || $('reviewPrepare').disabled) return;
  if (views.workspace.projectSourceState(ws.project) !== 'readable') return views.delivery.downloadExport(true);
  location.hash = 'implementation';
};
$('reviewBriefLink').onclick = () => $('designBriefLink').click();
$('reviewCompareToggle').onclick = () => {
  const {key} = reviewContext();
  ws.reviewComparison = ws.reviewComparison?.key === key ? undefined : {key};
  renderVersionReview();
};
$('reviewCompareVersion').onchange = () => {
  if (!ws.reviewComparison) return;
  ws.reviewComparison.id = $('reviewCompareVersion').value;
  renderVersionReview();
};
$('reviewEnlarge').onclick = () => {
  const {page, candidate, versions} = reviewContext();
  if (candidate) previewImage(candidate, tr(`${page.title} · 当前候选：${reviewVersionName(candidate, versions)}`, `${page.title} · Current candidate: ${reviewVersionName(candidate, versions)}`), false, true);
};
$('reviewRegenerate').onclick = () => {
  const {page} = reviewContext();
  if (!page || $('reviewRegenerate').disabled) return;
  return generateDesign({project_id: ws.project.id, page_id: page.id, prompt: page.design_notes || ''});
};
$('reviewRetryLoad').onclick = () => {
  ws.specStartup = 'loading';
  renderVersionReview();
  return views.workspace.initializeWorkspace();
};

function fitReviewImage() {
  reviewZoom = 1;
  const image = $('largeImage');
  for (const property of ['width', 'max-width', 'max-height']) image.style.removeProperty(`--review-image-${property}`);
  $('imagePreviewFrame').scrollTo(0, 0);
  views.delivery.implementationText('reviewImageScale', tr('适配', 'Fit'));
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
  views.delivery.implementationText('reviewImageScale', `${Math.round(reviewZoom * 100)}%`);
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
  views.delivery.implementationText(control.id, tr('适配宽度', 'Fit preview width'));
}

$('reviewFit').onclick = () => setReviewFit($('reviewPreviews').dataset.fit !== 'width');

export {reviewBriefVersion, reviewMetadata, renderVersionReview, submitDesignApproval,
  fitReviewImage, setReviewFit};

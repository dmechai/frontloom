import {$, ws, UserError, userError, conflictErrors, onImplementationReview,
  implementationOpened, relayReady, notice, tr, enc, json, api, frontloomConfirm,
  startLongWait, stopLongWait, node, button, run, views, frontloomChoiceDialog} from './core.js?v=138';
import {verdict, labels, renderSteps, renderCheck, pageTitle} from './render-result.js?v=138';
import {briefDrafts, briefKey, chooseSpecPage, inventoryBusy} from './inventory.js?v=138';
import {selectDesignTarget, setDesignInspector, setDesignMode, setDesignScenario,
  isCurrentApproval, previewImage, pageDesigns, designVersionName,
  renderArtifacts} from './design.js?v=138';
import {reviewBriefVersion} from './review.js?v=138';

const handoffPages = () => ws.project?.pages.filter(page => page.selected) || [];
const handoffApproval = page => {
  const latest = ws.project?.artifacts.filter(item => item.page_id === page.id).at(-1);
  return latest && isCurrentApproval(latest) ? latest : undefined;
};
const targetChoices = new Map();
let eligibility;
function selection() {
  const id = ws.project?.id;
  if (!targetChoices.has(id)) targetChoices.set(id, {excluded: new Set(), policy: 'include_shared'});
  return targetChoices.get(id);
}
function loadEligibility() {
  const project = ws.project;
  if (!project || views.workspace.projectSourceState(project) !== 'readable') return;
  const key = JSON.stringify([implementationInputs(), handoffPages().map(p => [p.document_stale, !!p.document]), project.writable]);
  if (eligibility?.project === project && eligibility.key === key) return;
  const request = eligibility = {project, key};
  api(`/implementation/${enc(project.id)}/eligibility`).then(result => {
    if (!Array.isArray(result.pages) || !result.file_owners) throw new Error();
    request.data = result;
  }).catch(() => { request.failed = true; }).finally(() => {
    if (request === eligibility && ws.project === project) updateImplementationControls();
  });
}
function targetFacts() {
  const inventory = handoffPages();
  const data = eligibility?.project === ws.project ? eligibility?.data : undefined;
  const records = new Map((data?.pages || []).map(row => [row.page_id, row]));
  const allowed = inventory.filter(p => records.get(p.id)?.can_generate && handoffApproval(p) && p.document?.trim() && !p.document_stale);
  const choice = selection();
  const pages = allowed.filter(p => !choice.excluded.has(p.id));
  const ids = new Set(pages.map(p => p.id));
  const files = Object.entries(data?.file_owners || {}).filter(([, owners]) => ids.size && (!owners.length || owners.some(id => ids.has(id))));
  const shared = files.filter(([, owners]) => owners.length !== 1);
  const policy = shared.length ? choice.policy : 'include_shared';
  const paths = files.filter(([, owners]) => policy === 'include_shared' || (owners.length && owners.every(id => ids.has(id))));
  // Eligibility includes unselected records but omits their inventory categories.
  const categories = new Map((ws.project?.pages || []).map(p => [p.id, p.category]));
  const groups = ['page', 'dialog', 'state'].map((key, i) => ({
    key, label: ['页面', '弹窗', '状态'][i], items: [], affected: new Set(),
  }));
  for (const record of records.values()) {
    if (ids.has(record.page_id)) continue;
    const category = categories.get(record.page_id) || record.category;
    const group = groups.find(g => g.key === category) || groups[0];
    group.items.push(record);
  }
  const impact = shared.map(([name, owners]) => {
    const lines = [];
    for (const group of groups) {
      const matches = group.items.filter(p => !owners.length || owners.includes(p.page_id));
      if (!matches.length) continue;
      for (const p of matches) group.affected.add(p.page_id);
      const names = matches.map(p => p.title || p.path || p.page_id);
      lines.push(tr(`${group.label}：`, `${group.key}s: `) + names.join(tr('、', ', ')));
    }
    return lines.length ? `${name} · ${tr('需验证', 'Verify')}\n${lines.join('\n')}` : `${name} · ${tr('目标内共享', 'Shared by targets')}`;
  });
  const counts = groups.filter(g => g.affected.size).map(({key, label, affected}) =>
    tr(`${affected.size} 个${label}`, `${affected.size} ${key}${affected.size === 1 ? '' : 's'}`));
  const impactSummary = counts.length ? tr(`另影响 ${counts.join('、')}`, `Also affects ${counts.join(', ')}`)
    : tr('未影响其他页面或子项', 'No other pages or items affected');
  return {inventory, records, allowed, pages, shared, paths, policy, impact, impactSummary, loaded: !!data};
}
function targetDescription(page, facts) {
  const record = facts.records.get(page.id);
  const reasons = {brief_missing_or_stale: tr('简报缺失或过期', 'Missing or stale brief'), brief_expired: tr('简报已更新，需重新确认', 'Reapprove after brief changes'), design_not_approved: tr('未批准，先确认设计稿', 'Design not approved'), source_unreadable: tr('源码不可读', 'Unreadable source'), no_source_files: tr('无可用源码文件', 'No source files'), read_only: tr('只读，不能写回', 'Read only')};
  const version = handoffApproval(page);
  const issues = record?.reasons || [];
  const brief = issues.some(key => key === 'brief_missing_or_stale' || key === 'brief_expired') ? ''
    : !page.document?.trim() ? tr('缺少简报', 'No brief') : page.document_stale ? tr('简报已过期', 'Stale brief') : tr('简报有效', 'Current brief');
  return [version ? designVersionName(version) : '', brief, ...issues.map(key => reasons[key]), !record && tr('资格未核实', 'Not verified')].filter(Boolean).join(' · ');
}
function renderTargets(facts) {
  const {inventory, allowed, pages, paths, shared, policy, impact, working, loaded} = facts;
  $('planTargetOption').hidden = !inventory.length;
  $('retryEligibility').hidden = !eligibility?.failed;
  $('targetInvert').hidden = allowed.length < 2;
  for (const id of ['targetAll', 'targetClear', 'targetInvert', 'includeShared', 'pageOnly', 'expandTargets']) $(id).disabled = !!working || !allowed.length;
  $('planGenerate').hidden = !allowed.length;
  implementationText('planTargetHelp', !inventory.length ? tr('请先在盘点选入页面。', 'Select pages in Inventory.') : !loaded ? eligibility?.failed ? tr('资格查询失败，请重试。', 'Could not check eligibility. Retry.') : tr('正在核对实现材料…', 'Checking inputs…') : !allowed.length ? tr('暂无可生成页面，请补齐材料并确认设计稿。', 'Complete briefs and approve designs first.') : tr(`已选 ${pages.length} 页 · 跳过 ${inventory.length - allowed.length} 个不可用页面`, `${pages.length} selected · ${inventory.length - allowed.length} unavailable`));
  const list = $('planTargetPages');
  const records = facts.records;
  const rows = inventory.map(page => {
    const related = Object.entries(eligibility?.data?.file_owners || {}).filter(([, ids]) => !ids.length || ids.includes(page.id));
    const sharedCount = related.filter(([, ids]) => ids.length !== 1).length;
    const description = [targetDescription(page, facts), sharedCount && records.has(page.id) && tr(`${sharedCount} 个共享文件`, `${sharedCount} shared files`)].filter(Boolean).join(' · ');
    return [page.id, page.title, page.path, description, allowed.includes(page), pages.includes(page)];
  });
  const revisions = inventory.filter(page => page.brief_revision != null).map(page => `${page.title} · ${reviewBriefVersion(page.brief_revision)}`);
  $('targetRevisions').hidden = !revisions.length;
  implementationList('targetRevisionList', revisions);
  const signature = JSON.stringify([rows, working]);
  if (list.dataset.signature !== signature) {
    list.dataset.signature = signature;
    const focused = document.activeElement?.value;
    list.replaceChildren(...rows.map(([id, title, path, description, eligible, checked]) => {
      const row = node('li', '');
      const label = node('label', '');
      const input = node('input', '');
      input.type = 'checkbox'; input.value = id; input.checked = checked; input.disabled = !eligible || !!working;
      input.onchange = () => changeTargets(p => p.id === id ? input.checked : !selection().excluded.has(p.id));
  const copy = node('span', '');
      const briefLabel = tr('简报', 'Brief');
      copy.append(node('strong', title), node('code', path || ''));
      if (description) {
        const [fingerprint, ...rest] = description.split(/(?<=^| · )/);
        const isFingerprint = /^[a-f0-9]{64}$/i.test(fingerprint.trim());
        if (isFingerprint) {
          copy.append(node('small', rest.join('')));
          const details = node('details', '', 'workspace-evidence');
          details.append(node('summary', tr('技术详情', 'Technical details')),
            node('code', `${briefLabel} SHA-256 · ${fingerprint.trim()}`));
          copy.append(details);
        } else copy.append(node('small', description));
      }
      label.append(input, copy); row.append(label);
      return row;
    }));
    if (focused) Array.from(list.querySelectorAll('input')).find(item => item.value === focused)?.focus({preventScroll:true});
  }
  $('targetImpact').hidden = !shared.length;
  $('includeShared').checked = policy === 'include_shared';
  $('pageOnly').checked = policy === 'page_only';
  implementationText('sharedImpactText', `${facts.impactSummary} · ${tr(`${shared.length} 个共享文件`, `${shared.length} shared files`)}`);
  renderImpactAction();
  implementationText('sharedPreview', impact.join('\n'));
  implementationText('targetSummary', tr(`已选 ${pages.length} 页，预计涉及 ${paths.length} 个文件，其中 ${paths.filter(([, ids]) => ids.length !== 1).length} 个共享。生成不会写入源码。`, `${pages.length} pages, ${paths.length} possible files including ${paths.filter(([, ids]) => ids.length !== 1).length} shared. No source will be written.`));
}
function renderImpactAction() {
  implementationText('sharedImpactAction', $('sharedDetails').open ? tr('收起详情', 'Hide details') : tr('展开详情', 'Show details'));
}
$('sharedDetails').ontoggle = renderImpactAction;
function changeTargets(include) {
  const facts = implementationPlanFacts();
  if (facts.working) return;
  const choice = selection();
  choice.edited = true;
  const {excluded} = choice;
  for (const page of facts.allowed) include(page) ? excluded.delete(page.id) : excluded.add(page.id);
  updateImplementationControls();
}
$('targetAll').onclick = () => changeTargets(() => true);
$('targetClear').onclick = () => changeTargets(() => false);
$('targetInvert').onclick = () => changeTargets(p => selection().excluded.has(p.id));
$('expandTargets').onclick = () => $('planTargetPages').querySelector('input:not(:disabled)')?.focus();
$('retryEligibility').onclick = () => { eligibility = undefined; loadEligibility(); updateImplementationControls(); };
$('includeShared').onchange = $('pageOnly').onchange = () => {
  if (!implementationPlanFacts().working) {
    selection().edited = true;
    selection().policy = $('pageOnly').checked ? 'page_only' : 'include_shared';
  }
  updateImplementationControls();
};
function implementationInputs(pages = handoffPages()) {
  return {
    scope: JSON.stringify([ws.project?.path || '', ws.project?.analysis?.scope ?? null, ws.project?.analysis?.target_page ?? null, pages.map(page => page.id).sort()]),
    designs: JSON.stringify([ws.project?.analysis?.shared_revision || '', pages.map(page => [page.id, page.brief_revision, handoffApproval(page)?.id]).sort((a, b) => a[0].localeCompare(b[0]))]),
    pages: pages.map(page => ({title: page.title, path: page.path, revision: page.brief_revision})),
    approved: pages.flatMap(page => {
      const artifact = handoffApproval(page);
      return artifact ? [[page.title, pageDesigns(page.id).indexOf(artifact) + 1]] : [];
    }),
  };
}
function proposalInputsFromBasis(basis) {
  if (!basis || typeof basis !== 'object' || !Array.isArray(basis.pages)) return undefined;
  const pages = basis.pages.filter(page => page && typeof page === 'object');
  const pageIds = Array.isArray(basis.page_ids) ? [...basis.page_ids].sort() : pages.map(page => page.id).filter(Boolean).sort();
  return {
    scope: JSON.stringify([basis.project_path || '', basis.scope ?? null, basis.target_page ?? null, pageIds]),
    designs: JSON.stringify([basis.shared_revision || '', pages.map(page => [page.id, page.brief_revision, page.artifact_id]).sort((a, b) => a[0].localeCompare(b[0]))]),
    pages: pages.map(page => ({title: page.title, path: page.path, revision: page.brief_revision})),
    approved: pages.flatMap(page => {
      const index = pageDesigns(page.id).findIndex(artifact => artifact.id === page.artifact_id);
      return index >= 0 ? [[page.title, index + 1]] : [];
    }),
  };
}
function resolveRecoveredProposal(proposal, id) {
  const inputs = proposalInputsFromBasis(proposal.basis);
  const verification = proposal.verification;
  let invalid;
  if (!verification || typeof verification.valid !== 'boolean') {
    invalid = 'unverified';
  } else if (!verification.valid) {
    invalid = verification.reason || 'unverified';
  } else if (!inputs) {
    invalid = 'unverified';
  } else {
    const current = implementationInputs(proposalPages(proposal));
    if (inputs.scope !== current.scope) invalid = 'scope';
    else if (inputs.designs !== current.designs) invalid = 'designs';
  }
  return {...proposal, projectId: id, inputs, invalid};
}
function proposalPages(proposal) {
  const ids = proposal?.basis?.page_ids || proposal?.basis?.pages?.map(p => p.id);
  return handoffPages().filter(p => !ids || ids.includes(p.id));
}
function implementationStageLabel() {
  if (ws.implementationBusy) return ws.implementationOperation === 'write' ? tr('写入中', 'Writing') : tr('生成中', 'Generating');
  if (ws.implementationRecoveryEnabled) return tr('部分写回，待恢复', 'Partial write');
  if (ws.implementationWriteIssue && ws.implementationWriteIssue.id === ws.project?.id) return tr('待核对', 'Needs recheck');
  if (ws.implementation && verdict(ws.implementation.render_check) !== 'passed') return labels()[verdict(ws.implementation.render_check)];
  if (!ws.implementation && currentDelivery()?.source_state === 'restored') return tr('源码已恢复','Source restored');
  if (ws.implementation) return ws.implementation.invalid ? tr('需重新生成', 'Regeneration needed') : tr('待确认写回', 'Ready to write');
  if (ws.implementationReceipt) return ws.project?.deployment?.status === 'succeeded' ? tr('已部署', 'Deployed') : tr('已写入 · 待验证', 'Written · verify');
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
  const targets = targetFacts();
  const {pages} = targets;
  const source = views.workspace.projectSourceState(ws.project);
  const textReady = Boolean(ws.config?.ai_configured || relayReady('text'));
  const imageReady = views.workspace.serverModelConfigured('image') || relayReady('image');
  const chosen = !!pages.length;
  const pending = pages.filter(page => !handoffApproval(page));
  const missing = pages.filter(page => !page.document?.trim());
  const stale = pages.filter(page => page.document?.trim() && page.document_stale);
  const dirty = pages.filter(page => briefDrafts.has(briefKey(ws.project.id, page.id)));
  const issue = ws.implementationGenerationIssue?.id === ws.project?.id ? ws.implementationGenerationIssue : undefined;
  const working = ws.implementationBusy || !!ws.deliveryOperation || !!ws.deploymentJob || Boolean(ws.implementationLookup?.id === ws.project?.id && ws.implementationLookup) || ws.projectConnecting;
  const updatingInputs = inventoryBusy() || ws.pageSelectionBusy || ws.approvalBusy || Boolean(ws.briefWrite) || ws.pageBriefBatchBusy || ws.sharedBriefBusy || ws.analysisAdding;
  const next = working || updatingInputs ? tr('请等待当前任务或材料更新结束。', 'Wait for the current task or input update to finish.')
    : issue?.kind === 'unknown' ? tr('请先查询后台任务，再决定是否重试。', 'Check the background task before retrying.')
      : !ws.project ? tr('请先接入项目。', 'Connect a project first.')
        : ws.implementationRecoveryEnabled ? tr('请先恢复部分写回的文件。', 'Restore the partial write first.')
        : !chosen ? tr('请选择已确认页面。', 'Select approved pages.')
        : pages.some(page => !targets.paths.some(([, owners]) => !owners.length || owners.includes(page.id))) ? tr('部分页面没有可改的专属文件，请纳入公共改动或扩大选择。', 'Include shared files or select more pages.')
            : source !== 'readable' ? tr('请核对服务器目录和源码读取权限。', 'Check the server directory and source read access.')
              : missing.length || stale.length ? tr('请补齐或复核页面简报。', 'Complete or review the page briefs.')
                : pending.length ? tr('请在设计稿版本审阅中批准对应页面的最新版。', 'Approve the latest versions in Design version review.')
                  : !textReady ? tr('生成需要支持图片输入的文本模型。请检查模型设置或联系部署管理员。', 'Generation needs a text model with image-input support. Check Model settings or contact your deployment administrator.') : '';
  return {...targets, source, textReady, imageReady, chosen, pending, missing, stale, dirty, issue, working: working || updatingInputs, next};
}

function renderImplementationPlan(proposal, facts) {
  const {pages, source, textReady, imageReady, chosen, pending, missing, stale, dirty, issue, working, next} = facts;
  const scopeName = pages.length === 1 ? pages[0].title : tr(`已选 ${pages.length} 页`, `${pages.length} selected`);
  const name = ws.project?.name || ws.project?.path || tr('尚未连接项目', 'No project connected');
  const localizeNames = entries => entries.map(page => page.title).join(tr('、', ', '));
  const readable = source === 'readable';
  const readLabel = readable ? tr('可读取', 'Readable') : source === 'unreadable' ? tr('不可读取', 'Unreadable') : tr('尚未核实', 'Unverified');
  const knownWrite = typeof ws.project?.writable === 'boolean';
  const modelLabel = ready => ready ? tr('已配置', 'Configured') : ws.config ? tr('未就绪', 'Not ready') : tr('尚未核实', 'Unverified');
  implementationText('planContext', `${tr('当前项目：', 'Project: ')}${name} · ${tr('实现目标：', 'Target: ')}${chosen ? scopeName : tr('尚未选择', 'Not selected')}`);
  renderTargets(facts);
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
  implementationText('planSourceDetail', readable ? ws.project?.path || tr('可读取项目源码。', 'Project source is readable.') : tr('请检查服务器目录和读取权限。', 'Check the server directory and source read access.'));
  $('planSetupLink').hidden = readable;
  implementationText('planProject', name);
  implementationText('planRead', readLabel);
  implementationText('planWrite', knownWrite ? views.workspace.projectAccessLabel(ws.project.writable) : tr('尚未核实', 'Unverified'));
  implementationText('planTextModel', modelLabel(textReady));
  implementationText('planImageModel', modelLabel(imageReady));
  implementationText('planAccessHelp', knownWrite && !ws.project.writable ? tr('只读权限仅限制后续写回。生成方案使用文本模型。', 'Read-only access limits later write-back. Proposal generation uses the text model.') : tr('生成使用文本模型。写回需另行确认。', 'Write-back requires separate confirmation.'));
  const generatingPlan = ws.implementationBusy && ws.implementationOperation === 'generate';
  $('planGenerate').setAttribute('aria-disabled', String(Boolean(next)));
  $('planGenerate').setAttribute('aria-busy', String(generatingPlan));
  $('planCommand').dataset.state = next ? 'waiting' : 'ready';
  $('planCheckJob').hidden = !['unknown', 'result_unknown'].includes(issue?.kind) && !issue?.batch;
  $('planCheckJob').setAttribute('aria-disabled', String(working));
  $('planModelSettings').hidden = issue?.kind !== 'model';
  $('autoRepair').disabled = !!working;
  renderCheck(proposal, working, repairPage, keepOriginal);
  $('planGenerate').disabled = !!next;
  implementationText('planCommandHelp', next || (ws.project.writable === true && !facts.records.get(pages[0]?.id)?.reasons?.includes('read_only') ? tr('写入前可选看差异，需另行确认。', 'Diff optional. Writing requires confirmation.') : tr('只读项目可生成和导出方案，不可写回。', 'Read only: generate and export only.')));
  implementationText('planGenerate', generatingPlan ? tr('正在生成代码方案…', 'Generating proposal…') : issue?.batch ? tr('核对并继续', 'Review and continue') : issue ? tr('重试生成代码方案', 'Retry proposal generation') : proposal ? tr('重新生成代码方案', 'Regenerate proposal') : tr('生成代码方案', 'Generate code proposal'));
  implementationText('planError', issue ? implementationPlanError(issue.kind) : '');
  updateImplementationPlanTask(proposal);
  $('planResult').hidden = !proposal || generatingPlan;
  if (!proposal) return;
  badge('planResultState', !proposal.invalid, issue ? tr('上一次方案', 'Previous proposal') : proposal.invalid ? tr('仅供参考', 'Reference only') : tr('已生成', 'Generated'));
  implementationText('proposalImpact', coverageImpact(proposal.coverage, proposal.validation?.skipped));
  const paths = implementationWritePaths(proposal);
  implementationText('planResultSummary', paths.length ? tr(`差异涉及 ${paths.length} 个可识别文件。`, `The diff lists ${paths.length} identifiable file(s).`) : tr('请进入差异审阅查看原始差异。', 'Open diff review to inspect the original diff.'));
  const basis = proposal.inputs?.pages;
  const resultFacts = basis ? basis.map((page, index) => {
    const version = proposal.inputs.approved[index]?.[1];
    return [page.title, page.path, version && tr(`批准稿第 ${version} 版`, `Approved design version ${version}`)].filter(Boolean).join(' · ');
  }).concat(tr('生成输入包含当时可读的相关源码。', 'Generation included relevant source readable at submission.'))
    : [];
  const basisList = $('planResultBasis');
  const signature = JSON.stringify(resultFacts);
  if (basisList.dataset.signature !== signature) {
    basisList.dataset.signature = signature;
    implementationList(basisList.id, resultFacts);
  }
  implementationText('planResultNote', issue && !proposal.invalid ? tr('当前显示先前取得的方案。', 'Showing the previously retrieved proposal.') : '');
}

function updateImplementationPlanTask(proposal) {
  implementationText('planTask', ws.implementationBusy && ws.implementationOperation === 'generate' ? $('implementationProgressText').textContent
    : ws.implementationLookup && ws.implementationLookup.id === ws.project?.id ? tr('正在读取后台方案记录…', 'Checking background proposal records…')
      : proposal && !ws.implementationGenerationIssue ? tr('方案已生成，可查看代码差异。', 'Proposal generated. The code diff is available.') : '');
}

function onlyFailedPages(batch, ids) {
  return ids.length > 0 && ids.every(id => batch.pages.some(page => page.id === id && page.state === 'failed'));
}

function pageProgress(batch) {
  if (!batch?.pages?.length) return '';
  const names = {queued:tr('未开始','Queued'), sending:tr('等待响应','Waiting'), checking:tr('校验中','Checking'),
    saved:tr('已暂存','Saved'), unknown:tr('结果未知','Unknown'), failed:tr('未通过','Rejected')};
  const pages = batch.pages.map(p => `${p.title}：${names[p.state] || '—'}`).join(' · ');
  return ` ${tr('批次','Batch')} ${batch.batch_id.slice(0,8)} · ${tr('已暂存','Saved')} ${batch.completed}/${batch.total} · ${pages}`;
}

function implementationPlanError(kind, pageId = ws.implementationGenerationIssue?.pageId) {
  const base = {
    local_visibility: tr('无法确认局部显隐改动只缩小了原有范围，已停止生成，未写入源码。请保留原有显隐条件后重新生成。', 'The visibility change could not be verified as narrower. Nothing was written. Preserve existing conditions and regenerate.'),
    side_track: tr('副列最小宽度可能挤压窄屏内容，已停止生成，未写入源码。请调整分栏或换行方式后重新生成。', 'The side column may crowd narrow screens. Generation stopped before writing. Adjust columns or wrapping and regenerate.'),
    unsafe_presentation: tr('布局、样式作用范围或功能锚点未通过安全检查，已停止生成，未写入源码。请核对页面布局和显隐条件后重新生成。', 'Layout, style scope or functional anchors failed safety checks. Nothing was written. Check layout and visibility, then regenerate.'),
    interrupted: tr('代码生成已中断，请核对后重新生成。','Code generation interrupted. Review and retry.'),
    legacy_plan: tr('保留有旧版方案，但缺少差异或校验记录，请重新生成。','Legacy proposal lacks review data. Regenerate it.'),
    complete: tr('上次写回已完成，请验证项目。','Last write completed. Verify the project.'),
    write_interrupted: tr('写回结果不明，请逐文件核对后再操作。','Write result uncertain. Check files first.'),
    other_session: tr('其他会话有未结束的写码批次，请回原会话核对。','Check the unfinished batch in the original session.'),
    basis_changed: tr('源码、确认稿、模型或生成范围已变化，未续跑。原进度已保留，请恢复原条件或明确放弃暂存。','Inputs changed. Progress kept. Restore the original inputs or explicitly restart.'),
    result_unknown: tr('未收到完整响应（超时或连接中断），上游结果未知。没有自动重发。请先核对用量，再决定是否发起新尝试。','No complete response. Upstream result unknown; no automatic retry. Check usage first.'),
    storage: tr('无法保存进度，请核对存储空间和权限。','Cannot save progress. Check storage and permissions.'),
    cancelled: tr('本地已停止，不代表上游已撤销。','Stopped locally. Upstream cancellation is not guaranteed.'),
    unknown: tr('等待超时或无法连接后台，结果未知，未自动重发。任务可能仍在后台运行。请先点击「查询后台任务」确认或恢复；已选范围仍保留。', 'Status check timed out or lost connection; the task may still be running. Check background task status first. Your selected scope is kept.'),
    material: tr('生成依据已变更或无法访问。请从接入或材料来源重新核对，再重试。', 'An input changed or could not be accessed. Recheck Setup and the input views, then retry.'),
    validation: tr('代码方案未通过校验，请核对源码和确认稿后重新生成。', 'Check the source and approved designs, then regenerate.'),
    model: tr('文本模型未能处理请求，请核对渠道或服务状态。', 'Check the text model channel or service status.'),
    format: tr('服务返回的方案无法读取。请稍后重新生成；已有方案仍可查看。', 'The returned proposal could not be read. Try generating again later. Any previous proposal is still available.'),
    access: tr('部署服务拒绝了生成或查询请求。请让管理员核对该接口的访问规则。', 'The deployment rejected proposal generation or lookup. Ask the administrator to check access.'),
    service: tr('方案生成未完成。请检查服务连接后重试。', 'Proposal generation did not complete. Check the service connection and retry.'),
  }[kind] || tr('方案生成失败。请检查材料和文本模型后重试。', 'Generation failed. Check the inputs and text model, then retry.');
  const page = pageId && ws.project?.pages?.find(item => item.id === pageId);
  return (page ? `${page.title}：${base}` : base) + pageProgress(ws.implementationGenerationIssue?.batch);
}


$('planDesignLink').onclick = () => {
  const page = handoffPages().find(item => !handoffApproval(item)) || handoffPages()[0];
  if (page) selectDesignTarget(page.id);
};
$('planBriefLink').onclick = event => {
  const {pages, missing, stale, dirty} = implementationPlanFacts();
  const page = handoffPages().find(item => !item.document?.trim() || item.document_stale) || missing[0] || stale[0] || dirty[0] || pages[0];
  if (!page) return;
  event.preventDefault();
  chooseSpecPage(page.id);
  location.hash = 'spec';
};

function unresolvedImplementationConflicts(proposal) {
  const pending = new Map();
  const pages = new Map((ws.project?.pages || []).filter(page => page.selected).map(page => [page.id, page]));
  const candidates = [];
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

function coverageImpact(coverage, skipped) {
  const files = new Set(), affected = new Set();
  for (const row of coverage || []) {
    for (const [name, kind] of Object.entries(row.file_impact || {})) {
      if (kind !== 'page_specific') files.add(name);
      if (kind === 'unknown_shared') affected.add(tr('其他引用页（范围待核对）', 'Other consumers (verify manually)'));
    }
    for (const id of row.unselected_page_impacts || []) affected.add(ws.project.pages.find(p => p.id === id)?.title || tr('其他页面', 'Other pages'));
  }
  return [files.size && tr('共享文件：', 'Shared files: ') + [...files].join('、'), affected.size && tr('请验证未选页面：', 'Verify unselected pages: ') + [...affected].join('、'), skipped?.length && tr('未自动检查：', 'Not automatically checked: ') + skipped.join('、')].filter(Boolean).join(' · ');
}
let shownResult;
function showWorkStage(proposal, facts, writeIssue) {
  const written = !proposal && !writeIssue && !ws.implementationRecoveryEnabled && !facts.issue && !!ws.implementationReceipt && ws.implementationOperation !== 'generate';
  const result = proposal || (written && ws.implementationReceipt);
  if (shownResult !== result) {
    shownResult = result;
    $('targetEditor').open = !result || !!proposal?.invalid || !!proposal && verdict(proposal.render_check) === 'unverified';
    setDiffOpen(!!proposal && onImplementationReview());
    $('handoff').open = false;
  }
  $('handoff').hidden = $('toggleDiff').hidden = !proposal;
  setDiffOpen(!!proposal && !$('optionalDiff').hidden);
  $('writeAction').hidden = !proposal && !writeIssue;
  $('writeOutcome').hidden = !written;
  $('implementationActivity').hidden = written;
  $('planContext').dataset.state = written ? 'receipt' : 'selection';
  if (proposal) implementationText('planContext', `${ws.project.name} · ${$('implementationReviewTarget').textContent}`);
  if (written) {
    implementationText('implementationFeedback', '');
    implementationText('planContext', `${ws.project?.name || ''} · ${implementationStageLabel()}`);
  }
  const current = written ? 4 : proposal && verdict(proposal.render_check) === 'passed' && !proposal.invalid && ws.implementationOperation !== 'generate' ? 3 : facts.loaded && !facts.allowed.length ? 1 : 2;
  $('implementationFlow').querySelectorAll('li').forEach((item, i) => {
    item.dataset.step = `${i + 1}/5`;
    item.setAttribute('aria-current', i === current ? 'step' : 'false');
  });
}
function updateImplementationControls() {
  const proposal = ws.project && ws.implementation?.projectId === ws.project.id ? ws.implementation : undefined;
  const selected = proposalPages(proposal);
  const remaining = selected.filter(page => !handoffApproval(page));
  const unresolvedConflictCount = unresolvedImplementationConflicts(proposal).length;
  const inputs = implementationInputs(selected);
  if (proposal?.inputs && !proposal.invalid) {
    if (proposal.inputs.scope !== inputs.scope) proposal.invalid = 'scope';
    else if (proposal.inputs.designs !== inputs.designs) proposal.invalid = 'designs';
  }
  const stale = Boolean(proposal?.invalid || (proposal && remaining.length));
  const textOk = Boolean(ws.config?.ai_configured || relayReady('text'));
  const planFacts = implementationPlanFacts();
  const writable = ws.project?.writable === true && !selected.some(p => planFacts.records.get(p.id)?.reasons?.includes('read_only'));
  const blocked = planFacts.loaded && selected.some(p => !planFacts.records.get(p.id)?.can_generate);
  const changedTargets = proposal && planFacts.loaded && !stale && (implementationInputs(planFacts.pages).scope !== inputs.scope || (proposal.shared_file_policy && proposal.shared_file_policy !== planFacts.policy));
  implementationText('targetMismatch', changedTargets ? tr('选择或共享策略已变更，请重新生成后再写回。', 'Targets or sharing policy changed. Regenerate before writing.') : '');
  const ready = Boolean(proposal && !stale && !blocked && !changedTargets);
  const gate = verdict(proposal?.render_check);
  const permitted = gate === 'passed' && !planFacts.issue && (!ws.project?.source_mode || ws.project.source_mode === 'server');
  $('exportDiff').hidden = writable || !proposal?.diff || !permitted;
  $('applyImplementation').hidden = !writable || !permitted;
  const writePaths = implementationWritePaths(proposal);
  const writeIssue = ws.implementationWriteIssue?.id === ws.project?.id ? ws.implementationWriteIssue : undefined;
  const generationIssue = ws.implementationGenerationIssue?.id === ws.project?.id ? ws.implementationGenerationIssue : undefined;
  const loadingProposal = Boolean(ws.implementationLookup && ws.implementationLookup.id === ws.project?.id);
  const state = stale ? ['attention', tr('方案仅供参考', 'Reference only')]
    : ready && !proposal.diff.trim() ? ['idle', tr('无文件变更', 'No file changes')]
      : ready ? ['idle', tr('已生成', 'Generated')]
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
  implementationCondition('implementationRead', planFacts.source === 'readable' ? 'ready' : 'neutral', !ws.project ? tr('未连接', 'Not connected') : planFacts.source === 'readable' ? tr('源码可读取', 'Source readable') : planFacts.source === 'unreadable' ? tr('源码不可读取', 'Source unreadable') : tr('尚未核实', 'Unverified'));
  implementationCondition('implementationAccess', writable ? 'ready' : 'neutral', typeof ws.project?.writable === 'boolean' ? views.workspace.projectAccessLabel(ws.project.writable) : tr('尚未核实', 'Unverified'));
  implementationText('writeHeaderAccess', `${tr('项目权限：', 'Project access: ')}${$('implementationAccess').textContent}`);
  implementationText('writeHeaderTask', `${tr('后台任务：', 'Background task: ')}${ws.implementationBusy ? ws.implementationOperation === 'write' ? tr('正在处理写回请求', 'Processing write request') : tr('正在生成或查询方案', 'Generating or checking proposal') : tr('无进行中任务', 'No active task')}`);
  implementationText('writeStageStatus', implementationStageLabel());
  $('implementationState').dataset.state = state[0];
  implementationText('implementationState', state[1]);
  $('applyImplementation').setAttribute('aria-busy', String(ws.implementationBusy && ws.implementationOperation === 'write'));
  $('implementationStaleReview').classList.toggle('hidden', !stale);
  implementationCondition('implementationApproval', selected.length && !remaining.length ? 'ready' : 'warning', !selected.length
    ? tr('待选择 · 请在内容单元盘点中勾选目标内容单元。', 'Content units needed · select target content units in inventory.') : remaining.length
      ? tr(`待确认 · ${remaining.map(page => page.title).join('、')}`, `Approval needed · ${remaining.map(page => page.title).join(', ')}`)
      : tr(`✓ 已确认 ${selected.length}/${selected.length} 个内容单元的最新版`, `✓ Latest designs approved for ${selected.length}/${selected.length} content units`));
  implementationCondition('implementationModel', textOk ? 'ready' : 'warning', textOk ? tr('✓ 已配置文本模型。生成需要模型支持图片输入。', '✓ Text model configured. Generation requires image input support.') : tr('未就绪 · 请在模型设置中检查文本模型。', 'Not ready · check the text model in Model settings.'));
  const fresh = proposal?.invalid === 'unverified' ? tr('已恢复后台方案，但无法核实它所依据的确认稿。差异可供参考；写入前须重新生成。', 'The background proposal was recovered, but its design basis could not be verified. You can review it for reference; regenerate before writing.')
    : proposal?.invalid === 'scope' ? tr('改动范围已变更，请重新生成。', 'The scope changed. Generate a new proposal.')
      : proposal?.invalid === 'source' ? tr('项目源码在方案生成后已变化，请重新生成方案。', 'Project source changed after this proposal was generated. Generate a new proposal.')
        : proposal?.invalid === 'designs' || (proposal && remaining.length) ? tr('功能文档或确认稿已变更，请核对后重新生成。', 'Briefs or approved designs changed. Review them and regenerate.')
          : ['conflict', 'write-result'].includes(proposal?.invalid) ? tr('此次写回未获完整确认。请先核对目标项目中的源码，再重新生成方案。', 'This write was not fully confirmed. Inspect the target source before generating a new proposal.')
            : tr('写入前由服务器复查源文件及方案是否仍有效。', 'The server rechecks the source and proposal before writing.');
  implementationCondition('implementationFreshness', stale ? 'warning' : 'neutral', stale ? fresh : '');
  implementationText('implementationStatusNote', stale ? fresh : generationIssue && proposal ? tr('本次生成未完成；仍显示之前的方案，并非本次生成结果。', 'Generation did not complete. The previous proposal is still shown; it is not a new result.') : '');
  $('applyImplementation').disabled = !permitted || planFacts.source !== 'readable' || !!planFacts.working || !!ws.implementationRecoveryEnabled || !ready || !writable || !selected.length || !proposal?.token || !writePaths.length;
  implementationText('applyImplementation', ws.implementationBusy && ws.implementationOperation === 'write' ? tr('正在写入源码…', 'Writing to source…') : tr('写入项目源码…', 'Write to project source…'));
  implementationText('implementationWriteScope', proposal && writePaths.length ? tr(`方案涉及 ${writePaths.length} 个可识别文件：${writePaths.join('、')}`, `The proposal lists ${writePaths.length} identifiable file(s): ${writePaths.join(', ')}`) : proposal ? tr('当前差异未提供可确认的逐文件范围。', 'The diff does not provide a verifiable file list.') : '');
  implementationText('implementationWriteError', writeIssue ? tr(`未能确认本次写回结果：${writeIssue.message}。若部分文件已写入，请先核对目标源码和服务器记录，再决定是否重新生成。`, `Could not confirm this write: ${writeIssue.message}. Some files may have been written. Check the target source and server records before generating again.`) : '');
  const writeHelp = proposal && !permitted ? tr('隔离渲染或源码依据未通过，请先修复后重新生成。','The isolated render or source basis is incomplete. Resolve it and regenerate before writing.')
    : !ws.project ? tr('请先连接项目。', 'Connect a project first.')
    : typeof ws.project.writable !== 'boolean' ? tr('尚未确认写权限。可继续查看已有差异。', 'Write permission is unverified. Existing diffs remain available.')
      : !writable ? tr('项目为只读，可继续审阅，但不能写入。', 'This project is read-only. Review is available; writing is disabled.')
        : changedTargets ? $('targetMismatch').textContent
        : blocked ? tr('目标材料或源码不可用，请重新检查目标。', 'Check target inputs and source access.')
        : proposal && !proposal.diff.trim() ? tr('此方案没有文件变更。', 'This proposal has no file changes.')
      : ws.implementationBusy || ws.projectConnecting ? tr('请等待当前任务结束。', 'Wait for the current task to finish.')
        : !selected.length ? tr('没有选中的内容单元；请在内容单元盘点中勾选目标内容单元。', 'No content units are selected. Select target content units in inventory.')
          : remaining.length ? tr(`还有内容单元未确认最新版设计：${remaining.map(page => page.title).join('、')}。`, `Approve the latest designs for these content units: ${remaining.map(page => page.title).join(', ')}.`)
            : stale ? tr('方案已过期；请查看上方原因说明并重新生成。', 'The proposal is stale. Check the reason above and regenerate it.')
              : !proposal ? ''
                : !proposal.token || !writePaths.length ? tr('无法核实写回标识或文件范围，暂不能写回。', 'The write identifier or file scope could not be verified. Writing is unavailable.')
                  : unresolvedConflictCount ? tr(`还有 ${unresolvedConflictCount} 项设计冲突，可在「检查结果」中查看，也可直接点击「写入项目源码…」确认写回。`, `${unresolvedConflictCount} design conflict(s) remain. You can review them under Check results or click “Write to project source…” to confirm write-back.`)
                    : tr('当前项目已有写入权限。点击「写入项目源码…」会先打开确认弹窗，确认后才会写入文件。', 'This project has write access. Clicking “Write to project source…” opens a confirmation dialog before writing files.');
  implementationText('implementationWriteHelp', changedTargets ? '' : writeHelp);
  $('implementationWriteHelp').dataset.state = $('applyImplementation').disabled ? 'blocked' : 'ready';
  $('applyImplementation').title = writeHelp;
  renderImplementationPlan(proposal, planFacts);
  showWorkStage(proposal, planFacts, writeIssue);
  if (proposal && !permitted && !writeIssue) $('writeAction').hidden = true;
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
    await api(`/projects/${enc(ws.project.id)}/design-conflicts`, json('POST', body));
  } catch (error) {
    conflictErrors.set(conflict, tr(`未能保存「${titles[decision]}」，请重试。${userError(error)}`, `Could not save “${titles[decision]}”. Please retry. ${userError(error)}`));
    renderImplementationReview(ws.implementation);
    return;
  }
  conflictErrors.delete(conflict);
  if (decision === 'page_exception') {
    const target = ws.project.pages.find(item => item.id === page.page_id);
    target.self_check_status = 'pending_review';
    page.conflicts = (page.conflicts || []).filter(item => item !== conflict);
    const currentCoverage = ws.implementation?.coverage?.find(item => item.page_id === page.page_id);
    if (currentCoverage) { currentCoverage.conflicts = page.conflicts; currentCoverage.self_check_status = 'needs_review'; }
    renderImplementationReview(ws.implementation);
    target.design_overrides = [...(target.design_overrides || []), {element: body.element, contract: body.contract, design: body.design}];
    notice($('implementationFeedback'), tr('已记录本页例外；不会影响其他页面。', 'Page exception recorded; other pages are unchanged.'));
  } else if (decision === 'revise_design') {
    location.hash = 'design';
    selectDesignTarget(page.page_id);
    setDesignScenario('iterate');
    setDesignMode('refine');
    setDesignInspector(true);
  } else {
    ws.implementation.invalid = 'unverified';
    for (const item of ws.project.artifacts) item.approved = false;
    if (ws.project.analysis) ws.project.analysis.design_brief += `\n\n## Confirmed contract update: ${body.element}\n${body.contract}\nAccepted design: ${body.design}`;
    notice($('implementationFeedback'), tr('共享契约已更新；受影响的设计稿需重新审阅，并重新生成代码方案。', 'Shared contract updated; affected designs need review and the code proposal must be regenerated.'));
  }
  renderArtifacts();
  renderHandoff();
}

function renderImplementationReview(proposal) {
  const {checked = [], skipped = []} = proposal?.validation ?? {};
  const coverage = proposal?.coverage ?? [];
  for (const record of coverage) {
    const targetPage = ws.project?.pages.find(page => page.id === record.page_id);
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
  const loading = Boolean(ws.implementationLookup && ws.implementationLookup.id === ws.project?.id);
  const issue = ws.implementationGenerationIssue?.id === ws.project?.id ? ws.implementationGenerationIssue : undefined;
  const hasReviewContent = Boolean(proposal && (!noChanges || proposal.validation || coverage.length));
  $('implementationReviewEmpty').classList.toggle('hidden', Boolean(proposal) && !noChanges);
  $('implementationReviewControls').classList.toggle('hidden', !hasReviewContent);
  implementationText('implementationReviewEmpty', noChanges ? tr('此方案没有文件变更。', 'This proposal has no file changes.')
    : loading ? tr('正在加载文件列表…', 'Loading the file list…')
      : issue ? implementationPlanError(issue.kind)
        : '');
  const opened = proposal ? implementationOpened.get(proposal) || new Set() : new Set();
  if (proposal) implementationOpened.set(proposal, opened);
  const fileTally = files.length && files.every(file => file.name) ? `(${files.length})` : '';
  implementationText('implementationDiffCount', fileTally);
  implementationText('implementationFileTally', fileTally);
  $('implementationCheckedCount').textContent = proposal?.validation ? `(${checked.length})` : '';
  $('implementationSkippedCount').textContent = proposal?.validation ? `(${skipped.length})` : '';
  for (const control of $('implementationReviewControls').querySelectorAll('button')) {
    const active = ws.implementationView === control.dataset.implView;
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
    const component = page.component ? ` (${page.component})` : '';
    item.append(node('strong', `${page.title}${component}${page.conflicts?.length ? ` · ${tr('有设计冲突', 'Design conflicts')}` : ''}`));
    item.append(node('p', [page.summary, page.consistency, page.files, coverageImpact([page])].filter(Boolean).join(' · ')));
    item.append(node('p', tr('写回前查看改动摘要；应用写回需要一次确认。', 'Review the change summary; applying it requires one confirmation.')));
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
    ws.implementationFile = files[index] ? index : 0;
    const file = validFileList ? files[ws.implementationFile] : undefined;
    if (file && !$('optionalDiff').hidden && ws.implementationView === 'diff') opened.add(ws.implementationFile);
    implementationText('implementationFileProgress', file ? tr(`${ws.implementationFile + 1} / ${files.length} · 已打开 ${opened.size} 个文件`, `${ws.implementationFile + 1} / ${files.length} · ${opened.size} file(s) opened`) : '');
    for (const control of list.querySelectorAll('button')) control.setAttribute('aria-pressed', String(Number(control.dataset.implFile) === ws.implementationFile));
    for (const [id, blocked] of [['implementationPrevFile', ws.implementationFile === 0], ['implementationNextFile', ws.implementationFile >= files.length - 1]]) {
      $(id).setAttribute('aria-disabled', String(blocked));
    }
    implementationText('implementationDiffTitle', file?.name || tr('代码差异', 'Code diff'));
    const text = file?.text || diff || (proposal ? tr('方案未返回代码差异。', 'No diff was returned for this proposal.') : '');
    const panel = $('implementationComparison');
    const code = $('implementationDiffCode');
    // Only align hunks when the file boundary and line counts are known.
    if (code.dataset.text !== text || code.dataset.language !== ws.language || code.dataset.framed !== String(Boolean(file))) {
      const comparison = file && implementationComparison(text);
      panel.replaceChildren(...(comparison ? [renderImplementationComparison(text)] : []));
      panel.classList.toggle('hidden', !comparison);
      $('implementationRawDiff').classList.toggle('hidden', Boolean(comparison));
      implementationText('implementationDiffStats', file ? [describeChange(file.kind), comparison && `+${comparison.added} / −${comparison.removed}`].filter(Boolean).join(' · ') : diff ? tr('原始差异 · 无法可靠按文件拆分', 'Raw diff · file boundaries unavailable') : '');
      code.textContent = comparison ? '' : text;
      code.dataset.text = text;
      code.dataset.language = ws.language;
      code.dataset.framed = String(Boolean(file));
    }
    if (resetScroll) $('implementationDiff').scrollTo(0, 0);
  }
  for (const [id, step] of [['implementationPrevFile', -1], ['implementationNextFile', 1]]) {
    $(id).onclick = () => { if ($(id).getAttribute('aria-disabled') !== 'true') showFile(ws.implementationFile + step, true); };
  }
  const signature = JSON.stringify([ws.language, validFileList ? files.map(file => [file.name, file.kind]) : [], checked, skipped]);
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
  showFile(ws.implementationFile);
  if (changedList && focusIndex !== undefined && ws.implementationView === 'diff' && document.body.dataset.workspaceStage === 'write') {
    (list.querySelectorAll('button')[Number(focusIndex)] || $('implementationState')).focus({preventScroll: true});
  }
}
for (const control of $('implementationReviewControls').querySelectorAll('button')) control.onclick = () => {
  ws.implementationView = control.dataset.implView;
  renderImplementationReview(updateImplementationControls());
};
function setDiffOpen(open) {
  $('optionalDiff').hidden = !open;
  $('toggleDiff').setAttribute('aria-expanded', String(open));
  implementationText('toggleDiff', open ? tr('收起差异', 'Hide diff') : tr('查看差异与检查结果（可选）', 'View diff and checks (optional)'));
}
$('toggleDiff').onclick = event => {
  event.preventDefault();
  setDiffOpen($('optionalDiff').hidden);
  if (!$('optionalDiff').hidden) renderImplementationReview(updateImplementationControls());
};
$('exportDiff').onclick = () => {
  if ($('exportDiff').hidden || !ws.implementation?.diff) return;
  const link = node('a', '');
  link.download = 'frontloom.patch';
  link.href = URL.createObjectURL(new Blob([ws.implementation.diff], {type: 'text/plain'}));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
};
function currentDelivery() {
  return ws.deliveryOwner === ws.project ? ws.deliveryState : undefined;
}

async function refreshDelivery(owner) {
  if (!owner || owner !== ws.project || owner.source_mode && owner.source_mode !== 'server') return;
  const request = ws.deliveryRequest = {};
  const state = await api(`/implementation/${enc(owner.id)}/delivery-state`, {cache:'no-store',signal:AbortSignal.timeout(15000)}).catch(() => null);
  if (owner !== ws.project || ws.deliveryRequest !== request) return;
  ws.deliveryOwner = owner;
  ws.deliveryState = state?.source_state ? state : {source_state:'unknown',preview_state:'unknown'};
  if (state?.source_state === 'partial_failure') ws.implementationRecoveryEnabled = true;
  if (state?.preview_state === 'restored' && owner.deployment) Object.assign(owner.deployment,{status:undefined,refreshing:false});
  renderHandoff();
}

function renderDelivery(proposal, receipt, local) {
  const state = currentDelivery() || receipt || proposal?.render_check || {};
  const op = ws.deliveryOperation;
  const busy = !!(op || ws.implementationBusy || ws.deploymentJob || ws.implementationLookup);
  $('deliveryStates').hidden = !!local || !ws.project || !(proposal || receipt || state.task_id || ws.implementationRecoveryEnabled || op);
  const source = op === 'source' ? 'restoring' : state.source_state;
  const sourceLabel = {unchanged:'未改',written:'已写回',restoring:'恢复中',restored:'已恢复',partial_failure:'部分写回失败'};
  const previewLabel = {unchanged:'仍是上一版',previous:'仍是上一版',switched:'已切换',restored:'已回滚',unavailable:'未启用'};
  implementationText('sourceResult', `源码：${sourceLabel[source] || '状态待核实'}`);
  implementationText('previewResult', `预览：${op === 'preview' ? '回滚中' : previewLabel[state.preview_state] || '状态待核实'}`);
  $('restoreSource').hidden = !(state.task_id && state.can_restore_source && ws.project?.writable);
  $('restorePreview').hidden = !(state.active && state.can_restore_preview && ws.project?.writable);
  $('restoreSource').disabled = $('restorePreview').disabled = busy;
  implementationText('restoreFeedback', ws.restoreMessage && ws.restoreMessage.owner === ws.project ? ws.restoreMessage.text : '');
}

async function restoreDelivery(kind) {
  const owner = ws.project, state = currentDelivery();
  const source = kind === 'source';
  const control = $(source ? 'restoreSource' : 'restorePreview');
  if (!state || control.disabled || control.hidden) return;
  const token = source ? state.task_id : state.active;
  const question = source ? tr('恢复写回前的源码并撤销本次部署资格？不会回滚预览。','Restore source and revoke deployment eligibility? Preview stays unchanged.')
    : tr('仅回滚 8795 预览指针？不会更改用户源码。','Roll back only the preview pointer? Source stays unchanged.');
  if (!await frontloomConfirm(question) || owner !== ws.project || state !== currentDelivery() || control.disabled) return;
  ws.deliveryOperation = kind;
  ws.restoreMessage = undefined;
  renderHandoff();
  try {
    await api(`/implementation/${enc(owner.id)}/restore-${kind}`,json('POST',{token}));
    if (owner !== ws.project) return;
    if (source) {
      if (ws.implementation) ws.implementation.invalid = 'source';
      ws.implementationReceipt = owner.write_receipt = {...ws.implementationReceipt,source_state:'restored',deployment_token:null,render_check:null};
      try { localStorage.removeItem(`frontloom-write:${owner.id}`); } catch { /* storage disabled */ }
    } else if (owner.deployment) Object.assign(owner.deployment,{status:undefined,refreshing:false});
    ws.restoreMessage = {owner,text:source ? '已恢复源码，未操作预览。' : '已回滚预览，未操作源码。刷新后查看。'};
  } catch {
    ws.restoreMessage = {owner,text:'无法确认恢复完成，请核对当前版本与权限后重试。'};
  } finally {
    await refreshDelivery(owner);
    ws.deliveryOperation = undefined;
    renderHandoff();
  }
}
$('restoreSource').onclick = () => restoreDelivery('source');
$('restorePreview').onclick = () => restoreDelivery('preview');

function renderHandoff() {
  const proposal = updateImplementationControls();
  const selected = proposalPages(proposal);
  const approved = selected.filter(handoffApproval).length;
  implementationText('implementationProject', ws.project?.name || tr('未连接项目', 'No project connected'));
  implementationText('implementationPath', ws.project?.path || '—');
  implementationText('implementationScope', ws.project?.analysis?.scope === 'single' ? tr('单内容单元修改', 'Single-content-unit change') : ws.project?.analysis?.scope === 'full' ? tr('全量重设计', 'Whole frontend') : selected.length ? tr('所选内容单元', 'Selected content units') : '—');
  implementationText('implementationTargets', selected.length ? selected.map(page => page.path ? `${page.title} · ${page.path}` : page.title).join(tr('、', ', ')) : ws.project?.analysis?.target_page || '—');
  implementationText('handoffIntro', ws.project ? tr(`已确认 ${approved}/${selected.length} 个所选内容单元。方案使用已确认设计稿、功能文档和相关源码片段。生成不会写入项目。`, `${approved}/${selected.length} selected content units approved. The proposal uses approved designs, briefs, and relevant source excerpts. Generating does not write to the project.`) : tr('连接项目并确认所选内容单元的设计稿后，即可在此交接审阅。', 'Connect a project and approve the selected designs to start handoff.'));
  const inputs = $('implementationInputTags');
  $('restoreWriteBack').classList.toggle('hidden', !ws.implementationRecoveryEnabled);
  $('restoreWriteBack').disabled = !ws.implementationRecoveryEnabled || ws.implementationBusy;
  const basis = proposal ? proposal.inputs?.approved : implementationInputs().approved;
  const labels = (basis || []).map(([title, version]) => tr(`${title} · 第 ${version} 版`, `${title} · Version ${version}`));
  inputs.replaceChildren(...labels.map(label => node('li', label)));
  if (proposal) implementationText('implementationApproval', !basis ? tr('方案所用确认稿未能核实', 'Proposal design basis not verified') : proposal.invalid ? tr('以上为旧方案的依据', 'Previous proposal basis') : '');
  else if (selected.length && approved === selected.length) implementationText('implementationApproval', '');
  renderImplementationReview(proposal);
  implementationText('deliveryProjectName', ws.project?.name || '—');
  implementationText('deliverySourceState', $('implementationRead').textContent);
  implementationText('deliveryWriteState', $('implementationAccess').textContent);
  implementationText('deliveryTaskState', $('writeHeaderTask').textContent);
  const info = ws.project?.deployment || {};
  const receipt = ws.implementationReceipt;
  const preview = info.target === '8795' || info.target === '8795-static';
  const legacyPreview = info.target === '8795';
  const local = ws.project?.source_mode && ws.project.source_mode !== 'server';
  const busy = Boolean(ws.deploymentJob);
  const done = info.status === 'succeeded';
  const failed = info.status === 'failed';
  renderDelivery(proposal, receipt, local);
  const state = currentDelivery();
  const verified = receipt?.source_state === 'written' && receipt.deployment_token;
  const ready = !local && !proposal && ws.implementationGenerationIssue?.id !== ws.project?.id && !ws.implementationBusy && !ws.implementationRecoveryEnabled && !ws.deliveryOperation &&
    verified && receipt.source_state === 'written' && !receipt.preview_review && !info.review &&
    (!state || (state.task_id === receipt.task_id && state.source_state === 'written')) && receipt.deployment_token &&
    (info.enabled || info.reason === 'worker_unavailable') && (!legacyPreview || receipt.preview_hashes);
  const target = legacyPreview ? '/' : info.preview_url;
  const message = !ws.project ? ''
    : local ? tr('上传脚本仅用于分析。请导出设计资料，在本机项目中实现并发布。', 'Uploads are for analysis only. Export the design and publish locally.')
    : busy ? tr('正在切换并安全收尾，请勿关闭页面。', 'Finishing deployment safely…')
    : state?.source_state === 'restored' ? tr('已恢复源码，本次部署资格已撤销。','Source restored. Deployment revoked.')
    : state?.source_state === 'unknown' ? tr('状态待核实，请重新打开项目。','Reopen to verify delivery state.')
    : done ? info.refreshing ? tr('部署完成，正在刷新预览', 'Deployed. Refreshing preview…')
      : target ? tr('部署完成，可打开预览。', 'Deployed. Open the preview.') : tr('部署完成，请在目标服务器打开项目验证。', 'Deployed. Verify on the target server.')
    : failed ? deploymentError(info.error)
    : info.reason === 'worker_unavailable' ? tr('部署服务未就绪，请恢复服务后重试。', 'Deployment service unavailable. Restore it and retry.')
    : info.reason === 'readonly' ? tr('请恢复项目读写连接后重试。', 'Restore write access and retry.')
    : receipt?.preview_unsupported ? tr('仅支持预览前端静态文件，请在目标项目手动验证。', 'Only frontend assets are supported. Verify in the target project.')
    : ready ? legacyPreview ? tr('将更新当前工作区的预览首页。', 'Updates this workspace’s preview.')
      : info.target === '8795-static' ? tr('将更新此独立静态项目的预览。', 'Updates this isolated static project preview.')
        : tr('将部署到已连接的目标服务器。', 'Deploys to the connected server.')
    : receipt && (preview || info.enabled) ? tr('旧回执缺少校验记录，请在目标项目核验改动或重新生成并写回。', 'Missing verification data. Verify the source or generate and write again.')
    : info.enabled ? tr('写回源码后即可部署。', 'Deploy after writing changes.')
    : tr('当前环境未启用在线部署，请在目标项目中验证或手动发布。', 'Online deployment is disabled. Publish manually.');
  implementationCondition('implementationDeployStatus', failed ? 'warning' : ready || done ? 'ready' : info.enabled ? 'pending' : 'disabled', message);
  const action = $('deployImplementation');
  action.textContent = busy ? tr('正在部署…', 'Deploying…') : failed ? tr('重试部署', 'Retry deployment')
    : preview || target ? tr('部署并刷新', 'Deploy and refresh') : tr('部署到目标服务器', 'Deploy to server');
  action.classList.toggle('hidden', !ready || done);
  action.disabled = busy || !ready || done;
  $('openDeployment').classList.toggle('hidden', Boolean(local || !done || !target || info.refreshing));
  $('implementationReceiptDetails').classList.toggle('hidden', !ws.implementationReceipt);
  const {at, files: receiptFiles, pages: receiptPages} = ws.implementationReceipt ?? {};
  const files = Array.isArray(receiptFiles) ? receiptFiles.filter(path => typeof path === 'string') : [];
  const pages = Array.isArray(receiptPages) ? receiptPages.filter(page => page?.title) : [];
  const date = at && Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString(tr('zh-CN', 'en')) : '';
  const parts = [Array.isArray(receiptFiles) ? tr(`已写入 ${files.length} 个文件`, `${files.length} files written`) : tr('回执未列出实际写入文件', 'No written files listed in the receipt'), date];
  implementationText('implementationReceipt', ws.implementationReceipt ? parts.filter(Boolean).join(' · ') : tr('暂无已确认的写回记录。', 'No confirmed write recorded.'));
  implementationText('implementationReceiptPages', pages.length ? tr(`内容单元：${pages.map(page => page.title).join('、')}`, `Content units: ${pages.map(page => page.title).join(', ')}`) : '');
  implementationText('receiptImpact', coverageImpact(pages, ws.implementationReceipt?.skipped));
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
    ws.overview = mode === 'overview';
    ws.singleDesign = mode === 'single';
    renderArtifacts();
    views.workspace.renderAvailability();
  };
}
for (const id of ['designCompareFromList', 'designCompareFromDecision']) {
  $(id).onclick = () => {
    const control = $(id);
    if (control.hidden) return;
    ws.overview = false;
    ws.singleDesign = control.getAttribute('aria-pressed') === 'true';
    renderArtifacts();
    views.workspace.renderAvailability();
    if (id === 'designCompareFromDecision') $('designHint').focus();
  };
}

async function withImplementationProgress(message, action, operation = 'generate') {
  const progress = $('implementationProgress');
  const meter = progress.querySelector('progress');
  const id = ws.project.id;
  const started = Date.now();
  ws.implementationStartedAt = started;
  let finished = false;
  clearTimeout(ws.longWaitTimer);
  if (operation === 'generate') setTimeout(() => { if (ws.implementationBusy && ws.implementationStartedAt === started) startLongWait('implementation', started); }, 300000);
  const update = state => {
    if (finished || ws.project?.id !== id) return;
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
        implementationText('implementationProgressText', tr(`正在写回源码${tally} · 正在安全收尾`, `Writing source files${tally}`));
      }
      return;
    }
    if (state?.status === 'reconnecting') {
      implementationText('implementationProgressText', tr(
        `网络暂时波动，正在重试确认后台任务状态（${state.retries}/${state.maxRetries}）…`,
        `Connection interrupted; rechecking background task (${state.retries}/${state.maxRetries})…`,
      ));
      updateImplementationPlanTask();
      return;
    }
    if (state?.status === 'stopping') {
      implementationText('implementationProgressText', tr('正在停止并保留原版…', 'Stopping and keeping original…'));
      updateImplementationPlanTask();
      return;
    }
    if (state && ['rendering','comparing','repairing'].includes(state.stage)) {
      meter.max = state.total || 1;
      meter.value = state.completed || 0;
      implementationText('implementationProgressText',renderSteps(state));
      updateImplementationPlanTask();
      return;
    }
    if (state && Number.isFinite(state.total) && state.total > 0 && Number.isFinite(state.completed) && state.completed >= 0 && state.completed <= state.total) {
      meter.max = state.total;
      meter.value = state.completed;
      const active = Number.isFinite(state.active) ? state.active : 0;
      const activeText = tr(` · 进行中 ${active} 页`, ` · ${active} in progress`);
      const eta = state.completed >= state.total
        ? tr(' · 正在汇总校验最终方案', ' · finalizing proposal')
        : state.eta_seconds != null
          ? tr(` · 预计还需约 ${Math.max(1, Math.ceil(state.eta_seconds / 60))} 分钟`, ` · about ${Math.max(1, Math.ceil(state.eta_seconds / 60))} min remaining`)
          : tr(' · 正在估算剩余时间', ' · estimating remaining time');
      implementationText('implementationProgressText', tr(`${message} 已完成 ${state.completed}/${state.total} 页${activeText}${eta}`, `${message} ${state.completed}/${state.total} pages complete${activeText}${eta}`) + pageProgress(state));
      updateImplementationPlanTask();
    }
  };
  ws.implementationOperation = operation;
  ws.implementationBusy = true;
  progress.dataset.outcome = '';
  meter.hidden = false;
  meter.removeAttribute('value');
  implementationText('implementationProgressText', message);
  $('renderSteps').replaceChildren();
  const stop = $('stopImplementationPlan');
  let cancellation;
  stop.hidden = operation !== 'generate';
  stop.disabled = false;
  stop.onclick = async () => {
    if (finished || stop.disabled || ws.project?.id !== id) return;
    stop.disabled = true;
    implementationText('implementationProgressText', tr('正在停止并保留原版…', 'Stopping and keeping original…'));
    try {
      cancellation = api(`/implementation/${enc(id)}/jobs/cancel${ws.implementationBatchId ? `?batch_id=${enc(ws.implementationBatchId)}` : ''}`, json('POST', {}));
      await cancellation;
      stopConfirmed = true;
      outcome = 'cancelled';
      if (!finished && ws.project?.id === id) implementationText('implementationProgressText',tr('已停止并保留原版。','Stopped. Original kept.'));
    } catch {
      if (finished || ws.project?.id !== id) return;
      stop.disabled = false;
      implementationText('implementationProgressText', tr('未确认停止，请重试。','Stop not confirmed. Retry.'));
    }
  };
  renderHandoff();
  views.workspace?.renderAvailability?.();
  update();
  const timer = setInterval(() => update(), 1000);
  let pollBusy = false;
  const pollTimer = operation === 'write' ? setInterval(async () => {
    if (pollBusy || ws.project?.id !== id) return;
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
    if (operation === 'generate' && document.body.dataset.workspaceStage === 'write') progress.scrollIntoView?.({block:'nearest'});
    const result = await action(update);
    if (cancellation) await cancellation.catch(() => {});
    if (stopConfirmed) throw implementationJobError('cancelled');
    return result;
  } catch (error) {
    if (error?.kind === 'cancelled') outcome = 'cancelled';
    else if (!stopConfirmed) outcome = error.writeOutcome === 'partial_failure' ? 'partial_failure' : 'failed';
    throw error;
  } finally {
    finished = true;
    if (ws.longWaitKind === 'implementation') stopLongWait();
    clearInterval(timer);
    if (pollTimer) clearInterval(pollTimer);
    if (ws.project?.id === id && operation === 'write') {
      progress.dataset.outcome = outcome;
      meter.max = 1;
      meter.value = outcome === 'complete' ? 1 : 0;
      meter.hidden = outcome !== 'complete';
      implementationText('implementationElapsed', '');
      implementationText('implementationProgressText', outcome === 'complete' ? tr('✓ 写回完成', '✓ Write complete')
        : outcome === 'partial_failure' ? tr('部分写回失败，请检查受影响的文件。', 'Partial write failure: check the affected files.')
          : tr('写回未完成', 'Write did not complete'));
      ws.implementationRecoveryEnabled = outcome === 'partial_failure';
    } else if (operation === 'generate' && outcome === 'cancelled' && ws.project?.id === id) {
      progress.classList.remove('hidden');
      meter.hidden = true;
      implementationText('implementationElapsed', '');
      ws.implementation = undefined;
      implementationText('implementationProgressText',tr('已停止并保留原版。','Stopped. Original kept.'));
    } else progress.classList.add('hidden');
    $('renderSteps').replaceChildren();
    $('stopImplementationPlan').hidden = true;
    $('stopImplementationPlan').disabled = false;
    ws.implementationBusy = false;
    ws.implementationOperation = undefined;
    if (operation === 'generate') ws.implementationBatchId = undefined;
    renderHandoff();
    views.workspace?.renderAvailability?.();
    if (ws.project && ws.project.id !== id && !ws.implementation) restoreImplementation(ws.project.id);
  }
}

$('restoreWriteBack').onclick = async () => {
  const owner = ws.project;
  if (!owner || !ws.implementationRecoveryEnabled || !await frontloomConfirm(tr('将恢复写回前保存的文件版本。确认继续？', 'Restore the saved pre-write versions of the affected files?')) || owner !== ws.project) return;
  $('restoreWriteBack').disabled = true;
  try {
    await api(`/implementation/${enc(owner.id)}/restore`, {method: 'POST'});
    if (owner !== ws.project) return;
    ws.implementationRecoveryEnabled = false;
    void refreshDelivery(owner);
    ws.implementationWriteIssue = ws.implementationGenerationIssue = undefined;
    $('implementationProgress').classList.add('hidden');
    $('targetEditor').open = true;
    notice($('implementationFeedback'), tr('已恢复到写回前，请重新生成方案。', 'Files restored. Generate a fresh proposal.'));
  } catch (error) {
    if (owner === ws.project) notice($('implementationFeedback'), tr('恢复写回失败，请核对项目状态后重试。', 'Could not restore the files. Check the project status and retry.'));
  } finally { renderHandoff(); }
};

function implementationJobStatus(id, batchId, timeout = 15000) {
  const query = batchId ? `?batch_id=${enc(batchId)}` : '';
  return api(`/implementation/${enc(id)}/jobs${query}`, {cache: 'no-store', signal: AbortSignal.timeout(timeout)});
}

const implementationJobError = kind => Object.assign(new Error(), {kind});

function failedImplementationJob(state) {
  const safetyReasons = ['unsafe_presentation', 'side_track', 'local_visibility'];
  const kind = ['result_unknown','storage','basis_changed','format','model'].includes(state.reason) ? state.reason
    : ['interrupted','cancelled'].includes(state.status) ? state.status : safetyReasons.includes(state.reason)
    ? state.reason : implementationFailureKind({detail: state.detail});
  const error = implementationJobError(kind);
  if (state.batch_id && state.pages?.length) {
    error.batch = {batch_id: state.batch_id, pages: state.pages, total: state.total, completed: state.completed,
      shared_file_policy: state.shared_file_policy, auto_repair: state.auto_repair, uncertain: state.uncertain};
    if (!selection().edited) {
      const ids = new Set(state.pages.map(p => p.id));
      selection().excluded = new Set(handoffPages().filter(p => !ids.has(p.id)).map(p => p.id));
      selection().policy = state.shared_file_policy;
      $('autoRepair').checked = state.auto_repair;
    }
  }
  if (safetyReasons.includes(kind)) {
    error.pageId = ws.project?.pages?.find(page => page.id === state.page_id)?.id;
  }
  return error;
}

function implementationFailureKind(error) {
  if (error.kind) return error.kind;
  const detail = error.detail || error.message || '';
  if (error.status === 409 && /查询后台任务|上游结果未知/.test(detail)) return 'unknown';
  if (/其他会话/.test(detail)) return 'other_session';
  if (/524|超时|timeout|断流|连接中断/i.test(detail)) return 'result_unknown';
  if (/高风险布局|越界样式|功能锚点变更/.test(detail)) return 'unsafe_presentation';
  if (/model|provider|upstream|relay|模型|上游/i.test(detail) || error.status === 503) return 'model';
  if (/校验|语法|validation|syntax/i.test(detail)) return 'validation';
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

const IMPLEMENTATION_POLL_INTERVAL_MS = 2000;
const IMPLEMENTATION_POLL_MAX_UNAVAILABLE = 6;

async function waitForImplementation(owner, onProgress, batchId) {
  let unavailable = 0;
  const callLimit = 600000;
  const started = Date.now();
  let completed = 0, batchDeadline, callId, deadline = started + callLimit;
  const pause = ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, Math.max(0, deadline - Date.now()))));
  while (ws.project === owner) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw implementationJobError('unknown');
    let state;
    try {
      state = await implementationJobStatus(owner.id, batchId, Math.min(15000, remaining));
    } catch (error) {
      if (ws.project !== owner) return;
      if ([401, 403, 404].includes(error?.status)) throw error;
      state = undefined;
    }
    if (ws.project !== owner) return;
    if (state?.status === 'ready') return verifyImplementationResult(state.proposal);
    if (['unknown','failed','cancelled','interrupted'].includes(state?.status)) throw failedImplementationJob(state);
    if (state?.status === 'idle') throw implementationJobError('service');
    if (state?.status === 'running' || state?.status === 'stopping') {
      // Allow sequential pages, two corrections and local checks, never endless heartbeats.
      if (!batchDeadline && Number.isSafeInteger(state.total) && state.total > 0) {
        batchDeadline = started + (state.total + 4) * callLimit;
      }
      const now = Date.now();
      if (state.model_call_id && Number.isFinite(state.model_remaining_ms)) {
        // One polling interval for the server to publish the terminal checkpoint.
        const end = now + Math.min(callLimit, Math.max(0, state.model_remaining_ms) + IMPLEMENTATION_POLL_INTERVAL_MS);
        deadline = state.model_call_id === callId ? Math.min(deadline, end) : end;
      } else if (callId || state.completed > completed) {
        deadline = now + callLimit;
      }
      completed = Math.max(completed, state.completed || 0);
      callId = state.model_call_id;
      deadline = Math.min(deadline, batchDeadline ?? started + 5 * callLimit);
      unavailable = 0;
      onProgress?.(state);
      await pause(IMPLEMENTATION_POLL_INTERVAL_MS);
      continue;
    }
    unavailable += 1;
    if (unavailable >= IMPLEMENTATION_POLL_MAX_UNAVAILABLE) throw implementationJobError('unknown');
    onProgress?.({status: 'reconnecting', retries: unavailable, maxRetries: IMPLEMENTATION_POLL_MAX_UNAVAILABLE});
    const retryDelay = Math.min(5000, IMPLEMENTATION_POLL_INTERVAL_MS + unavailable * 500);
    await pause(retryDelay);
  }
}

async function restoreImplementation(id, manual = false) {
  if (views.workspace.projectSourceState(ws.project) !== 'readable') return;
  if (ws.implementationLookup || ws.implementationBusy || ws.project?.id !== id) return;
  const owner = ws.project;
  if (ws.implementationReceipt || manual) void refreshDelivery(owner);
  const previous = ws.implementation;
  const lookup = ws.implementationLookup = {id};
  renderImplementationReview(updateImplementationControls());
  try {
    const result = await implementationJobStatus(id);
    if (ws.project !== owner || ws.implementation !== previous) return;
    if (result?.status === 'complete' && ws.implementationReceipt) {
      ws.implementation = ws.implementationGenerationIssue = ws.implementationWriteIssue = undefined;
      return;
    }
    if (result?.status === 'partial_failure') {
      ws.implementationRecoveryEnabled = true;
      ws.implementationWriteIssue = {id, message: tr('部分写回失败，请核对并恢复原文件。', 'Partial write. Check and restore the original files.')};
      void refreshDelivery(owner);
      return;
    }
    if (result?.status === 'restored' || result?.stage === 'restored') {
      notice($('implementationFeedback'), tr('已恢复，请重新生成方案。', 'Restored. Regenerate the proposal.'));
      return;
    }
    if (result?.status === 'unknown' || result?.batch_id && ['failed','cancelled','interrupted'].includes(result.status)) throw failedImplementationJob(result);
    if (['interrupted','legacy_plan','complete','cancelled','write_interrupted'].includes(result?.status)) throw implementationJobError(result.status);
    if (['partial_failure','write_failed'].includes(result?.status)) throw implementationJobError('write_interrupted');
    if (result?.status === 'failed') {
      throw failedImplementationJob(result);
    }
    if (result?.status === 'idle') {
      ws.implementationGenerationIssue = manual ? {id, kind: 'service'} : undefined;
      return;
    }
    if (!['ready', 'running', 'stopping'].includes(result?.status)) throw implementationJobError('unknown');
    const proposal = result.status === 'ready' ? verifyImplementationResult(result.proposal) : await withImplementationProgress(
      tr('正在查询后台生成任务…', 'Checking the background generation job…'),
      update => {
        update(result);
        return waitForImplementation(owner, update);
      },
    );
    if (ws.project !== owner || !proposal || ws.implementation !== previous) return;
    const recovered = resolveRecoveredProposal(proposal, id);
    if (!recovered.invalid && !selection().edited) {
      const selected = proposalPages(recovered);
      selection().excluded = new Set(handoffPages().filter(p => !selected.includes(p)).map(p => p.id));
      selection().policy = recovered.shared_file_policy || 'include_shared';
    }
    if (!previous || !proposal.token || previous.token !== proposal.token) {
      ws.implementation = recovered;
      ws.implementationView = 'diff';
      ws.implementationFile = 0;
    } else if (recovered.invalid && !previous.invalid) {
      previous.invalid = recovered.invalid;
    }
    ws.implementationGenerationIssue = undefined;
  } catch (error) {
    if (ws.project !== owner) return;
    if (!manual && [403, 404].includes(error.status)) return;
    const kind = implementationFailureKind(error);
    const resolvedKind = kind === 'access' && manual || !error.kind && ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name) ? 'unknown' : kind;
    ws.implementationGenerationIssue = {id, kind: resolvedKind, pageId: error.pageId, batch: error.batch};
  } finally {
    if (ws.implementationLookup === lookup) ws.implementationLookup = undefined;
    renderHandoff();
    if (ws.project && ws.project.id !== id && !ws.implementation && !ws.implementationBusy) restoreImplementation(ws.project.id);
  }
}

$('planCheckJob').onclick = () => {
  const issue = ws.implementationGenerationIssue;
  if ((['unknown', 'result_unknown'].includes(issue?.kind) || issue?.batch) && issue.id === ws.project?.id) restoreImplementation(ws.project.id, true);
};

async function keepOriginal(proposal) {
  if (proposal !== ws.implementation || ws.implementationBusy || ws.deliveryOperation) return;
  const owner = ws.project;
  ws.deliveryOperation = 'discard';
  renderHandoff();
  try {
    await api(`/implementation/${enc(owner.id)}/jobs/cancel`,json('POST',{}));
    if (owner !== ws.project || proposal !== ws.implementation) return;
    ws.implementation = ws.implementationWriteIssue = undefined;
    ws.implementationGenerationIssue = {id:owner.id,kind:'cancelled'};
    notice($('implementationFeedback'),tr('已保留原版，本次未写回或切换预览。','Original retained. No write or preview switch.'));
  } catch {
    if (owner === ws.project) notice($('implementationFeedback'),tr('未能确认取消，请重新查询任务。','Check job status again.'));
  } finally { ws.deliveryOperation = undefined; renderHandoff(); }
}

async function repairPage(proposal,page) {
  const owner = ws.project;
  const scope = proposal.render_check.pages.map(pageTitle).join('、');
  if (!await frontloomConfirm(tr(`只调整「${pageTitle(page)}」已授权的样式，可能消耗写码额度。将复查整批：${scope}。不重置整批两轮自动修复额度。`, `Repair approved styles for ${pageTitle(page)} using coding credits? Recheck ${scope}. The two-round limit is not reset.`))) return;
  if (owner !== ws.project || proposal !== ws.implementation || proposal.invalid || implementationPlanFacts().working) return;
  ws.implementationGenerationIssue = undefined;
  try {
    const result = await withImplementationProgress(tr('正在定向修复…','Repairing selected page…'), async update => {
      await api(`/implementation/${enc(owner.id)}/repair-page`,{...json('POST',{token:proposal.token,page_id:page.page_id}), signal:AbortSignal.timeout(15000)},'text');
      return waitForImplementation(owner,update);
    });
    if (owner !== ws.project || !result || proposal !== ws.implementation) return;
    if (!result.token || result.token === proposal.token) throw implementationJobError('unknown');
    ws.implementation = resolveRecoveredProposal(result,owner.id);
    ws.implementationFile = 0;
    $('implementationFeedback').classList.add('hidden');
    $('planResult').scrollIntoView?.({block:'nearest'});
  } catch (error) {
    if (owner !== ws.project) return;
    const kind = error.kind || 'unknown';
    ws.implementationGenerationIssue = {id:owner.id,kind};
    notice($('implementationFeedback'),implementationPlanError(kind));
    $('targetEditor').open = true;
  } finally { renderHandoff(); }
}

$('planGenerate').onclick = async () => {
  updateImplementationControls();
  const target = ws.project;
  if (views.workspace.projectSourceState(target) !== 'readable' || document.body.dataset.workspaceStage !== 'write' || $('planGenerate').getAttribute('aria-disabled') === 'true') return;
  const facts = implementationPlanFacts();
  const inputs = implementationInputs(facts.pages);
  const options = {auto_repair: $('autoRepair').checked, page_ids: facts.pages.map(p => p.id), shared_file_policy: facts.policy};
  const summary = facts.pages.map(p => {
    const paths = facts.paths.filter(([, owners]) => !owners.length || owners.includes(p.id)).map(([name]) => name);
    return `${p.title} · ${targetDescription(p, facts)}\n${paths.join('、')}\n${tr('布局复核：列宽、留白与窄屏换行', 'Check widths, spacing and mobile wrapping')}`;
  }).join('\n');
  const direction = target.analysis?.design_brief?.trim() ? tr('包含共享设计方向。', 'Shared direction included.') : tr('未设置共享设计方向。', 'Shared direction not set.');
  const impact = facts.policy === 'page_only' ? tr('仅目标页专属文件，可能无法完整还原。', 'Target-only files may limit fidelity.') : facts.impact.join('\n');
  const send = tr('将所选内容单元的确认稿、功能文档和相关源码片段发送给当前文本模型以生成差异？不会发送整个仓库或写入项目。服务商可能收费。', 'Send the selected content units’ approved designs, briefs, and relevant source excerpts to the current text model to generate a diff? This does not send the whole repository or write to the project. Provider charges may apply.');
  const replace = ws.implementation?.projectId === ws.project.id ? tr('生成成功后，新方案将替换当前审阅方案。', 'If generation succeeds, the new proposal will replace the one under review.') : '';
  const inspect = tr(`会将隔离副本的页面截图发给当前模型对照确认稿。${options.auto_repair ? '最多自动修复两轮，可能消耗写码额度。' : '仅检查，不自动修复。'}`, 'Screenshots will be compared by the current model. Repair may use coding credits.');
  const message = [send, inspect, summary, direction, impact, replace].filter(Boolean).join('\n\n');
  const batch = facts.issue?.batch;
  const priorIssue = facts.issue;
  if (ws.implementation?.projectId === target.id) options.replace_token = ws.implementation.token;
  if (batch) {
    const same = batch.shared_file_policy === options.shared_file_policy && batch.auto_repair === options.auto_repair &&
      JSON.stringify(batch.pages.map(p => p.id)) === JSON.stringify(options.page_ids);
    const modes = [{value:'restart', label:tr('放弃暂存并重新生成','Discard progress and restart'), description:tr('按当前范围重新发送全部选中页。','Resend all selected pages.')}];
    if (same) modes.unshift({value:'resume', label:tr('继续未完成页','Resume unfinished pages'), description:tr('复核生成依据，保留暂存页，整批仍需隔离渲染检查。','Recheck inputs, reuse saved pages and rerun isolated rendering.')});
    const selectedAreFailed = onlyFailedPages(batch, options.page_ids);
    if (selectedAreFailed) modes.unshift({value:'failed_only', label:tr('仅续跑所选失败页','Retry selected failed pages only'), description:tr('创建独立批次；来源记录保持不变，未知页不参与请求。','Create a separate batch; preserve the source record and exclude unknown pages.')});
    const choice = await frontloomChoiceDialog({title:tr('核对写码进度','Review generation'), message: pageProgress(batch) + '\n' + message,
      modes, defaultMode:modes[0].value, confirmText:tr('确认新尝试','Confirm new attempt'),
      warnings:batch.uncertain && !selectedAreFailed ? [{text:tr('无法取回原请求结果。请先核对用量，确认后将重新发送选中的未知页，可能重复计费。','Original results cannot be retrieved. Check usage first. Retrying unknown pages may incur duplicate charges.')}] : []});
    if (!choice?.confirmed) return;
    Object.assign(options, choice.mode === 'failed_only'
      ? {previous_batch:batch.batch_id, failed_only:true, confirm_unknown:false, restart:false}
      : {previous_batch:batch.batch_id, confirm_unknown:batch.uncertain, restart:choice.mode === 'restart'});
  } else if (!await frontloomConfirm(message)) return;
  const current = implementationPlanFacts();
  if (target !== ws.project || current.next || facts.policy !== current.policy || JSON.stringify(inputs) !== JSON.stringify(implementationInputs(current.pages))) return;
  const owner = ws.project;
  const id = owner.id;
  ws.implementationGenerationIssue = undefined;
  $('implementationFeedback').classList.add('hidden');
  implementationText('implementationFeedback', '');
  try {
    const result = await withImplementationProgress(
      tr('正在并发生成独立页面，并按顺序检查代码方案…', 'Generating independent pages concurrently, then checking proposals in order…'),
      async update => {
        try {
          const started = await api(`/implementation/${enc(id)}/jobs`, {...json('POST', options), signal: AbortSignal.timeout(15000)}, 'text');
          ws.implementationBatchId = started.batch_id;
          return waitForImplementation(owner, update, started.batch_id);
        } catch (error) {
          if (!error.status || error.status === 408 || error.status >= 500 && error.status !== 503) throw implementationJobError('unknown');
          throw error;
        }
      },
    );
    if (ws.project !== owner || !result) return;
    const verifiedInputs = proposalInputsFromBasis(result.basis) || inputs;
    const invalid = result.verification && result.verification.valid === false ? (result.verification.reason || 'unverified') : undefined;
    ws.implementationWriteIssue = undefined;
    ws.implementation = {shared_file_policy: facts.policy, ...result, projectId: id, inputs: verifiedInputs, invalid};
    ws.implementationRecoveryEnabled = false;
    ws.implementationView = 'diff';
    ws.implementationFile = 0;
    renderHandoff();
    if (document.body.dataset.workspaceStage === 'write') $('planResult').scrollIntoView?.({block: 'nearest'});
  } catch (error) {
    if (ws.project?.id !== id) return;
    if (error.detail === 'source_required' || String(error.detail).includes('Connect a project with readable source')) {
      ws.invalidatedSourceProject = id;
      views.workspace.renderWorkspace();
      implementationText('deliveryStatus', views.workspace.deliveryGuide());
      return;
    }
    const kind = ws.project === owner ? implementationFailureKind(error) : 'unknown';
    ws.implementationGenerationIssue = {id, kind, pageId: error.pageId, batch: error.batch || (kind === 'material' ? priorIssue?.batch : undefined)};
    notice($('implementationFeedback'), implementationPlanError(kind));
    updateImplementationControls();
  }
};
$('applyImplementation').onclick = () => {
  const proposal = updateImplementationControls();
  const dialog = $('implementationConfirm');
  if ($('applyImplementation').disabled || !proposal || dialog.open) return;
  ws.implementationConfirmation = proposal;
  const gate = verdict(proposal.render_check);
  const paths = implementationWritePaths(proposal);
  const names = (proposal.inputs?.pages || proposalPages(proposal)).map(p => p.title || p.path);
  const impact = coverageImpact(proposal.coverage, proposal.validation?.skipped);
  implementationText('implementationConfirmProject', [ws.project.name, ws.project.path, labels()[gate], tr(`${names.length} 页：`, `${names.length} pages: `) + names.join('、'), impact, tr('服务器将在写入前核对文件版本。', 'File versions will be checked before writing.')].filter(Boolean).join(' · '));
  implementationText('implementationConfirmApply', tr(`写回 ${paths.length} 个文件`, `Write ${paths.length} files`));
  implementationList('implementationConfirmFiles', paths, true);
  dialog.showModal();
};
$('implementationConfirm').addEventListener('close', () => {
  ws.implementationConfirmation = undefined;
  if (onImplementationReview() && !$('implementationConfirm').open && document.activeElement === document.body) {
    ($('applyImplementation').disabled ? $('implementationReview') : $('applyImplementation')).focus({preventScroll: true});
  }
});
$('implementationConfirmApply').onclick = async () => {
  const dialog = $('implementationConfirm');
  const proposal = updateImplementationControls();
  if (!dialog.open) return;
  if ($('applyImplementation').disabled || !proposal || proposal !== ws.implementationConfirmation) {
    dialog.close();
    notice($('implementationFeedback'), tr('确认期间权限或方案已变更，未提交写回。请重新核对。', 'Access or the proposal changed while confirming. No write request was sent.'));
    return;
  }
  const {projectId, token} = proposal;
  const payload = {token};
  dialog.close();
  ws.implementationWriteIssue = undefined;
  try {
    const receipt = await withImplementationProgress(
      tr('正在核对版本并安全收尾…', 'Verifying versions and finishing safely…'),
      async () => {
        const result = await api(`/implementation/${enc(projectId)}/apply`, json('POST', payload));
        if (!Array.isArray(result?.files) && !Number.isFinite(Date.parse(result?.at))) {
          throw new UserError(tr('服务器未返回可识别的写回回执', 'The server did not return a recognizable write receipt'));
        }
        return result;
      },
      'write',
    );
    if (ws.project?.id !== projectId) return;
    ws.implementation = ws.implementationGenerationIssue = undefined;
    $('implementationProgress').classList.add('hidden');
    $('implementationFeedback').classList.add('hidden');
    ws.implementationReceipt = ws.project.write_receipt = receipt;
    ws.deliveryState = receipt;
    ws.deliveryOwner = ws.project;
    ws.restoreMessage = undefined;
    void refreshDelivery(ws.project);
    ws.deploymentJob = undefined;
    if (ws.project.deployment) Object.assign(ws.project.deployment, {status: undefined, error: undefined, refreshing: false});
    if (ws.project.deployment?.target === '8795') {
      delete ws.project.deployment.review;
      ws.project.deployment.reason = ws.project.deployment.worker_ready ? 'ready' : 'worker_unavailable';
      ws.project.deployment.enabled = Boolean(ws.project.deployment.worker_ready && receipt.deployment_token);
      $('implementationDeployFeedback').classList.add('hidden');
    }
    try {
      const {render_check, ...record} = receipt;
      localStorage.setItem(`frontloom-write:${projectId}`, JSON.stringify(record));
    }
    catch { /* The receipt stays available during this session. */ }
    renderHandoff();
  } catch (error) {
    if (ws.project?.id !== projectId) return;
    proposal.invalid = error.status === 409 ? 'conflict' : 'write-result';
    ws.implementationWriteIssue = {id: projectId, message: tr('请核对版本和体检记录','Check version and verification')};
    void refreshDelivery(ws.project);
    renderHandoff();
  }
};
function deploymentError(code) {
  switch (code) {
    case 'integrity': return tr('静态文件与写回记录不符，未切换版本。请恢复文件后重试。', 'Assets do not match. Restore them and retry.');
    case 'syntax': return tr('脚本语法检查失败，未切换版本。请检查脚本及检查服务。', 'Script validation failed. Check the script and validator.');
    case 'storage': case 503: return tr('发布目录或服务不可用，请恢复后重试。', 'Restore deployment storage or service and retry.');
    case 403: return tr('项目或写回记录已变化，请重新打开项目核对。', 'Reopen the project to check the write receipt.');
    case 409: return tr('已有部署正在处理，请稍后重试。', 'Deployment in progress. Retry later.');
    case 'worker': return tr('目标服务器部署失败，请检查构建记录后重试。', 'Check the server build logs and retry.');
    case 'unknown': return tr('未收到部署结果，请检查连接后重试。', 'No result. Check the connection and retry.');
    default: return tr('预览发布中断，未切换版本。请重试。', 'Preview interrupted. Previous release retained. Retry.');
  }
}

$('openDeployment').onclick = () => {
  const info = ws.project?.deployment;
  if (info?.status === 'succeeded') location.href = info.target === '8795' ? '/' : info.preview_url;
};
$('deployImplementation').onclick = async () => {
  const project = ws.project;
  const info = project?.deployment;
  const receipt = ws.implementationReceipt;
  renderHandoff();
  if (!info || !receipt || ws.deploymentJob || $('deployImplementation').disabled) return;
  const request = ws.deploymentJob = {};
  const current = () => ws.deploymentJob === request && ws.project === project && ws.implementationReceipt === receipt;
  const preview = info.target === '8795' || info.target === '8795-static';
  const path = `/implementation/${enc(project.id)}`;
  renderHandoff();
  try {
    const {job} = await api(path + '/deploy', json('POST', {token: receipt.deployment_token}));
    for (let attempt = 0; attempt < 300 && current(); attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 2000));
      if (!current()) return;
      const result = await api(`/deployments/${enc(job)}`).catch(() => null);
      if (!current()) return;
      if (result?.status === 'failed') {
        Object.assign(info, {status: 'failed', error: preview ? result.error : 'worker'});
        return;
      }
      if (result?.status === 'succeeded') {
        Object.assign(info, {status: 'succeeded', refreshing: Boolean(preview || info.preview_url)});
        return;
      }
      if (preview && !result) break;
    }
    if (current()) Object.assign(info, {status: 'failed', error: 'unknown'});
  } catch (error) {
    if (current()) Object.assign(info, {status: 'failed', error: error.status || 'unknown'});
  } finally {
    if (current()) {
      ws.deploymentJob = undefined;
      void refreshDelivery(project);
      renderHandoff();
      if (info.refreshing) {
        setTimeout(() => {
          if (ws.project !== project || ws.implementationReceipt !== receipt || !info.refreshing) return;
          try { $('openDeployment').onclick(); } catch { /* 浏览器阻止导航时保留后备入口。 */ }
          info.refreshing = false;
          renderHandoff();
        }, 350);
      }
    } else if (ws.deploymentJob === request) ws.deploymentJob = undefined;
  }
};
async function downloadExport(approvedOnly) {
  if (!ws.project) return;
  const id = ws.project.id;
  const url = `/api/export/${enc(id)}`;
  if (!approvedOnly) { location.href = `${url}?approved_only=false`; return; }
  const expected = handoffPages().map(page => `${page.id}:${handoffApproval(page)?.id || ''}`).join(',');
  location.hash = 'implementation';
  implementationText('deliveryStatus', tr('正在核对批准版本…', 'Checking approved versions…'));
  try {
    const response = await fetch(`${url}?delivery=true&expected=${enc(expected)}`, {cache: 'no-store'});
    if (!response.ok) throw new UserError(tr('导出失败，请刷新核对后重试。', 'Refresh and retry the export.'));
    const blob = await response.blob();
    if (ws.project?.id !== id) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `frontloom-${id}-design.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    implementationText('deliveryStatus', tr('已开始下载，可再次导出。', 'Download started. You can export again.'));
  } catch (error) {
    if (ws.project?.id === id) implementationText('deliveryStatus', userError(error, tr('导出失败，请刷新核对。', 'Export failed. Refresh to check.')));
  }
}
$('designExportApproved').onclick = $('exportBtn').onclick = () => downloadExport(true);
$('exportAllBtn').onclick = () => downloadExport(false);
for (const close of document.querySelectorAll('[data-close]')) close.onclick = () => $(close.dataset.close).close();

export {handoffPages, handoffApproval, implementationStageLabel, implementationText,
  updateImplementationControls, renderImplementationReview, renderHandoff,
  restoreImplementation, loadEligibility, setDiffOpen, downloadExport};

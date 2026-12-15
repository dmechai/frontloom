import {$, ws, conflictErrors, confirmedImplementationScopes, onImplementationReview,
  implementationOpened, relayReady, notice, tr, enc, json, api, frontloomConfirm,
  startLongWait, stopLongWait, node, button, run, views} from './core.js?v=110';
import {briefDrafts, briefKey, specPageState, chooseSpecPage, inventoryBusy} from './inventory.js?v=110';
import {selectDesignTarget, setDesignInspector, setDesignMode, setDesignScenario,
  isCurrentApproval, imageURL, previewImage, pageDesigns, designVersionName,
  renderArtifacts} from './design.js?v=110';
import {reviewBriefVersion} from './review.js?v=110';

const handoffPages = () => ws.project?.pages.filter(page => page.selected) || [];
const handoffApproval = page => {
  const latest = ws.project?.artifacts.filter(item => item.page_id === page.id).at(-1);
  return latest && isCurrentApproval(latest) ? latest : undefined;
};
function implementationInputs() {
  const pages = handoffPages();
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
    const current = implementationInputs();
    if (inputs.scope !== current.scope) invalid = 'scope';
    else if (inputs.designs !== current.designs) invalid = 'designs';
  }
  return {...proposal, projectId: id, inputs, invalid};
}
function implementationStageLabel() {
  if (ws.implementationWriteIssue && ws.implementationWriteIssue.id === ws.project?.id) return tr('待核对', 'Needs recheck');
  if (ws.implementation) return ws.implementation.invalid ? tr('需重新生成', 'Regeneration needed') : tr('待审阅', 'Awaiting review');
  if (ws.implementationReceipt) return tr('有写回记录', 'Write recorded');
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
  const pages = handoffPages();
  const source = views.workspace.projectSourceState(ws.project);
  const textReady = Boolean(ws.config?.ai_configured || relayReady('text'));
  const imageReady = views.workspace.serverModelConfigured('image') || relayReady('image');
  const currentScope = implementationInputs().scope;
  const chosen = Boolean(pages.length && confirmedImplementationScopes.get(ws.project?.id) === currentScope);
  const pending = pages.filter(page => !handoffApproval(page));
  const missing = pages.filter(page => !page.document?.trim());
  const stale = pages.filter(page => page.document?.trim() && page.document_stale);
  const dirty = pages.filter(page => briefDrafts.has(briefKey(ws.project.id, page.id)));
  const issue = ws.implementationGenerationIssue?.id === ws.project?.id ? ws.implementationGenerationIssue : undefined;
  const working = ws.implementationBusy || Boolean(ws.implementationLookup?.id === ws.project?.id && ws.implementationLookup) || ws.projectConnecting;
  const updatingInputs = inventoryBusy() || ws.pageSelectionBusy || ws.approvalBusy || Boolean(ws.briefWrite) || ws.pageBriefBatchBusy || ws.sharedBriefBusy || ws.analysisAdding;
  const next = working || updatingInputs ? tr('请等待当前任务或材料更新结束。', 'Wait for the current task or input update to finish.')
    : issue?.kind === 'unknown' ? tr('请先查询后台任务，再决定是否重试。', 'Check the background task before retrying.')
      : !ws.project ? tr('请先接入项目。', 'Connect a project first.')
        : !pages.length ? tr('请前往源码盘点与页面范围，选入代表模板。', 'Choose representative templates in Source inventory and page scope.')
          : !chosen ? tr('请先选择上方的实现目标。', 'Choose the implementation target above.')
            : source !== 'readable' ? tr('请前往工作区入口与项目接入，核对服务器目录和源码读取权限。', 'Verify source read access in Workspace and project setup.')
              : missing.length || stale.length ? tr('请补齐或复核页面简报。', 'Complete or review the page briefs.')
                : pending.length ? tr('请在设计稿版本审阅中批准对应页面的最新版。', 'Approve the latest versions in Design version review.')
                  : !textReady ? tr('生成需要支持图片输入的文本模型。请检查模型设置或联系部署管理员。', 'Generation needs a text model with image-input support. Check Model settings or contact your deployment administrator.') : '';
  return {pages, source, textReady, imageReady, currentScope, chosen, pending, missing, stale, dirty, issue, working, next};
}

function renderImplementationPlan(proposal, facts) {
  const {pages, source, textReady, imageReady, chosen, pending, missing, stale, dirty, issue, working, next} = facts;
  const scopeName = pages.length === 1 ? pages[0].title : tr(`盘点入选范围（${pages.length} 个页面）`, `Inventory scope (${pages.length} pages)`);
  const name = ws.project?.name || ws.project?.path || tr('尚未连接项目', 'No project connected');
  const localizeNames = entries => entries.map(page => page.title).join(tr('、', ', '));
  const readable = source === 'readable';
  const readLabel = readable ? tr('可读取', 'Readable') : source === 'unreadable' ? tr('不可读取', 'Unreadable') : tr('尚未核实', 'Unverified');
  const knownWrite = typeof ws.project?.writable === 'boolean';
  const modelLabel = ready => ready ? tr('已配置', 'Configured') : ws.config ? tr('未就绪', 'Not ready') : tr('尚未核实', 'Unverified');
  implementationText('planContext', `${tr('当前项目：', 'Project: ')}${name} · ${tr('实现目标：', 'Target: ')}${chosen ? scopeName : tr('尚未选择', 'Not selected')}`);
  $('planTargetOption').hidden = !pages.length;
  $('planScopeChoice').checked = chosen;
  $('planScopeChoice').disabled = working;
  implementationText('planScopeName', scopeName);
  implementationText('planScopeSelection', chosen ? tr('已选择', 'Selected') : tr('待选择', 'Select to confirm'));
  implementationText('planTargetHelp', pages.length ? tr('生成按盘点中入选的范围提交。', 'Generation uses the scope selected in Inventory.')
    : inventoryBusy() ? tr('正在等待读取盘点结果。', 'Waiting for inventory results.')
      : tr('尚无可选目标。请先在盘点中选入代表模板。', 'No targets are available. Select representative templates in Inventory.'));
  const targetList = $('planTargetPages');
  const targetSignature = JSON.stringify([ws.project?.id, ws.language, pages.map(page => [page.id, page.title, page.path, specPageState(page), pageDesigns(page.id).at(-1)?.filename, handoffApproval(page)?.id])]);
  if (targetList.dataset.signature !== targetSignature) {
    targetList.dataset.signature = targetSignature;
    targetList.replaceChildren(...pages.map(page => {
      const row = node('li', '');
      const artifact = handoffApproval(page) || pageDesigns(page.id).at(-1);
      if (artifact?.filename) {
        const image = node('img', '');
        image.alt = '';
        image.loading = 'lazy';
        image.onerror = () => { image.hidden = true; };
        image.src = imageURL(artifact);
        row.append(image);
      }
      const copy = node('div', '');
      copy.append(node('strong', page.title));
      if (page.path) copy.append(node('code', page.path));
      copy.append(node('small', `${tr('简报', 'Brief')} · ${specPageState(page)[1]}`), node('small', handoffApproval(page) ? tr('设计稿已批准', 'Design approved') : tr('缺少有效批准稿', 'Approved design needed')));
      row.append(copy);
      return row;
    }));
  }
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
  implementationText('planAccessHelp', knownWrite && !ws.project.writable ? tr('只读权限仅限制后续写回。生成方案使用文本模型。', 'Read-only access limits later write-back. Proposal generation uses the text model.') : tr('生成方案使用文本模型。写回需另行审阅和确认。', 'Generation uses the text model. Write-back requires a separate review and confirmation.'));
  const generatingPlan = ws.implementationBusy && ws.implementationOperation === 'generate';
  $('planGenerate').setAttribute('aria-disabled', String(Boolean(next)));
  $('planGenerate').setAttribute('aria-busy', String(generatingPlan));
  $('planCommand').dataset.state = next ? 'waiting' : 'ready';
  $('planCheckJob').hidden = issue?.kind !== 'unknown';
  $('planCheckJob').setAttribute('aria-disabled', String(working));
  $('planModelSettings').hidden = textReady && issue?.kind !== 'model';
  implementationText('planCommandHelp', next || tr('将按上方已核对的范围生成待人工审阅的方案。', 'Generate a proposal for human review from the scope and inputs above.'));
  implementationText('planGenerate', generatingPlan ? tr('正在生成实现方案…', 'Generating proposal…') : issue ? tr('重试生成实现方案', 'Retry proposal generation') : proposal ? tr('重新生成实现方案', 'Regenerate proposal') : tr('生成实现方案', 'Generate implementation proposal'));
  implementationText('planError', issue ? implementationPlanError(issue.kind, issue.detail) : '');
  updateImplementationPlanTask(proposal);
  $('planResult').hidden = !proposal;
  if (!proposal) return;
  badge('planResultState', !proposal.invalid, proposal.invalid ? tr('仅供参考', 'Reference only') : tr('待审阅', 'Pending review'));
  const paths = implementationWritePaths(proposal);
  implementationText('planResultSummary', paths.length ? tr(`差异涉及 ${paths.length} 个可识别文件。`, `The diff lists ${paths.length} identifiable file(s).`) : tr('请进入差异审阅查看原始差异。', 'Open diff review to inspect the original diff.'));
  const basis = proposal.inputs?.pages;
  const resultFacts = basis ? basis.map((page, index) => {
    const version = proposal.inputs.approved[index]?.[1];
    return [page.title, page.path, version && tr(`批准稿第 ${version} 版`, `Approved design version ${version}`), tr(`页面简报 ${reviewBriefVersion(page.revision)}`, `Page brief ${reviewBriefVersion(page.revision)}`)].filter(Boolean).join(' · ');
  }).concat(tr('生成输入包含当时可读的相关源码。', 'Generation included relevant source readable at submission.'))
    : [tr('后台恢复记录未提供可核实的目标与材料版本。', 'The recovered record does not identify a verifiable target and input revisions.')];
  const basisList = $('planResultBasis');
  const signature = JSON.stringify(resultFacts);
  if (basisList.dataset.signature !== signature) {
    basisList.dataset.signature = signature;
    implementationList(basisList.id, resultFacts);
  }
  implementationText('planResultNote', issue ? tr('当前显示先前取得的方案。', 'Showing the previously retrieved proposal.') : proposal.invalid ? $('implementationFreshness').textContent : '');
}

function updateImplementationPlanTask(proposal) {
  implementationText('planTask', ws.implementationBusy && ws.implementationOperation === 'generate' ? $('implementationProgressText').textContent
    : ws.implementationLookup && ws.implementationLookup.id === ws.project?.id ? tr('正在读取后台方案记录…', 'Checking background proposal records…')
      : proposal && !ws.implementationGenerationIssue ? tr('方案已生成，可查看代码差异。', 'Proposal generated. The code diff is available.') : '');
}

function implementationPlanError(kind, detail = '') {
  const base = {
    interrupted: tr('代码生成已中断，请核对后重新生成。','Code generation interrupted. Review and retry.'),
    legacy_plan: tr('保留有旧版方案，但缺少差异或校验记录，请重新生成。','Legacy proposal lacks review data. Regenerate it.'),
    complete: tr('上次写回已完成，请验证项目。','Last write completed. Verify the project.'),
    write_interrupted: tr('写回结果不明，请逐文件核对后再操作。','Write result uncertain. Check files first.'),
    cancelled: tr('已停止，可重新生成。','Stopped. You can regenerate.'),
    unknown: tr('连续多次未能连接到后台服务，任务可能仍在后台运行。请先点击「查询后台任务」确认或恢复；已选范围仍保留。', 'Could not reach the background service after several retries; the task may still be running. Check background task status first. Your selected scope is kept.'),
    material: tr('生成依据已变更或无法访问。请从接入或材料来源重新核对，再重试。', 'An input changed or could not be accessed. Recheck Setup and the input views, then retry.'),
    model: tr('文本模型未能处理生成请求。请核对渠道和图片输入能力后重试。', 'The text model could not process the request. Check its channel and image-input support, then retry.'),
    format: tr('服务返回的方案无法读取。请稍后重新生成；已有方案仍可查看。', 'The returned proposal could not be read. Try generating again later. Any previous proposal is still available.'),
    access: tr('部署服务拒绝了生成或查询请求。请让管理员核对该接口的访问规则。', 'The deployment rejected proposal generation or lookup. Ask the administrator to check access to the endpoint.'),
    service: tr('方案生成未完成。请检查服务连接后重试。', 'Proposal generation did not complete. Check the service connection and retry.'),
  }[kind] || tr('方案生成失败。请检查材料和文本模型后重试。', 'Generation failed. Check the inputs and text model, then retry.');
  const trimmed = typeof detail === 'string' ? detail.trim().split(/\n+/)[0] : '';
  if (trimmed && !['unknown', 'cancelled', 'interrupted', 'legacy_plan', 'complete', 'write_interrupted', 'format'].includes(kind)) {
    return `${base} ${trimmed}`;
  }
  return base;
}

$('planScopeChoice').onchange = () => {
  const facts = implementationPlanFacts();
  if (ws.project && facts.pages.length && !facts.working) confirmedImplementationScopes.set(ws.project.id, facts.currentScope);
  updateImplementationControls();
};
$('planDesignLink').onclick = () => {
  const {pages, pending} = implementationPlanFacts();
  const page = pending[0] || pages[0];
  if (page) selectDesignTarget(page.id);
};
$('planBriefLink').onclick = event => {
  const {pages, missing, stale, dirty} = implementationPlanFacts();
  const page = missing[0] || stale[0] || dirty[0] || pages[0];
  if (!page) return;
  event.preventDefault();
  chooseSpecPage(page.id);
  location.hash = 'spec';
};

function unresolvedImplementationConflicts(proposal) {
  const pending = new Map();
  const pages = new Map((ws.project?.pages || []).filter(page => page.selected).map(page => [page.id, page]));
  const candidates = [...(proposal?.coverage || []).map(row => [row.page_id, row.conflicts || []])];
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

function updateImplementationControls() {
  const selected = handoffPages();
  const remaining = selected.filter(page => !handoffApproval(page));
  const proposal = ws.project && ws.implementation?.projectId === ws.project.id ? ws.implementation : undefined;
  const unresolvedConflictCount = unresolvedImplementationConflicts(proposal).length;
  const inputs = implementationInputs();
  if (proposal?.inputs && !proposal.invalid) {
    if (proposal.inputs.scope !== inputs.scope) proposal.invalid = 'scope';
    else if (proposal.inputs.designs !== inputs.designs) proposal.invalid = 'designs';
  }
  const stale = Boolean(proposal?.invalid || (proposal && remaining.length));
  const textOk = Boolean(ws.config?.ai_configured || relayReady('text'));
  const writable = ws.project?.writable === true;
  const ready = Boolean(proposal && !stale);
  const count = ws.project?.source?.indexed_files;
  const planFacts = implementationPlanFacts();
  const writePaths = implementationWritePaths(proposal);
  const writeIssue = ws.implementationWriteIssue?.id === ws.project?.id ? ws.implementationWriteIssue : undefined;
  const generationIssue = ws.implementationGenerationIssue?.id === ws.project?.id ? ws.implementationGenerationIssue : undefined;
  const loadingProposal = Boolean(ws.implementationLookup && ws.implementationLookup.id === ws.project?.id);
  const state = stale ? ['attention', tr('方案仅供参考', 'Reference only')]
    : ready && !proposal.diff.trim() ? ['idle', tr('无文件变更', 'No file changes')]
      : ready ? ['idle', tr('待审阅', 'Awaiting review')]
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
  $('implementationModelSettings').hidden = !ws.project || textOk;
  $('implementationState').dataset.state = state[0];
  implementationText('implementationState', state[1]);
  $('planImplementation').setAttribute('aria-busy', String(ws.implementationBusy && ws.implementationOperation === 'generate'));
  $('applyImplementation').setAttribute('aria-busy', String(ws.implementationBusy && ws.implementationOperation === 'write'));
  $('implementationStaleReview').classList.toggle('hidden', !stale);
  implementationCondition('implementationApproval', selected.length && !remaining.length ? 'ready' : 'warning', !selected.length
    ? tr('待选择 · 请在内容单元盘点中勾选目标内容单元。', 'Content units needed · select target content units in inventory.') : remaining.length
      ? tr(`待确认 · ${remaining.map(page => page.title).join('、')}`, `Approval needed · ${remaining.map(page => page.title).join(', ')}`)
      : tr(`✓ 已确认 ${selected.length}/${selected.length} 个内容单元的最新版`, `✓ Latest designs approved for ${selected.length}/${selected.length} content units`));
  const link = $('implementationPrerequisiteLink');
  const needsSetup = !ws.project || count === 0;
  link.classList.toggle('hidden', !needsSetup && Boolean(selected.length && !remaining.length));
  link.href = needsSetup ? '#project' : selected.length ? '#design-review' : '#briefs';
  implementationText('implementationPrerequisiteLink', needsSetup ? tr('前往项目接入', 'Go to Setup') : selected.length ? tr('返回设计审阅', 'Back to Review') : tr('前往内容单元盘点', 'Go to Inventory'));
  implementationCondition('implementationModel', textOk ? 'ready' : 'warning', textOk ? tr('✓ 已配置文本模型。生成需要模型支持图片输入。', '✓ Text model configured. Generation requires image input support.') : tr('未就绪 · 请在模型设置中检查文本模型。', 'Not ready · check the text model in Model settings.'));
  const fresh = proposal?.invalid === 'unverified' ? tr('已恢复后台方案，但无法核实它所依据的确认稿。差异可供参考；写入前须重新生成。', 'The background proposal was recovered, but its design basis could not be verified. You can review it for reference; regenerate before writing.')
    : proposal?.invalid === 'scope' ? tr('改动范围已变更，请重新生成。', 'The scope changed. Generate a new proposal.')
      : proposal?.invalid === 'source' ? tr('项目源码在方案生成后已变化，请重新生成方案。', 'Project source changed after this proposal was generated. Generate a new proposal.')
        : proposal?.invalid === 'designs' || (proposal && remaining.length) ? tr('功能文档或确认稿已变更，请核对后重新生成。', 'Briefs or approved designs changed. Review them and regenerate.')
          : ['conflict', 'write-result'].includes(proposal?.invalid) ? tr('此次写回未获完整确认。请先核对目标项目中的源码，再重新生成方案。', 'This write was not fully confirmed. Inspect the target source before generating a new proposal.')
            : tr('写入前由服务器复查源文件及方案是否仍有效。', 'The server rechecks the source and proposal before writing.');
  implementationCondition('implementationFreshness', stale ? 'warning' : 'neutral', fresh);
  const generatingProposal = ws.implementationBusy && ws.implementationOperation === 'generate';
  $('planImplementation').disabled = Boolean(planFacts.next);
  implementationText('planImplementation', generatingProposal ? tr('正在生成或查询方案…', 'Generating or checking proposal…') : generationIssue ? tr('重试生成代码方案', 'Retry code proposal') : proposal ? tr('重新生成代码方案', 'Regenerate code proposal') : tr('生成代码方案', 'Generate code proposal'));
  implementationText('implementationStatusNote', stale ? fresh : generationIssue && proposal ? tr('本次生成失败；仍显示之前的方案，并非本次生成结果。', 'Generation failed. The previous proposal is still shown; it is not a new result.') : '');
  implementationText('implementationJobHelp', planFacts.next);
  $('applyImplementation').disabled = !onImplementationReview() || ws.projectConnecting || ws.implementationBusy || !ready || !writable || !selected.length || !proposal?.token || !writePaths.length;
  implementationText('applyImplementation', ws.implementationBusy && ws.implementationOperation === 'write' ? tr('正在写入源码…', 'Writing to source…') : tr('写入项目源码…', 'Write to project source…'));
  $('implementationContinueReview').hidden = !proposal;
  implementationText('implementationWriteScope', proposal && writePaths.length ? tr(`方案涉及 ${writePaths.length} 个可识别文件：${writePaths.join('、')}`, `The proposal lists ${writePaths.length} identifiable file(s): ${writePaths.join(', ')}`) : proposal ? tr('当前差异未提供可确认的逐文件范围。', 'The diff does not provide a verifiable file list.') : '');
  implementationText('implementationWriteError', writeIssue ? tr(`未能确认本次写回结果：${writeIssue.message}。若部分文件已写入，请先核对目标源码和服务器记录，再决定是否重新生成。`, `Could not confirm this write: ${writeIssue.message}. Some files may have been written. Check the target source and server records before generating again.`) : '');
  const writeHelp = !ws.project ? tr('请先连接项目。', 'Connect a project first.')
    : typeof ws.project.writable !== 'boolean' ? tr('尚未确认写权限。可继续查看已有差异。', 'Write permission is unverified. Existing diffs remain available.')
      : !writable ? tr('项目为只读，可继续审阅，但不能写入。', 'This project is read-only. Review is available; writing is disabled.')
        : proposal && !proposal.diff.trim() ? tr('此方案没有文件变更。', 'This proposal has no file changes.')
      : ws.implementationBusy || ws.projectConnecting ? tr('请等待当前任务结束。', 'Wait for the current task to finish.')
        : !selected.length ? tr('没有选中的内容单元；请在内容单元盘点中勾选目标内容单元。', 'No content units are selected. Select target content units in inventory.')
          : remaining.length ? tr(`还有内容单元未确认最新版设计：${remaining.map(page => page.title).join('、')}。`, `Approve the latest designs for these content units: ${remaining.map(page => page.title).join(', ')}.`)
            : stale ? tr('方案已过期；请查看上方原因说明并重新生成。', 'The proposal is stale. Check the reason above and regenerate it.')
              : !proposal ? tr('尚无待写入方案；先生成并审阅代码差异。', 'There is no proposal to apply. Generate and review a code diff first.')
                : !proposal.token || !writePaths.length ? tr('无法核实写回标识或文件范围，暂不能写回。', 'The write identifier or file scope could not be verified. Writing is unavailable.')
                  : unresolvedConflictCount ? tr(`还有 ${unresolvedConflictCount} 项设计冲突，可在「检查结果」中查看，也可直接点击「写入项目源码…」确认写回。`, `${unresolvedConflictCount} design conflict(s) remain. You can review them under Check results or click “Write to project source…” to confirm write-back.`)
                    : tr('当前项目已有写入权限。点击「写入项目源码…」会先打开确认弹窗，确认后才会写入文件。', 'This project has write access. Clicking “Write to project source…” opens a confirmation dialog before writing files.');
  implementationText('implementationWriteHelp', writeHelp);
  $('implementationWriteHelp').dataset.state = $('applyImplementation').disabled ? 'blocked' : 'ready';
  $('applyImplementation').title = writeHelp;
  renderImplementationPlan(proposal, planFacts);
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
    conflictErrors.set(conflict, tr(`未能保存「${titles[decision]}」，请重试。${error.message}`, `Could not save “${titles[decision]}”. Please retry. ${error.message}`));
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
      : issue ? implementationPlanError(issue.kind, issue.detail)
        : tr('暂无可审阅的代码方案。请返回实现方案与代码计划生成方案。', 'No code proposal to review. Return to Implementation proposal and code plan to generate one.'));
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
    item.append(node('strong', `${page.title} (${page.component}) · ${page.conflicts?.length ? tr('有设计冲突', 'Design conflicts') : page.self_check_status === 'passed' ? tr('自检通过', 'Self-check passed') : tr('待验收', 'Awaiting review')}`), node('p', `${page.summary} · ${page.consistency} · ${page.files}`));
    const checks = node('ul', '', 'self-check-results');
    const labels = {shared_contract: tr('共享契约', 'Shared contract'), page_layout: tr('页面布局', 'Page layout'), file_scope: tr('文件范围', 'File scope'), component_reuse: tr('组件复用', 'Component reuse')};
    for (const [key, label] of Object.entries(labels)) {
      const check = page.self_check?.[key] || {};
      const outcome = check.status === 'passed' ? tr('通过', 'Passed') : check.status === 'failed' ? tr('未通过', 'Failed') : tr('需复核', 'Review needed');
      checks.append(node('li', `${label} · ${outcome}${check.detail ? `：${check.detail}` : ''}`));
    }
    item.append(checks);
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
    if (file && onImplementationReview() && ws.implementationView === 'diff') opened.add(ws.implementationFile);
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
$('implementationContinueReview').onclick = () => {
  ws.implementationView = 'diff';
  renderImplementationReview(updateImplementationControls());
  ($('implementationFileList').querySelector('[aria-pressed="true"]') || $('implementationReview')).focus();
};
$('implementationInputToggle').onclick = () => {
  const panel = $('implementationInputs');
  panel.hidden = !panel.hidden;
  $('implementationInputToggle').setAttribute('aria-expanded', String(!panel.hidden));
};
function renderHandoff() {
  const proposal = updateImplementationControls();
  const selected = handoffPages();
  const approved = selected.filter(handoffApproval).length;
  implementationText('implementationProject', ws.project?.name || tr('未连接项目', 'No project connected'));
  implementationText('implementationPath', ws.project?.path || '—');
  implementationText('implementationScope', ws.project?.analysis?.scope === 'single' ? tr('单内容单元修改', 'Single-content-unit change') : ws.project?.analysis?.scope === 'full' ? tr('全量重设计', 'Whole frontend') : selected.length ? tr('所选内容单元', 'Selected content units') : '—');
  implementationText('implementationTargets', selected.length ? selected.map(page => page.path ? `${page.title} · ${page.path}` : page.title).join(tr('、', ', ')) : ws.project?.analysis?.target_page || '—');
  implementationText('handoffIntro', ws.project ? tr(`已确认 ${approved}/${selected.length} 个所选内容单元。方案使用已确认设计稿、功能文档和相关源码片段。生成不会写入项目。`, `${approved}/${selected.length} selected content units approved. The proposal uses approved designs, briefs, and relevant source excerpts. Generating does not write to the project.`) : tr('连接项目并确认所选内容单元的设计稿后，即可在此交接审阅。', 'Connect a project and approve the selected designs to start handoff.'));
  const inputs = $('implementationInputTags');
  const restoreButtons = [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean);
  restoreButtons.forEach(button => {
    button.classList.toggle('hidden', !proposal);
    button.disabled = !ws.implementationRecoveryEnabled || ws.implementationBusy;
  });
  const basis = proposal ? proposal.inputs?.approved : implementationInputs().approved;
  const labels = (basis || []).map(([title, version]) => tr(`${title} · 第 ${version} 版`, `${title} · Version ${version}`));
  inputs.replaceChildren(...labels.map(label => node('li', label)));
  if (proposal) implementationText('implementationApproval', !basis ? tr('方案所用确认稿未能核实', 'Proposal design basis not verified') : proposal.invalid ? tr('以上为旧方案的依据', 'Previous proposal basis') : '');
  else if (selected.length && approved === selected.length) implementationText('implementationApproval', '');
  renderImplementationReview(proposal);
  const deployInfo = ws.project?.deployment;
  const deployEnabled = deployInfo
    ? Boolean(deployInfo.enabled)
    : ws.config?.deployment_enabled !== false && Boolean(ws.implementationReceipt?.deployment_token);
  const selfDeploy = deployInfo?.target === '8795';
  const review = selfDeploy && deployInfo.review;
  const canDeploy = Boolean(deployEnabled && ws.implementationReceipt?.deployment_token && (!selfDeploy || (deployInfo.worker_ready && ws.implementationReceipt.preview_hashes)));
  const deployReason = deployInfo?.reason || (ws.config?.deployment_enabled === false ? 'disabled' : deployEnabled ? 'ready' : 'unknown');
  const deployState = !ws.project ? 'neutral' : canDeploy ? 'ready' : deployEnabled ? 'pending' : 'disabled';
  const deployText = !ws.project ? ''
    : deployReason === 'preview_owner_mismatch' ? tr('8795 尚未授权当前工作区或项目。请让运维核对工作区指纹和项目 ID，无需重新写回。', 'Ask operations to verify the workspace fingerprint and project ID for 8795. No rewrite needed.')
    : selfDeploy && !deployInfo.worker_ready ? tr('8795 的持久发布目录尚未就绪，请联系运维。', '8795 release storage is unavailable.')
    : selfDeploy && deployReason === 'readonly' ? tr('当前项目只读，不能部署到 8795。', 'This project is read-only.')
    : selfDeploy && ws.implementationReceipt?.preview_unsupported ? tr('写回包含不支持的文件，8795 只能发布前端静态文件。', 'Only frontend assets can be published to 8795.')
    : review ? tr('运维已核验写回文件。请核对清单，确认后将一次性部署到本工作区的 8795 首页。', 'Check the reviewed files before publishing once to your 8795 homepage.')
    : selfDeploy && deployReason === 'consumed' && deployInfo.status !== 'succeeded' ? tr('本次授权已使用，不能再次部署旧回执。', 'This one-time authorization has been used.')
    : selfDeploy && !canDeploy && ws.implementationReceipt && deployInfo.status !== 'succeeded' ? tr('旧回执缺少部署凭据或文件校验，不能直接发布到 8795。请保留源码，联系运维核验。', 'Legacy receipt lacks authorization or file checks. Keep the source and contact operations.')
    : selfDeploy && deployInfo.status === 'succeeded' ? tr('已部署。刷新原域名首页查看效果；在原域名打开 /?workbench=1 可返回新版工作台。', 'Published. Refresh the original homepage; use /?workbench=1 for the current workbench.')
    : selfDeploy && deployInfo.status === 'failed' ? tr('8795 发布失败，未切换版本。请核对快照文件、基线和发布目录后重试。', 'Publish failed. Check the snapshot, baseline and storage, then retry.')
    : selfDeploy ? (canDeploy ? tr('已写回，可发布到当前工作区的 8795 首页。', 'Ready to publish to this workspace on 8795.') : tr('写回静态文件后可在此部署到 8795。', 'Write frontend assets before deploying to 8795.'))
    : canDeploy ? tr('部署状态：已支持在线部署，可点击下方「重新部署当前项目」触发发布。', 'Deployment: ready. Click “Redeploy current project” below to trigger a deployment.')
      : deployEnabled ? (ws.implementationReceipt
        ? tr('部署状态：本次写回记录未包含部署凭据，请重新写回源码后再触发部署。', 'Deployment: this write receipt has no deployment token. Write to source again to enable redeployment.')
        : tr('部署状态：写回源码完成后，此处将显示「重新部署当前项目」按钮。', 'Deployment: the “Redeploy current project” button will appear here after writing changes to source.'))
        : deployReason === 'worker_unavailable' ? tr('部署状态：当前环境部署服务未就绪（缺少部署队列目录），暂不可在线部署。', 'Deployment: the deployment worker is unavailable in this environment.')
          : deployReason === 'project_not_configured' ? tr('部署状态：当前项目未配置在线部署入口，写回源码后请在目标项目中手动验证或发布。', 'Deployment: not configured for this project. Verify or deploy in the target project after writing.')
            : tr('部署状态：当前环境未启用在线部署，写回源码后请按环境流程手动验证或发布。', 'Deployment: disabled in this environment. Verify or publish manually after writing to source.');
  implementationCondition('implementationDeployStatus', selfDeploy && deployInfo.status === 'failed' ? 'warning' : deployState, deployText);
  $('deployImplementation').textContent = selfDeploy ? tr('重新部署 8795', 'Redeploy 8795') : tr('重新部署当前项目', 'Redeploy current project');
  $('openDeployment').classList.toggle('hidden', !selfDeploy || deployInfo.status !== 'succeeded');
  $('deployImplementation').classList.toggle('hidden', !canDeploy && !review);
  $('deployImplementation').disabled = Boolean(ws.deploymentJob);
  $('implementationReceiptDetails').classList.toggle('hidden', !ws.implementationReceipt);
  const {at, files: receiptFiles, pages: receiptPages} = ws.implementationReceipt ?? {};
  const files = Array.isArray(receiptFiles) ? receiptFiles.filter(path => typeof path === 'string') : [];
  const pages = Array.isArray(receiptPages) ? receiptPages.filter(page => page?.title) : [];
  const date = at && Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString(tr('zh-CN', 'en')) : '';
  const parts = [tr('已收到写回回执', 'Write receipt received'), date, Array.isArray(receiptFiles) ? tr(`回执列出 ${files.length} 个已写入文件`, `${files.length} written file(s) listed`) : tr('回执未列出实际写入文件', 'No written files listed in the receipt')];
  implementationText('implementationReceipt', ws.implementationReceipt ? parts.filter(Boolean).join(' · ') : tr('暂无已确认的写回记录。', 'No confirmed write recorded.'));
  implementationText('implementationReceiptPages', pages.length ? tr(`内容单元：${pages.map(page => page.title).join('、')}`, `Content units: ${pages.map(page => page.title).join(', ')}`) : '');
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
        implementationText('implementationProgressText', tr(`正在写回源码${tally}`, `Writing source files${tally}`));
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
      implementationText('implementationProgressText', tr('正在停止生成方案…', 'Stopping proposal generation…'));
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
      implementationText('implementationProgressText', tr(`${message} 已完成 ${state.completed}/${state.total} 页${activeText}${eta}`, `${message} ${state.completed}/${state.total} pages complete${activeText}${eta}`));
      updateImplementationPlanTask();
    }
  };
  ws.implementationOperation = operation;
  ws.implementationBusy = true;
  progress.dataset.outcome = '';
  meter.hidden = false;
  meter.removeAttribute('value');
  implementationText('implementationProgressText', message);
  const stop = $('stopImplementationPlan');
  stop.hidden = operation !== 'generate';
  stop.disabled = false;
  stop.onclick = async () => {
    if (stop.disabled || ws.project?.id !== id) return;
    stop.disabled = true;
    implementationText('implementationProgressText', tr('正在停止生成方案…', 'Stopping proposal generation…'));
    try {
      await api(`/implementation/${enc(id)}/jobs/cancel`, json('POST', {}));
      stopConfirmed = true;
      outcome = 'cancelled';
      implementationText('implementationProgressText', tr('已中断；已完成内容已保留。', 'Interrupted; completed work was kept.'));
    } catch (error) {
      stop.disabled = false;
      implementationText('implementationProgressText', tr(`停止失败：${error.message}`, `Could not stop: ${error.message}`));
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
    return await action(update);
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
      [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean).forEach(button => {
        button.classList.toggle('hidden', !ws.implementation);
        button.disabled = !ws.implementationRecoveryEnabled;
      });
    } else if (operation === 'generate' && outcome === 'cancelled') {
      progress.classList.remove('hidden');
      meter.hidden = true;
      implementationText('implementationElapsed', '');
      implementationText('implementationProgressText', tr('已中断；已完成内容已保留。', 'Interrupted; completed work was kept.'));
    } else progress.classList.add('hidden');
    $('stopImplementationPlan').hidden = true;
    $('stopImplementationPlan').disabled = false;
    ws.implementationBusy = false;
    ws.implementationOperation = undefined;
    renderHandoff();
    views.workspace?.renderAvailability?.();
    if (ws.project && ws.project.id !== id && !ws.implementation) restoreImplementation(ws.project.id);
  }
}

for (const button of [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean)) button.onclick = async () => {
  if (!ws.project || !await frontloomConfirm(tr('将恢复写回前保存的文件版本。确认继续？', 'Restore the saved pre-write versions of the affected files?'))) return;
  const buttons = [$('restoreWriteBack'), $('restoreWriteBackResult')].filter(Boolean);
  buttons.forEach(item => { item.disabled = true; });
  try {
    await api(`/implementation/${enc(ws.project.id)}/restore`, {method: 'POST'});
    buttons.forEach(item => { item.classList.add('hidden'); });
    notice($('implementationFeedback'), tr('已恢复到写回前。', 'Files restored to their pre-write versions.'));
  } catch (error) {
    notice($('implementationFeedback'), error.message || tr('恢复失败，请联系管理员。', 'Restore failed. Contact the administrator.'));
  } finally { buttons.forEach(item => { item.disabled = false; }); }
};

function implementationJobStatus(id) {
  return api(`/implementation/${enc(id)}/jobs`, {cache: 'no-store', signal: AbortSignal.timeout(15000)});
}

const implementationJobError = (kind, message = '') => Object.assign(new Error(message), {kind});

function implementationFailureKind(error) {
  if (error.kind) return error.kind;
  const detail = error.detail || error.message || '';
  if (/model|provider|图片输入|文本模型/i.test(detail) || error.status === 503) return 'model';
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

async function waitForImplementation(owner, onProgress) {
  let unavailable = 0;
  // Poll as long as the backend reports an active task/heartbeat; never hard-cap total attempts.
  while (ws.project === owner) {
    let state;
    try {
      state = await implementationJobStatus(owner.id);
    } catch (error) {
      if (ws.project !== owner) return;
      if ([401, 403, 404].includes(error?.status)) throw error;
      state = undefined;
    }
    if (ws.project !== owner) return;
    if (state?.status === 'ready') return verifyImplementationResult(state.proposal);
    if (state?.status === 'failed') {
      const detail = typeof state.detail === 'string' ? state.detail : '';
      throw Object.assign(new Error(detail), {detail, backendFailed: true});
    }
    if (state?.status === 'cancelled') throw implementationJobError('cancelled');
    if (state?.status === 'interrupted') throw implementationJobError('interrupted');
    if (state?.status === 'idle') throw implementationJobError('service');
    if (state?.status === 'running' || state?.status === 'stopping') {
      unavailable = 0;
      onProgress?.(state);
      await new Promise(resolve => setTimeout(resolve, IMPLEMENTATION_POLL_INTERVAL_MS));
      continue;
    }
    unavailable += 1;
    if (unavailable >= IMPLEMENTATION_POLL_MAX_UNAVAILABLE) throw implementationJobError('unknown');
    onProgress?.({status: 'reconnecting', retries: unavailable, maxRetries: IMPLEMENTATION_POLL_MAX_UNAVAILABLE});
    const retryDelay = Math.min(5000, IMPLEMENTATION_POLL_INTERVAL_MS + unavailable * 500);
    await new Promise(resolve => setTimeout(resolve, retryDelay));
  }
}

async function restoreImplementation(id, manual = false) {
  if (views.workspace.projectSourceState(ws.project) !== 'readable') return;
  if (ws.implementationLookup || ws.implementationBusy || ws.project?.id !== id) return;
  const owner = ws.project;
  const previous = ws.implementation;
  const lookup = ws.implementationLookup = {id};
  renderImplementationReview(updateImplementationControls());
  try {
    const result = await implementationJobStatus(id);
    if (ws.project !== owner || ws.implementation !== previous) return;
    if (['interrupted','legacy_plan','complete','cancelled','write_interrupted'].includes(result?.status)) throw implementationJobError(result.status);
    if (['partial_failure','write_failed'].includes(result?.status)) throw implementationJobError('write_interrupted');
    if (result?.status === 'failed') {
      const detail = typeof result.detail === 'string' ? result.detail : '';
      throw Object.assign(new Error(detail), {detail, backendFailed: true});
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
    const resolvedKind = kind === 'access' && manual || !error.kind && !error.backendFailed && ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name) ? 'unknown' : kind;
    ws.implementationGenerationIssue = {id, kind: resolvedKind, detail: error.detail || error.message || ''};
  } finally {
    if (ws.implementationLookup === lookup) ws.implementationLookup = undefined;
    renderHandoff();
    if (ws.project && ws.project.id !== id && !ws.implementation && !ws.implementationBusy) restoreImplementation(ws.project.id);
  }
}

$('planCheckJob').onclick = () => {
  if (ws.implementationGenerationIssue?.kind === 'unknown' && ws.implementationGenerationIssue.id === ws.project?.id) restoreImplementation(ws.project.id, true);
};

$('planGenerate').onclick = async () => {
  updateImplementationControls();
  const target = ws.project;
  if (views.workspace.projectSourceState(target) !== 'readable' || document.body.dataset.workspaceStage !== 'write' || onImplementationReview() || $('planGenerate').getAttribute('aria-disabled') === 'true') return;
  const send = tr('将所选内容单元的确认稿、功能文档和相关源码片段发送给当前文本模型以生成差异？不会发送整个仓库或写入项目。服务商可能收费。', 'Send the selected content units’ approved designs, briefs, and relevant source excerpts to the current text model to generate a diff? This does not send the whole repository or write to the project. Provider charges may apply.');
  const replace = ws.implementation?.projectId === ws.project.id ? tr('生成成功后，新方案将替换当前审阅方案。', 'If generation succeeds, the new proposal will replace the one under review.') : '';
  if (!await frontloomConfirm([send, replace].filter(Boolean).join('\n\n'))) return;
  if (target !== ws.project || views.workspace.projectSourceState(ws.project) !== 'readable') return;
  const owner = ws.project;
  const id = owner.id;
  const inputs = implementationInputs();
  ws.implementationGenerationIssue = undefined;
  $('implementationFeedback').classList.add('hidden');
  implementationText('implementationFeedback', '');
  try {
    const result = await withImplementationProgress(
      tr('正在并发生成独立页面，并按顺序检查代码方案…', 'Generating independent pages concurrently, then checking proposals in order…'),
      async update => {
        try {
          await api(`/implementation/${enc(id)}/jobs`, {method: 'POST', signal: AbortSignal.timeout(15000)}, 'text');
        } catch (error) {
          if (!error.status || error.status === 408 || error.status >= 500 && error.status !== 503) throw implementationJobError('unknown');
          throw error;
        }
        return waitForImplementation(owner, update);
      },
    );
    if (ws.project !== owner || !result) return;
    const verifiedInputs = proposalInputsFromBasis(result.basis) || inputs;
    const invalid = result.verification && result.verification.valid === false ? (result.verification.reason || 'unverified') : undefined;
    ws.implementation = {...result, projectId: id, inputs: verifiedInputs, invalid};
    ws.implementationRecoveryEnabled = false;
    ws.implementationView = 'diff';
    ws.implementationFile = 0;
    renderHandoff();
    notice($('implementationFeedback'), tr('方案已生成，可逐文件审阅。尚未写入源码。', 'Proposal generated. Review it file by file. No source was written.'));
  } catch (error) {
    if (ws.project?.id !== id) return;
    if (error.detail === 'source_required' || String(error.detail).includes('Connect a project with readable source')) {
      ws.invalidatedSourceProject = id;
      views.workspace.renderWorkspace();
      implementationText('deliveryStatus', views.workspace.deliveryGuide());
      return;
    }
    const kind = ws.project === owner ? implementationFailureKind(error) : 'unknown';
    const detail = error.detail || error.message || '';
    ws.implementationGenerationIssue = {id, kind, detail};
    notice($('implementationFeedback'), implementationPlanError(kind, detail));
    updateImplementationControls();
  }
};
$('applyImplementation').onclick = () => {
  const proposal = updateImplementationControls();
  const dialog = $('implementationConfirm');
  if ($('applyImplementation').disabled || !proposal || dialog.open) return;
  ws.implementationConfirmation = proposal;
  implementationText('implementationConfirmProject', `${ws.project.name || tr('目标项目', 'Target project')} · ${ws.project.path || '—'}`);
  implementationList('implementationConfirmFiles', implementationWritePaths(proposal), true);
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
  dialog.close();
  ws.implementationWriteIssue = undefined;
  try {
    const receipt = await withImplementationProgress(
      tr('正在请求写回并复查方案…', 'Requesting write-back and rechecking the proposal…'),
      async () => {
        const result = await api(`/implementation/${enc(projectId)}/apply`, json('POST', {token}));
        if (!Array.isArray(result?.files) && !Number.isFinite(Date.parse(result?.at))) {
          throw new Error(tr('服务器未返回可识别的写回回执', 'The server did not return a recognizable write receipt'));
        }
        return result;
      },
      'write',
    );
    if (ws.project?.id !== projectId) return;
    ws.implementation = undefined;
    ws.implementationReceipt = ws.project.write_receipt = receipt;
    if (ws.project.deployment?.target === '8795') {
      delete ws.project.deployment.review;
      ws.project.deployment.reason = 'ready';
      ws.project.deployment.status = undefined;
      ws.project.deployment.enabled = Boolean(ws.project.deployment.worker_ready && receipt.deployment_token);
      $('implementationDeployFeedback').classList.add('hidden');
    }
    try { localStorage.setItem(`frontloom-write:${projectId}`, JSON.stringify(receipt)); }
    catch { /* The receipt stays available during this session. */ }
    renderHandoff();
  } catch (error) {
    if (ws.project?.id !== projectId) return;
    proposal.invalid = error.status === 409 ? 'conflict' : 'write-result';
    ws.implementationWriteIssue = {id: projectId, message: error.message};
    renderHandoff();
  }
};
$('openDeployment').onclick = () => { location.href = '/'; };
$('deployImplementation').onclick = () => run($('deployImplementation'), async () => {
  if (ws.deploymentJob) return;
  const id = ws.project.id;
  let receipt = ws.implementationReceipt;
  const selfDeploy = ws.project.deployment?.target === '8795';
  const review = selfDeploy && ws.project.deployment.review;
  if (review) {
    const list = Object.entries(review.hashes).map(([path, hash]) => `${path} · ${hash.slice(0, 12)}`).join('\n');
    const question = tr('确认授权并立即部署以下已核验文件到本工作区的 8795 首页？不会重新生成或覆盖源码。', 'Authorize and publish these verified files to your 8795 homepage now? Source files will not be overwritten.');
    if (!await frontloomConfirm(`${question}\n\n${list}\n\nSHA-256: ${review.fingerprint}`)
        || ws.project?.id !== id || ws.implementationReceipt !== receipt || ws.project.deployment.review !== review) return;
    const signed = await api(`/implementation/${enc(id)}/confirm-preview`, json('POST', {fingerprint: review.fingerprint, confirmed: true}));
    if (ws.project?.id !== id || ws.implementationReceipt !== receipt || ws.project.deployment.review !== review) return;
    receipt = ws.implementationReceipt = ws.project.write_receipt = signed;
    Object.assign(ws.project.deployment, {enabled: true, reason: 'ready', review: undefined});
  } else {
    const prompt = selfDeploy ? tr('将写回的前端发布到本工作区的 8795 首页？', 'Publish this frontend to your 8795 homepage?')
      : tr(`重新部署当前项目「${ws.project.name}」？`, `Redeploy the current project “${ws.project.name}”?`);
    if (!await frontloomConfirm(prompt) || ws.project?.id !== id || receipt !== ws.implementationReceipt) return;
  }
  const current = () => ws.project?.id === id && ws.implementationReceipt === receipt;
  const {job} = await api(`/implementation/${enc(id)}/deploy`, json('POST', {token: receipt.deployment_token})).catch(error => {
    if (!current()) return {};
    if (error.status === 409) throw new Error(tr('已有部署处理中，请稍后查看状态。', 'A deployment is in progress.'));
    throw error;
  });
  if (!current()) return;
  ws.deploymentJob = job;
  const feedback = $('implementationDeployFeedback');
  try {
    for (let attempt = 0; attempt < 300 && current(); attempt++) {
      if (!selfDeploy || attempt) await new Promise(resolve => setTimeout(resolve, 2000));
      const result = await api(`/deployments/${enc(job)}`).catch(() => null);
      if (!current()) return;
      if (selfDeploy && ['succeeded', 'failed'].includes(result?.status)) {
        ws.project.deployment.status = result.status;
        if (receipt.preview_review && result.status === 'succeeded') {
          Object.assign(ws.project.deployment, {enabled: false, reason: 'consumed'});
        }
        feedback.classList.add('hidden');
        renderHandoff();
        return;
      }
      if (result?.status === 'succeeded') {
        notice(feedback, tr('当前项目部署成功。请刷新该项目的访问页面验证效果。', 'Project deployment succeeded. Refresh the project site to verify the result.'));
        return;
      }
      if (result?.status === 'failed') throw new Error(tr('部署失败。请查看部署服务日志。', 'Deployment failed. Check the deployment service logs.'));
      notice(feedback, result?.status === 'building'
        ? tr('正在构建新版…', 'Building the new version…')
        : tr('部署处理中，服务重启时可能短暂断开…', 'Deploying. The service may briefly disconnect during restart…'));
    }
    if (current()) notice(feedback, tr('部署仍未返回结果，请查看部署服务日志。', 'Deployment status timed out. Check the deployment service logs.'));
  } finally {
    if (ws.deploymentJob === job) ws.deploymentJob = undefined;
  }
}, $('implementationDeployFeedback'));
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
    if (!response.ok) throw new Error((await response.json()).detail);
    const blob = await response.blob();
    if (ws.project?.id !== id) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `frontloom-${id}-design.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    implementationText('deliveryStatus', tr('已开始下载，可再次导出。', 'Download started. You can export again.'));
  } catch (error) {
    if (ws.project?.id === id) implementationText('deliveryStatus', error.message || tr('导出失败，请刷新核对。', 'Export failed. Refresh to check.'));
  }
}
$('designExportApproved').onclick = $('exportBtn').onclick = () => downloadExport(true);
$('exportAllBtn').onclick = () => downloadExport(false);
for (const close of document.querySelectorAll('[data-close]')) close.onclick = () => $(close.dataset.close).close();

export {handoffPages, handoffApproval, implementationStageLabel, implementationText,
  updateImplementationControls, renderImplementationReview, renderHandoff,
  restoreImplementation, downloadExport};

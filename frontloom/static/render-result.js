import {$, ws, tr, node, button, enc} from './core.js?v=138';

const severity = ['layout', 'unverified', 'passed'];
const labels = () => ({layout: tr('布局检查未通过','Layout check failed'),
  passed: tr('检查通过','Checks passed'), unverified: tr('未验证','Unverified')});
const messages = {
  empty_page:'页面为空', narrow_primary:'正文挤在左侧，右侧大面积空白', horizontal_overflow:'页面出现横向滚动',
  single_character_column:'正文挤成单字列', collapsed_content:'内容区塌陷', blocked_controls:'操作控件被遮挡',
  page_error:'页面脚本或资源加载失败，请检查页面', unreachable_interaction:'关键操作在实际候选中无法完成，请检查显隐状态和焦点',
  render:'未能完整渲染，请检查入口、静态资源和体检服务', upload:'仅静态检查，未验证实际排版',
};
const list = value => Array.isArray(value) ? value.filter(Boolean) : [];
const rank = item => severity.indexOf(item.status);
const ordered = rows => list(rows).sort((a,b) => rank(a) - rank(b));
const pageTitle = p => ws.project?.pages?.find(row => row.id === p.page_id)?.title || p.title || tr('待核实页面','Unknown page');
const widthName = w => `${w === 390 ? tr('手机','Mobile') : tr('电脑','Desktop')} · ${w}px`;

function verdict(report) {
  if (report?.proof?.protocol !== 4) return report?.proof && report?.version ? 'passed' : 'unverified';
  const pages = list(report?.pages);
  if (report?.status === 'layout') return 'layout';
  if (!pages.length || pages.length !== report.pages.length || pages.some(p => rank(p) < 0)) return 'unverified';
  const worst = ordered(pages)[0].status;
  if (worst === 'layout') return worst;
  const validIssues = page => page.status === 'passed' ? !page.issues.length : page.issues.length && page.issues.every(i =>
    i?.status === page.status);
  if (typeof report.version !== 'string' || !report.version || report.status !== worst || pages.some(p => !p.page_id || !Array.isArray(p.issues) || !validIssues(p))) return 'unverified';
  return worst;
}

function roundNotes(container, report) {
  for (const row of list(report.history)) {
    const name = row.page_id ? tr('单页复查','Targeted recheck') : tr(`第 ${row.round}/2 轮`,`Round ${row.round}/2`);
    const change = [row.added,row.resolved,row.remaining].every(Number.isInteger)
      ? tr(`新增 ${row.added} · 已解决 ${row.resolved} · 仍存在 ${row.remaining}`,`${row.added} new · ${row.resolved} resolved · ${row.remaining} persisted`)
      : tr('未记录增减','No change counts');
    container.append(node('p', `${name} · ${change} · ${row.accepted ? tr('已采纳','Kept') : tr('已丢弃本轮修改','Discarded')}`));
  }
}

function renderSteps(state) {
  const area = $('renderSteps');
  area.replaceChildren();
  const repairing = state.stage === 'repairing';
  const phase = repairing ? state.manual ? tr('正在定向修复','Repairing selected page') : tr('正在自动修复','Auto-repairing')
    : tr('正在隔离副本检查电脑和手机排版','Checking desktop and mobile layouts in isolation');
  const count = tr(`已检查 ${state.completed}/${state.total} 页`,`${state.completed}/${state.total} pages checked`);
  const round = !state.manual && state.rounds ? tr(`第 ${state.rounds}/2 轮`,`Round ${state.rounds}/2`) : '';
  const completed = new Map(list(state.pages).map(page => [page.page_id,page]));
  const rows = list(state.checklist);
  for (const page of rows.length ? rows : completed.values()) {
    const done = completed.get(page.page_id);
    const pending = state.stage === 'comparing' && state.page === page.title ? tr('对照中','Comparing') : tr('待出结果','Pending');
    const status = repairing && state.repairing?.includes(page.page_id) ? phase : done ? labels()[done.status] : pending;
    const title = pageTitle(page) + (page.regression ? tr('（共用回归）',' (regression)') : '');
    area.append(node('div', `${title} · ${status || labels().unverified}`));
  }
  roundNotes(area, state);
  return [phase, count, round].filter(Boolean).join(' · ');
}

function comparison(projectId, version, page, width) {
  const box = node('details', '', 'render-compare');
  const tabs = node('div', '', 'render-tabs');
  const grid = node('div', '', 'render-grid');
  box.append(node('summary', tr('看对照','Compare images')), tabs, grid);
  const images = page.images || {};
  const kinds = [['approved',tr('设计图','Design')],['before',tr('修改前','Before')],['current',tr('本次结果','Result')]];
  const frames = [], controls = [];
  function select(kind) {
    grid.dataset.selected = kind;
    controls.forEach((control, i) => control.setAttribute('aria-pressed', String(kinds[i][0] === kind)));
  }
  for (const [kind, title] of kinds) {
    const control = button(title, () => select(kind));
    controls.push(control);
    tabs.append(control);
    const figure = node('figure','');
    figure.dataset.kind = kind;
    const frame = node('div','','render-frame');
    frames.push(frame);
    frame.onscroll = () => {
      for (const target of frames) if (target !== frame) {
        target.scrollTop = frame.scrollTop;
        target.scrollLeft = frame.scrollLeft;
      }
    };
    const ref = kind === 'approved' ? images.approved : images[kind]?.[width];
    if (ref && version) {
      const image = node('img','');
      image.alt = `${pageTitle(page)} · ${title}`;
      image.loading = 'lazy';
      image.onerror = () => frame.replaceChildren(node('p',tr('图片已失效或加载失败，请重新检查。','Image unavailable. Run the check again.')));
      image.src = `/api/implementation/${enc(projectId)}/images/${enc(version)}/${enc(ref)}`;
      frame.append(image);
    } else frame.append(node('p', kind === 'approved' && page.regression ? tr('仅回归检查，没有批准图。','Regression only; no approved design.')
      : tr('本页未保存对应图片，请重新检查。','No matching image saved. Check again.')));
    figure.append(node('figcaption',title),frame);
    grid.append(figure);
  }
  select('current');
  const zoom = button(tr('放大 / 还原','Zoom / reset'), () => grid.classList.toggle('zoom'));
  box.append(zoom);
  return box;
}

let renderedProposal;
function renderCheck(proposal, busy, repair, discard) {
  const area = $('renderResult');
  area.hidden = !proposal || busy;
  if (area.hidden) { renderedProposal = undefined; area.replaceChildren(); area.dataset.key = ''; return; }
  const report = proposal.render_check || {};
  const status = verdict(report);
  if (report?.proof?.protocol !== 4) {
    const key = `legacy:${ws.language}`;
    if (area.dataset.key !== key) {
      renderedProposal = proposal;
      area.dataset.key = key;
      area.dataset.status = 'unverified';
      area.replaceChildren(node('p',tr('旧版模型视觉意见不再作为写回依据；写回前会重新运行隔离页面检查。','Legacy model visual opinions no longer decide writing. An isolated page check will run before the write.')));
    }
    return;
  }
  const key = JSON.stringify([status, proposal.invalid, ws.language]);
  if (renderedProposal === proposal && area.dataset.key === key) return;
  renderedProposal = proposal;
  area.dataset.key = key;
  area.dataset.status = status;
  const pages = ordered(report.pages);
  const group = status === 'passed' ? node('details','') : area;
  const summary = node(status === 'passed' ? 'summary' : 'strong',`${tr('排版体检','Layout check')} · ${labels()[status]}${status === 'passed' ? ` · ${pages.length} ${tr('页','pages')}` : ''}`);
  area.replaceChildren();
  if (group !== area) area.append(group);
  group.append(summary);
  if (report.rounds) group.append(node('span', tr(` · 自动修复 ${report.rounds}/2 轮`,` · ${report.rounds}/2 auto-repair rounds`)));
  roundNotes(group, report);
  if (report.stop_reason && /^(缺少允许调整的样式文件，请在原方案中调整范围。|无法在允许的展示范围和预算内修复，请检查模型或调整方案。|本轮无法完整验证，已丢弃修改，请重新检查。|问题重复或其他页面变差，已丢弃本轮修改。)$/.test(report.stop_reason)) area.append(node('p',report.stop_reason));
  if (status === 'unverified') area.append(node('p',tr('未能完成隔离浏览器检查，不能写回或部署。请检查渲染服务后重新生成。','The isolated browser check is incomplete. Check the render service before writing or deploying.')));
  if (status === 'layout') area.append(node('p',tr('本批未写回，预览未切换。请先修复确定性排版问题。','Not written or deployed. Resolve deterministic layout findings first.')));
  if (report.correction_unknown) area.append(node('p', tr('修复请求超时或中断，结果未知，未自动重发。', 'Repair timed out or was interrupted. Result unknown; not retried.')));
  const canRepair = !report.correction_unknown && status !== 'unverified' && !proposal.invalid && proposal.token && !pages.some(p => p.status === 'unverified' || list(p.issues).some(i => i.status === 'unverified'));
  for (const page of pages) {
    const detail = node('details','');
    detail.open = page === pages[0] && status !== 'passed';
    const issues = ordered(page.issues);
    const title = pageTitle(page) + (page.regression ? tr('（共用回归）',' (regression)') : '');
    detail.append(node('summary',`${title} · ${labels()[page.status] || labels().unverified}`));
    for (const issue of issues) {
      const message = Object.hasOwn(messages,issue.code) ? messages[issue.code] : tr('请重新核对页面','Check this page again');
      detail.append(node('p',[issue.width && widthName(issue.width),message].filter(Boolean).join(' · ')));
    }
    if (page.images || issues.length) {
      const viewport = node('select','');
      viewport.setAttribute('aria-label',tr('对照尺寸','Viewport'));
      const widths = [...new Set([...issues.map(i => i.width).filter(Number.isInteger),1440,390])];
      for (const w of widths) viewport.append(Object.assign(node('option',widthName(w)),{value:String(w)}));
      const holder = node('div','');
      function show(width) {
        const box = comparison(proposal.projectId,report.version,page,width);
        box.open = Boolean(holder.firstChild);
        holder.replaceChildren(box);
      }
      viewport.onchange = () => show(viewport.value);
      show(widths[0]);
      detail.append(viewport,holder);
    }
    if (canRepair && page.status === 'layout') {
      if (!page.regression) detail.append(button(tr('只修这一页','Repair only this page'), () => repair(proposal,page)));
      else detail.append(node('p',tr('共用回归页不在改动范围，请调整目标或共享样式后重新生成。','Adjust the target or shared styles and regenerate.')));
    }
    group.append(detail);
  }
  if (status !== 'passed' && proposal.token) area.append(button(tr('保留原版','Keep original'), () => discard(proposal)));
}

export {verdict, labels, renderSteps, renderCheck, pageTitle};

import functools
import re
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "frontloom" / "static"
CHROME = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


@unittest.skipUnless(CHROME, "需要本机 Chrome/Chromium 执行浏览器回归")
class WorkspaceBrowserTests(unittest.TestCase):
    def test_inventory_search_hides_rows_and_preserves_expanded_list(self):
        browser_check = r"""
<script>
document.addEventListener('DOMContentLoaded', () => {
  const result = document.createElement('pre');
  result.id = 'frontloom-browser-result';
  document.body.append(result);
  try {
    project = {
      id: 'inventory-filter-browser-test', name: '搜索筛选回归', path: '',
      pages: Array.from({length: 7}, (_, index) => ({
        id: `candidate-${index + 1}`, title: `候选${index + 1}`, selected: true, document: '# 文档',
      })),
      artifacts: [], analysis: {scope: 'full'},
    };
    document.body.dataset.workspaceStage = 'inventory';
    renderPages();
    const visibleCount = () => [...$('pageList').querySelectorAll('.inventory-type')]
      .filter(row => getComputedStyle(row).display !== 'none').length;
    const assertCount = (expected, label) => {
      const actual = visibleCount();
      if (actual !== expected) throw new Error(`${label}: expected ${expected} visible rows, got ${actual}`);
    };
    assertCount(4, 'Initial collapsed list');
    $('inventoryMore').click();
    assertCount(7, 'Expanded list');
    $('inventoryMore').click();
    assertCount(4, 'Collapsed list after toggle');
    $('inventoryMore').click();
    assertCount(7, 'Re-expanded list');
    $('inventorySearch').value = '候选6';
    $('inventorySearch').dispatchEvent(new Event('input', {bubbles: true}));
    assertCount(1, 'Search result');
    if (!$('pageList').querySelector('.inventory-type:not([hidden]) h4').textContent.includes('候选6')) {
      throw new Error('The visible row does not match the search query.');
    }
    $('inventorySearch').value = '';
    $('inventorySearch').dispatchEvent(new Event('input', {bubbles: true}));
    assertCount(7, 'List after clearing search');
    result.textContent = 'PASS';
  } catch (error) {
    result.textContent = `FAIL: ${error.stack || error}`;
  }
});
</script>
"""
        bootstrap = """
<script>
window.fetch = async input => {
  const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
  return new Response(JSON.stringify(path === '/api/projects' ? [] : {}), {status: 200});
};
</script>
"""
        self.run_browser_check(bootstrap, browser_check)

    def test_briefs_handoff_keeps_target_card_and_generation_confirmation_in_sync(self):
        bootstrap = """
<script>
window.fetch = async input => {
  const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
  const body = path === '/api/projects' ? [] : path === '/api/config' ? {ai_configured: false} : {};
  return new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}});
};
</script>
"""
        browser_check = r"""
<script>
document.addEventListener('DOMContentLoaded', () => {
  const result = document.createElement('pre');
  result.id = 'frontloom-browser-result';
  document.body.append(result);
  const waitFor = async (test, attempts = 150) => {
    while (attempts-- > 0) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for the workspace to initialize.');
  };
  (async () => {
    try {
      await waitFor(() => projectListState === 'ready' && config);
      project = {
        id: 'design-target-browser-test', name: '目标同步回归', source_mode: 'scratch', path: '',
        pages: [
          {id: 'first', title: '335a707 多页审查样例', selected: true, document: '# 第一页简报', design_notes: ''},
          {id: 'second', title: '预约结果页', selected: true, document: '# 第二页简报', design_notes: ''},
        ],
        artifacts: [], plan_run: null,
        inventory_skipped_panels: [{path: '/#infoPanel', title: '详情', reason: '页内面板'}],
        inventory_skipped_routes: [{path: '/#project', title: '项目概览', reason: '属于 /#setup 的同阶段入口或子视图'}],
        analysis: {design_brief: '共享设计方向', image_plan: [
          {title: '335a707 多页审查样例', page_ids: ['first']},
          {title: '预约结果页', page_ids: ['second']},
        ], plan_id: 'browser-test-plan'},
      };
      config = {ai_configured: false, image_configured: true};
      if (!serverModelConfigured('image') || serverModelConfigured('text')) {
        throw new Error('Image-only server credentials were not isolated to image readiness.');
      }
      config = {ai_configured: true, image_configured: true};
      renderBriefsNext = () => {};
      updateBriefsNavigation = () => {};
      renderAvailability = () => {};
      renderArtifacts = () => {};
      clearPrompt = () => {};
      notice = () => {};

      renderInventoryOverview();
      const skippedDetails = $('inventorySkippedPanels');
      const skippedSummary = $('inventorySkippedSummary');
      if (skippedDetails.hidden || !skippedSummary.textContent.includes(tr('1 个页内面板', '1 in-page panels'))
          || !skippedSummary.textContent.includes(tr('1 个冗余入口', '1 redundant entries'))) {
        throw new Error('Inventory does not distinguish skipped panels from redundant entries.');
      }
      skippedSummary.click();
      const skippedText = $('inventorySkippedList').textContent;
      if (!skippedDetails.open || !skippedText.includes('/#project · 属于 /#setup')) {
        throw new Error('The skipped entry reason is not clearly separated from its route.');
      }

      briefFocus.set(project.id, 'first');
      renderDesignTargets();
      briefFocus.set(project.id, 'second');
      $('briefsContinue').disabled = false;
      $('briefsContinue').click();
      if (location.hash !== '#design') throw new Error('The brief handoff did not enter Design.');
      if ($('designTarget').value !== 'second') throw new Error('The actual design target selector did not follow the selected brief page.');
      if ($('designTargetName').textContent !== '预约结果页') throw new Error('The target card did not follow the selected brief page.');

      const generation = generateDesign();
      await waitFor(() => $('designConfirmDialog').open);
      const summary = $('designConfirmSummary').textContent;
      if (!summary.includes('预约结果页') || summary.includes('335a707 多页审查样例')) {
        throw new Error(`The generation confirmation names the wrong page: ${summary}`);
      }
      $('cancelDesignConfirm').click();
      await generation;
      result.textContent = 'PASS';
    } catch (error) {
      result.textContent = `FAIL: ${error.stack || error}`;
    }
  })();
});
</script>
"""
        self.run_browser_check(bootstrap, browser_check)

    def test_design_conflicts_are_visible_without_blocking_one_write_confirmation(self):
        bootstrap = """
<script>
const writeRequests = [];
window.fetch = async (input, options) => {
  const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
  let body = path === '/api/projects' ? [] : {};
  if (path.endsWith('/apply')) {
    writeRequests.push({path, method: options.method, body: JSON.parse(options.body)});
    body = {files: ['index.html']};
  }
  return new Response(JSON.stringify(body), {status: 200});
};
</script>
"""
        browser_check = r"""
<script>
document.addEventListener('DOMContentLoaded', async () => {
  const result = document.createElement('pre');
  result.id = 'frontloom-browser-result';
  document.body.append(result);
  try {
    const conflict = {element: '导航', contract: '蓝色', design: '绿色'};
    project = {
      id: 'write-test', name: '写回回归', path: '/fixture', writable: true, source: {readable: true},
      pages: [{id: 'home', title: '首页', selected: true, document: '# 首页', brief_revision: 1, conflicts: [conflict]}],
      artifacts: [{id: 'design', page_id: 'home', approved: true, reviewed_revision: 1}],
    };
    implementation = {
      projectId: project.id, token: 'reviewed-token',
      render_check: {status:'passed',version:'checked',proof:{protocol:4},pages:[{page_id:'home',entry:'index.html',status:'passed',issues:[]}]},
      diff: '--- index.html\n+++ index.html\n@@ -1 +1 @@\n-old\n+new\n',
      coverage: [{page_id: 'home', title: '首页', files: 'index.html', conflicts: [conflict]}],
    };
    history.replaceState(null, '', '#implementationReview');
    updateImplementationControls();
    renderImplementationReview(implementation);
    if (!$('implementationCoverageList').textContent.includes('导航') ||
        !$('implementationWriteHelp').textContent.includes('1 项设计冲突') ||
        $('applyImplementation').disabled) {
      throw new Error('Conflict details and a usable write button must be available together.');
    }

    $('applyImplementation').click();
    if (!$('implementationConfirm').open || writeRequests.length) {
      throw new Error('Opening the dialog must show the confirmation without requesting a write.');
    }
    await $('implementationConfirmApply').onclick();
    const [request] = writeRequests;
    if (writeRequests.length !== 1 || request.path !== '/api/implementation/write-test/apply' ||
        request.method !== 'POST' || request.body.token !== 'reviewed-token' ||
        $('implementationConfirm').open || $('interactionDialog').open) {
      throw new Error('One confirmation must submit the reviewed proposal without a conflict dialog.');
    }
    result.textContent = 'PASS';
  } catch (error) {
    result.textContent = `FAIL: ${error.stack || error}`;
  }
});
</script>
"""
        self.run_browser_check(bootstrap, browser_check)

    def test_failed_inventory_rows_survive_project_reload(self):
        browser_check = """
<script>
document.addEventListener('DOMContentLoaded', async () => {
  const result = document.createElement('pre');
  result.id = 'frontloom-browser-result';
  document.body.append(result);
  try {
    const routes = [['/', '首页'], ['/about', '关于'], ['/news', '动态'], ['/contact', '联系']];
    const failed = routes.map(([path, title], index) => ({path, title, inventory_position: index + 1}));
    const saved = {
      id: 'inventory-test', name: '盘点回归', analysis: {}, artifacts: [],
      pages: failed.map(({path, title}, index) => ({id: String(index), title, path, analysis_status: 'failed'})),
      inventory_job: {status: 'incomplete', failed_count: 4, detail: '深度分析未能完成'},
      inventory_failed_candidates: failed,
    };
    const checkRows = () => {
      const list = $('inventoryIncompleteCandidates');
      if (list.hidden || list.children.length !== 4) {
        throw new Error('Failed pages were not shown.');
      }
      routes.forEach(([path, title], index) => {
        const expected = `第 ${index + 1} 页『${title}』：本轮未能完成，暂时无法确认具体原因。`;
        if (list.children[index].textContent !== expected) throw new Error(`Missing row: ${expected}`);
      });
    };
    const check = () => {
      checkRows();
      if ($('inventoryResultState').textContent !== '部分完成' ||
          !$('analysisProgressText').textContent.includes('深度分析未能完成')) {
        throw new Error('The partial result status was lost.');
      }
    };
    openProject({...saved, inventory_job: {...saved.inventory_job, progress: {failed: 4}}});
    check();
    // Render the saved API response after losing the job's in-memory progress.
    analysisOutcome = undefined;
    openProject(JSON.parse(JSON.stringify(saved)));
    check();
    // Projects analyzed before the fix only carry the failure flags on their pages.
    const {inventory_failed_candidates, ...legacy} = saved;
    openProject(legacy);
    check();
    // A failed retry returns the old gaps alongside the new error on reload.
    analysisOutcome = undefined;
    openProject({...saved, inventory_job: {status: 'failed', detail: '候选识别失败。'}});
    checkRows();
    if (!$('briefsAnalysisError').textContent.includes('候选识别未完成')) {
      throw new Error('The retry error was not shown alongside the saved gaps.');
    }
    result.textContent = 'PASS';
  } catch (error) {
    result.textContent = `FAIL: ${error.stack || error}`;
  }
});
</script>
"""
        bootstrap = """
<script>
window.fetch = async input => {
  const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
  return new Response(JSON.stringify(path === '/api/projects' ? [] : {}), {status: 200});
};
</script>
"""
        self.run_browser_check(bootstrap, browser_check)

    def test_scratch_project_form_resets_before_uploading_next_project(self):
        bootstrap = """
<script>
window.fetch = async input => {
  const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
  const body = path === '/api/projects' ? [] : path === '/api/config' ? {} :
    path === '/api/projects/inspect-upload' ? {title: '新上传页面', suggestion: '新项目用途', route_count: 1} : {};
  return new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}});
};
</script>
"""
        browser_check = r"""
<script>
document.addEventListener('DOMContentLoaded', async () => {
  const result = document.createElement('pre');
  result.id = 'frontloom-browser-result';
  document.body.append(result);
  try {
    $('scratchStart').click();
    $('scratchTitle').value = '上一个无源码项目';
    $('scratchPurpose').value = '旧用途';
    $('scratchFeedback').textContent = '旧项目失败信息';
    $('scratchUploadFeedback').textContent = '旧上传状态';
    $('scratchStart').click();
    $('scratchStart').click();
    if ($('scratchTitle').value || $('scratchPurpose').value || $('scratchFeedback').textContent || $('scratchUploadFeedback').textContent) {
      throw new Error('A new scratch-project form retained values or status from the previous project.');
    }
    const file = new File(['<html><title>新上传页面</title></html>'], 'new.html', {type: 'text/html'});
    const transfer = new DataTransfer();
    transfer.items.add(file);
    $('scratchFile').files = transfer.files;
    $('scratchInspectUpload').click();
    for (let i = 0; i < 100 && !$('scratchTitle').value; i++) await new Promise(resolve => setTimeout(resolve, 10));
    if (!$('scratchUploadFeedback').textContent.includes('仅静态检查、未执行上传代码、未经真实渲染验证')) throw Error('缺少静态检查边界');
    if ($('scratchTitle').value !== '新上传页面' || $('scratchPurpose').value !== '新项目用途') {
      throw new Error('The uploaded file did not populate the clean new-project form.');
    }
    result.textContent = 'PASS';
  } catch (error) {
    result.textContent = `FAIL: ${error.stack || error}`;
  }
});
</script>
"""
        self.run_browser_check(bootstrap, browser_check)

    def test_single_page_keeps_one_direction_entry_and_multi_page_shows_batch_area(self):
        bootstrap = """
<script>
window.fetch = async input => {
  const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
  const body = path === '/api/projects' ? [] : path === '/api/config' ? {ai_configured: true} : {};
  return new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}});
};
</script>
"""
        browser_check = r"""
<script>
document.addEventListener('DOMContentLoaded', async () => {
  const result = document.createElement('pre');
  result.id = 'frontloom-browser-result';
  document.body.append(result);
  try {
    config = {ai_configured: true, image_configured: false};
    project = {id: 'brief-entry-test', name: '入口回归', path: '', pages: [
      {id: 'one', title: '单页', selected: true, document: ''},
    ], artifacts: [], analysis: {}};
    renderPages();
    if (!$('specBatchActions').hidden) throw new Error('The batch area must be hidden for one selected page.');
    if ($('specFixDirection') || $('draftSharedDesignBrief').closest('details') || !$('briefsEditMode')) {
      throw new Error('The duplicate direction entry must be absent while the shared editor remains available.');
    }
    project.pages.push({id: 'two', title: '第二页', selected: true, document: ''});
    renderPages();
    if ($('specBatchActions').hidden || !$('draftMissingPageBriefs').disabled) throw new Error('Show locked batch action before saving.');
    project.analysis.design_brief = '已保存';
    renderPages();
    if ($('specBatchActions').hidden) throw new Error('Batch drafting must unlock after saving.');
    result.textContent = 'PASS';
  } catch (error) {
    result.textContent = `FAIL: ${error.stack || error}`;
  }
});
</script>
"""
        self.run_browser_check(bootstrap, browser_check)

    def test_shared_recovery_is_recoverable_and_safe_on_desktop_and_mobile(self):
        bootstrap = """
<script>
const mutationRequests = [];
const failedResponses = [];
const browserErrors = [];
const consoleErrors = [];
window.addEventListener('error', event => browserErrors.push(String(event.message || event.error || 'script error')));
window.addEventListener('unhandledrejection', event => browserErrors.push(String(event.reason || 'unhandled rejection')));
const originalConsoleError = console.error.bind(console);
console.error = (...args) => { consoleErrors.push(args.map(String).join(' ')); originalConsoleError(...args); };
window.fetch = async (input, options = {}) => {
  const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
  const method = options.method || 'GET';
  if (method !== 'GET') mutationRequests.push({path, method});
  const body = path === '/api/projects' ? [] : path === '/api/config' ? {ai_configured: true} : {};
  const response = new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}});
  if (!response.ok) failedResponses.push(`${method} ${path}: ${response.status}`);
  return response;
};
</script>
"""
        browser_check = r"""
<script>
document.addEventListener('DOMContentLoaded', async () => {
  const result = document.createElement('pre');
  result.id = 'frontloom-browser-result';
  document.body.append(result);
  const waitFor = async test => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Workspace did not initialize.');
  };
  try {
    await waitFor(() => projectListState === 'ready' && config);
    const pages = Array.from({length: 7}, (_, index) => ({
      id: `page-${index + 1}`, title: `合成页面${index + 1}`, selected: true,
      document: `# 页面${index + 1} 原简报`,
    }));
    const untrusted = '<img src=x onerror="window.injected=true"> 保留材料';
    project = {
      id: 'shared-recovery-browser', name: '共享方向恢复', source_mode: 'scratch', path: '',
      pages, artifacts: [], analysis: {
        scope_version: 'scope-1', design_brief: '',
        shared_brief_recovery: {id: 'checkpoint-1', scope_version: 'scope-1', fragments: [
          {source_fields: ['summary.0', 'pages.0.document'], content: untrusted},
        ]},
      },
    };
    config = {ai_configured: true, image_configured: false};
    history.replaceState(null, '', '#briefsSharedPanel');
    updateBriefsNavigation();
    renderWorkspace();
    const panel = $('sharedBriefRecovery');
    if (panel.hidden || !panel.textContent.includes('summary.0')) throw new Error('Saved source references are not visible.');
    const pre = panel.querySelector('.shared-brief-recovery-content');
    if (!pre || pre.textContent !== untrusted || panel.querySelector('img') || window.injected) {
      throw new Error('Saved model text was interpreted as markup instead of inert text.');
    }
    if (!$('draftSharedDesignBrief').disabled || !$('saveSharedDesignBrief').disabled) {
      throw new Error('Recovery must block new model requests and unconfirmed saves.');
    }
    $('resumeSharedBriefRecovery').click();
    const editor = $('sharedDesignBrief');
    if (editor.closest('[hidden]')) throw new Error('The existing shared direction editor did not open.');
    editor.value = '只写经过证据核实的共同规则';
    editor.dispatchEvent(new Event('input', {bubbles: true}));
    if ($('sharedBriefRecoveryConfirmed').checked || !$('saveSharedDesignBrief').disabled) {
      throw new Error('Editing must require a fresh review confirmation.');
    }
    $('sharedBriefRecoveryConfirmed').click();
    if ($('saveSharedDesignBrief').disabled) throw new Error('Explicit review confirmation did not enable manual save.');
    if (panel.scrollWidth > panel.clientWidth + 1 || document.documentElement.scrollWidth > window.innerWidth + 1) {
      throw new Error(`Horizontal overflow at ${window.innerWidth}px: panel ${panel.scrollWidth}/${panel.clientWidth}, document ${document.documentElement.scrollWidth}`);
    }
    if (mutationRequests.length || failedResponses.length) throw new Error(`Review sent a mutation or failed request: ${JSON.stringify({mutationRequests, failedResponses})}`);
    if (browserErrors.length || consoleErrors.length) throw new Error(`Browser errors: ${JSON.stringify({browserErrors, consoleErrors})}`);

    project = {
      id: 'shared-brief-old-failure', name: '旧失败无材料', source_mode: 'scratch', path: '',
      pages: Array.from({length: 7}, (_, index) => ({
        id: `old-page-${index + 1}`, title: `旧失败页面${index + 1}`, selected: true,
        document: `# 页面差异 ${index + 1}`,
      })), artifacts: [], analysis: {
        scope_version: 'old-scope', design_brief: '', design_brief_status: 'failed',
        summary: ['供手动编写时核对的现有盘点分析'],
      },
    };
    renderWorkspace();
    const failure = $('sharedBriefAutoFailure');
    const failureText = $('sharedBriefAutoFailureText').textContent;
    const failureAction = $('retrySharedBriefAutoFailure');
    if (failure.hidden || failureText.includes('请重试生成') || failureText.includes('retry to generate')) {
      throw new Error('Old failure without recovery must not instruct the user to regenerate.');
    }
    if (!failureText.includes('现有盘点分析') || !failureText.includes('页面差异') || !failureText.includes('必需冲突') || !failureText.includes('不要重试生成')) {
      throw new Error(`The manual route must preserve distinctions and unresolved conflicts: ${failureText}`);
    }
    if (!failureAction.textContent.includes('手动填写')) throw new Error('The failure action must offer manual entry from analysis.');
    failureAction.click();
    if ($('sharedDesignBrief').closest('[hidden]') || document.activeElement !== $('sharedDesignBrief')) {
      throw new Error('The manual action did not open and focus the shared direction editor.');
    }
    if (mutationRequests.length || failedResponses.length) throw new Error(`Manual recovery sent a mutation: ${JSON.stringify({mutationRequests, failedResponses})}`);
    if (browserErrors.length || consoleErrors.length) throw new Error(`Browser errors: ${JSON.stringify({browserErrors, consoleErrors})}`);
    if (document.documentElement.scrollWidth > window.innerWidth + 1) throw new Error(`Horizontal overflow at ${window.innerWidth}px after manual recovery.`);
    result.textContent = 'PASS';
  } catch (error) {
    result.textContent = `FAIL: ${error.stack || error}`;
  }
});
</script>
"""
        for size in ('1440,900', '375,812'):
            with self.subTest(viewport=size):
                self.run_browser_check(bootstrap, browser_check, window_size=size)

    def run_browser_check(self, bootstrap, browser_check, *, window_size='1440,900'):
        with tempfile.TemporaryDirectory(prefix="frontloom-browser-") as temp:
            web_root = Path(temp)
            (web_root / "static").symlink_to(STATIC, target_is_directory=True)
            html = (STATIC / "index.html").read_text(encoding="utf-8")
            app_script = re.search(r'<script type="module" src="/static/app\.js\?v=\d+"></script>', html)
            self.assertIsNotNone(app_script)
            html = html.replace(app_script.group(), bootstrap + app_script.group() + browser_check)
            (web_root / "index.html").write_text(html, encoding="utf-8")
            handler = functools.partial(QuietHandler, directory=str(web_root))
            server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                profile = web_root / "chrome-profile"
                completed = subprocess.run([
                    CHROME, "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
                    f"--window-size={window_size}",
                    "--disable-background-networking", "--no-first-run", "--no-default-browser-check",
                    f"--user-data-dir={profile}", "--virtual-time-budget=10000", "--dump-dom",
                    f"http://127.0.0.1:{server.server_port}/",
                ], capture_output=True, text=True, timeout=30)
                self.assertEqual(completed.returncode, 0, completed.stderr[-3000:])
                self.assertIn('id="frontloom-browser-result">PASS</pre>', completed.stdout,
                              completed.stdout[-6000:] + completed.stderr[-3000:])
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

if __name__ == "__main__":
    unittest.main()

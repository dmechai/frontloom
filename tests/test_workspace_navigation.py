import re
import subprocess
from pathlib import Path


STATIC = Path(__file__).resolve().parents[1] / 'frontloom' / 'static'


def test_workspace_has_only_five_stage_links():
    html = (STATIC / 'index.html').read_text()
    workspace = (STATIC / 'workspace.js').read_text()
    nav = html.split('id="workspaceStages"', 1)[1].split('</nav>', 1)[0]
    assert nav.count('<a ') == html.count('data-inventory-route=') == 5
    assert re.findall(r'<a id="(\w+)" href="([^"]+)"[^>]*><span[^>]*>([^<]+)', nav) == [
        ('setupNav', '#setup', '接入'), ('inventoryNav', '#inventory', '盘点'),
        ('specNav', '#spec', '文档'), ('designNav', '#design', '设计'),
        ('implementationNav', '#implementation', '实现与验证'),
    ]
    assert 'reviewNav' not in html + workspace
    assert 'data-inventory-alias-for' not in html
    rail = html.split('home-stage-rail', 1)[1].split('</aside>', 1)[0]
    assert re.findall(r'href="([^"]+)"', rail) == ['#projectHistory']
    assert '已保存项目' in rail
    design = html.split('id="designPanel"', 1)[1].split('id="implementation"', 1)[0]
    assert 'id="reviewApprove"' in design and 'id="reviewPrepare"' in design
    assert 'href="#design-review"' in design
    assert 'href="#design-review"' not in html.replace(design, '')


def test_only_final_verified_approval_advances_readable_project():
    design = (STATIC / 'design.js').read_text()
    advance = design[design.index('function advanceAfterApproval('):design.index('async function approveReviewedVersion(')]
    subprocess.run(['node', '-e', advance + """
const assert = require('node:assert/strict');
const document = {body: {dataset: {workspaceStage: 'review'}}};
const location = {hash: '#design-review'};
const ws = {project: {analysis: {}, source: 'readable'}};
const $ = () => ({value: 'p1'});
const item = {page_id: 'p1', id: 'a1'};
const pages = [{approval: item}, {}];
const views = {workspace: {projectSourceState: project => project.source},
               delivery: {handoffPages: () => pages, handoffApproval: page => page.approval}};
assert.equal(advanceAfterApproval(item), false);
pages[1].approval = {id: 'a2'};
assert.equal(advanceAfterApproval({...item, id: 'obsolete'}), false);
ws.project.source = 'unreadable';
assert.equal(advanceAfterApproval(item), false);
ws.project.source = 'readable';
ws.project.analysis.inventory_confirmed = false;
assert.equal(advanceAfterApproval(item), false);
ws.project.analysis.inventory_confirmed = true;
document.body.dataset.workspaceStage = 'spec';
assert.equal(advanceAfterApproval(item), false);
assert.equal(location.hash, '#design-review');
for (const stage of ['design', 'review']) {
  document.body.dataset.workspaceStage = stage;
  location.hash = '#design';
  assert.equal(advanceAfterApproval(item), true);
  assert.equal(location.hash, 'implementation');
}
"""], check=True)


def test_content_links_describe_actions_not_stage_names():
    content = (STATIC / 'index.html').read_text().split('<main', 1)[1]
    labels = [re.sub('<[^>]+>', '', body).strip() for body in re.findall(r'<a\s[^>]*>(.*?)</a>', content, re.S)]
    assert not set(labels) & {'接入', '盘点', '文档', '设计', '确认', '实现与验证'}
    assert not any('项目接入' in label or '盘点与文档' in label for label in labels)
    assert '检查当前项目权限' in labels
    assert re.search(r'id="planSetupLink"[^>]*>检查源码读取权限</a>', content)
    assert '<a ' not in content.split('class="delivery-project-status"', 1)[1].split('</aside>', 1)[0]

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../frontloom/static/design.js'), 'utf8');
const controls = new Map();
const $ = id => {
  if (!controls.has(id)) controls.set(id, {
    classList: {remove() {}}, dataset: {}, closest() { return $('batch'); },
    replaceChildren(...children) { this.children = children; },
  });
  return controls.get(id);
};
const pages = [{id: 1, title: '首页', selected: true}, {id: 2, title: '列表', selected: true},
  {id: 3, title: '未选中', selected: false}];
const ready = new Set([2]);
const context = vm.createContext({$, ws: {project: {pages, analysis: {inventory_confirmed: true}}},
  node: (tag, text) => ({tag, text}), tr: text => text, imageBlock: () => '', planActive: () => false,
  views: {delivery: {implementationText() {}}, workspace: {serverModelConfigured: () => true}},
  pageDesigns: id => ready.has(id) ? [{}] : [], isCurrentApproval: () => true});
vm.runInContext(source.slice(source.indexOf('function renderCoverage()'), source.indexOf("$('batchDesign').onclick")), context);
context.renderCoverage();
assert.deepEqual($('designQueueTargets').children, [{tag: 'li', text: '首页'}]);
assert.equal($('designQueueCount').textContent, '待出稿 1');
assert.equal($('batchDesign').disabled, false);
ready.add(1);
context.renderCoverage();
assert.deepEqual($('designQueueTargets').children, []);
assert.equal($('designQueueCount').textContent, '待出稿 0');
assert.equal($('batchDesign').disabled, true);
pages[1].selected = false;
context.renderCoverage();
assert.equal($('batch').hidden, true);

// 用内存控件和可控时钟执行实际文档逻辑，无浏览器、网络或真实等待。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const controls = new Map();
const noop = () => {};
const node = () => ({value:'', textContent:'', dataset:{}, classList:{toggle:noop,add:noop,remove:noop,contains:()=>false},
  contains:()=>false, closest:node, querySelectorAll:()=>[], addEventListener:noop, setAttribute:noop, append:noop, replaceChildren:noop, focus:noop});
function $(id) {
  if (!controls.has(id)) controls.set(id, node());
  return controls.get(id);
}
let clock = 0;
const page = {id:'a', selected:true, document:'', title:'首页'};
const ws = {project:{id:'p', source_mode:'scratch', analysis:{inventory_confirmed:true}, pages:[page], artifacts:[]},
  config:{ai_configured:true}, sharedBriefDrafts:new Map()};
const views = {workspace:{renderAvailability:noop, renderWorkspace:noop, openProject:data=>ws.project=data,
  projectSourceState:()=>ws.project.source_mode, scratchProject:()=>ws.project.source_mode==='scratch',
  noSourceLabel:()=>'', updateBriefsNavigation:noop}, delivery:{implementationText:(id,t)=>$(id).textContent=t},
  design:{selectDesignTarget:id=>assert.equal(id,'a')}};
const env = vm.createContext({$,ws,views,node,window:node(),document:{body:node()},location:{},
  crypto:require('node:crypto').webcrypto, notice:(el,msg)=>el.textContent=msg,
  frontloomConfirm:async()=>true, tr:t=>t, enc:encodeURIComponent,json:(method,body)=>({method,body}),
  Date:{now:()=>clock}, setInterval:noop, clearInterval:noop, setTimeout:fn=>{clock+=2000;fn();},
  AbortSignal:{timeout:ms=>({ms})}});
const run = code => vm.runInContext(code,env);
for (const name of ['inventory','briefs']) {
  run(fs.readFileSync(`${__dirname}/../frontloom/static/${name}.js`,'utf8')
    .replace(/^import [^;]+;/gm,'').replace(/^export [^;]+;/gm,''));
}
run(`renderInventoryNext=()=>{}; renderInventoryStatus=()=>{}; briefFocus.set('p','a');
  views.briefs={renderSharedDesignBrief}; renderSharedDesignBrief(); renderBriefsNext(); renderPageBriefBatch();`);
assert.equal($('briefsPagePanel').hidden,true);
assert.match($('sourcePreparation').textContent,/无需核查/);
assert.equal($('specBatchActions').hidden,true);
assert.equal($('draftSharedDesignBrief').disabled,false);
(async()=>{
  ws.project.pages.push({id:'b',selected:true});
  run('renderPageBriefBatch()');
  assert.equal($('specBatchActions').hidden,false);
  assert.equal($('draftMissingPageBriefs').disabled,true);
  assert.match($('inventoryBatchHelp').textContent,/请先保存/);
  ws.project.pages.pop();
  let saved, calls=[];
  env.api = async(path,options)=>{
    calls.push(options.method || 'GET');
    if (options.method==='POST') {
      saved = {...ws.project,analysis:{design_brief:'共享',shared_request_id:options.body.request_id}};
      throw new Error('保存后断线');
    }
    if (clock < 96000) return ws.project;
    return saved;
  };
  await $('draftSharedDesignBrief').onclick();
  assert.equal(calls.filter(method=>method==='POST').length,1);
  assert.ok(calls.length>2);
  assert.equal($('sharedDesignBriefError').textContent,'');
  assert.equal(ws.project.analysis.design_brief,'共享');
  assert.equal(ws.briefsSharedEditing,false);
  run('renderBriefsNext()');
  assert.equal($('briefsPagePanel').hidden,false);
  page.document='已保存';
  for(const count of [1,2]) {
    if(count===2) ws.project.pages.push({id:'b',title:'订单',selected:true});
    run('renderBriefsNext(); renderPageBriefBatch()');
    assert.equal($('specBatchActions').hidden,count===1);
    if (count===2) assert.equal($('draftMissingPageBriefs').disabled,false);
    assert.equal($('briefsContinue').disabled,false);
    $('briefsContinue').onclick();
    assert.equal(env.location.hash,'design');
  }
  env.api=async(path,opts)=>{
    if(opts.method==='POST') {
      saved={...ws.project,analysis:{design_brief:'新版',shared_request_id:opts.body.request_id}};
      throw Error('断线');
    }
    return ws.project;
  };
  await $('draftSharedDesignBrief').onclick();
  assert.equal($('checkSharedResult').hidden,false);
  assert.match($('sharedDesignBriefStatus').textContent,/待核对/);
  assert.equal($('draftSharedDesignBrief').disabled,true);
  env.api=async()=>saved;
  await $('checkSharedResult').onclick();
  assert.equal(ws.project.analysis.design_brief,'新版');
  ws.project.source_mode='server';
  Object.assign(ws.project.analysis,{on_demand:true, inventory_confirmed:true});
  page.analysis_status='ready';
  run(`pageBriefBatchReports.set('p',new Map([['b',{state:'failed'}]]));renderPageBriefBatch()`);
  assert.equal($('specRetryBatch').hidden,true);
  assert.match($('pageBriefCoverage').textContent,/源码未就绪/);
  ws.project.pages[1].analysis_status='ready';
  run('renderPageBriefBatch()');
  assert.equal($('specRetryBatch').hidden,false);
  run(`briefDrafts.set(briefKey('p','b'),'手稿');renderPageBriefBatch()`);
  assert.equal($('specRetryBatch').hidden,true);
  let attempts=0;
  env.api=async(path,opts)=>{attempts++;assert.equal(opts.signal.ms,15000);throw Error('超时');};
  await run(`watchInventory(ws.analysisRun={id:'p',state:'running'})`);
  assert.equal(attempts,4);
  assert.equal(ws.analysisRun,undefined);
  run('renderSourceTask()');
  assert.equal($('refreshSource').textContent,'重连');
  env.api=async()=>({status:'running',candidate_count:2,progress:{completed:1,total:2}});
  await run(`watchInventory(ws.analysisRun={id:'p',state:'running'})`);
  assert.match(ws.analysisOutcome.error,/长时间/);
  assert.equal(ws.analysisRun,undefined);
})().catch(error=>{console.error(error);process.exitCode=1;});

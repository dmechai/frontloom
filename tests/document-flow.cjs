// 用内存控件和可控时钟执行实际文档逻辑，无浏览器、网络或真实等待。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const controls = new Map();
const noop = () => {};
const node = () => ({childNodes:[], value:'', textContent:'', dataset:{}, classList:{toggle:noop,add:noop,remove:noop,contains:()=>false},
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
const storage = new Map();
const env = vm.createContext({$,ws,views,node,window:node(),document:{body:node(),createDocumentFragment:node},location:{},
  sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
  AbortController,requestAnimationFrame:fn=>fn(),
  crypto:require('node:crypto').webcrypto, notice:(el,msg)=>el.textContent=msg,
  frontloomConfirm:async()=>true, tr:t=>t, enc:encodeURIComponent,json:(method,body)=>({method,body}),
  Date:{now:()=>clock}, setInterval:noop, clearInterval:noop, setTimeout:fn=>{clock+=2000;fn();},
  AbortSignal:{timeout:ms=>({ms})}});
const run = code => vm.runInContext(code,env);
const core = fs.readFileSync(`${__dirname}/../frontloom/static/core.js`, 'utf8');
run(core.slice(core.indexOf('class UserError'), core.indexOf('async function api(')));
for (const name of ['inventory','briefs']) {
  run(fs.readFileSync(`${__dirname}/../frontloom/static/${name}.js`,'utf8')
    .replace(/^import [^;]+;/gm,'').replace(/^export [^;]+;/gm,''));
}
run(`renderInventoryNext=()=>{}; renderInventoryStatus=()=>{}; briefFocus.set('p','a');
  views.briefs={renderSharedDesignBrief}; renderSharedDesignBrief(); renderBriefsNext(); renderPageBriefBatch();`);
assert.equal($('briefsPagePanel').hidden,true);
run(`briefDrafts.set(briefKey('p','a'),'未提交'); keepPage('p',ws.project.pages[0]);
  ws.sharedBriefDrafts.set('p','手写方向');draftBases.set('p','旧依据');keepShared('p');
  localSpec('p','report',[['a',{title:'首页',state:'failed',reason:'失败'}]]);
  $('specPageTools').hidden=false;rememberSpec();briefFocus.clear();briefDrafts.clear();ws.sharedBriefDrafts.clear();draftBases.clear();
  restoreSpec({id:'other',pages:ws.project.pages},true)`);
assert.equal(run('briefDrafts.size+ws.sharedBriefDrafts.size'),0);
run(`restoreSpec(ws.project,true)`);
assert.equal(run(`briefDrafts.get(briefKey('p','a'))`),'未提交');
assert.equal(run(`briefFocus.get('p')`),'a');
assert.equal(run(`pageBriefBatchReports.get('p').get('a').state`),'failed');
assert.equal(run(`draftBases.get('p')`),'旧依据');
assert.equal($('specPageTools').hidden,false);
const designSource=fs.readFileSync(`${__dirname}/../frontloom/static/design.js`,'utf8');
run(designSource.slice(designSource.indexOf('function imageBlock('),designSource.indexOf('async function generateDesign(')));
assert.match(run('imageBlock(ws.project.pages)'),/共享方向/);
assert.match(run('imageVersionNotice(ws.project.pages)'),/已保存版本.*共享方向.*首页/);
run(`briefDrafts.clear();ws.sharedBriefDrafts.clear();pageBriefBatchReports.clear();draftBases.clear();pageBases.clear();`);
storage.clear();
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
  // 同页核对：首次读取未变化时不得提前退出，也不得重发（#242）。
  const resetShared = analysis => { ws.project = {...ws.project, analysis:{...ws.project.analysis, design_brief:'旧方向', shared_revision:'rev-1', shared_request_id:null, ...analysis}}; };
  let reads=0, posts=0, failure='';
  const noResend = async()=>{ throw Error('不应重发'); };
  resetShared();
  reads=0; posts=0;
  run('pendingChecks.set("p","req-x")');
  env.api=async(path,opts)=>{
    if(opts.method==='POST') {posts++; return noResend();}
    reads++;
    if(reads===2) assert.equal($('checkSharedResult').disabled,true);
    return reads<3 ? ws.project : {...ws.project, analysis:{...ws.project.analysis, design_brief:'本次结果', shared_revision:'rev-2', shared_request_id:'req-x'}};
  };
  await $('checkSharedResult').onclick();
  assert.ok(reads>=3);
  assert.equal(posts,0);
  assert.equal(ws.project.analysis.design_brief,'本次结果');
  assert.equal(run('pendingChecks.has("p")'),false);
  resetShared();
  reads=0; posts=0; clock=0;
  run('pendingChecks.set("p","req-y")');
  env.api=async(path,opts)=>{ if(opts.method==='POST'){posts++;return noResend();} reads++; return ws.project; };
  try { await run('verifyShared("p","req-y")'); } catch(error) { failure=error.message; }
  assert.match(failure,/仍未查到本次保存/);
  assert.match(failure,/不会自动重新发送/);
  assert.ok(reads>1);
  assert.equal(posts,0);
  assert.equal(run('pendingChecks.has("p")'),true);
  resetShared();
  reads=0; clock=0;
  run('pendingChecks.set("p","req-z")');
  env.api=async()=>{ reads++; return {...ws.project, analysis:{...ws.project.analysis, design_brief:'别人保存的', shared_revision:'rev-9', shared_request_id:null}}; };
  failure='';
  try { await run('verifyShared("p","req-z")'); } catch(error) { failure=error.message; }
  assert.match(failure,/这不是本次生成的结果/);
  assert.equal(reads,1);
  assert.equal(run('pendingChecks.has("p")'),false);
  ws.project.analysis.design_brief='新版';
  ws.project.source_mode='server';
  Object.assign(ws.project.analysis,{on_demand:true, inventory_confirmed:true});
  page.analysis_status='ready';
  run(`pageBriefBatchReports.set('p',new Map([['b',{state:'failed'}]]));renderPageBriefBatch()`);
  assert.equal($('specRetryBatch').hidden,true);
  assert.match($('pageBriefCoverage').textContent,/源码未就绪/);
  ws.project.pages[1].analysis_status='ready';
  run('renderPageBriefBatch()');
  assert.equal($('specRetryBatch').hidden,false);
  const imageCalls=[];
  views.workspace.serverModelConfigured=()=>true;
  Object.assign(env,{relayReady:()=>false,persistDesignRules:async()=>{}, stopPlanWatch:noop, watchPlan:noop});
  run(designSource.slice(designSource.indexOf('async function runDesignBatch('),designSource.indexOf('function renderPlanProgress(')));
  for (const p of ws.project.pages) p.document='已复核';
  env.api=async(path,opts)=>{
    imageCalls.push(path);
    if(path.endsWith('/run')) {assert.equal(opts.body.plan_id,'plan');return {status:'generating'};}
    return {plan_id:'plan',image_plan:[{page_ids:['a']},{page_ids:['b']}]};
  };
  await run('runDesignBatch()');
  assert.deepEqual(imageCalls,['/projects/p/image-plan','/projects/p/image-plan/run']);
  ws.project.analysis.design_brief='已保存共享方向';
  ws.project.analysis.inventory_confirmed=true;
  ws.project.analysis.design_brief_stale=false;
  ws.project.source_mode='scratch';
  ws.project.plan_run=null;
  ws.submittingPlan=undefined;
  ws.watchingPlan=undefined;
  for (const p of ws.project.pages) {p.selected=true;p.document='已复核';p.document_stale=false;}
  imageCalls.length=0;
  let regeneratePlan;
  env.api=async(path,opts)=>{
    imageCalls.push(path);
    if(path.endsWith('/run')) return {status:'generating'};
    regeneratePlan=opts.body.regenerate_all;
    return {plan_id:'plan-regenerate',image_plan:[{page_ids:['a']},{page_ids:['b']}]};
  };
  await run('runDesignBatch(true)');
  assert.deepEqual(imageCalls,['/projects/p/image-plan','/projects/p/image-plan/run'],$('designBatchHelp').textContent);
  assert.equal(regeneratePlan,true);
  ws.project.plan_run=null;
  for (const p of ws.project.pages) p.document='';
  env.api=async path=>{if(path.includes('/jobs/')) throw Object.assign(Error('失联'),{status:404});return {job_id:'old'};};
  await assert.rejects(run("requestPageBrief('p','a')"),/重启.*继续起草/);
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
  let polls=0;
  env.api=async(path,options)=>{
    assert.equal(options.method,undefined);
    if (path.includes('/jobs/')) return ++polls===1 ? {job_id:'running'} : {document:'已完成'};
    return {id:'p',pages:[{id:'a',document:'已完成'}],brief_jobs:{a:{status:'ready'}}};
  };
  await run(`followBrief(ws.project,ws.project.pages[0],{id:'running',status:'running'})`);
  assert.equal(polls,2);
  assert.equal(ws.project.pages[0].document,'已完成');
  assert.equal(ws.analysisRun,undefined);
  ws.project.pages=[{id:'doc-a',title:'A',selected:true,document:'A 文稿'},{id:'doc-b',title:'B',selected:true,document:'B 文稿'},{id:'doc-c',title:'C',selected:true,document:''}];
  ws.project.id='docs-project';
  ws.project.analysis={design_brief:'共享'};
  run('briefDrafts.clear(); pageBases.clear();');
  const approved=[];
  env.api=async(path,options)=>{approved.push([path,options.body]);return {document:options.body.document};};
  $('approveAllPageBriefs').disabled=false;
  await $('approveAllPageBriefs').onclick({currentTarget:$('approveAllPageBriefs')});
  assert.equal(approved.length,2);
  assert.deepEqual(approved.map(([path])=>path),['/pages/docs-project/doc-a','/pages/docs-project/doc-b']);
  assert.deepEqual(approved.map(([,body])=>body.expected_document),['A 文稿','B 文稿']);
  assert.match($('briefsBatchOutcome').textContent,/批准并保存 2 份.*跳过 1 个缺稿页面/);
})().catch(error=>{console.error(error);process.exitCode=1;});

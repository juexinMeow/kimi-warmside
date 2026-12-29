'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const html = require('node:fs').readFileSync(path.join(__dirname, '../src/ui.html'), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
function harness() {
  const requests = [], alerts = [], nodes = {};
  const $ = id => nodes[id] ||= { classList:{toggle(){}}, showModal(){this.open=true;}, close(){this.open=false;this.onclose?.();} };
  const setup = {configPath:'mock/config.toml',configured:false,found:true,defaultModel:'example'};
  const c = vm.createContext({$,setupOpen:false, latest:{setup}, status:{ok:true,...setup}, result:{ok:true}, refresh(){},
    alert: message => alerts.push(message), render: r => {c.latest=r;}, statusGeneration:0,
    api: async (url, body) => { requests.push({url,body}); return url.endsWith('/status') ? c.status : c.result; }});
  vm.runInContext(script.slice(script.indexOf('let acknowledgedSetup'),script.indexOf('const ROI_REASON')), c);
  vm.runInContext(script.slice(script.indexOf('let abortModalOpen'),script.indexOf('function openAbortModal')), c);
  c.closeAbortModal = () => {};
  vm.runInContext(script.slice(script.indexOf('function reportSaveFailure'),script.indexOf("document.addEventListener('keydown'",script.indexOf('function reportSaveFailure'))),c);
  return {c, $, requests, alerts, accept(){
    $('setupAccept').checked=true;
    $('setupAccept').onchange();
    return $('setupConfirm').onclick();
  }};
}
test('setup is idle until confirmed, cancel and Escape reset consent', async () => {
  new vm.Script(script);
  assert.match(html,/我理解并知悉因此产生的费用和风险由自己承担。/);
  assert.match(html,/停保后仍会查询额度.*续聊.*429/);
  const { $,requests,accept } = harness();
  for (const cancel of [()=>$('setupCancel').onclick(),()=>$('setupRisk').close()]) {
    $('setupApply').onclick();
    assert.equal($('setupConfirm').disabled,true);
    await $('setupConfirm').onclick();
    $('setupAccept').checked=true;
    cancel();
    await accept();
    assert.equal(requests.length,0);
  }
  $('setupSync').checked=true;
  $('setupDefault').checked=false;
  $('setupHide').checked=true;
  $('setupApply').onclick();
  assert.equal($('setupAccept').checked,false);
  await accept();
  assert.deepEqual(requests.map(r=>r.url),['/api/setup/status','/api/setup/apply']);
  assert.deepEqual({...requests[1].body},{syncModels:true,switchDefaultModel:false,hideOfficialModels:true});
});
test('setup refuses changed target or options and failed writes cannot grant consent',async()=>{
  const {c,$,requests,accept}=harness();
  $('setupApply').onclick();
  c.status.configPath='changed';
  await accept();
  c.status.configPath=c.latest.setup.configPath;
  $('setupApply').onclick();
  $('setupSync').checked=true;
  await accept();
  assert.ok(requests.every(r=>!r.body));
  c.result={ok:false};
  c.latest.setup.configured=c.status.configured=true;
  $('setupApply').onclick();
  await accept();
  $('setupApply').onclick();
  assert.equal($('setupRisk').open,true);
  c.result={ok:true};
  await accept();
  await $('setupApply').onclick();
  assert.equal($('setupRisk').open,false);
  assert.equal(requests.filter(r=>r.body).length,3);
  c.latest.setup.configPath='new';
  $('setupApply').onclick();
  assert.equal($('setupRisk').open,true);
});
test('failed pause persists only in memory and failed resume leaves warming off',async()=>{
  for(const resume of [false,true]){
    const {c,$,alerts}=harness();
    c.latest.paused=resume;
    vm.runInContext('restoring = latest.paused',c);
    c.result={ok:false,error:'state_write_failed',paused:true,sessions:[],persistence:{state:{error:true}}};
    await $('abortConfirm').onclick();
    assert.equal(c.latest.paused,true);
    assert.equal($('saveWarning').hidden,false);
    assert.doesNotMatch($('warmNotice').textContent,/重启代理后仍有效/);
    assert.match(alerts[0],resume?/恢复失败.*仍处于停止/:/已停止.*保存失败/);
    c.reportSaveFailure(resume?'resume':'stop',true);
    assert.match(alerts[1],/该会话/);
  }
});
test('setup binds the original revision and asks again on HTTP 409', async () => {
  const {c,$,requests,accept}=harness();
  c.latest.setup.revision=c.status.revision='first';
  $('setupApply').onclick();
  c.status.revision='edited';
  await accept();
  assert.equal(requests.length,1);
  c.latest.setup.revision='edited';
  c.result={ok:false,code:'setup_conflict'};
  $('setupApply').onclick();
  await accept();
  assert.equal(requests.at(-1).body.expectedRevision,'edited');
  assert.match($('setupResult').textContent,/未覆盖文件/);
  $('setupApply').onclick();
  assert.equal($('setupRisk').open,true);
  assert.equal($('setupAccept').checked,false);
});

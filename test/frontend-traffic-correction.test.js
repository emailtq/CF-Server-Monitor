import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const {trafficCorrectionSubmission,trafficCorrectionDisplay}=await import('../src/frontend/utils/trafficCorrection.js').catch(()=>({}));

test('a form retry keeps identity; a fresh same-amount submission gets a new identity and missing direction is zero',()=>{
  assert.equal(typeof trafficCorrectionSubmission,'function');
  const state={operation:{operationId:'7'}};
  const first=trafficCorrectionSubmission({id:'a',rx_correction:'10.000000000000000001',tx_correction:''},state);
  assert.equal(first.expectedOperationId,'7');assert.equal(first.txGB,'0');assert.equal(first.rxGB,'10.000000000000000001');
  assert.deepEqual(trafficCorrectionSubmission({id:'a',rx_correction:first.rxGB,tx_correction:''},state,first),first);
  assert.notEqual(trafficCorrectionSubmission({id:'a',rx_correction:first.rxGB,tx_correction:''},state).requestId,first.requestId);
  assert.equal(trafficCorrectionSubmission({id:'a',rx_correction:'',tx_correction:''},state),null);
  assert.equal(trafficCorrectionSubmission({id:'a',rx_correction:'0',tx_correction:''},state).rxGB,'0');
});

test('UI state follows the actual operation, peer and exclusive expiry instead of a permanent unsupported hint',()=>{
  assert.equal(typeof trafficCorrectionDisplay,'function');
  assert.equal(trafficCorrectionDisplay({supported:false,operation:null},100),null);
  const operation={status:'queued',expiresAt:200};
  assert.equal(trafficCorrectionDisplay({operation,supported:false},100).status,'unsupported');
  assert.equal(trafficCorrectionDisplay({operation,supported:true},100).status,'queued');
  assert.equal(trafficCorrectionDisplay({operation,supported:true},200).status,'expired');
  assert.equal(trafficCorrectionDisplay({operation:{...operation,status:'committed'},supported:false},300).status,'committed');
});

test('an old status response cannot clear inputs or unlock a reopened edit for the same node',async()=>{
  const source=await readFile(new URL('../src/frontend/views/admin/index.vue',import.meta.url),'utf8');
  const body=source.slice(source.indexOf('const refreshEditCorrection ='),source.indexOf('const cancelEditCorrection ='));
  const ref=value=>({value}),pending=[];
  const bindings={editForm:ref({id:'node-a',rx_correction:''}),siteGeneration:ref(1),correctionStatusLoading:ref(false),editCorrectionState:ref(null),showEditModal:ref(true),validationError:ref(null),trafficCorrectionDisplay,getMessage:x=>x,
    adminApiForSite:()=>new Promise(resolve=>pending.push(resolve))};
  const refresh=new Function(...Object.keys(bindings),body+';return refreshEditCorrection')(...Object.values(bindings));
  const old=refresh(true);
  bindings.editForm.value={id:'node-a',rx_correction:'12'};
  const reopened=refresh(false);
  pending[0]({data:{mode:'native',operation:null}});await old;
  assert.equal(bindings.editForm.value.rx_correction,'12');assert.equal(bindings.correctionStatusLoading.value,true);
  pending[1]({data:{mode:'native',operation:{status:'committed'}}});await reopened;
  assert.equal(bindings.correctionStatusLoading.value,false);assert.equal(bindings.editCorrectionState.value.operation.status,'committed');
});

test('after explicit cancellation, saving the same amount starts a new submission identity',async()=>{
  const source=await readFile(new URL('../src/frontend/views/admin/index.vue',import.meta.url),'utf8');
  const body=source.slice(source.indexOf('const cancelEditCorrection ='),source.indexOf('const submitNativeCorrection ='));
  const ref=value=>({value}),first=trafficCorrectionSubmission({id:'node-a',rx_correction:'10'},{});
  const bindings={siteGeneration:ref(1),editForm:ref({id:'node-a'}),editSaving:ref(false),showEditModal:ref(true),editCorrectionState:ref({operation:{operationId:'1'}}),validationError:ref(null),trafficCorrectionDisplay,getMessage:x=>x,
    correctionSubmissions:new Map([['node-a',first]]),adminApiForSite:async()=>({data:{operation:{operationId:'1',status:'cancelled'}}})};
  const cancel=new Function(...Object.keys(bindings),body+';return cancelEditCorrection')(...Object.values(bindings));
  await cancel();assert.equal(bindings.validationError.value,null);
  const next=trafficCorrectionSubmission({id:'node-a',rx_correction:'10'},bindings.editCorrectionState.value,bindings.correctionSubmissions.get('node-a'));
  assert.notEqual(next.requestId,first.requestId);assert.equal(next.expectedOperationId,'1');
});

test('batch save reports each native correction outcome while an ordinary batch keeps its existing success message',async()=>{
  const source=await readFile(new URL('../src/frontend/views/admin/index.vue',import.meta.url),'utf8');
  const body=source.slice(source.indexOf('const saveBatchEdit ='),source.indexOf('const handleSelectAll ='));
  const ref=value=>({value});
  for(const correction of [true,false]) {
    const bindings={validationField:ref(''),siteGeneration:ref(1),batchEditing:ref(false),batchEditEnabled:ref(correction?{rx_correction:true}:{name:true}),batchEditForm:ref({rx_correction:'10',name:'Renamed'}),alertMessage:ref(''),validationError:ref(null),saveResult:ref(null),selectedServers:ref(['a','b']),showBatchEditModal:ref(true),
      trans:ref({batchEditSuccess:'Updated {count}',correction_queued:'Pending confirmation',correction_unsupported:'Not supported'}),getSelectedServerRows:()=>[{id:'a',name:'Alpha'},{id:'b',name:'Beta'}],createEditFormFromServer:x=>({...x}),buildEditPayloadFromForm:x=>({payload:{action:'edit',...x}}),getMessage:x=>x,loadServers:async()=>{},
      adminApiForSite:async data=>({data:data.action==='traffic_correction_status'?{mode:'native'}:{}}),submitNativeCorrection:async form=>({status:form.id==='a'?'queued':'unsupported'})};
    const save=new Function(...Object.keys(bindings),body+';return saveBatchEdit')(...Object.values(bindings));await save();
    assert.equal(bindings.saveResult.value.success,true);
    if(correction){assert.match(bindings.saveResult.value.message,/Alpha: Pending confirmation/);assert.match(bindings.saveResult.value.message,/Beta: Not supported/);}
    else assert.equal(bindings.saveResult.value.message,'Updated 2');
  }
});

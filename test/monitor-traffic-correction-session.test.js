import test from 'node:test';
import assert from 'node:assert/strict';
import {createMonitorRuntimeFixture,send,frames,until} from './fixtures/monitor-runtime.mjs';
import {prepareMonitorReporting} from '../src/services/monitorReporting.js';
import {reserveMonitorTrafficCorrection,readMonitorCorrection} from '../src/database/monitorTelemetry.js';

test('v2 upgrade opt-in keeps v1 capability bytes and prepared is never displayed as applied',async t=>{
  const h=await createMonitorRuntimeFixture(t);
  const admin={jti:'session-correction-admin',exp:4102444800};
  await h.db.prepare('INSERT INTO terminal_auth_sessions VALUES(?,?,NULL)').bind(admin.jti,admin.exp).run();
  const peer=await h.socket('/api/agent/ws','node-a',{'X-CFSM-Reporting-Version':'2'});
  assert.equal(peer.headers['x-cfsm-reporting-version'],'2');
  await h.db.batch([prepareMonitorReporting(h.db,'node-a',{collect_interval:2,report_interval:60,wss_report_interval:2,reset_day:1,connection_mode:'auto'},'')]);
  send(peer,'cf.capabilities',{version:1,supports:['cf.report.batch','cf.reporting.configure'].map(method=>({method,version:1}))},'cap');
  await until(()=>frames(peer).some(f=>f.method==='cf.reporting.configure'));
  assert.ok(frames(peer).find(f=>f.id==='cap').result.accepted.every(c=>c.version===1));
  const now=Date.now();
  const batch=(sequence,rx)=>({version:1,stream:'s3',sequence,samples:[{sampledAt:now+sequence,elapsedMs:1000,report:{boot_id:'boot/a',net_rx_total:rx,net_tx_total:0},extra:{}}],probes:[],clock:{local_ts:now,accurate_ts:null,offset_ms:null,source:null,round_trip_ms:null,sample_age_ms:null}});
  send(peer,'cf.report.batch',batch(1,100),'batch-1');await until(()=>frames(peer).some(f=>f.id==='batch-1'));
  const operation=await reserveMonitorTrafficCorrection(h.db,'node-a',{requestId:'runtime-one',expectedOperationId:'0',rxGB:'10',txGB:'0'},[],admin);
  await h.control('config');
  await until(()=>frames(peer).some(f=>f.params?.version===2),'v2 prepare');
  const job=frames(peer).find(f=>f.params?.version===2);
  peer.ws.send(JSON.stringify({jsonrpc:'2.0',id:job.id,result:{version:2,revision:job.params.revision,persisted:true,trafficCorrection:{...job.params.trafficCorrection,action:undefined,status:'prepared',cutoff:{stream:'s3',sequence:2}}}}));
  await until(async()=>(await readMonitorCorrection(h.db,'node-a'))?.status==='prepared');
  assert.equal((await readMonitorCorrection(h.db,'node-a')).operationId,operation.operationId);
  send(peer,'cf.report.batch',batch(2,110),'batch-2');
  await until(async()=>(await readMonitorCorrection(h.db,'node-a'))?.status==='committed');
  await until(()=>frames(peer).some(f=>f.params?.trafficCorrection?.action==='committed'));
  const state=JSON.parse((await h.db.prepare('SELECT state FROM monitor_telemetry_nodes WHERE server_id=?').bind('node-a').first()).state);
  assert.equal(state.traffic.monthRx,'10737418240');assert.equal(state.traffic.totalRx,'10');
});

test('an actual prepare refusal cancels only that operation and keeps the negotiated v1 session usable',async t=>{
  const h=await createMonitorRuntimeFixture(t),peer=await h.socket('/api/agent/ws','node-a',{'X-CFSM-Reporting-Version':'2'});
  await h.db.batch([prepareMonitorReporting(h.db,'node-a',{collect_interval:0,report_interval:60,wss_report_interval:2,reset_day:1,connection_mode:'auto'},'')]);
  send(peer,'cf.capabilities',{version:1,supports:['cf.report.batch','cf.reporting.configure'].map(method=>({method,version:1}))},'cap');
  await until(()=>frames(peer).some(f=>f.method==='cf.reporting.configure'));
  await reserveMonitorTrafficCorrection(h.db,'node-a',{requestId:'refused',expectedOperationId:'0',rxGB:'10'});
  await h.control('config');await until(()=>frames(peer).some(f=>f.params?.version===2));
  const job=frames(peer).find(f=>f.params?.version===2);
  peer.ws.send(JSON.stringify({jsonrpc:'2.0',id:job.id,error:{code:-32602,message:'Invalid params'}}));
  await until(async()=>(await readMonitorCorrection(h.db,'node-a'))?.status==='cancelled','actual correction refusal persisted');
  assert.equal((await readMonitorCorrection(h.db,'node-a')).reason,'agent_rejected');
  assert.equal(await h.db.prepare('SELECT * FROM monitor_telemetry_nodes').first(),null);
  send(peer,'cf.capabilities',{version:1,supports:['cf.report.batch','cf.reporting.configure'].map(method=>({method,version:1}))},'still-v1');
  await until(()=>frames(peer).some(f=>f.id==='still-v1'));assert.equal(peer.ws.readyState,1);
});

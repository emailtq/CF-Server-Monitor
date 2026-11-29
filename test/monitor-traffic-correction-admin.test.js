import test from 'node:test';
import assert from 'node:assert/strict';
import {createMonitorRuntimeFixture,send,frames,until} from './fixtures/monitor-runtime.mjs';
import {generateToken} from '../src/middleware/auth.js';
import {executeAdminAction} from '../src/handlers/admin.js';
import {createHmac} from 'node:crypto';
import {fixture,invoke,frame,sample,principal,session} from './helpers/monitorTelemetry.js';

for(const order of ['prepared-first','batch-first'])test(`original admin logout before ${order} commit cancels correction and retains normal traffic`,async t=>{
  const {db,env}=await fixture(t),now=Date.now()-3000;
  const owner={jti:'deferred-owner',exp:Math.floor(Date.now()/1000)+3600};
  await db.exec('CREATE TABLE IF NOT EXISTS terminal_auth_sessions(jti TEXT PRIMARY KEY,expires_at INTEGER,revoked_at INTEGER)');
  await db.prepare('INSERT INTO terminal_auth_sessions VALUES(?,?,NULL)').bind(owner.jti,owner.exp).run();
  const first=frame(1,{samples:[sample('100',now)],probes:[]}),second=frame(2,{samples:[sample('110',now+1000)],probes:[]});
  await invoke('recordMonitorBatch',env,principal,session(),first);
  const op=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'deferred',expectedOperationId:'0',rxGB:'10'},[],owner);
  if(order==='prepared-first')await invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...op,stream:'stream-a',sequence:2});
  else await invoke('recordMonitorBatch',env,principal,session(),second);
  await db.prepare('UPDATE terminal_auth_sessions SET revoked_at=1 WHERE jti=?').bind(owner.jti).run();
  if(order==='prepared-first')await invoke('recordMonitorBatch',env,principal,session(),second);
  else await invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...op,stream:'stream-a',sequence:2});
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'cancelled');
  const read=await invoke('readMonitorTelemetry',db,principal.serverId,{from:now,to:now+60000});
  assert.equal(read.traffic.monthRx,'10');assert.equal(read.traffic.totalRx,'10');assert.equal(read.traffic.dayRx,'10');
});

for(const order of ['prepared-first','batch-first'])for(const loss of ['expiry-at-execution','unbound'])test(`${order}: ${loss} fails closed at the atomic boundary without losing a batch`,async t=>{
  const {db,env}=await fixture(t),now=Date.now()-3000,owner={jti:'boundary-admin',exp:Math.floor(Date.now()/1000)+3600};
  await db.exec('CREATE TABLE terminal_auth_sessions(jti TEXT PRIMARY KEY,expires_at INTEGER,revoked_at INTEGER)');
  await db.prepare('INSERT INTO terminal_auth_sessions VALUES(?,?,NULL)').bind(owner.jti,owner.exp).run();
  const input=sequence=>frame(sequence,{samples:[sample(sequence===1?'100':'110',now+sequence*500)],probes:[]});
  await invoke('recordMonitorBatch',env,principal,session(),input(1));
  const op=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'boundary-admin',expectedOperationId:'0',rxGB:'10'},[],loss==='unbound'?null:owner);
  if(order==='prepared-first')await invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...op,stream:'stream-a',sequence:2});
  else await invoke('recordMonitorBatch',env,principal,session(),input(2));
  if(loss==='expiry-at-execution') {
    owner.exp=Math.floor(Date.now()/1000)+2;
    await db.prepare('UPDATE terminal_auth_sessions SET expires_at=?').bind(owner.exp).run();
    await db.prepare('UPDATE monitor_traffic_corrections SET admin_session=?').bind(JSON.stringify(owner)).run();
  }
  let raced=false;
  const delayed=new Proxy(db,{get(target,key){if(key==='batch')return async statements=>{
    if(loss==='expiry-at-execution'&&!raced){raced=true;await new Promise(resolve=>setTimeout(resolve,Math.max(0,owner.exp*1000-Date.now())));}
    return target.batch(statements);
  };return typeof target[key]==='function'?target[key].bind(target):target[key];}});
  if(order==='prepared-first')await invoke('recordMonitorBatch',{DB:delayed},principal,session(),input(2));
  else await invoke('recordMonitorCorrectionPrepared',{DB:delayed},principal,session(),{...op,stream:'stream-a',sequence:2});
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'cancelled');
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:now,to:now+60000})).traffic.monthRx,'10');
});

test('commit before logout replays its existing decision; transient authorization failure keeps prepared and telemetry retryable',async t=>{
  const {db,env}=await fixture(t),now=Date.now()-3000,owner={jti:'committed-admin',exp:Math.floor(Date.now()/1000)+3600};
  await db.exec('CREATE TABLE terminal_auth_sessions(jti TEXT PRIMARY KEY,expires_at INTEGER,revoked_at INTEGER)');
  await db.prepare('INSERT INTO terminal_auth_sessions VALUES(?,?,NULL)').bind(owner.jti,owner.exp).run();
  await invoke('recordMonitorBatch',env,principal,session(),frame(1,{samples:[sample('100',now)],probes:[]}));
  const op=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'commit-first',expectedOperationId:'0',rxGB:'10'},[],owner);
  const prepared={...op,stream:'stream-a',sequence:1};
  const broken=new Proxy(db,{get(target,key){if(key==='batch')return async()=>{throw Error('temporary authorization DB outage');};return typeof target[key]==='function'?target[key].bind(target):target[key];}});
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',{DB:broken},principal,session(),prepared),/temporary authorization DB outage/);
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'queued');
  const committed=await invoke('recordMonitorCorrectionPrepared',env,principal,session(),prepared);assert.equal(committed.status,'committed');
  await db.prepare('UPDATE terminal_auth_sessions SET revoked_at=1').run();
  assert.deepEqual(await invoke('recordMonitorCorrectionPrepared',env,principal,session(),prepared),committed);
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:now,to:now+60000})).traffic.monthRx,'10737418240');
  assert.equal(JSON.stringify(committed).includes(owner.jti),false);
});

test('CF correction admin requires management authentication, ignores supplied clock and uses CAS with exact readback',async t=>{
  const h=await createMonitorRuntimeFixture(t);
  const token=await generateToken({}, {jwt_secret:'s'.repeat(64)});
  const action=(data,auth=token)=>h.fetch('/admin/api',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+auth},body:JSON.stringify(data)});
  const body={action:'traffic_correction_submit',serverId:'node-a',requestId:'admin-one',expectedOperationId:'0',rxGB:'10.000000000000000001',now:1};
  assert.equal((await action(body,h.nodes['node-a'].token)).status,401);
  const peer=await h.socket('/api/agent/ws','node-a',{'X-CFSM-Reporting-Version':'2'});
  send(peer,'cf.capabilities',{version:1,supports:['cf.report.batch','cf.reporting.configure'].map(method=>({method,version:1}))},'caps');
  await until(()=>frames(peer).some(f=>f.id==='caps'));
  const firstResponse=await action(body);assert.equal(firstResponse.status,200,await firstResponse.clone().text());
  const first=await firstResponse.json();assert.equal(first.operation.operationId,'1');assert.equal(first.operation.txGB,'0');assert.equal(first.correctionApplied,false);
  assert.ok(first.operation.expiresAt>Date.now());
  assert.deepEqual((await (await action(body)).json()).operation,first.operation);
  assert.equal((await action({...body,requestId:'stale',expectedOperationId:'0'})).status,409);
  const read=await (await action({action:'traffic_correction_status',serverId:'node-a'})).json();
  assert.equal(read.operation.operationId,'1');assert.equal(read.supported,true);assert.equal(read.month,null);
  assert.equal((await (await action({action:'traffic_correction_cancel',serverId:'node-a',expectedOperationId:'1'})).json()).operation.status,'cancelled');
  const legacy=await (await action({action:'traffic_correction_status',serverId:'node-b'})).json();assert.equal(legacy.mode,'legacy');assert.equal(legacy.supported,null);
});

test('logout denies correction status, new submissions and cancellation without changing operation or legacy amounts',async t=>{
  const h=await createMonitorRuntimeFixture(t),token=await generateToken({}, {jwt_secret:'s'.repeat(64)});
  const action=data=>h.fetch('/admin/api',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(data)});
  const peer=await h.socket('/api/agent/ws','node-a',{'X-CFSM-Reporting-Version':'2'});
  send(peer,'cf.capabilities',{version:1,supports:['cf.report.batch','cf.reporting.configure'].map(method=>({method,version:1}))},'caps');
  await until(()=>frames(peer).some(f=>f.id==='caps'));
  const body={action:'traffic_correction_submit',serverId:'node-a',requestId:'before-logout',expectedOperationId:'0',rxGB:'10'};
  assert.equal((await action(body)).status,200);
  await h.db.prepare("UPDATE servers SET rx_correction=3,tx_correction=4 WHERE id='node-a'").run();
  const before=(await h.db.prepare('SELECT * FROM monitor_traffic_corrections').all()).results;
  assert.equal((await action({action:'logout'})).status,200);
  for(const data of [{...body,requestId:'after-logout',expectedOperationId:'1'},{action:'traffic_correction_cancel',serverId:'node-a',expectedOperationId:'1'},{action:'traffic_correction_status',serverId:'node-a'}])assert.equal((await action(data)).status,401);
  assert.deepEqual((await h.db.prepare('SELECT * FROM monitor_traffic_corrections').all()).results,before);
  assert.deepEqual(await h.db.prepare("SELECT rx_correction,tx_correction FROM servers WHERE id='node-a'").first(),{rx_correction:3,tx_correction:4});
});

for(const action of ['traffic_correction_submit','traffic_correction_cancel'])for(const loss of ['logout','expiry']) {
  test(`${action}: ${loss} at the D1 execution boundary rolls back all correction writes`,async t=>{
    const h=await createMonitorRuntimeFixture(t),sys={jwt_secret:'s'.repeat(64)},env=await h.mf.getBindings();
    const peer=await h.socket('/api/agent/ws','node-a',{'X-CFSM-Reporting-Version':'2'});
    send(peer,'cf.capabilities',{version:1,supports:['cf.report.batch','cf.reporting.configure'].map(method=>({method,version:1}))},'caps');
    await until(()=>frames(peer).some(f=>f.id==='caps'));
    let token=await generateToken({},sys);
    const body={action:'traffic_correction_submit',serverId:'node-a',requestId:'seed',expectedOperationId:'0',rxGB:'10'};
    const request=()=>new Request('https://example.com/admin/api',{method:'POST',headers:{Authorization:'Bearer '+token}});
    assert.equal((await executeAdminAction({request:request(),env,sys,data:body})).status,200);
    await h.db.prepare("UPDATE servers SET rx_correction=3,tx_correction=4 WHERE id='node-a'").run();
    if(loss==='expiry') {
      const parts=token.split('.'),payload=JSON.parse(Buffer.from(parts[1],'base64'));
      payload.exp=Math.floor(Date.now()/1000)+2;parts[1]=Buffer.from(JSON.stringify(payload)).toString('base64');
      parts[2]=createHmac('sha256',sys.jwt_secret).update(parts.slice(0,2).join('.')).digest('base64').replace(/=/g,'');token=parts.join('.');
      await h.db.prepare('UPDATE terminal_auth_sessions SET expires_at=? WHERE jti=?').bind(payload.exp,payload.jti).run();
    }
    const before=(await h.db.prepare('SELECT * FROM monitor_traffic_corrections').all()).results,writes=new WeakSet();let raced=false;
    const db=new Proxy(h.db,{get(target,key){
      if(key==='prepare')return sql=>{const stmt=target.prepare(sql);if(!sql.startsWith('INSERT INTO monitor_traffic_corrections'))return stmt;return {bind(...args){const bound=stmt.bind(...args);writes.add(bound);return bound;}};};
      if(key==='batch')return async statements=>{
        if(statements.some(stmt=>writes.has(stmt))&&!raced){raced=true;if(loss==='logout')await target.prepare('UPDATE terminal_auth_sessions SET revoked_at=1').run();else await new Promise(resolve=>setTimeout(resolve,2100));}
        return target.batch(statements);
      };
      return typeof target[key]==='function'?target[key].bind(target):target[key];
    }});
    const data=action==='traffic_correction_submit'?{...body,requestId:'race',expectedOperationId:'1'}:{action,serverId:'node-a',expectedOperationId:'1'};
    const response=await executeAdminAction({request:request(),env:{...env,DB:db},sys,data});
    assert.equal(raced,true);assert.equal(response.status,401,await response.clone().text());
    assert.deepEqual((await h.db.prepare('SELECT * FROM monitor_traffic_corrections').all()).results,before);
    assert.deepEqual(await h.db.prepare("SELECT rx_correction,tx_correction FROM servers WHERE id='node-a'").first(),{rx_correction:3,tx_correction:4});
  });
}

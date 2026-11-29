import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture as baseFixture, invoke as telemetryInvoke, frame as fixtureFrame, sample as fixtureSample, principal, session } from './helpers/monitorTelemetry.js';

const admin={jti:'correction-test-admin',exp:4102444800};
const invoke=(name,...args)=>telemetryInvoke(name,...(name==='reserveMonitorTrafficCorrection'?[...args.slice(0,3),args[3] || [],args[4] || admin]:args));
async function fixture(t) {
  const h=await baseFixture(t);
  await h.db.exec('CREATE TABLE terminal_auth_sessions(jti TEXT PRIMARY KEY,expires_at INTEGER,revoked_at INTEGER)');
  await h.db.prepare('INSERT INTO terminal_auth_sessions VALUES(?,?,NULL)').bind(admin.jti,admin.exp).run();
  return h;
}

// Keep successful commits within the real D1 clock's lifetime; JS-only boundary cases control Date.now.
const at=Date.now()-5000,periodStart=new Date(at).toISOString().slice(0,7)+'-01';
const sample=(rx='9007199254740992',ts=at)=>fixtureSample(rx,ts);
const frame=(sequence=1,overrides={})=>fixtureFrame(sequence,{samples:[sample(),sample('9007199254740993',at+1000)],probes:[],...overrides});

test('operation CAS replays same admin submission, assigns a fresh id for same values, and rejects stale writes',async t=>{
  const {db}=await fixture(t);
  let now=at;t.mock.method(Date,'now',()=>now);
  const first=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'request-1',expectedOperationId:'0',rxGB:'10',txGB:'0'});
  assert.equal(first.operationId,'1');assert.equal(first.status,'queued');assert.equal(first.periodStart,periodStart);
  assert.ok(first.expiresAt>at&&first.expiresAt<=at+3600000);
  assert.deepEqual(await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'request-1',expectedOperationId:'0',rxGB:'10',txGB:'0'}),first);
  now=at+1000;
  const second=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'request-2',expectedOperationId:'1',rxGB:'10',txGB:'0'});
  assert.equal(second.operationId,'2');
  now=at+2000;
  await assert.rejects(invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'stale',expectedOperationId:'1',rxGB:'10',txGB:'0'}),{code:'monitor_correction_conflict'});
  await assert.rejects(invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'request-1',expectedOperationId:'2',rxGB:'9',txGB:'0'}),{code:'monitor_correction_conflict'});
});

test('prepared correction commits only at its exact durable cutoff; replay/readback preserves cumulative and rate facts',async t=>{
  const {db,env}=await fixture(t);
  t.mock.method(Date,'now',()=>at+3000);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'same-10gb',expectedOperationId:'0',rxGB:'10',txGB:'0'});
  const correction={...operation,stream:'stream-a',sequence:2};
  await invoke('recordMonitorCorrectionPrepared',env,principal,session(),correction);
  const before=await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000});
  assert.equal(before.traffic.monthRx,'1');
  await invoke('recordMonitorBatch',env,principal,session(),frame(2,{samples:[sample('9007199254741000',at+2000)],probes:[]}));
  const applied=await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000});
  assert.equal(applied.traffic.monthRx,'10737418240');
  assert.equal(applied.traffic.totalRx,'8');
  assert.equal(applied.traffic.dayRx,'8');
  assert.equal(applied.resourceBuckets[0].network.rxBytes,'8');
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'committed');
  await invoke('recordMonitorBatch',env,principal,session(),frame(2,{samples:[sample('9007199254741000',at+2000)],probes:[]}));
  const replay=await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000});
  assert.deepEqual(replay.traffic,applied.traffic);
  await invoke('recordMonitorBatch',env,principal,session(),frame(3,{samples:[sample('9007199254741005',at+3000)],probes:[]}));
  const next=await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000});
  assert.equal(next.traffic.monthRx,'10737418245');
  assert.equal(next.traffic.totalRx,'13');
  assert.equal(next.traffic.dayRx,'13');
});

test('cutoff preparation rejects wrong credential, unowned stream and invalid period',async t=>{
  const {db,env}=await fixture(t);
  let now=at;t.mock.method(Date,'now',()=>now);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'boundary',expectedOperationId:'0',rxGB:'0',txGB:'0'});
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,{...principal,tokenVersion:2},session(),{...operation,stream:'stream-a',sequence:1}),{code:'monitor_authority_denied'});
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...operation,stream:'foreign',sequence:1}),{code:'monitor_correction_cutoff_invalid'});
  now=at+1000;
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...operation,stream:'stream-a',sequence:1,periodStart:'2026-10-01'}),{code:'monitor_correction_period_expired'});
});

test('operation is expired at the exclusive expiry instant and leaves same-period D1 values unchanged',async t=>{
  const {db,env}=await fixture(t);
  let now=at;t.mock.method(Date,'now',()=>now);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'expires-at-boundary',expectedOperationId:'0',rxGB:'10',txGB:'0'});
  assert.equal(operation.periodStart,periodStart);
  assert.equal(operation.expiresAt,at+3600000);
  const before=await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000});
  now=operation.expiresAt;
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...operation,stream:'stream-a',sequence:2}),{code:'monitor_correction_expired'});
  const after=await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000});
  assert.deepEqual(after.traffic,before.traffic);
  assert.notEqual((await invoke('readMonitorCorrection',db,principal.serverId)).status,'committed');
});

test('cancel/replace compete with commit and old ACKs cannot change the new operation',async t=>{
  const {db,env}=await fixture(t);t.mock.method(Date,'now',()=>at+3000);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const first=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'first',expectedOperationId:'0',rxGB:'10'});
  await invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...first,stream:'stream-a',sequence:2});
  const cancelled=await invoke('cancelMonitorTrafficCorrection',db,principal.serverId,{expectedOperationId:'1'});
  assert.equal(cancelled.status,'cancelled');
  await invoke('recordMonitorBatch',env,principal,session(),frame(2,{samples:[sample('9007199254741000',at+2000)],probes:[]}));
  const second=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'second',expectedOperationId:'1',rxGB:'10'});
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...first,stream:'stream-a',sequence:2}),{code:'monitor_correction_conflict'});
  await invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...second,stream:'stream-a',sequence:2});
  assert.equal((await invoke('cancelMonitorTrafficCorrection',db,principal.serverId,{expectedOperationId:'2'})).status,'committed');
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000})).month.rx,'10737418240');
});

test('period/reset changes, lease loss and transaction failure never publish a correction',async t=>{
  const {db,env}=await fixture(t);t.mock.method(Date,'now',()=>at+3000);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'atomic',expectedOperationId:'0',rxGB:'0'});
  const prepared={...operation,stream:'stream-a',sequence:1};
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session({leaseUntil:Date.now()}),prepared),{code:'monitor_authority_denied'});
  const broken=new Proxy(db,{get(target,key){if(key==='batch')return statements=>target.batch([...statements,target.prepare("SELECT json('correction failure')")]);return typeof target[key]==='function'?target[key].bind(target):target[key];}});
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',{DB:broken},principal,session(),prepared),/correction failure|malformed JSON/);
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'queued');
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000})).month.rx,'1');
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session({calendar:{timeZone:'UTC',resetDay:20}}),prepared),{code:'monitor_correction_period_expired'});
});

test('custom reset-day expiry is capped at the period boundary and expired preparation releases batches',async t=>{
  const {db,env}=await fixture(t);let now=Date.UTC(2026,10,24,23,45);t.mock.method(Date,'now',()=>now);
  await db.prepare('UPDATE servers SET reset_day=25').run();
  const active=session({calendar:{timeZone:'UTC',resetDay:25},calendarResetDay:25});
  await invoke('recordMonitorBatch',env,principal,active,frame(1,{samples:[sample('100',now-2000),sample('110',now-1000)],probes:[]}));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'month-edge',expectedOperationId:'0',rxGB:'10'});
  assert.equal(operation.periodStart,'2026-10-25');assert.equal(operation.expiresAt,Date.UTC(2026,10,25));
  await invoke('recordMonitorCorrectionPrepared',env,principal,active,{...operation,stream:'stream-a',sequence:2});
  now=operation.expiresAt;
  await invoke('recordMonitorBatch',env,principal,session({calendar:{timeZone:'UTC',resetDay:25},calendarResetDay:25}),frame(2,{samples:[sample('120',now+1000)],probes:[]}));
  const actual=await invoke('readMonitorTelemetry',db,principal.serverId,{from:now-3600000,to:now+60000});
  assert.equal(actual.month.periodStart,'2026-11-25');assert.equal(actual.month.rx,'10');
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'cancelled');
});

test('a preparation that expires during persistence checks cannot commit, and stale generations cannot replay committed success',async t=>{
  const {db,env}=await fixture(t);let now=at+3000;t.mock.method(Date,'now',()=>now);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'delayed-commit',expectedOperationId:'0',rxGB:'10'});
  await invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...operation,stream:'stream-a',sequence:2});
  let checks=0;
  const delayed=session({leaseUntil:operation.expiresAt+60000,assertCurrent:async()=>{if(++checks===2)now=operation.expiresAt;return true;}});
  await assert.rejects(invoke('recordMonitorBatch',env,principal,delayed,frame(2,{samples:[sample('9007199254741000',at+2000)],probes:[]})),{code:'monitor_correction_expired'});
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000})).month.rx,'1');
  now=at+4000;
  await invoke('recordMonitorBatch',env,principal,session(),frame(2,{samples:[sample('9007199254741000',at+2000)],probes:[]}));
  await db.prepare('UPDATE monitor_telemetry_nodes SET generation=2').run();
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...operation,stream:'stream-a',sequence:2}),{code:'monitor_authority_denied'});
});

test('changing and restoring the reset rule cannot revive an outstanding correction',async t=>{
  const {db,env}=await fixture(t);t.mock.method(Date,'now',()=>at+3000);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'calendar-reverted',expectedOperationId:'0',rxGB:'10'});
  await db.prepare('UPDATE servers SET reset_day=20').run();
  await db.prepare('UPDATE servers SET reset_day=1').run();
  const stored=await invoke('readMonitorCorrection',db,principal.serverId);
  assert.equal(stored.status,'cancelled');assert.equal(stored.reason,'calendar_changed');
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...operation,stream:'stream-a',sequence:1}),{code:'monitor_correction_conflict'});
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000})).month.rx,'1');
});

test('prepare may precede the first durable stream but cannot publish applied before its real cutoff',async t=>{
  const {db,env}=await fixture(t);t.mock.method(Date,'now',()=>at+3000);
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'first-stream',expectedOperationId:'0',rxGB:'0'});
  const prepared=await invoke('recordMonitorCorrectionPrepared',env,principal,session(),{...operation,stream:'stream-a',sequence:1});
  assert.equal(prepared.status,'prepared');
  assert.equal(await db.prepare('SELECT * FROM monitor_telemetry_nodes').first(),null);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'committed');
  const actual=await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000});
  assert.equal(actual.month.rx,'0');assert.equal(actual.month.tx,'0');assert.equal(actual.month.source,'correction+native-delta');
});

test('D1 execution after exclusive expiry rolls back the month and committed receipt together',async t=>{
  const {db}=await fixture(t),now=Date.now();
  await invoke('recordMonitorBatch',{DB:db},principal,session(),frame(1,{samples:[sample('100',now-2000),sample('110',now-1000)],probes:[]}));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'sql-clock',expectedOperationId:'0',rxGB:'10'});
  // A legal short-lived operation fixture; the admin API never accepts an expiry or clock.
  operation.expiresAt=Date.now()+1000;
  await db.prepare('UPDATE monitor_traffic_corrections SET operation=? WHERE server_id=?').bind(JSON.stringify(operation),principal.serverId).run();
  const delayed=new Proxy(db,{get(target,key){if(key==='batch')return async statements=>{
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,operation.expiresAt-Date.now()+30)));
    return target.batch(statements);
  };return typeof target[key]==='function'?target[key].bind(target):target[key];}});
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',{DB:delayed},principal,session(),{...operation,stream:'stream-a',sequence:1}));
  const stored=await invoke('readMonitorCorrection',db,principal.serverId);
  assert.equal(stored.status,'queued');
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:now-60000,to:now+60000})).month.rx,'10');
});

test('a lease that expires while D1 is queued cannot commit a correction',async t=>{
  const {db}=await fixture(t),now=Date.now();
  await invoke('recordMonitorBatch',{DB:db},principal,session(),frame(1,{samples:[sample('100',now-2000),sample('110',now-1000)],probes:[]}));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'sql-lease',expectedOperationId:'0',rxGB:'10'});
  const leaseUntil=Date.now()+1000;
  const delayed=new Proxy(db,{get(target,key){if(key==='batch')return async statements=>{
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,leaseUntil-Date.now()+30)));
    return target.batch(statements);
  };return typeof target[key]==='function'?target[key].bind(target):target[key];}});
  await assert.rejects(invoke('recordMonitorCorrectionPrepared',{DB:delayed},principal,session({leaseUntil}),{...operation,stream:'stream-a',sequence:1}));
  assert.equal((await invoke('readMonitorCorrection',db,principal.serverId)).status,'queued');
  assert.equal((await invoke('readMonitorTelemetry',db,principal.serverId,{from:now-60000,to:now+60000})).month.rx,'10');
});

for(const competing of ['cancel','replace'])test(`concurrent ${competing} and commit have one CAS winner and no partially corrected month`,async t=>{
  const {db,env}=await fixture(t);t.mock.method(Date,'now',()=>at+3000);
  await invoke('recordMonitorBatch',env,principal,session(),frame(1));
  const operation=await invoke('reserveMonitorTrafficCorrection',db,principal.serverId,{requestId:'race-first',expectedOperationId:'0',rxGB:'10'});
  let release,waiting=0;const ready=new Promise(resolve=>release=resolve);
  const racing=new Proxy(db,{get(target,key){if(key==='batch')return async statements=>{if(++waiting===2)release();await ready;return target.batch(statements);};return typeof target[key]==='function'?target[key].bind(target):target[key];}});
  const outcomes=await Promise.allSettled([
    invoke('recordMonitorCorrectionPrepared',{DB:racing},principal,session(),{...operation,stream:'stream-a',sequence:1}),
    competing==='cancel'?invoke('cancelMonitorTrafficCorrection',racing,principal.serverId,{expectedOperationId:'1'}):invoke('reserveMonitorTrafficCorrection',racing,principal.serverId,{requestId:'race-second',expectedOperationId:'1',rxGB:'20'})
  ]);
  assert.equal(outcomes.filter(result=>result.status==='fulfilled').length,1);
  const actual=await invoke('readMonitorCorrection',db,principal.serverId),month=(await invoke('readMonitorTelemetry',db,principal.serverId,{from:at,to:at+60000})).month;
  assert.equal(month.rx,actual.status==='committed'?'10737418240':'1');
  assert.ok(['committed','cancelled','queued'].includes(actual.status));
});

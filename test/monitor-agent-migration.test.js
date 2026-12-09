import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { createMonitorRuntimeFixture, until, frames, send } from './fixtures/monitor-runtime.mjs';
import { readMonitorRecoverySnapshot } from './helpers/monitorRecovery.js';
import { generateToken } from '../src/middleware/auth.js';
import { issueNodeToken } from '../src/database/nodeCredentials.js';

const supports = ['cf.report.batch','cf.ping.tasks','cf.reporting.configure'].map(method => ({method,version:1}));
// Keep samples in one completed UTC hour; authorization and platform alarms use the real clock.
const base = Math.floor(Date.now()/3600000)*3600000-3600000;
const day = new Date(base), nextDay = new Date(base+86400000);
const periodStart = nextDay.getUTCDate() === 1 ? day : new Date(Date.UTC(day.getUTCFullYear(),day.getUTCMonth(),0));
const period = periodStart.toISOString().slice(0,10);
const window = {from:base,to:base+600000};
const legacy = (cpu, timestamp, month = 1000) => ({id:'node-a',metrics:{cpu:String(cpu),timestamp,
  net_rx_monthly:month,net_tx_monthly:2000,ram_used:17,ping_ct:19}});
const batch = (sequence = 1, rx = 100) => ({version:1,stream:'migration',sequence,
  clock:{local_ts:base+60000,accurate_ts:null,offset_ms:null,source:null,round_trip_ms:null,sample_age_ms:null},
  samples:[0,1].map(i => ({sampledAt:base+60000+sequence*10000+i*2000,elapsedMs:2000,
    report:{cpu:22+i,boot_id:'same-boot/eth0',net_rx_total:rx+i,net_tx_total:rx+100+i},extra:{}})),probes:[]});
const rpc = (params, id) => JSON.stringify({jsonrpc:'2.0',method:'cf.report.batch',id,params});
const owner = snapshot => snapshot.owners.find(([id]) => id === 'node-a')?.[1];
const read = h => readMonitorRecoverySnapshot(h.db,'node-a',window);
const post = (h, params, id, headers = {}) => h.fetch('/api/agent/cf-report',{method:'POST',
  headers:{Authorization:`Bearer ${h.nodes['node-a'].token}`,'Content-Type':'application/json',...headers},body:rpc(params,id)});

async function native(h) {
  const peer = await h.socket();
  assert.equal(peer.status,101);
  send(peer,'cf.capabilities',{version:1,supports},'caps');
  await until(() => frames(peer).some(f => f.id === 'caps'));
  assert.deepEqual(frames(peer).find(f => f.id === 'caps').result.accepted,supports);
  return peer;
}

async function commit(peer, params = batch(), id = 'commit') {
  peer.ws.send(rpc(params,id));
  await until(() => frames(peer).some(f => f.id === id));
  const response = frames(peer).find(f => f.id === id);
  assert.equal(response.result?.durableThrough,params.sequence,JSON.stringify(response));
  return response.result;
}

async function legacySocket(h, cpu, timestamp, month) {
  // Version text does not select the protocol: the original URL and envelope do.
  const peer = await h.socket('/update','node-a',{'X-Agent-Version':'99.0.0'});
  assert.equal(peer.status,101);
  peer.ws.send(JSON.stringify({type:'update',payload:legacy(cpu,timestamp,month)}));
  await until(() => frames(peer).some(f => f.type === 'ack'));
  assert.ok(frames(peer).some(f => f.type === 'hello' && f.protocol === 'update'));
  return peer;
}

test('same node legacy → native → legacy preserves identity, permissions, ledger, history and ACK across retries and persisted restart',async t => {
  const dir = await mkdtemp(join(tmpdir(),'cfsm-migration-'));
  let h;
  t.after(async () => {
    await h?.dispose();
    const target = resolve(dir);
    assert.equal(dirname(target),resolve(tmpdir()));
    assert.ok(basename(target).startsWith('cfsm-migration-'));
    await rm(target,{recursive:true,force:true});
  });
  h = await createMonitorRuntimeFixture(null,{persistencePath:dir});
  await h.db.prepare("UPDATE servers SET reset_day=31,server_group='migration',traffic_limit='100',billing_cycle='monthly',expire_date='2027-01-31' WHERE id='node-a'").run();
  await h.db.prepare("UPDATE servers SET is_hidden='1' WHERE id='node-b'").run();
  const auth = {Authorization:`Bearer ${await generateToken({}, {jwt_secret:'s'.repeat(64)})}`};
  const identity = async () => ({server:await h.db.prepare("SELECT id,history_partition_id,reset_day,is_hidden,server_group,traffic_limit,billing_cycle,expire_date FROM servers WHERE id='node-a'").first(),
    credential:await h.db.prepare("SELECT token_hash,token_version,credential_version,enabled FROM terminal_nodes WHERE server_id='node-a'").first()});
  const original = await identity();
  const permissions = async () => {
    assert.equal((await h.fetch('/api/nodes')).status,401);
    assert.equal((await h.fetch('/api/nodes',{headers:{Authorization:`Bearer ${h.nodes['node-a'].token}`}})).status,401);
    const response = await h.fetch('/api/nodes',{headers:auth});
    assert.equal(response.status,200);
    const nodes = (await response.json()).nodes;
    assert.equal(nodes.some(n => n.name === 'node-b'),false);
    return nodes.find(n => n.name === 'node-a').id;
  };
  const id = await permissions();
  assert.ok(Number.isSafeInteger(id));
  const old = await legacySocket(h,11,base+1000);
  await h.control('captureSocket',{serverId:'node-a'});
  const peer = await native(h);
  await until(() => old.ws.readyState === 3);
  const nativeOwner = owner(await h.snapshot());
  await h.control('staleCleanup',{serverId:'node-a'});
  assert.deepEqual(owner(await h.snapshot()),nativeOwner,'late legacy close/error cannot release native owner');
  send(peer,'hello',{os:'Migration fixture',agent_version:'0.0.1'});
  send(peer,'report',{cpu:22,boot_id:'same-boot/eth0',net_rx_total:101,net_tx_total:201});
  await until(async () => (await h.snapshot()).inputs[0]?.[1]?.latest?.report?.cpu === 22);
  const ack = await commit(peer);
  await h.control('captureSocket',{serverId:'node-a'});
  const booked = await read(h);
  assert.equal(booked.core.traffic.totalRx,'1');
  assert.equal(booked.core.traffic.monthRx,'1001');
  assert.equal(booked.core.traffic.monthStart,period);
  assert.equal(booked.core.migration.knownMonth.precision,'legacy-number');
  assert.equal(booked.core.coverage.sampleCount,2);
  // WS and HTTP race on the exact same frozen sequence, with different RPC IDs.
  const simultaneous = post(h,batch(2,102),'http-two');
  const secondAck = await commit(peer,batch(2,102),'ws-two');
  assert.deepEqual((await (await simultaneous).json()).result,secondAck);
  assert.equal((await h.post(legacy(99,base+90000))).status,409);
  const rollback = await legacySocket(h,33,base+180000,999999);
  await until(() => peer.ws.readyState === 3);
  const rolled = await read(h), current = owner(await h.snapshot());
  assert.equal(rolled.core.traffic.totalRx,'3');
  assert.equal(rolled.core.traffic.monthRx,'1003');
  assert.equal(rolled.core.migration.mode,'legacy');
  assert.equal(current.source,'legacy');
  await h.control('staleCleanup',{serverId:'node-a'});
  assert.deepEqual(owner(await h.snapshot()),current,'late native close/error cannot release legacy owner');
  const replay = await post(h,batch(),'after-rollback');
  assert.equal(replay.status,200,'committed native receipt must survive legacy ownership');
  assert.deepEqual((await replay.json()).result,ack);
  assert.equal((await post(h,batch(3,104),'uncommitted')).status,409);
  assert.equal((await post(h,{...batch(),samples:[]},'conflict')).status,409);
  assert.deepEqual(await read(h),rolled,'replay/denial changes no D1 metric fact');
  assert.deepEqual(owner(await h.snapshot()),current);
  assert.deepEqual(await identity(),original);
  assert.equal(await permissions(),id);
  const history = await h.fetch(`/api/nodes/${id}/metrics?hours=3`,{headers:auth});
  assert.equal(history.status,200);
  const rows = (await history.json()).metrics;
  for (const cpu of [11,33]) {
    const row = rows.find(r => r.cpu === cpu);
    assert.equal(row?.source,'legacy-MiB/summary');
    assert.equal(row.cpu_max,null);assert.equal(row.minutes,null);
  }
  const oldRows = (await h.db.prepare("SELECT timestamp,cpu,loss_ct FROM metrics_history WHERE server_id='node-a' ORDER BY timestamp").all()).results;
  assert.deepEqual(oldRows.map(r => r.cpu),[11,33]);
  assert.ok(oldRows.every(r => r.loss_ct === null),'legacy unknown loss is not invented');
  const nodes = h.nodes;
  rollback.ws.terminate();await until(async () => !owner(await h.snapshot()).active,'legacy disconnect');await h.control('drain');
  await h.dispose();h = await createMonitorRuntimeFixture(null,{persistencePath:dir,nodes,seed:false});
  assert.deepEqual(await identity(),original);
  assert.equal(await permissions(),id);
  assert.deepEqual(await read(h),rolled);
  const restartedOwner = owner(await h.snapshot());
  assert.equal(restartedOwner.source,'legacy');
  const recovered = await post(h,batch(),'reopened-receipt');
  assert.equal(recovered.status,200);assert.deepEqual((await recovered.json()).result,ack);
  assert.deepEqual(owner(await h.snapshot()),restartedOwner);
  assert.deepEqual(await read(h),rolled);
  assert.equal((await h.post(legacy(44,base+240000))).status,200,'original /update remains the recovery entry');
  t.diagnostic(JSON.stringify({source:'real protocol fixtures; no Agent process',publicId:id,serverId:original.server.id,
    period:rolled.core.traffic.monthStart,monthRx:rolled.core.traffic.monthRx,totalRx:rolled.core.traffic.totalRx,
    nativeSamples:rolled.core.coverage.sampleCount,receipts:rolled.receipts.length,legacyRows:oldRows.length,persistedRestart:true}));
});

test('HTTP body admitted before legacy takeover only replays receipts and cannot steal the new owner',async t => {
  const h = await createMonitorRuntimeFixture(t), peer = await native(h), ack = await commit(peer);
  await h.control('captureSocket',{serverId:'node-a'});
  await h.control('fault',{pauseHttpBody:true});
  const pending = post(h,batch(),'in-flight-replay');
  await until(async () => (await h.snapshot()).fault.paused,'HTTP body read');
  const legacyPeer = await legacySocket(h,33,base+180000);
  const before = await read(h), current = owner(await h.snapshot());
  await h.control('release');
  const response = await pending;
  assert.equal(response.status,200);assert.deepEqual((await response.json()).result,ack);
  await h.control('staleCleanup',{serverId:'node-a'});
  assert.deepEqual(owner(await h.snapshot()),current);
  assert.deepEqual(await read(h),before);
  assert.equal(legacyPeer.ws.readyState,1);

  const next = await native(h);
  const nextBatch = {...batch(1,10000),stream:'new-native'};
  nextBatch.samples = nextBatch.samples.map(s => ({...s,sampledAt:s.sampledAt+120000}));
  const nextAck = await commit(next,nextBatch,'new-stream');
  const nextState = await read(h), nextOwner = owner(await h.snapshot());
  assert.equal(nextState.core.traffic.totalRx,'2','native return establishes a new counter baseline');
  assert.equal(nextAck.durableThrough,1);
  assert.deepEqual((await (await post(h,batch(),'old-stream')).json()).result,ack);
  assert.deepEqual(await read(h),nextState);
  assert.deepEqual(owner(await h.snapshot()),nextOwner);

  await h.control('fault',{pauseHttpBody:true});
  const uncommitted = post(h,{...batch(2,10002),stream:'new-native'},'in-flight-new');
  await until(async () => (await h.snapshot()).fault.paused,'new batch body read');
  await legacySocket(h,44,base+240000);
  const rollback = await read(h), rollbackOwner = owner(await h.snapshot());
  await h.control('release');
  assert.equal((await uncommitted).status,409);
  assert.deepEqual(await read(h),rollback);
  assert.deepEqual(owner(await h.snapshot()),rollbackOwner);
});

test('receipt-only rollback path preserves origin, node scope, revocation and D1 fail-closed checks',async t => {
  const h = await createMonitorRuntimeFixture(t), peer = await native(h);
  await commit(peer);await legacySocket(h,33,base+180000);
  const before = await read(h);
  assert.equal((await post(h,batch(),'origin',{Origin:'https://other.example'})).status,403);
  assert.equal((await post(h,batch(),'other-node',{Authorization:`Bearer ${h.nodes['node-b'].token}`})).status,409);
  assert.equal((await post(h,batch(),'wrong-token',{Authorization:`Bearer ${'0'.repeat(64)}`})).status,401);
  await h.control('fault',{telemetryRead:true});
  const unavailable = await post(h,batch(),'read-outage');
  assert.equal(unavailable.status,500);
  assert.equal((await unavailable.json()).error.message,'monitor_persistence_unavailable');
  await h.control('fault',{telemetryRead:false,policy:true});
  assert.equal((await post(h,batch(),'policy-outage')).status,500);
  await h.control('fault',{policy:false,pauseAuthorityNode:'node-a'});
  const revoked = post(h,batch(),'revoked-during-read');
  await until(async () => (await h.snapshot()).fault.paused,'receipt authority read');
  h.nodes['node-a'] = await issueNodeToken(h.db,'node-a');
  await h.control('release');
  assert.equal((await revoked).status,403);
  assert.equal((await post(h,batch(),'new-scope')).status,409);
  assert.deepEqual(await read(h),before);
});

test('legacy HTTP rollback fences unacknowledged native fallback while keeping committed receipts readable',async t => {
  const h = await createMonitorRuntimeFixture(t);
  assert.equal((await h.post(legacy(11,base+1000))).status,200);
  const peer = await native(h), ack = await commit(peer);
  peer.ws.close();await until(() => peer.ws.readyState === 3);await h.control('drain');
  assert.equal((await h.post(legacy(33,base+180000))).status,200);
  const before = await read(h);
  const late = await post(h,batch(2,10000),'late-unacknowledged');
  assert.ok([403,409].includes(late.status),'legacy POST must retire native write admission');
  const replay = await post(h,batch(),'committed');
  assert.equal(replay.status,200);assert.deepEqual((await replay.json()).result,ack);
  assert.deepEqual(await read(h),before);
  assert.equal((await post(h,batch(),'bad-origin',{Origin:'https://other.example'})).status,403);
  const rotated = await issueNodeToken(h.db,'node-a');
  assert.equal((await post(h,batch(),'old-token')).status,401);
  h.nodes['node-a'] = rotated;
  assert.equal((await post(h,batch(),'other-scope')).status,409,'new token cannot read an old token receipt');
  assert.deepEqual(await read(h),before);
});

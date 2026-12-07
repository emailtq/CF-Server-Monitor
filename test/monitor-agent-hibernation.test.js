import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitorRuntimeFixture, until, frames, send } from './fixtures/monitor-runtime.mjs';
import { readMonitorTelemetry } from '../src/database/monitorTelemetry.js';

const supports = [{method:'cf.report.batch',version:1}];

for (const cf of [false,true]) {
  test(`${cf ? 'negotiated CF' : 'standard'} reconstructed socket rechecks authority before its first hello`,async t=>{
    const h=await createMonitorRuntimeFixture(t),peer=await h.socket();
    assert.equal(peer.status,101);
    if(cf) {
      send(peer,'cf.capabilities',{version:1,supports},'caps');
      await until(()=>frames(peer).some(f=>f.id==='caps'));
    }
    await h.db.prepare("UPDATE terminal_nodes SET token_version=token_version+1 WHERE server_id='node-a'").run();
    const before=await h.snapshot();
    await h.control('reconstruct');
    send(peer,'hello',{hostname:'revoked-after-reconstruction'});
    await until(async()=>peer.ws.readyState!==1 || (await h.snapshot()).inputs.length>0,'first reconstructed frame');
    const after=await h.snapshot();
    assert.equal(after.inputs.length,0,'a persisted lease is not fresh authority after reconstruction');
    await until(()=>peer.ws.readyState===3,'revoked reconstructed socket close');
    assert.notEqual(after.helperIdentity,before.helperIdentity);
  });
}

for (const cf of [false,true]) {
  test(`${cf ? 'negotiated CF' : 'standard'} connection restores metadata, heartbeat and bounded authority lease`,{timeout:20000},async t=>{
    const h=await createMonitorRuntimeFixture(t),peer=await h.socket();
    assert.equal(peer.status,101);
    if(cf) {
      send(peer,'cf.capabilities',{version:1,supports},'caps');
      await until(()=>frames(peer).some(f=>f.id==='caps'));
    }
    const before=await h.snapshot();
    assert.equal(before.attachments.length,1,'native agent is accepted by the hibernation API');
    assert.equal(JSON.stringify(before.attachments).includes(h.nodes['node-a'].token),false);
    await h.db.prepare("UPDATE terminal_nodes SET credential_version=? WHERE server_id='node-a'").bind(2).run();
    await h.control('reconstruct');
    const restored=await h.snapshot();
    assert.deepEqual(restored.attachments,before.attachments);
    assert.deepEqual(restored.owners,before.owners);
    assert.deepEqual(restored.latest,[]);
    assert.deepEqual(restored.inputs,[]);
    if(cf) {
      peer.ws.send('{"type":"ping"}');
      await until(()=>peer.messages.includes('{"type":"pong"}'),'CF text autoresponse');
    } else {
      const pong=new Promise(resolve=>peer.ws.once('pong',resolve));
      peer.ws.ping('standard-heartbeat');
      assert.equal((await pong).toString(),'standard-heartbeat');
      assert.equal(frames(peer).some(f=>f.type==='pong'),false,'standard Agent needs no CF text heartbeat');
    }
    send(peer,'hello',{hostname:'resumed'});
    await until(async()=>(await h.snapshot()).inputs[0]?.[1]?.facts?.hostname==='resumed');
    const authorized=await h.snapshot();
    assert.equal(authorized.attachments[0].credentialVersion,2,'credential version is refreshed from authority');
    assert.equal(JSON.stringify(authorized.attachments).includes('resumed'),false,'reported facts stay out of the metadata attachment');
    await h.control('advance',{ms:31000});
    await h.control('alarm');
    const renewed=await h.snapshot();
    assert.ok(renewed.attachments[0].leaseUntil>before.attachments[0].leaseUntil);
    assert.ok(renewed.alarm<=renewed.attachments[0].leaseUntil);
    await h.db.prepare("UPDATE terminal_nodes SET token_version=token_version+1 WHERE server_id='node-a'").run();
    await h.control('advance',{ms:30000});
    await h.control('alarm');
    await until(()=>peer.ws.readyState===3,'idle token revocation at authorization alarm');
    assert.equal((await h.snapshot()).owners[0][1].active,false);
  });
}

test('reconstructed expired lease cannot be renewed by an incoming frame',async t=>{
  const h=await createMonitorRuntimeFixture(t),peer=await h.socket();
  await h.control('expire');
  await h.control('reconstruct');
  send(peer,'hello',{hostname:'expired'});
  await until(()=>peer.ws.readyState===3);
  assert.deepEqual((await h.snapshot()).inputs,[]);
});

test('old close and error after reconstruction cannot deactivate the replacement owner',async t=>{
  const h=await createMonitorRuntimeFixture(t),old=await h.socket();
  await h.control('captureSocket',{serverId:'node-a'});
  const oldGeneration=(await h.snapshot()).owners[0][1].generation;
  const peer=await h.socket();
  await until(()=>old.ws.readyState!==1);
  await h.control('reconstruct');
  const before=await h.snapshot();
  assert.equal(before.owners[0][1].generation,oldGeneration+1);
  await h.control('staleCleanup',{serverId:'node-a'});
  send(peer,'hello',{hostname:'current-owner'});
  await until(async()=>(await h.snapshot()).inputs[0]?.[1]?.facts?.hostname==='current-owner');
  const after=await h.snapshot();
  assert.deepEqual(after.owners,before.owners);
  assert.deepEqual(after.durable,before.durable);
  assert.equal(after.owners[0][1].active,true);
});

test('same CF socket reconstructs original durable ACK, bucket and stream high-water without duplicate booking',async t=>{
  const h=await createMonitorRuntimeFixture(t),peer=await h.socket();
  send(peer,'cf.capabilities',{version:1,supports},'caps');
  await until(()=>frames(peer).some(f=>f.id==='caps'));
  const at=Date.now(),params={version:1,stream:'hibernation-stream',sequence:1,
    clock:{local_ts:at,accurate_ts:null,offset_ms:null,source:null,round_trip_ms:null,sample_age_ms:null},
    samples:[0,1].map(i=>({sampledAt:at+i*1000,elapsedMs:1000,report:{cpu:20,boot_id:'boot/eth',net_rx_total:100+i,net_tx_total:200+i},extra:{}})),probes:[]};
  const raw=JSON.stringify({jsonrpc:'2.0',method:'cf.report.batch',id:'first',params});
  peer.ws.send(raw);
  await until(()=>frames(peer).some(f=>f.id==='first'));
  const ack=frames(peer).find(f=>f.id==='first').result;
  assert.equal(ack.durableThrough,1);
  const read=()=>readMonitorTelemetry(h.db,'node-a',{from:at-1000,to:at+10000});
  const before=await read();
  const state=await h.db.prepare("SELECT state FROM monitor_telemetry_nodes WHERE server_id='node-a'").first();
  assert.equal(before.coverage.sampleCount,2);
  assert.equal(before.traffic.totalRx,'1');
  await h.control('reconstruct');
  peer.ws.send(raw.replace('"id":"first"','"id":"replay"'));
  await until(()=>frames(peer).some(f=>f.id==='replay'));
  assert.deepEqual(frames(peer).find(f=>f.id==='replay').result,ack);
  assert.deepEqual(await read(),before);
  assert.deepEqual(await h.db.prepare("SELECT state FROM monitor_telemetry_nodes WHERE server_id='node-a'").first(),state);
  send(peer,'cf.report.batch',{...params,sequence:3},'gap');
  await until(()=>frames(peer).some(f=>f.id==='gap'));
  assert.equal(frames(peer).find(f=>f.id==='gap').error.message,'monitor_sequence_gap expectedSequence=2');
  send(peer,'cf.report.batch',{...params,sequence:2,samples:[{...params.samples[1],sampledAt:at+2000,report:{boot_id:'boot/eth',net_rx_total:102,net_tx_total:202}}]},'next');
  await until(()=>frames(peer).some(f=>f.id==='next'));
  assert.equal(frames(peer).find(f=>f.id==='next').result.durableThrough,2);
  const after=await read();
  assert.equal(after.coverage.sampleCount,3);
  assert.equal(after.traffic.totalRx,'2');
  assert.equal((await h.db.prepare('SELECT COUNT(*) n FROM monitor_telemetry_receipts').first()).n,2);
});

test('agent authorization scheduling preserves an earlier shared alarm',async t=>{
  const h=await createMonitorRuntimeFixture(t),peer=await h.socket();
  assert.equal(peer.status,101);
  const original=(await h.snapshot()).alarm,earlier=Date.now()+10000;
  assert.ok(earlier<original);
  await h.control('setAlarm',{at:earlier});
  await h.control('scheduleAlarm');
  assert.equal((await h.snapshot()).alarm,earlier,'agent leases must not postpone other shared alarm work');
});

test('legacy text heartbeat and native authorization still share the existing alarm',async t=>{
  const h=await createMonitorRuntimeFixture(t),legacy=await h.socket('/update'),native=await h.socket('/api/agent/ws','node-b');
  assert.equal(legacy.status,101);
  assert.equal(native.status,101);
  legacy.ws.send('{"type":"ping"}');
  await until(()=>frames(legacy).some(f=>f.type==='pong'),'legacy text heartbeat');
  await h.control('alarm');
  send(native,'hello',{hostname:'after-shared-alarm'});
  await until(async()=>(await h.snapshot()).inputs.some(([id,v])=>id==='node-b'&&v.facts?.hostname==='after-shared-alarm'));
  legacy.ws.send('{"type":"ping"}');
  await until(()=>frames(legacy).filter(f=>f.type==='pong').length===2,'legacy heartbeat after shared alarm');
  assert.equal(legacy.ws.readyState,1);
  assert.equal(native.ws.readyState,1);
});

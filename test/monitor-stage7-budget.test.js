import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonitorRuntimeFixture, frames, send, until } from './fixtures/monitor-runtime.mjs';
import { ensureLatencyTasks } from '../src/database/latencyTasks.js';
import { prepareMonitorReporting } from '../src/services/monitorReporting.js';
import { saveSiteOptions } from '../src/utils/settings.js';
import { generateBatches } from '../scripts/probe-monitor-storage.mjs';
import { readFile } from 'node:fs/promises';
import { runStage7Budget, projectStage7Budget, measureCadencePayloads } from '../scripts/probe-monitor-stage7-budget.mjs';
import { MonitorAgentSession } from '../src/durable/MonitorAgentSession.js';

test('probe ID cache eviction preserves all IDs already resolved for the current batch', async () => {
  const probeIds = new Map(Array.from({length:4096}, (_, i) => [`p_generation_${i}`, i+1]));
  const db = {
    prepare: () => ({ run: async () => ({success:true}), bind: () => ({}) }),
    batch: async () => [{success:true}, {success:true,results:[{metric_id:'p_next',id:4097}]}]
  };
  const resolve = MonitorAgentSession.prototype.resolveProbeIds.bind({ probeIds, host:{env:{DB:db}} });
  assert.deepEqual(await resolve(['p_generation_0','p_next']),new Map([['p_generation_0',1],['p_next',4097]]));
  assert.equal(probeIds.size,4096);
});

function toAgentBatchParams(batch, stream = 's3-hotpath-stream', timeOffsetMs = 0) {
  return {
    ...batch.params,
    stream,
    samples: batch.params.samples.map(s => ({
      ...s,
      sampledAt: s.sampledAt + timeOffsetMs,
      report: {
        ...s.report,
        net_rx_total: BigInt(s.report.net_rx_total),
        net_tx_total: BigInt(s.report.net_tx_total)
      }
    })),
    probes: batch.params.probes.map(p => ({ ...p, sampledAt: p.sampledAt + timeOffsetMs })),
    clock: { ...batch.params.clock, local_ts: batch.params.clock.local_ts + timeOffsetMs }
  };
}

function serializeRpcWithBigInt(message) {
  return JSON.stringify(message, (_, value) => (typeof value === 'bigint' ? `__BIGINT_${value}__` : value))
    .replace(/"__BIGINT_(\d+)__"/g, '$1');
}

test('Task 7 S3 hot-path audit: steady-state cf.report.batch eliminates duplicate catalog/probe-id/unconfigured-traffic queries while preserving traffic alerts and CAS guards', async t => {
  const deliveries = [];
  const h = await createMonitorRuntimeFixture(t, {
    seed: false,
    outboundService(request) {
      deliveries.push(request.url);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
  });

  const baseSettings = {
    jwt_secret: 's'.repeat(64),
    wss_report_enabled: 'true',
    terminal_enabled: 'false',
    is_public: 'true',
    custom_ct: '',
    custom_cu: '',
    custom_cm: '',
    custom_bd: '',
    node_1: '',
    node_2: '',
    node_3: '',
    node_4: '',
    extra_ping_nodes: [1, 2, 3, 4].map(i => ({
      id: `p_task_${i}`,
      name: `Task ${i}`,
      target: `198.51.100.${i}:443`
    }))
  };
  await saveSiteOptions(h.db, baseSettings);
  const seededDoc = await ensureLatencyTasks(h.db, baseSettings);
  // Ensure assignedAt covers deterministic START timestamps from generateBatches
  const patchedDoc = {
    ...seededDoc,
    monitorAssignments: seededDoc.monitorAssignments.map(a => ({ ...a, assignedAt: 0 }))
  };
  const docSerialized = JSON.stringify(patchedDoc);
  await h.db.prepare("UPDATE settings SET value = ? WHERE key = 'latency_tasks:document:000000000'").bind(docSerialized).run();
  await prepareMonitorReporting(h.db, 'node-a', {
    collect_interval: 2,
    report_interval: 60,
    wss_report_interval: 2,
    reset_day: 1,
    connection_mode: 'auto'
  }, 'eth0').run();

  const batches = generateBatches(1, 5);
  const timeOffsetMs = Date.now() - batches[4].params.clock.local_ts - 60000;
  const peer = await h.socket('/api/agent/ws', 'node-a');
  assert.equal(peer.status, 101);
  send(peer, 'cf.capabilities', {
    version: 1,
    supports: [
      { method: 'cf.report.batch', version: 1 },
      { method: 'cf.ping.tasks', version: 1 },
      { method: 'cf.reporting.configure', version: 1 },
      { method: 'cf.ssh.events', version: 1 }
    ]
  }, 'cap-1');
  await until(() => frames(peer).some(f => f.id === 'cap-1'));
  await until(() => frames(peer).some(f => f.method === 'cf.reporting.configure'));

  // Batch 1 warms up stream admission & node state row
  peer.ws.send(serializeRpcWithBigInt({
    jsonrpc: '2.0',
    id: 'b-1',
    method: 'cf.report.batch',
    params: toAgentBatchParams(batches[0], 's3-hotpath-stream', timeOffsetMs)
  }));
  await until(() => frames(peer).some(f => f.id === 'b-1' && f.result?.durableThrough === 1));
  await h.control('drain', { serverId: 'node-a' });

  // Batch 2 is steady-state within young lease (<30s) and without traffic_limit configured
  const beforeSteady = (await h.snapshot()).counts;
  peer.ws.send(serializeRpcWithBigInt({
    jsonrpc: '2.0',
    id: 'b-2',
    method: 'cf.report.batch',
    params: toAgentBatchParams(batches[1], 's3-hotpath-stream', timeOffsetMs)
  }));
  await until(() => frames(peer).some(f => f.id === 'b-2' && f.result?.durableThrough === 2));
  await h.control('drain', { serverId: 'node-a' });
  const afterSteady = (await h.snapshot()).counts;

  const steadyDbCalls = afterSteady.dbCalls - beforeSteady.dbCalls;
  const steadyRowsRead = afterSteady.dbRowsRead - beforeSteady.dbRowsRead;
  const steadyRowsWritten = afterSteady.dbRowsWritten - beforeSteady.dbRowsWritten;

  // Steady-state batch must only execute 34 dbCalls (2 in batchSession + 32 in recordMonitorBatch + 0 in evaluateTraffic),
  // saving 6 redundant dbCalls and 25 redundant rows_read (from 40 dbCalls / 75 rows_read down to 34 dbCalls / 50 rows_read)
  assert.equal(steadyRowsWritten, 3);
  assert.equal(steadyDbCalls, 34, `expected 34 steady-state dbCalls after pure-waste deduplication, got ${steadyDbCalls} (rowsRead=${steadyRowsRead})`);
  assert.equal(steadyRowsRead, 50, `expected 50 steady-state rows_read after pure-waste deduplication, got ${steadyRowsRead}`);

  // Contract check: configuring traffic_limit in D1 must immediately evaluate and fire traffic alerts on the next batch without reconnecting!
  await h.db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES('notification_config', ?)").bind(JSON.stringify({
    schema: 1,
    revision: 1,
    timezone: 'UTC',
    language: 'en',
    channels: [{
      id: 'tg',
      name: 'TG',
      type: 'telegram',
      enabled: true,
      config: { chatId: '123' },
      secrets: { botToken: '123456:ABCDEF' },
      template: '{{event}} {{message}}'
    }],
    rules: [{
      id: 'traffic-rule',
      name: 'Traffic',
      type: 'traffic',
      enabled: true,
      scope: { mode: 'all', serverIds: [] },
      targetIds: ['tg'],
      options: { threshold: 1 }
    }]
  })).run();
  // Set tiny traffic limit (0.00001 GB ~= 10.7 KB) so cumulative batch delta (~45 KB/batch) exceeds 1% threshold immediately
  await h.db.prepare("UPDATE servers SET traffic_limit = '0.00001', traffic_calc_type = 'total' WHERE id = 'node-a'").run();

  const beforeAlertBatch = (await h.snapshot()).counts;
  peer.ws.send(serializeRpcWithBigInt({
    jsonrpc: '2.0',
    id: 'b-3',
    method: 'cf.report.batch',
    params: toAgentBatchParams(batches[2], 's3-hotpath-stream', timeOffsetMs)
  }));
  await until(() => frames(peer).some(f => f.id === 'b-3' && f.result?.durableThrough === 3));
  await h.control('drain', { serverId: 'node-a' });
  await until(() => deliveries.length > 0, 'traffic alert webhook delivery');
  const afterAlertBatch = (await h.snapshot()).counts;
  assert.ok(afterAlertBatch.dbCalls - beforeAlertBatch.dbCalls > steadyDbCalls, 'configured traffic_limit must run evaluateTrafficAlert');
});

test('Task 7 S3 cadence candidates measure gzip rather than assuming linear compression', async () => {
  const samples=await measureCadencePayloads();
  assert.deepEqual(samples.map(s=>s.seconds),[60,90,120,180]);
  assert.equal(samples[0].wireRawBytes,11366);
  assert.equal(samples[0].bookedRawBytes,11906);
  for(const sample of samples) {
    assert.equal(sample.samples,180);
    assert.equal(sample.probes,24);
    assert.equal(sample.batches*sample.seconds,360);
    assert.equal(sample.fragmentsPerBatch,1);
    assert.equal(sample.networkFacts,179);
    assert.equal(sample.crossBatchNetworkFacts,sample.batches-1);
    assert.ok(sample.rawBytesPerBatch>0);
    assert.ok(sample.receiptBytesPerBatch>0);
  }
});

test('Task 7 S3 full product accounting keeps measured boundaries, free overruns and decision arithmetic', {timeout:900000}, async () => {
  // Reuse an explicitly supplied probe from this candidate; normal runs exercise the probe themselves.
  const report=process.env.CFSM_S3_BUDGET_REPORT
    ? JSON.parse(await readFile(process.env.CFSM_S3_BUDGET_REPORT,'utf8')) : await runStage7Budget();
  assert.match(report.runtime,/^v22\./);
  assert.deepEqual(report.measuredLocal.scenarios.map(s=>s.nodes),[20,100]);
  assert.deepEqual(projectStage7Budget(report.measuredLocal).decisionMatrix,report.decisionMatrix);
  const {denseHistory}=report.measuredLocal;
  assert.deepEqual([denseHistory.seeded.stats.raw.rows,denseHistory.seeded.stats.rollups.rows],[1560,553]);
  assert.equal(denseHistory.day.status,200);
  assert.equal(denseHistory.day.coverage.rawAvailable,true);
  assert.equal(denseHistory.day.coverage.sampleCount,43200);
  assert.equal(denseHistory.day.rawQueries[0].resultRows,1440);
  assert.equal(denseHistory.archived.coverage.rawAvailable,false);
  assert.equal(denseHistory.archived.rollupQueries[0].resultRows,552);
  assert.equal(denseHistory.archived.rawQueries[0].resultRows,0);
  assert.ok(denseHistory.archived.rawQueries[0].rowsRead>0,'retained raw rows scanned but filtered out');
  assert.equal(denseHistory.month.rollupQueries[0].resultRows,552);
  assert.equal(denseHistory.month.status,200);
  assert.equal(denseHistory.shorter.status,200);
  assert.equal(denseHistory.month.coverage.firstAvailableAt,denseHistory.month.from);
  assert.equal(denseHistory.month.coverage.lastAvailableAt,denseHistory.month.to-2001);
  assert.equal(denseHistory.month.coverage.sampleCount,1038600);
  assert.equal(denseHistory.month.coverage.probeCount,138480);
  assert.equal(denseHistory.month.metricsPoints,577);
  assert.equal(denseHistory.month.firstMetric.minutes,60);
  assert.equal(Object.values(denseHistory.month.attempts).length,4);
  for(const local of report.measuredLocal.scenarios) {
    const {nodes,sections}=local;
    for(const key of ['handshake','firstBatch','steadyBatch','steadyBatchRepeat','wsReplay','httpReplay','liveStart',
      'sharedAlarm','localReconstruction','idleJointCycle','activeJointCycle','viewerAttach','viewerDetach','compatRefresh','publicSnapshot',
      'hourlyCron','history24h','history30d','minuteCron','configuredResourceCron','v2Reconnect','v2CorrectionLookup',
      'v2FreshBatch','v2FreshBatchWithCorrection','sshEventAndDelivery','standardMinute','mixedLegacyUpdate','mixedLegacySocket']) {
      const measured=sections[key];assert.ok(measured,key);
      assert.equal(measured.dbCalls,measured.worker.dbCalls+measured.durableObject.dbCalls,key);
      assert.equal(measured.rowsRead,measured.worker.dbRowsRead+measured.durableObject.dbRowsRead,key);
      assert.equal(measured.rowsWritten,measured.worker.dbRowsWritten+measured.durableObject.dbRowsWritten,key);
      for(const value of [measured.dbCalls,measured.rowsRead,measured.rowsWritten])assert.ok(Number.isFinite(value)&&value>=0,key);
    }
    assert.equal(sections.steadyBatchRepeat.dbCalls/nodes,34);
    assert.equal(sections.steadyBatchRepeat.rowsRead/nodes,nodes===20?50:52);
    assert.equal(sections.steadyBatchRepeat.rowsWritten/nodes,3);
    assert.equal(sections.wsReplay.rowsWritten+sections.httpReplay.rowsWritten,0);
    assert.deepEqual(sections.wsReplay.details.ack,sections.httpReplay.details.ack);
    for(const key of ['idleJointCycle','activeJointCycle']) {
      assert.equal(sections[key].details.seconds,120);
      assert.equal(sections[key].details.alarms,4);
      assert.equal(sections[key].details.batches,2*nodes);
    }
    assert.equal(sections.idleJointCycle.rowsWritten,6*nodes);
    assert.equal(sections.activeJointCycle.rowsWritten,8*nodes);
    assert.equal(sections.v2FreshBatch.rowsWritten,3);
    assert.equal(sections.v2FreshBatch.dbCalls,35);
    assert.equal(sections.v2FreshBatch.rowsRead,sections.steadyBatchRepeat.rowsRead/nodes);
    assert.equal(sections.v2CorrectionLookup.dbCalls-sections.wsReplay.dbCalls,1);
    assert.equal(sections.v2CorrectionLookup.rowsRead-sections.wsReplay.rowsRead,0);
    assert.equal(sections.v2FreshBatchWithCorrection.details.controlVersion,2);
    assert.equal(sections.v2FreshBatchWithCorrection.details.action,'prepare');
    assert.equal(local.payloadWindow.catalogActiveSeenPreserved,true);
    assert.equal(sections.hourlyCron.details.removedFragments,nodes===20?1200:2400);
    assert.equal(sections.hourlyCron.details.remainingFragments,nodes===20?0:3600);
    const hourly=sections.hourlyCron.details.costByPath;
    assert.equal(hourly.terminalCleanup.rowsWritten,2);
    assert.ok(hourly.loginCleanup.rowsWritten>=2);
    for(const key of ['rowsRead','rowsWritten']){
      assert.equal(Object.values(hourly).reduce((n,part)=>n+part[key],0),sections.hourlyCron[key]);
    }
    assert.equal(sections.mixedLegacySocket.details.standardLegacyAgents,1);
    assert.equal(sections.mixedLegacySocket.details.hibernatableMonitorAgents,nodes-1);
    assert.equal(sections.mixedLegacySocket.details.canHibernate,false);
    assert.equal(sections.viewerAttach.details.standardCompatViewers,1);
    assert.equal(sections.viewerAttach.details.compatTimerActive,true);
    assert.equal(sections.viewerDetach.details.standardCompatViewers,0);
    assert.ok(local.rawPlan.some(p=>p.includes('USING PRIMARY KEY')));
    assert.ok(local.rollupPlan.some(p=>p.includes('USING PRIMARY KEY')));
    assert.ok(local.filesAfterIngest.sqlite>0);
    const projected=report.extrapolatedFormula.scenarios.find(s=>s.nodes===nodes);
    assert.equal(projected.ingestOnlyWrites,nodes*1440*3);
    assert.equal(projected.theoreticalWritesIdle,nodes*(5760+48));
    assert.equal(projected.storageSteadyState,null);
    assert.equal(projected.idle.durationGBSeconds,null);
    assert.equal(projected.active.durationGBSeconds,10800);
    assert.equal(projected.active.durationOfficialExampleGBSeconds,11059.2);
    assert.equal(projected.idle.alarmInvocations,2880);
    assert.equal(projected.active.meteringBoundary.doSqliteRowsWritten,null);
    assert.equal(projected.idle.backlogPerHour,nodes===20?0:3600);
    assert.ok(projected.horizons.every((h,i,all)=>!i||h.bytes>all[i-1].bytes));
    assert.equal(projected.free.idle.rowsWritten.pass,false);
    assert.equal(projected.free.idle.rowsRead.pass,false);
    assert.equal(projected.free.active.doRequestUnits.pass,nodes===20);
    assert.equal(projected.free.idle.storageBytes.pass,false);
    assert.equal(projected.free.active.durationGBSeconds.pass,false);
    for(const day of [projected.idle,projected.active]){
      assert.equal(day.workerInvocations.minuteInvocations,1440);
      assert.equal(day.workerInvocations.hourlyInvocations,24);
      assert.equal(day.workerRequests,Object.values(day.workerInvocations).reduce((n,count)=>n+count,0));
      assert.equal(day.framesByPath.handshake,6*nodes);
      assert.equal(day.framesByPath.reconstruction,2*nodes);
      assert.equal(day.framesByPath.sshEventsAndReplays,2*nodes);
      assert.equal(day.incomingFrames,Object.values(day.framesByPath).reduce((n,count)=>n+count,0));
      assert.equal(day.doRequestUnits,Math.ceil(Object.values(day.doRequests).reduce((n,count)=>n+count,0)));
      assert.equal(day.hourlyCosts.loginWritesAtEventRate,hourly.loginCleanup.rowsWritten*nodes);
      assert.equal(day.hourlyCosts.expiredTerminalAuditRowsPerDay,null);
      assert.equal(day.hourlyCosts.expiredTerminalAuthSessionsPerDay,null);
    }
    const matrix=report.decisionMatrix.find(s=>s.nodes===nodes);
    assert.equal(matrix.C.storageSteadyState,null);
    assert.equal(matrix.C.writeOnlyIdealMatureNodes,13);
    assert.ok(matrix.C.daysToExceed400MB[10]>matrix.C.daysToExceed400MB[12]);
    for(const choice of matrix.A) {
      assert.equal(choice.idle.receiptDeletionWrites,nodes*86400/choice.seconds);
      assert.equal(choice.localSamples,choice.seconds/2);
      assert.equal(choice.receiptDays,2);
      assert.ok(choice.status.includes('decision-only'));
      const payload=report.measuredLocal.cadencePayloads.find(s=>s.seconds===choice.seconds);
      const {rollupPerNodeHour,nodeBytes}=projected.batchRates;
      assert.equal(choice.idle.storageBytes,Math.ceil(choice.idle.batches*(2*payload.receiptBytesPerBatch+
        7*payload.rawBytesPerBatch)+23*nodes*24*rollupPerNodeHour+nodeBytes));
    }
    assert.equal(matrix.B.monthly.d1RowsWritten,matrix.B.daily.rowsWritten*30);
    assert.equal(matrix.B.daily.receiptDeletionWrites,nodes*1440);
    assert.ok(matrix.B.unpriced.length>0);
    assert.equal(matrix.B.minimumCronChunks,nodes===20?10:50);
  }
  assert.deepEqual(report.s2AndS3OptimizationDiffs.s2.dbCalls,[8,7]);
  assert.deepEqual(report.s2AndS3OptimizationDiffs.s2.rowsRead,[281,221]);
  assert.equal(report.pendingCloud24hGate.status,'pending');
});

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBatches, writeStorageReport } from './probe-monitor-storage.mjs';
import { createMonitorRuntimeFixture, frames, send } from '../test/fixtures/monitor-runtime.mjs';
import { ensureLatencyTasks } from '../src/database/latencyTasks.js';
import { getMonitorCompatIds } from '../src/database/monitorCompatIds.js';
import { prepareMonitorReporting } from '../src/services/monitorReporting.js';
import { monitorReceiptText, packMonitorBucket, unpackMonitorBucket, compressMonitorBytes, monitorBytes, parseMonitorBatch } from '../src/shared/monitorTelemetry.js';
import { generateToken } from '../src/middleware/auth.js';
import { saveSiteOptions } from '../src/utils/settings.js';
import { aggregateMinuteSamples, reduceNetworkMark } from '../src/services/monitorStatistics.js';
import { ensureMonitorTelemetrySchema } from '../src/database/monitorTelemetry.js';

const DAY = 86400000, HOUR = 3600000, CAPACITY = 2400;
const MINUTE = 60000;
const TARGET = { workerRequests:80000, doRequestUnits:80000, rowsWritten:80000, rowsRead:4000000, durationGBSeconds:10400, storageBytes:400000000 };
const SOURCES = {
  workers:'https://developers.cloudflare.com/workers/platform/pricing/',
  durableObjects:'https://developers.cloudflare.com/durable-objects/platform/pricing/',
  d1:'https://developers.cloudflare.com/d1/platform/pricing/'
};
const SUPPORTS = ['cf.report.batch','cf.ping.tasks','cf.reporting.configure','cf.ssh.events'].map(method=>({method,version:1}));
const SETTINGS = {jwt_secret:'s'.repeat(64),is_public:'true',wss_report_enabled:'true',terminal_enabled:'false',
  custom_ct:'',custom_cu:'',custom_cm:'',custom_bd:'',node_1:'',node_2:'',node_3:'',node_4:'',
  extra_ping_nodes: Array.from({length:4},(_,i)=>({id:'p_task_'+(i+1),name:'Probe '+(i+1),target:'192.0.2.'+(i+1)+':443'}))};
const OUT = fileURLToPath(new URL('../.planning/2026-11-20-monitor-theme-api/protocol-migration-stage7-20261129/evidence/S3-final-budget-accounting.json',import.meta.url));

async function waitFor(read, description) {
  for(let i=0;i<900;i++){
    const value=await read();
    if(value)return value;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw new Error('Timed out waiting for '+description);
}
const response = (peer,id) => waitFor(()=>frames(peer).find(frame=>frame.id===id),id);
const drain = (h,serverIds) => h.control('budgetDrain',{serverIds});
const meter = async h => ({
  durableObject:(await h.control('meter')).counts,
  worker:await (await h.fetch('/test/budget-worker-meter')).json()
});
function meterDelta(before,after) {
  const delta=Object.fromEntries(Object.keys(after).map(scope=>[scope,Object.fromEntries(Object.entries(after[scope]).map(([key,value])=>[key,value-before[scope][key]]))]));
  return {...delta,dbCalls:delta.durableObject.dbCalls+delta.worker.dbCalls,
    rowsRead:delta.durableObject.dbRowsRead+delta.worker.dbRowsRead,
    rowsWritten:delta.durableObject.dbRowsWritten+delta.worker.dbRowsWritten};
}
const workerSql = async (h, method = 'GET') => (await h.fetch('/test/budget-worker-sql',{method})).json();
function sqlTotals(rows) {
  return {statements:rows.length,rowsRead:rows.reduce((n,r)=>n+r.rowsRead,0),rowsWritten:rows.reduce((n,r)=>n+r.rowsWritten,0)};
}

function shiftedParams(input, offset, sequence=input.sequence) {
  return {...input,stream:'s3-budget',sequence,
    samples:input.samples.map(s=>({...s,sampledAt:s.sampledAt+offset})),
    probes:input.probes.map(p=>({...p,sampledAt:p.sampledAt+offset})),
    clock:{...input.clock,local_ts:input.clock.local_ts+offset}};
}
const rawBatch = (params,id) => JSON.stringify({jsonrpc:'2.0',method:'cf.report.batch',id,params});

function bookSamples(samples, previous) {
  let mark=previous;
  const booked=samples.map(sample=>{
    const result=reduceNetworkMark(mark,sample);
    mark=result.mark;
    return {...sample,network:result.network};
  });
  return {booked,mark};
}

async function seed(h,ids) {
  await saveSiteOptions(h.db,SETTINGS);
  const doc=await ensureLatencyTasks(h.db,SETTINGS);
  const serialized=JSON.stringify({...doc,monitorAssignments:doc.monitorAssignments.map(period=>({...period,assignedAt:0}))});
  const header=await h.db.prepare("SELECT value FROM settings WHERE key='latency_tasks'").first('value');
  if(JSON.parse(header).chunked) {
    const fragments=await h.db.prepare("SELECT key,value FROM settings WHERE key GLOB 'latency_tasks:active:*' OR key GLOB 'latency_tasks:seen:*' ORDER BY key").all();
    const existing=(await h.db.prepare("SELECT key FROM settings WHERE key GLOB 'latency_tasks:document:*' ORDER BY key").all()).results;
    // Only backdate assignment periods; retain the production active/seen SQL-filter fragments.
    const chunkSize=32768;
    const chunks=Array.from({length:Math.ceil(serialized.length/chunkSize)},(_,i)=>serialized.slice(i*chunkSize,(i+1)*chunkSize));
    await h.db.batch([...existing.map(({key})=>h.db.prepare('DELETE FROM settings WHERE key=?').bind(key)),
      ...chunks.map((value,i)=>h.db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind('latency_tasks:document:'+String(i).padStart(9,'0'),value))]);
    assert.deepEqual((await h.db.prepare("SELECT key,value FROM settings WHERE key GLOB 'latency_tasks:active:*' OR key GLOB 'latency_tasks:seen:*' ORDER BY key").all()).results,fragments.results);
    assert.ok(fragments.results.some(row=>row.key.includes(':active:')));
    assert.ok(fragments.results.some(row=>row.key.includes(':seen:')));
  } else await h.db.prepare("UPDATE settings SET value=? WHERE key='latency_tasks'").bind(serialized).run();
  await h.db.batch(ids.map(id=>prepareMonitorReporting(h.db,id,{
    collect_interval:2,report_interval:60,wss_report_interval:2,reset_day:1,connection_mode:'auto'
  },'eth0')));
}

async function connect(h, id, reportingV2) {
  const peer=await h.socket('/api/agent/ws',id,reportingV2 ? {'X-CFSM-Reporting-Version':'2'} : {});
  assert.equal(peer.status,101,id);
  assert.equal(peer.headers['x-cfsm-reporting-version'],reportingV2 ? '2' : undefined);
  send(peer,'cf.capabilities',{version:1,supports:SUPPORTS},'caps');
  assert.deepEqual((await response(peer,'caps')).result?.accepted,SUPPORTS);
  peer.acknowledged=new Set();
  for(const method of ['cf.ping.tasks','cf.reporting.configure']) {
    const job=await waitFor(()=>frames(peer).find(f=>f.method===method),method);
    peer.acknowledged.add(job.id);
    peer.ws.send(JSON.stringify({jsonrpc:'2.0',id:job.id,result:{version:1,revision:job.params.revision,persisted:true,
      ...(method==='cf.ping.tasks'?{taskCount:job.params.tasks.length}:{correctionApplied:false})}}));
  }
  return peer;
}
function acknowledgeOffers(peers) {
  let count=0;
  for(const peer of peers)for(const job of frames(peer).filter(f=>['cf.ping.tasks','cf.reporting.configure'].includes(f.method) && f.params.version===1)) {
    if(peer.acknowledged.has(job.id))continue;
    peer.acknowledged.add(job.id);count++;
    peer.ws.send(JSON.stringify({jsonrpc:'2.0',id:job.id,result:{version:1,revision:job.params.revision,persisted:true,
      ...(job.method==='cf.ping.tasks'?{taskCount:job.params.tasks.length}:{correctionApplied:false})}}));
  }
  return count;
}
async function wsBatch(peer,params,id) {
  peer.ws.send(rawBatch(params,id));
  const reply=await response(peer,id);
  assert.equal(reply.result?.durableThrough,params.sequence,JSON.stringify(reply.error));
  return reply.result;
}
async function httpReplay(h,id,params) {
  const res=await h.fetch('/api/agent/cf-report',{method:'POST',headers:{Authorization:'Bearer '+h.nodes[id].token},body:rawBatch(params,'http-replay')});
  const reply=await res.json();
  assert.equal(res.status,200,JSON.stringify(reply.error));
  return reply.result;
}
async function rowCount(db,table) {
  return (await db.prepare('SELECT COUNT(*) AS n FROM '+table).first()).n;
}

async function files(directory) {
  const total={sqlite:0,wal:0,other:0};
  for(const entry of await readdir(directory,{withFileTypes:true})) {
    const path=join(directory,entry.name);
    if(entry.isDirectory()) {
      const child=await files(path);
      for(const key of Object.keys(total))total[key]+=child[key];
    } else if(entry.isFile()) {
      const part=/\.sqlite(?:3)?$/.test(entry.name)?'sqlite':/-wal$/.test(entry.name)?'wal':'other';
      total[part]+=(await stat(path)).size;
    }
  }
  return total;
}
async function footprint(db) {
  const items=[['receipts','monitor_telemetry_receipts','length(CAST(params AS BLOB))+length(CAST(ack AS BLOB))'],
    ['raw','monitor_telemetry_buckets','length(payload)'],['rollups','monitor_telemetry_rollups','length(payload)'],
    ['nodes','monitor_telemetry_nodes','length(CAST(state AS BLOB))']];
  return Object.fromEntries(await Promise.all(items.map(async ([key,table,size])=>[key,
    await db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM('+size+'),0) AS bytes FROM '+table).first()])));
}

async function seedAgedHistory(db,ids,timestamp,rawTemplate) {
  const insert=db.prepare(`INSERT INTO monitor_telemetry_buckets
    (server_id,token_version,stream,sequence,part,bucket_start,min_ts,max_ts,payload) VALUES(?,1,'retention-fixture',?,?,?,?,?,?)`);
  const rollup=db.prepare("INSERT INTO monitor_telemetry_rollups(server_id,hour_start,revision,payload) VALUES(?,?,1,?)");
  const statements=[];
  for(let minute=0;minute<60;minute++){
    const at=timestamp+minute*60000;
    const shift=at-rawTemplate.samples[0].sampledAt;
    const samples=rawTemplate.samples.map(s=>({...s,sampledAt:s.sampledAt+shift}));
    const probes=rawTemplate.probes.map(p=>({...p,sampledAt:p.sampledAt+shift}));
    const fragments=await packMonitorBucket(samples,probes);
    for(const id of ids)for(let part=0;part<fragments.length;part++)statements.push(insert.bind(id,minute+1,part,at,at,at+58000,fragments[part]));
  }
  const empty=(await packMonitorBucket([],[]))[0];
  for(const id of ids)statements.push(rollup.bind(id,timestamp-24*DAY,empty));
  for(let i=0;i<statements.length;i+=50)await db.batch(statements.slice(i,i+50));
}

export async function measureDenseHistory(onProgress) {
  const progress=(phase,details={})=>onProgress?.({section:'denseHistory',phase,...details});
  const node='history-fixture',other='history-neighbor';
  progress('fixtureStarting');
  const h=await createMonitorRuntimeFixture(null,{nodeIds:[node,other],seed:false,budget:true});
  try {
    progress('fixtureReady');
    await seed(h,[node,other]);
    await ensureMonitorTelemetrySchema(h.db);
    const asOf=Math.floor(Date.now()/HOUR)*HOUR;
    const clock=await h.fetch('/test/budget-worker-clock',{method:'POST',body:JSON.stringify({now:asOf})});
    assert.equal((await clock.json()).now,asOf);
    const id=(await getMonitorCompatIds(h.db,[node])).get(node);
    const auth={Authorization:'Bearer '+await generateToken({},SETTINGS)};
    const templates=generateBatches(1,60);
    const origin=templates[0].params.samples[0].sampledAt;
    const rawInsert=h.db.prepare(`INSERT INTO monitor_telemetry_buckets
      (server_id,token_version,stream,sequence,part,bucket_start,min_ts,max_ts,payload) VALUES(?,1,'dense-history',?,?,?,?,?,?)`);
    const archivedInsert=h.db.prepare('INSERT INTO monitor_telemetry_rollups(server_id,hour_start,revision,payload) VALUES(?,?,1,?)');
    let mark=null;
    const storeHours=async (first,last,archive)=>{
      for(let hour=first;hour<last;hour++) {
        const start=asOf+hour*HOUR, statements=[], samples=[], probes=[];
        for(let minute=0;minute<60;minute++) {
          const at=start+minute*MINUTE;
          const input=shiftedParams(templates[minute].params,start-origin,(hour+721)*60+minute+1);
          const {params}=parseMonitorBatch(rawBatch(input,'retained-history'));
          const result=bookSamples(params.samples,mark);
          mark=result.mark;
          if(archive) {
            samples.push({ts:at,...aggregateMinuteSamples(result.booked)});
            probes.push(...params.probes);
          } else {
            const parts=await packMonitorBucket(result.booked,params.probes);
            for(const [part,payload] of parts.entries()) {
              statements.push(rawInsert.bind(node,params.sequence,part,at,at,at+58000,payload));
              if(hour===-1)statements.push(rawInsert.bind(other,params.sequence,part,at,at,at+58000,payload));
            }
          }
        }
        if(archive) {
          const parts=await packMonitorBucket(samples,probes);
          assert.equal(parts.length,1);
          statements.push(archivedInsert.bind(node,start,parts[0]));
          if(hour===-169)statements.push(archivedInsert.bind(other,start,parts[0]));
        }
        for(let offset=0;offset<statements.length;offset+=50)await h.db.batch(statements.slice(offset,offset+50));
      }
    };
    progress('seedStarting',{rawMinutes:1500,archiveHours:552});
    await storeHours(-720,-168,true);
    await storeHours(-25,-24,false);
    await storeHours(-24,0,false);
    const stats=await footprint(h.db);
    progress('seedComplete',{rawRows:stats.raw.rows,rollupRows:stats.rollups.rows});

    const measure=async (from,to,query,headers)=>{
      const rawPlan=(await h.db.prepare(`EXPLAIN QUERY PLAN SELECT token_version,stream,sequence,part,payload FROM monitor_telemetry_buckets
        WHERE server_id=? AND max_ts>=? AND min_ts<? ORDER BY token_version,stream,sequence,part`).bind(node,from,to).all()).results.map(row=>row.detail);
      const rollupPlan=(await h.db.prepare(`EXPLAIN QUERY PLAN SELECT hour_start,payload FROM monitor_telemetry_rollups
        WHERE server_id=? AND hour_start>=? AND hour_start<? ORDER BY hour_start`).bind(node,Math.floor(from/HOUR)*HOUR,to).all()).results.map(row=>row.detail);
      assert.ok(rawPlan.some(line=>line.includes('USING PRIMARY KEY')));
      assert.ok(rollupPlan.some(line=>line.includes('USING PRIMARY KEY')));
      const before=await meter(h), started=performance.now();
      await workerSql(h,'POST');
      const signal=AbortSignal.timeout(120000);
      const res=query
        ? await h.fetch('/api/nodes/'+id+'/metrics?hours='+query,{headers,signal})
        : await h.fetch('/test/budget-history-core',{method:'POST',body:JSON.stringify({node,from,to}),signal});
      const body=await res.text(), wallMs=performance.now()-started;
      const sql=await workerSql(h), cost=meterDelta(before,await meter(h));
      const result=res.headers.get('Content-Type')?.includes('application/json') ? JSON.parse(body) : {message:body};
      const tier=(table)=>sql.filter(row=>row.sql.includes('FROM '+table)).map(({rowsRead,resultRows})=>({rowsRead,resultRows}));
      return {...cost,status:res.status,wallMs,bodyBytes:Buffer.byteLength(body),from,to,rawPlan,rollupPlan,
        rawQueries:tier('monitor_telemetry_buckets'),rollupQueries:tier('monitor_telemetry_rollups'),
        coverage:result.coverage??null,metricsPoints:result.metrics?.length??null,resourceHours:result.resourceHours??null,
        firstMetric:result.metrics?.[0]??null,lastMetric:result.metrics?.at(-1)??null,
        attempts:result.attempts??null,
        error:res.ok?null:result};
    };
    const day=await measure(asOf-DAY,asOf+1,24);
    progress('api24h',{status:day.status,rowsRead:day.rowsRead,wallMs:day.wallMs});
    assert.equal(day.status,200);
    assert.deepEqual([day.coverage.sampleCount,day.coverage.probeCount,day.coverage.elapsedMs,day.metricsPoints],[43200,5760,DAY,1440]);
    const month=await measure(asOf-30*DAY,asOf+1,720,auth);
    progress('api30d',{status:month.status,rowsRead:month.rowsRead,wallMs:month.wallMs});
    if(month.status!==200) {
      const response=await h.fetch('/test/budget-history-diagnosis',{method:'POST',body:JSON.stringify({id,now:asOf}),
        signal:AbortSignal.timeout(120000)});
      progress('api30dDiagnosis',{status:response.status,...await response.json()});
    }
    assert.equal(month.status,200,'dense 30-day history must succeed through the actual API');
    assert.deepEqual([month.coverage.sampleCount,month.coverage.probeCount,month.coverage.elapsedMs,month.metricsPoints],[1038600,138480,577*HOUR,577]);
    assert.deepEqual([month.coverage.firstAvailableAt,month.coverage.lastAvailableAt,month.coverage.rawAvailable],[asOf-30*DAY,asOf-2000,false]);
    const hourlySamples=templates.flatMap(batch=>batch.params.samples);
    const expectedCpu=hourlySamples.reduce((total,sample)=>total+sample.report.cpu,0)/hourlySamples.length;
    const expectedPeak=Math.max(...hourlySamples.map(sample=>sample.report.cpu));
    for(const [point,ts] of [[month.firstMetric,asOf-30*DAY],[month.lastMetric,asOf-HOUR]]) {
      assert.equal(point.ts,ts/1000);
      assert.equal(point.minutes,60);
      assert.ok(Math.abs(point.cpu-expectedCpu)<1e-10);
      assert.equal(point.cpu_max,expectedPeak);
    }
    for(const [taskId,{attempts,timeouts}] of Object.entries(month.attempts)) {
      assert.equal(attempts,577*60);
      assert.equal(timeouts,577*templates.filter(batch=>batch.params.probes[Number(taskId)-1].latencyMs<0).length);
    }
    const shorter=await measure(asOf-14*DAY,asOf+1,336,auth);
    progress('api14d',{status:shorter.status,rowsRead:shorter.rowsRead,wallMs:shorter.wallMs});
    assert.equal(shorter.status,200);
    assert.deepEqual([shorter.coverage.sampleCount,shorter.coverage.probeCount,shorter.metricsPoints],[347400,46320,193]);
    const archived=await measure(asOf-30*DAY,asOf-7*DAY);
    assert.equal(archived.status,200);
    assert.deepEqual([archived.coverage.sampleCount,archived.coverage.probeCount,archived.resourceHours],[993600,132480,552]);
    progress('archiveCore',{status:archived.status,rowsRead:archived.rowsRead,wallMs:archived.wallMs});
    return {scope:'Single-node density with a real 24h raw day, an extra retained raw hour, and all 552 archived hours. Coverage gap in the raw tier is explicit.',
      seeded:{rawMinutes:1500,archiveHours:552,otherNodeRawMinutes:60,otherNodeArchiveHours:1,stats},day,month,shorter,archived};
  } finally {await h.dispose();}
}

async function sampleScenario(nodes,onProgress) {
  const path=await mkdtemp(join(tmpdir(),'cfsm-stage7-budget-'));
  let h;
  try {
    const ids=Array.from({length:nodes},(_,i)=>'budget-'+String(i+1).padStart(3,'0'));
    h=await createMonitorRuntimeFixture(null,{nodeIds:ids,seed:false,budget:true,persistencePath:path,
      outboundService:()=>Response.json({ok:true,result:{message_id:1}})});
    await seed(h,ids);
    const wallNow=Date.now(),base=Math.floor(wallNow/60000)*60000;
    // Advance the DO-only fixture clock past wall time so automatic real alarms
    // cannot race the explicitly sampled 30/60s alarm and lease boundaries.
    await h.control('budgetClock',{now:base+2*HOUR});
    const sections={};
    async function sample(key,action) {
      const before=await meter(h);
      const details=await action();
      const result={...meterDelta(before,await meter(h)),details};
      sections[key]=result;
      onProgress?.({nodes,section:key,rowsRead:result.rowsRead,rowsWritten:result.rowsWritten});
      return result;
    }
    const peers=[];
    await sample('handshake',async()=>{
      for(const id of ids){peers.push(await connect(h,id,false));await drain(h,[id]);}
      return {connections:nodes,incomingFrames:nodes*3};
    });
    const batches=generateBatches(nodes,12), offset=base-3*60000-batches[0].params.samples[0].sampledAt;
    const params=(minute,i)=>shiftedParams(batches[minute*nodes+i].params,offset);
    for(const [minute,key] of ['firstBatch','steadyBatch','steadyBatchRepeat'].entries()) {
      await sample(key,async()=>{
        for(let i=0;i<nodes;i++){await wsBatch(peers[i],params(minute,i),key);await drain(h,[ids[i]]);}
        return {batches:nodes,samples:nodes*30,probes:nodes*4,incomingFrames:nodes};
      });
    }
    const stored=await footprint(h.db), filesAfterIngest=await files(path);
    const replayParams=params(2,0);
    const ws=await sample('wsReplay',async()=>{const ack=await wsBatch(peers[0],replayParams,'replay');await drain(h,[ids[0]]);return {ack,incomingFrames:1};});
    const http=await sample('httpReplay',async()=>({ack:await httpReplay(h,ids[0],replayParams)}));
    assert.deepEqual(ws.details.ack,http.details.ack);
    assert.equal(ws.rowsWritten+http.rowsWritten,0);

    async function liveRound(cpu,selected=peers,selectedIds=ids) {
      for(const peer of selected)send(peer,'report',{cpu});
      await waitFor(async()=>{
        const latest=new Map(await h.control('budgetLatest'));
        return selectedIds.every(id=>latest.get(id)===cpu);
      },'live round '+cpu);
      await drain(h,selectedIds);
    }
    await sample('liveStart',async()=>{await liveRound(1);return {incomingFrames:nodes};});
    const framesInCycle=[];
    for(let step=1;step<=30;step++) {
      await h.control('advance',{ms:2000});
      const before=await meter(h);await liveRound(step+1);
      framesInCycle.push({second:step*2,...meterDelta(before,await meter(h))});
    }
    const liveCycle=Object.fromEntries(['dbCalls','rowsRead','rowsWritten'].map(key=>[key,framesInCycle.reduce((sum,frame)=>sum+frame[key],0)]));
    assert.equal(liveCycle.rowsWritten,nodes,'one checkpoint per node in the 60s live-only cycle');
    await sample('sharedAlarm',async()=>{await h.control('advance',{ms:31000});await h.control('budgetAlarm');return {invocations:1};});
    await sample('localReconstruction',async()=>{
      await h.control('budgetRebuild');await h.control('advance',{ms:2000});await liveRound(41,[peers[0]],[ids[0]]);
      return {instances:1,firstFrames:1,incomingFrames:1};
    });

    // Joint cycles include batch, live checkpoint, lease alarms and control replies exactly once.
    let nextMinute=3;
    for(const active of [false,true]) {
      const key=active?'activeJointCycle':'idleJointCycle';
      await sample(key,async()=>{
        let replies=0;
        for(let second=2;second<=120;second+=2) {
          await h.control('advance',{ms:2000});
          if(active)await liveRound(100+second);
          if(second%30===0) {
            await h.control('budgetAlarm');
            replies+=acknowledgeOffers(peers);await drain(h,ids);
          }
          if(second%60===0) {
            for(let i=0;i<nodes;i++)await wsBatch(peers[i],params(nextMinute,i),key+second);
            nextMinute++;await drain(h,ids);
          }
        }
        return {seconds:120,batches:2*nodes,liveFrames:active?60*nodes:0,alarms:4,controlReplies:replies,
          incomingFrames:2*nodes+(active?60*nodes:0)+replies,viewer:false};
      });
    }

    // The entire viewer refresh traverses the shared DO compatibility path once per active interval.
    let viewer;
    await sample('viewerAttach',async()=>{
      viewer=await h.socket('/api/ws?monitor_protocol=1',null);
      assert.equal(viewer.status,101);
      await waitFor(()=>viewer.messages.length,'viewer initial frame');
      const state=await h.control('budgetTopology');
      assert.equal(state.standardCompatViewers,1);
      assert.equal(state.compatTimerActive,true);
      await drain(h,ids);
      const controlReplies=acknowledgeOffers(peers);
      await drain(h,ids);
      return {...state,controlReplies,incomingFrames:controlReplies,canHibernate:false};
    });
    await h.control('advance',{ms:11000});
    await sample('compatRefresh',async()=>{assert.equal((await h.control('budgetRefresh')).status,200);});
    await sample('viewerDetach',async()=>{
      viewer.ws.close();
      await waitFor(()=>viewer.ws.readyState===3,'viewer close');
      const state=await waitFor(async()=>{
        const topology=await h.control('budgetTopology');
        return topology.standardCompatViewers===0 ? topology : null;
      },'viewer detached');
      await drain(h,ids);
      const controlReplies=acknowledgeOffers(peers);
      await drain(h,ids);
      return {...state,controlReplies,incomingFrames:controlReplies};
    });
    await sample('publicSnapshot',async()=>{
      const res=await h.fetch('/api/nodes');
      assert.equal(res.status,200);
      await res.json();
      return {requests:1};
    });

    const node=ids[0],id=(await getMonitorCompatIds(h.db,[node])).get(node);
    const auth={Authorization:'Bearer '+await generateToken({},SETTINGS)};
    const scheduled=async cron=>{
      const res=await h.fetch('/test/budget-scheduled',{method:'POST',body:JSON.stringify({cron})});
      assert.equal(res.status,200);
      await res.json();
    };
    const old=Math.floor((wallNow-8*DAY)/HOUR)*HOUR;
    const row=await h.db.prepare('SELECT payload FROM monitor_telemetry_buckets WHERE server_id=? AND sequence=1').bind(node).first();
    const point=(await unpackMonitorBucket([new Uint8Array(row.payload)]));
    await seedAgedHistory(h.db,ids,old,point);
    const agedCount=async()=>h.db.prepare('SELECT COUNT(*) AS n FROM monitor_telemetry_buckets WHERE max_ts<?').bind(wallNow-7*DAY).first('n');
    const beforeAged=await agedCount();
    await h.db.batch([
      h.db.prepare("INSERT INTO terminal_audit(server_id,event,created_at) VALUES(?,'fixture',?)").bind(node,wallNow-40*DAY),
      h.db.prepare("INSERT INTO terminal_auth_sessions(jti,expires_at) VALUES('fixture-expired',?)").bind(Math.floor(wallNow/1000)-3600),
      h.db.prepare("INSERT INTO login_events(id,type,payload,targets,policy_revision,created_at) VALUES('fixture-expired','sshLogin','{}','[]',1,?)").bind(wallNow-8*DAY),
      h.db.prepare("INSERT INTO login_event_deliveries(delivery_key,event_id,channel_id,rules,state,updated_at) VALUES('fixture-expired','fixture-expired','fixture','[]','sent',?)").bind(wallNow-8*DAY)
    ]);
    const cron=await sample('hourlyCron',async()=>{
      await workerSql(h,'POST');
      await scheduled('0 * * * *');
      const statements=await workerSql(h);
      const after=await agedCount();
      const rolled=await h.db.prepare('SELECT COUNT(*) AS rows,COALESCE(SUM(length(payload)),0) AS bytes FROM monitor_telemetry_rollups WHERE hour_start=?').bind(old).first();
      assert.ok(rolled.rows>0);
      assert.equal(await h.db.prepare('SELECT COUNT(*) AS n FROM monitor_telemetry_rollups WHERE hour_start=?').bind(old-24*DAY).first('n'),0);
      const costs={monitorRetention:[],terminalCleanup:[],loginCleanup:[],otherHourlyWork:[]};
      for(const row of statements) {
        const group=/monitor_telemetry_(buckets|rollups)/.test(row.sql)?'monitorRetention':
          /^DELETE FROM terminal_(audit|auth_sessions)/.test(row.sql)?'terminalCleanup':
          /^(DELETE FROM|UPDATE) (login_event|ssh_event)/.test(row.sql)?'loginCleanup':'otherHourlyWork';
        costs[group].push(row);
      }
      const costByPath=Object.fromEntries(Object.entries(costs).map(([name,rows])=>[name,sqlTotals(rows)]));
      assert.equal(costByPath.terminalCleanup.rowsWritten,2);
      assert.ok(costByPath.loginCleanup.rowsWritten>=2);
      assert.equal(await rowCount(h.db,'login_events'),0);
      assert.equal(await rowCount(h.db,'login_event_deliveries'),0);
      return {seededFragments:beforeAged,removedFragments:beforeAged-after,remainingFragments:after,rolled,
        costByPath,seededCleanup:{terminalAuditRows:1,terminalAuthSessions:1,sshEvents:1,sentDeliveries:1}};
    });
    assert.ok(cron.details.removedFragments<=CAPACITY);
    await sample('history24h',async()=>{const res=await h.fetch('/api/nodes/'+id+'/metrics?hours=24');assert.equal(res.status,200);await res.json();return {hours:24};});
    await sample('history30d',async()=>{const res=await h.fetch('/api/nodes/'+id+'/metrics?hours=720',{headers:auth});assert.equal(res.status,200);await res.json();return {hours:720};});
    const rawPlan=(await h.db.prepare('EXPLAIN QUERY PLAN SELECT payload FROM monitor_telemetry_buckets WHERE server_id=? AND max_ts>=? AND min_ts<?').bind(node,wallNow-DAY,wallNow).all()).results.map(x=>x.detail);
    const rollupPlan=(await h.db.prepare('EXPLAIN QUERY PLAN SELECT payload FROM monitor_telemetry_rollups WHERE server_id=? AND hour_start>=? AND hour_start<?').bind(node,wallNow-30*DAY,wallNow).all()).results.map(x=>x.detail);
    assert.ok(rawPlan.some(x=>x.includes('USING PRIMARY KEY')));
    assert.ok(rollupPlan.some(x=>x.includes('USING PRIMARY KEY')));
    await sample('minuteCron',async()=>{await scheduled('*/1 * * * *');return {includes:['offline','resource alerts','login outbox']};});
    await h.db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('notification_config',?)").bind(JSON.stringify({
      schema:1,revision:1,timezone:'UTC',language:'en',channels:[{id:'fixture',name:'Fixture',type:'telegram',enabled:true,
        config:{chatId:'123'},secrets:{botToken:'123456:ABCDEF'},template:'{{event}} {{message}}'}],rules:[{id:'budget-resource',name:'CPU',type:'resource',enabled:true,
        scope:{mode:'all',serverIds:[]},targetIds:['fixture'],options:{metric:'cpu',threshold:80,intervalMinutes:5,mode:'average'}}]})).run();
    await sample('configuredResourceCron',async()=>{await scheduled('*/1 * * * *');return {rules:1};});

    // Isolate optional paths after measuring the baseline topology.
    const close=async peer=>{peer.ws.close();await waitFor(()=>peer.ws.readyState===3,'node close');};
    await close(peers[0]);await drain(h,[node]);
    let v2;
    await sample('v2Reconnect',async()=>{v2=await connect(h,node,true);await drain(h,[node]);return {connections:1,incomingFrames:3};});
    await sample('v2CorrectionLookup',async()=>{const p=params(2,0);await wsBatch(v2,p,'v2-replay');await drain(h,[node]);return {incomingFrames:1,operation:'no pending correction, same receipt'};});
    await sample('v2FreshBatch',async()=>{await wsBatch(v2,params(nextMinute++,0),'v2-fresh');await drain(h,[node]);return {incomingFrames:1,emptyCorrectionTable:true};});
    const admin={jti:'budget-correction-admin',exp:4102444800};
    await h.db.prepare('INSERT INTO terminal_auth_sessions(jti,expires_at) VALUES(?,?)').bind(admin.jti,admin.exp).run();
    const operation=await h.control('budgetReserveCorrection',{serverId:node,admin});
    assert.equal(operation.status,'queued');
    await sample('v2FreshBatchWithCorrection',async()=>{
      await wsBatch(v2,params(nextMinute++,0),'v2-with-correction');await drain(h,[node]);
      const job=await waitFor(()=>frames(v2).find(f=>f.params?.version===2),'actual v2 correction offer');
      assert.equal(job.params.trafficCorrection.operationId,operation.operationId);
      assert.equal(job.params.trafficCorrection.action,'prepare');
      return {incomingFrames:1,controlVersion:job.params.version,action:job.params.trafficCorrection.action};
    });
    await sample('sshEventAndDelivery',async()=>{
      await h.db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('notification_config',?)").bind(JSON.stringify({
        schema:1,revision:1,timezone:'UTC',language:'en',channels:[{id:'fixture',name:'Fixture',type:'telegram',enabled:true,config:{chatId:'123'},secrets:{botToken:'123456:ABCDEF'},template:'{{event}} {{message}}'}],
        rules:[{id:'fixture',name:'Fixture',type:'sshLogin',enabled:true,scope:{mode:'all',serverIds:[]},targetIds:['fixture'],options:{}}]})).run();
      const occurredAt=(await h.control('budgetNow')).now;
      const payload={version:1,stream:'fixture-ssh',events:[{sequence:1,occurredAt,user:'fixture',address:'192.0.2.8',method:'publickey'}],state:'watching',source:'journal'};
      send(v2,'cf.ssh.events',payload,'ssh');
      assert.equal((await response(v2,'ssh')).result?.sequence,1);
      await waitFor(async()=>await h.db.prepare("SELECT COUNT(*) AS n FROM login_event_deliveries WHERE state='sent'").first('n')===1,'SSH delivery');
      send(v2,'cf.ssh.events',payload,'ssh-replay');
      assert.equal((await response(v2,'ssh-replay')).result?.sequence,1);
      await drain(h,[node]);
      assert.equal(await rowCount(h.db,'login_events'),1);
      return {events:1,replays:1,incomingFrames:2};
    });
    await close(v2);await drain(h,[node]);
    await sample('standardMinute',async()=>{
      const peer=await h.socket('/api/agent/ws',node);
      assert.equal(peer.status,101);
      await liveRound(51,[peer],[node]);await h.control('advance',{ms:31000});await h.control('budgetAlarm');
      await liveRound(52,[peer],[node]);await h.control('advance',{ms:31000});await h.control('budgetAlarm');
      await close(peer);await drain(h,[node]);
      return {notifications:2,alarms:2,incomingFrames:2,minutePattern:'two bookends, including two lease alarms and WS upgrade/close'};
    });
    await sample('mixedLegacyUpdate',async()=>{
      const res=await h.post({id:node,metrics:{cpu:'42',timestamp:Date.now()}},node);
      assert.ok(res.ok,await res.text());
      await drain(h,[node]);
      return {cfPeers:nodes-1,legacyNode:1};
    });
    await sample('mixedLegacySocket',async()=>{
      const legacy=await h.socket('/update',node);assert.equal(legacy.status,101);
      legacy.ws.send('{"type":"ping"}');await waitFor(()=>frames(legacy).some(f=>f.type==='pong'),'mixed legacy pong');
      const state=await h.control('budgetTopology');
      assert.equal(state.standardLegacyAgents,1);assert.equal(state.hibernatableMonitorAgents,nodes-1);
      return {...state,canHibernate:false,scope:'one legacy standard socket plus remaining CF peers; no viewer'};
    });
    await drain(h,ids);
    return {nodes,sections,liveCycle:{...liveCycle,frames:framesInCycle},stored,filesAfterIngest,filesAfterMaintenance:await files(path),
      rawPlan,rollupPlan,payloadWindow:{footprintMinutes:3,jointCycleMinutes:4,distinctFullRetentionHoursPerNode:1,
        catalogActiveSeenPreserved:true,historyWindowDensity:'seven real batches per node and one seeded historical hour; query costs apply only to these returned rows'}};
  } finally {
    try {await h?.dispose();}
    finally {await rm(path,{recursive:true,force:true});}
  }
}

async function measureAlert(onProgress) {
  const h=await createMonitorRuntimeFixture(null,{nodeIds:['node-a'],seed:false,budget:true,outboundService:()=>Response.json({ok:true,result:{message_id:1}})});
  try {
    await seed(h,['node-a']);
    const peer=await connect(h,'node-a',false);
    const batches=generateBatches(1,3),now=Date.now(),offset=now-180000-batches[0].params.samples[0].sampledAt;
    for(let i=0;i<2;i++){await wsBatch(peer,shiftedParams(batches[i].params,offset),'warm-'+i);await drain(h,['node-a']);}
    await h.db.prepare("UPDATE servers SET traffic_limit='0.00001',traffic_calc_type='total' WHERE id='node-a'").run();
    await h.db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('notification_config',?)").bind(JSON.stringify({
      schema:1,revision:1,timezone:'UTC',language:'en',channels:[{id:'fixture',name:'Fixture',type:'telegram',enabled:true,config:{chatId:'123'},secrets:{botToken:'123456:ABCDEF'},template:'{{event}} {{message}}'}],
      rules:[{id:'fixture',name:'Fixture',type:'traffic',enabled:true,scope:{mode:'all',serverIds:[]},targetIds:['fixture'],options:{threshold:1}}]})).run();
    const before=await meter(h);
    await wsBatch(peer,shiftedParams(batches[2].params,offset),'alert');await drain(h,['node-a']);
    const result=meterDelta(before,await meter(h));
    onProgress?.({section:'configuredTrafficBatch',rowsRead:result.rowsRead,rowsWritten:result.rowsWritten});
    return result;
  } finally {await h.dispose();}
}

async function measureStandard() {
  const h=await createMonitorRuntimeFixture(null,{nodeIds:['node-a'],seed:false,budget:true});
  try {
    await seed(h,['node-a']);
    await h.control('budgetClock',{now:Math.floor(Date.now()/60000)*60000+2*HOUR});
    const peer=await h.socket('/api/agent/ws','node-a');assert.equal(peer.status,101);
    const before=await meter(h);
    for(let second=0;second<=60;second+=2) {
      if(second)await h.control('advance',{ms:2000});
      send(peer,'report',{cpu:second+1});
      await waitFor(async()=>new Map(await h.control('budgetLatest')).get('node-a')===second+1,'standard report');
      await drain(h,['node-a']);
      if(second && second%30===0)await h.control('budgetAlarm');
    }
    const result=meterDelta(before,await meter(h));
    assert.equal(await rowCount(h.db,'monitor_telemetry_receipts'),0);
    return {...result,details:{seconds:60,incomingFrames:31,alarms:2,nodes:1,cfExtensions:false,
      scope:'isolated standard receiver, CPU reports only; probes are not simulated, upgrade/close excluded'}};
  } finally {await h.dispose();}
}

const divide = (numerator,denominator) => denominator ? numerator/denominator : 0;
const ceil = value => Math.ceil(value);
const BATCH_INTERVALS=[60,90,120,180];

export async function measureCadencePayloads() {
  const source=generateBatches(1,6),start=source[0].params.samples[0].sampledAt;
  const samples=source.flatMap(b=>b.params.samples),probes=source.flatMap(b=>b.params.probes),results=[];
  for(const seconds of BATCH_INTERVALS) {
    let bookedRawBytes=0,wireRawBytes=0,receiptBytes=0,fragments=0,mark=null,networkFacts=0,crossBatchNetworkFacts=0;
    const count=360/seconds;
    for(let i=0;i<count;i++) {
      const inWindow=item=>item.sampledAt>=start+i*seconds*1000 && item.sampledAt<start+(i+1)*seconds*1000;
      const params={...source[0].params,sequence:i+1,samples:samples.filter(inWindow),probes:probes.filter(inWindow),
        clock:{...source[0].params.clock,local_ts:start+(i+1)*seconds*1000}};
      const parsed=parseMonitorBatch(rawBatch(params,'cadence'));
      const reduced=bookSamples(parsed.params.samples,mark);
      mark=reduced.mark;
      const parts=await packMonitorBucket(reduced.booked,parsed.params.probes);
      const decoded=await unpackMonitorBucket(parts);
      assert.equal(JSON.stringify(decoded),JSON.stringify({samples:reduced.booked,probes:parsed.params.probes}));
      assert.equal(typeof decoded.samples[0].report.net_rx_total,'string');
      networkFacts+=decoded.samples.filter(sample=>sample.network).length;
      if(i && decoded.samples[0].network)crossBatchNetworkFacts++;
      const packed=await compressMonitorBytes(monitorBytes(parsed.paramsRaw));
      assert.equal(await monitorReceiptText(packed),parsed.paramsRaw);
      wireRawBytes+=(await packMonitorBucket(params.samples,params.probes)).reduce((sum,p)=>sum+p.length,0);
      bookedRawBytes+=parts.reduce((sum,p)=>sum+p.length,0);fragments+=parts.length;
      receiptBytes+=packed.length+Buffer.byteLength(JSON.stringify({version:1,stream:params.stream,accepted:{from:i+1,to:i+1},durableThrough:i+1}));
    }
    results.push({seconds,batches:count,samples:samples.length,probes:probes.length,bookedRawBytes,wireRawBytes,networkFacts,crossBatchNetworkFacts,
      rawBytesPerBatch:bookedRawBytes/count,receiptBytesPerBatch:receiptBytes/count,fragmentsPerBatch:fragments/count,
      scope:'Product parse/counter normalization, cross-batch network booking, and gzip on six deterministic workload minutes. Wire raw bytes are comparison only. Alternate SQL/cron/control are projected.'});
  }
  return results;
}

export function projectStage7Budget(measuredLocal) {
  const variations=[];
  const scenarios=measuredLocal.scenarios.map(measured=>{
    const {nodes,sections,stored}=measured, perBatch=sections.steadyBatchRepeat;
    const writesPerBatch=perBatch.rowsWritten/nodes, readsPerBatch=perBatch.rowsRead/nodes;
    const rawPerBatch=stored.raw.bytes/(nodes*3), receiptPerBatch=stored.receipts.bytes/(nodes*3);
    const rollupPerNodeHour=divide(sections.hourlyCron.details.rolled.bytes,sections.hourlyCron.details.rolled.rows);
    const fragmentation=stored.raw.rows/(nodes*3);
    const batchRates={rawPerBatch,receiptPerBatch,rollupPerNodeHour,nodeBytes:stored.nodes.bytes,fragmentation,writesPerBatch,readsPerBatch};
    const receiptDaily=receiptPerBatch*nodes*1440,rawDaily=rawPerBatch*nodes*1440,rollupDaily=rollupPerNodeHour*nodes*24;
    const horizon=days=>ceil(receiptDaily*days+rawDaily*Math.min(days,7)+rollupDaily*Math.max(0,Math.min(days-7,23))+stored.nodes.bytes);
    const horizons=[0,1,7,8,30,90,365].map(days=>({days,bytes:horizon(days)}));
    const hourly=sections.hourlyCron.details.costByPath;
    const cronReadPerFragment=hourly.monitorRetention.rowsRead/sections.hourlyCron.details.removedFragments;
    const daily = (interval,active,receiptDays=null,scaleNodes=nodes,requiredMaintenance=false) => {
      const batches=scaleNodes*86400/interval, scale=scaleNodes/nodes;
      const cadence=measuredLocal.cadencePayloads.find(c=>c.seconds===interval);
      const fragmentsPerHour=batches*fragmentation/24;
      const maintenanceFragments=requiredMaintenance?fragmentsPerHour:Math.min(fragmentsPerHour,CAPACITY);
      const fallback=ceil(batches*.01), wsRetry=ceil(batches*.01);
      const visitor={snapshotRequests:active?1440:0,sharedRefreshes:active?8640:0,historyReads:active?24:0,adminHistoryReads:0,viewerConnections:active?1:0};
      const cron={minuteInvocations:1440,hourlyInvocations:24};
      const rates={reconnects:2*scaleNodes,reconstructionFirstFrames:2*scaleNodes,sshEventPairs:scaleNodes};
      const cycle=sections[active?'activeJointCycle':'idleJointCycle'];
      const cycleFactor=86400/cycle.details.seconds*scale;
      // Joint cycle already contains live frames, batch, half-lease alarms and control replies.
      const cycleReads=cycle.rowsRead*cycleFactor;
      const cycleWrites=cycle.rowsWritten*cycleFactor;
      const batchDifference=batches-scaleNodes*1440;
      const viewerEdges=[sections.viewerAttach,sections.viewerDetach];
      const viewerEdgeTotal=read=>visitor.viewerConnections*viewerEdges.reduce((sum,edge)=>sum+read(edge),0);
      const framesByPath={
        batches,
        live:cycle.details.liveFrames*cycleFactor,
        periodicControlReplies:cycle.details.controlReplies*cycleFactor,
        wsRetries:wsRetry,
        handshake:sections.handshake.details.incomingFrames/nodes*rates.reconnects,
        reconstruction:sections.localReconstruction.details.incomingFrames*rates.reconstructionFirstFrames,
        sshEventsAndReplays:sections.sshEventAndDelivery.details.incomingFrames*rates.sshEventPairs,
        viewerTransitions:viewerEdgeTotal(edge=>edge.details.incomingFrames)
      };
      const sum=values=>Object.values(values).reduce((total,value)=>total+value,0);
      const incomingFrames=sum(framesByPath);
      const alarmInvocations=cycle.details.alarms*86400/cycle.details.seconds;
      const maintenanceWrites=24*maintenanceFragments+24*maintenanceFragments/(3600/interval)+24*scaleNodes;
      const hourlyCosts={
        monitorReads:24*maintenanceFragments*cronReadPerFragment,
        terminalReadsAtSeedDensity:24*hourly.terminalCleanup.rowsRead,
        loginReadsAtSeedDensity:24*hourly.loginCleanup.rowsRead,
        otherHourlyReadsAtSeedDensity:24*hourly.otherHourlyWork.rowsRead,
        loginWritesAtEventRate:hourly.loginCleanup.rowsWritten*rates.sshEventPairs,
        terminalWritesPerExpiredAuditRow:1,
        terminalWritesPerExpiredAuthSession:1,
        expiredTerminalAuditRowsPerDay:null,
        expiredTerminalAuthSessionsPerDay:null,
        otherHourlyWritesPerDay:null
      };
      const retryReads=sections.httpReplay.rowsRead*fallback+sections.wsReplay.rowsRead*wsRetry;
      const reconnectReads=(sections.handshake.rowsRead/nodes)*rates.reconnects+sections.localReconstruction.rowsRead*rates.reconstructionFirstFrames;
      const history24h=measuredLocal.denseHistory.day;
      const businessReads=sections.minuteCron.rowsRead*1440+(active?
        sections.compatRefresh.rowsRead*visitor.sharedRefreshes+sections.publicSnapshot.rowsRead*visitor.snapshotRequests+
        history24h.rowsRead*visitor.historyReads:0)+viewerEdgeTotal(edge=>edge.rowsRead);
      const optionalEventReads=sections.sshEventAndDelivery.rowsRead*rates.sshEventPairs;
      const storage=receiptDays===null?null:ceil(scaleNodes*86400/interval*(
        (interval===60?receiptPerBatch:cadence.receiptBytesPerBatch)*receiptDays+
        (interval===60?rawPerBatch:cadence.rawBytesPerBatch)*7)+rollupPerNodeHour*scaleNodes*24*23+stored.nodes.bytes*scale);
      const workerInvocations={agentUpgrades:rates.reconnects,agentHttpFallback:fallback,publicSnapshots:visitor.snapshotRequests,
        publicHistory:visitor.historyReads,viewerUpgrades:viewerEdgeTotal(edge=>edge.worker.requests),...cron};
      const doRequests={wsUnits:incomingFrames/20,agentUpgradeFetches:sections.handshake.worker.doFetches/nodes*rates.reconnects,
        agentFallbackFetches:sections.httpReplay.worker.doFetches*fallback,alarmInvocations,
        cronFetches:sections.minuteCron.worker.doFetches*cron.minuteInvocations+sections.hourlyCron.worker.doFetches*cron.hourlyInvocations,
        snapshotFetches:visitor.snapshotRequests*sections.publicSnapshot.worker.doFetches,
        historyFetches:visitor.historyReads*history24h.worker.doFetches,viewerFetches:viewerEdgeTotal(edge=>edge.worker.doFetches)};
      const sites={workerRequests:ceil(sum(workerInvocations)),
        doRequestUnits:ceil(sum(doRequests)),
        rowsWritten:ceil(cycleWrites+batchDifference*writesPerBatch+maintenanceWrites+
          sections.minuteCron.rowsWritten*1440+sections.sshEventAndDelivery.rowsWritten*rates.sshEventPairs+hourlyCosts.loginWritesAtEventRate+
          viewerEdgeTotal(edge=>edge.rowsWritten)+(receiptDays===null?0:batches)),
        rowsRead:ceil(cycleReads+batchDifference*readsPerBatch+hourlyCosts.monitorReads+hourlyCosts.terminalReadsAtSeedDensity+
          hourlyCosts.loginReadsAtSeedDensity+hourlyCosts.otherHourlyReadsAtSeedDensity+
          businessReads+retryReads+reconnectReads+optionalEventReads),
        durationGBSeconds:active?10800:null,storageBytes:storage};
      const doOperations=Object.fromEntries(['gets','puts','lists','deletes','alarmReads','alarms'].map(key=>[key,
        cycle.durableObject[key]*cycleFactor+(sections.handshake.durableObject[key]/nodes)*2*scaleNodes+
        sections.localReconstruction.durableObject[key]*2*scaleNodes+
        sections.wsReplay.durableObject[key]*wsRetry+sections.httpReplay.durableObject[key]*fallback+
        batchDifference*perBatch.durableObject[key]/nodes+
        sections.minuteCron.durableObject[key]*1440+sections.sshEventAndDelivery.durableObject[key]*scaleNodes+
        visitor.sharedRefreshes*sections.compatRefresh.durableObject[key]+visitor.snapshotRequests*sections.publicSnapshot.durableObject[key]+
        visitor.historyReads*history24h.durableObject[key]+viewerEdgeTotal(edge=>edge.durableObject[key])]));
      return {...sites,batches,fragmentsPerHour,maintenanceFragments,maintenanceWrites,backlogPerHour:Math.max(0,fragmentsPerHour-CAPACITY),
        receiptDeletionWrites:receiptDays===null?0:batches,incomingFrames,alarmInvocations,visitor,doOperations,
        framesByPath,workerInvocations,doRequests,hourlyCosts,durationOfficialExampleGBSeconds:active?11059.2:null,
        components:{jointCycleReads:cycleReads,batchCadenceReadDelta:batchDifference*readsPerBatch,
          businessReads,retryReads,reconnectReads,optionalEventReads},
        meteringBoundary:{d1:'Modeled subtotal. Includes measured 24h single-node dense history and bounded hourly seed; sustained multi-node retention scans are pending.',
          doSqliteRowsRead:null,doSqliteRowsWritten:null,doStorageBytes:null,cpuMs:null,
          accountedStartupOnly:'Cold schema/ID writes from handshake are excluded from daily reconnects.',
          extraWorkload:{configuredTrafficBatchesPerDay:null,configuredResourceCronInvocationsPerDay:null,v2CorrectionOperationsPerDay:null,
            terminalSessionsPerDay:null,weeklyRotationReadsPerWeek:null,weeklyRotationWritesPerWeek:null,
            adminHistoryReadsPerDay:visitor.adminHistoryReads},
          optionalConfiguredTrafficAlert:'Multiply measuredLocal.configuredTrafficBatch delta by configured batch count.',
          optionalConfiguredResourceCron:'Replace the corresponding no-rule minuteCron invocations with configuredResourceCron.'}};
    };
    const firstOverDay = size => {let days=1;while(horizon(days)*size/nodes<=TARGET.storageBytes)days++;return days;};
    const maxWritesSupported=active=>{let size=0;while(size<100 && daily(60,active,null,size+1).rowsWritten<=TARGET.rowsWritten)size++;return size;};
    const compare = input => Object.fromEntries(Object.entries(TARGET).map(([key,limit])=>[key,{value:input[key],limit,pass:input[key]===null?null:input[key]<=limit}]));
    const idle=daily(60,false),active=daily(60,true);
    const A=BATCH_INTERVALS.slice(1).map(seconds=>{
      const idle=daily(seconds,false,2,nodes,true),active=daily(seconds,true,2,nodes,true);
      return {seconds,localSamples:seconds/2,probes:4*seconds/60,receiptDays:2,idle,active,
        idleComparison:compare(idle),activeComparison:compare(active),status:'decision-only; payload compression measured, scheduling/control/cleanup SQL assumed unchanged per batch'};
    });
    const paidDaily=daily(60,true,7,nodes,true), days=30;
    const monthly={workerRequests:paidDaily.workerRequests*days,doRequestUnits:paidDaily.doRequestUnits*days,
      d1RowsRead:paidDaily.rowsRead*days,d1RowsWritten:paidDaily.rowsWritten*days,
      doDurationGBSeconds:paidDaily.durationGBSeconds*days,doDurationOfficialExampleGBSeconds:paidDaily.durationOfficialExampleGBSeconds*days,
      d1StorageGB:paidDaily.storageBytes/1e9};
    const over=(value,included,rate,unit=1e6)=>ceil(Math.max(0,value-included)/unit)*rate;
    const pricedMonthlyUSD=5+over(monthly.workerRequests,10000000,.30)+over(monthly.doRequestUnits,1000000,.15)+
      over(monthly.d1RowsRead,25e9,.001)+over(monthly.d1RowsWritten,50e6,1)+over(monthly.doDurationGBSeconds,400000,12.5)+Math.max(0,monthly.d1StorageGB-5)*.75;
    const theoreticalWritesIdle=nodes*(1440*3+1440+48);
    const idealRollupBacklogRawBytesPerDay=ceil(idle.backlogPerHour*24*rawPerBatch);
    variations.push({nodes,A,B:{receiptDays:7,daily:paidDaily,monthly,pricedMonthlyUSD,status:'partial priced subtotal, not total invoice',
      unpriced:['Worker CPU','DO SQLite rows/storage (method counts are not billed rows)','actual D1 page/index capacity','configured notifications and dense history','shared account usage'],
      requiredFragmentsPerHour:paidDaily.fragmentsPerHour,minimumCronChunks:ceil(paidDaily.fragmentsPerHour/120)},
      C:{maxNodesByWritesIdle:maxWritesSupported(false),maxNodesByWritesActive:maxWritesSupported(true),
        writeOnlyIdealMatureNodes:Math.floor(TARGET.rowsWritten/(1440*3+1440+48)),
        daysToExceed400MB:{10:firstOverDay(10),12:firstOverDay(12)},storageSteadyState:null,
        warning:'No positive node count has a finite storage steady state with permanent receipts; reducing raw retention does not bound receipts.'}});
    return {nodes,batchRates,ingestOnlyWrites:perBatch.rowsWritten*1440,theoreticalWritesIdle,idle,active,horizons,storageSteadyState:null,
      horizonScope:'Logical payload projection with full maintenance throughput',grossNewBacklogRawBytesPerDay:idealRollupBacklogRawBytesPerDay,
      firstDayBeyondStorageTarget:firstOverDay(nodes),free:{idle:compare({...idle,storageBytes:horizon(7)}),active:compare({...active,storageBytes:horizon(7)})}};
  });
  return {extrapolatedFormula:{scenarios,targets:TARGET,assumptions:[
    '30-day illustrative month, two measured joint minutes extrapolated. Idle and active both have 2880 half-lease alarms/day; no extra sharedAlarm or liveCycle reads added.',
    'Active mode: one shared viewer refresh/10s, one REST snapshot/minute, 24 dense 24h-history requests/day and 0 public-model admin-history requests; viewers share baseline refreshes. Viewer frame egress has no request charge.',
    'One viewer attach/detach per active day. Its transient edge costs are separate from 2s report notifications and shared baseline refreshes.',
    'Two reconnects, two first frames after reconstruction, and two SSH frames (one event plus replay) per node/day. Independently 1% WS replay and 1% HTTP fallback.',
    'Workers requests include 1440 minute and 24 hourly Cron Trigger invocations under the Workers pricing Cron Trigger worked example.',
    'Default topology is all negotiated CF v1. Standard native (no CF extensions) and legacy updates/socket measures are separate and replace their CF contribution when mixing.',
    'v2 empty correction table adds one statement and zero rows per fresh batch, proven separately; nonempty operation/token/config/control paths are demand dependent.',
    'Alternate 90/120/180s compression measured on six source minutes. SQL per-batch coefficient and 60s live checkpoints/control assumed unchanged. Receipt deletion is one row/receipt lower bound excluding locator/index/CAS implementation.',
    'Maintenance writes = raw fragment deletes + one rollup upsert/node/hour + one expired rollup/node/hour. Current limited mode caps deletes at 2400/h; decision options require adequate throughput.',
    'Hourly reads separate monitor retention scan from measured terminal/login/other work at seed density. Login expiry writes use one retained SSH event/delivery pair per node/day. Terminal expiry and other variable hourly writes are additional parameters.',
    'Storage B(R)=receiptDaily*R+rawDaily*min(R,7)+rollupDaily*max(0,min(R-7,23))+nodeState. Steady values assume no cleanup backlog; exclude keys/pages/indexes, legacy and other application tables.',
    'Project duration uses 128 MiB / 1 GiB = 0.125 (10800/day). The official example uses 128 MB / 1 GB = 0.128 (11059.2/day). Both are arithmetic residency models. Idle duration, CPU, DO SQLite billed rows and storage are unknown.'
  ]},freeTier80PercentComparison:scenarios.map(({nodes,free})=>({nodes,...free})),decisionMatrix:variations};
}

export async function runStage7Budget({nodeCounts=[20,100],onProgress}={}) {
  const scenarios=[];
  for(const nodes of nodeCounts)scenarios.push(await sampleScenario(nodes,onProgress));
  const measuredLocal={scenarios,configuredTrafficBatch:await measureAlert(onProgress),standardNativeMinute:await measureStandard(),
    cadencePayloads:await measureCadencePayloads(),denseHistory:await measureDenseHistory(onProgress)};
  return {runtime:process.version,generatedAt:new Date().toISOString(),sources:SOURCES,measuredLocal,
    pricingReference:{checkedOn:'2026-12-07',method:'read-only Cloudflare official documentation search',currency:'USD',
      workers:{baseMonthly:5,requestsIncluded:10000000,requestOveragePerMillion:.30,cpuMsIncluded:30000000,cpuMsOveragePerMillion:.02},
      durableObjects:{requestsIncluded:1000000,requestOveragePerMillion:.15,durationGBSecondsIncluded:400000,durationOveragePerMillion:12.5,
        sqliteRowsReadIncluded:25e9,sqliteRowsWrittenIncluded:50e6,sqliteStorageGBIncluded:5,sqliteStorageGBMonth:.20,
        storageNote:'get/put/list/delete use hidden SQLite table; setAlarm billed one row written; local method counts are not billed rows'},
      d1:{rowsReadIncluded:25e9,rowsWrittenIncluded:50e6,storageGBIncluded:5,rowsReadOveragePerMillion:.001,rowsWrittenOveragePerMillion:1,storageGBMonth:.75},
      caveat:'Account-wide allocations; DO compute overage rounded up to million-unit billing blocks. Recheck these URLs before any purchase.'},
    historicalStage4:{source:'.planning/2026-11-20-monitor-theme-api/protocol-migration-stage4-20261124/evidence/S3-parent-final-numbers.json',
      nodes20:{day7Bytes:535796460,day30Bytes:1539266220},nodes100:{day7Bytes:2678982300,day30Bytes:7696331100},
      boundary:'Immutable Stage4 payload-rate extrapolation, not a fresh run. Current script reuses Task1 varied batches on current gzip implementation (already present in HEAD); different payload/state/samples, no claimed new compression saving.'},
    ...projectStage7Budget(measuredLocal),s2AndS3OptimizationDiffs:{
      s2:{dbCalls:[8,7],rowsRead:[281,221],dailySharedRefreshes:8640,savedRowsRead:518400},
      s3:{dbCalls:[40,34],rowsRead:[75,50],rowsWritten:[3,3],savedRowsReadPerDayAt20:720000,
        preS3Optimization:{dbCalls:40,rowsRead:75,rowsWritten:3,source:'Inherited S3 measurement recorded in STAGE7-HANDOFF-20261207.md'},
        currentCode:{dbCalls:34,rowsRead:50,rowsWritten:3,source:'measuredLocal.scenarios[0].sections.steadyBatchRepeat per batch'}}
    },pendingCloud24hGate:{
      status:'pending',requires:['approved isolated Cloudflare environment','actual hibernation and billed GB-s','Worker/DO CPU distribution','D1 billed capacity including indexes and existing data','24h mixed/active/idle workload',
        'full seven-day raw plus 23-day archived multi-node data, concurrency and backlog scan costs','DO SQLite actual billed rows and capacity','chosen receipt/retention or capacity policy']
    }};
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const denseOnly=process.argv[2]==='--dense-history';
  const destination=denseOnly?process.argv[3]:(process.argv[2] || OUT);
  const watchdog=setTimeout(()=>{
    console.error('Budget probe timed out. See last completed phase above.');
    process.exitCode=1;
    process.exit(1);
  },denseOnly?240000:900000);
  const onProgress=event=>console.log(JSON.stringify(event));
  try {
    const report=denseOnly?await measureDenseHistory(onProgress):await runStage7Budget({onProgress});
    if(destination) {
      await writeStorageReport(report,destination);
      console.log('Wrote '+destination);
    } else console.log(JSON.stringify(report,null,2));
  } finally {
    clearTimeout(watchdog);
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { resolve, join, dirname, basename } from 'node:path';
import https from 'node:https';
import net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { createMonitorRuntimeFixture, sshPolicy } from './fixtures/monitor-runtime.mjs';
import { readMonitorTelemetry } from '../src/database/monitorTelemetry.js';
import { prepareMonitorReporting } from '../src/services/monitorReporting.js';
import { generateToken } from '../src/middleware/auth.js';
import { readMonitorCorrection } from '../src/database/monitorTelemetry.js';
import { startCorrectionBrowserFixture } from './fixtures/monitor-correction-browser.mjs';
import { parseMonitorBatch } from '../src/shared/monitorTelemetry.js';
import { monitorReceiptText } from '../src/shared/monitorTelemetry.js';
import { changeLatencyTasks } from '../src/database/latencyTasks.js';
import { saveNotificationConfig } from '../src/database/notifications.js';
import { readMonitorRecoverySnapshot, assertOriginalMonitorFacts } from './helpers/monitorRecovery.js';

const agent = resolve(process.env.CFSM_MONITOR_AGENT_ROOT || '../cfsm-agent');
const go = resolve(process.env.CFSM_MONITOR_GO || '.planning/2026-11-05-agent-terminal-proposal/tools/go/bin/go.exe');
const env = { ...process.env, GOMAXPROCS: '2', GOFLAGS: '-p=1' };
function run(command, args, options = {}) {
  const child = spawn(command, args, { cwd: agent, env, windowsHide: true, ...options });
  let output = '';
  child.stdout.on('data', data => output += data);child.stderr.on('data', data => output += data);
  const done = new Promise((resolve, reject) => {child.on('error', reject);child.on('close', code => resolve({code,output}));});
  return {child, done};
}
async function waitFor(predicate, description, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve,100)); }
  throw new Error(`Timed out: ${description}`);
}

test('actual Go Execute/Run → TLS Bearer → current Worker/DO: monitoring, probes and native SSH receipts',
  {timeout:process.env.CFSM_MONITOR_BROWSER_EVIDENCE?600000:360000, skip:!existsSync(go)||!existsSync(agent) ? 'requires adjacent Agent and Go1.27.3 toolchain; set CFSM_MONITOR_GO/AGENT_ROOT' : false}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'cfsm-monitor-go-'));
  const stateName=`.cfsm-s3-monitor-${process.pid}-${randomUUID()}`;
  const stateParent=join(homedir(),stateName);
  const evidence = process.env.CFSM_MONITOR_GO_EVIDENCE;
  const save = async (name,data) => {if(evidence) await writeFile(join(evidence,name),data);};
  t.after(async()=>{const target=resolve(dir);assert.ok(target.startsWith(resolve(tmpdir())+'/')||target.startsWith(resolve(tmpdir())+'\\'));await rm(target,{recursive:true,force:true});});
  t.after(async()=>{const target=resolve(stateParent);assert.equal(dirname(target),resolve(homedir()));assert.equal(basename(target),stateName);await rm(target,{recursive:true,force:true});});
  const binary=join(dir,process.platform==='win32'?'monitor.test.exe':'monitor.test');
  const build=await run(go,['test','-p','1','-c','-o',binary,'./internal/cfprobe']).done;
  await save('S2-GoAgent-build.log',build.output);assert.equal(build.code,0,build.output);
  const material=await run(binary,['-test.run=^TestMonitorWorkerTLSMaterial$','-test.v'],{env:{...env,CFSM_MONITOR_TLS_DIR:dir,CFSM_MONITOR_STATE_PARENT:stateParent}}).done;
  assert.equal(material.code,0,material.output);
  const cert=await readFile(join(dir,'root.pem')),key=await readFile(join(dir,'key.pem'));
  const listener=net.createServer(socket=>socket.destroy());await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  t.after(()=>listener.close());
  const refused=net.createServer();await new Promise(r=>refused.listen(0,'127.0.0.1',r));const refusedPort=refused.address().port;await new Promise(r=>refused.close(r));
  for(const kind of ['manual','run','standard','ssh','correction']) {
    if(process.env.CFSM_MONITOR_GO_KINDS && !process.env.CFSM_MONITOR_GO_KINDS.split(',').includes(kind)) continue;
    if(kind==='ssh' && process.platform==='linux') continue; // Do not open the machine's journal or auth log.
    const isSSH=kind==='ssh', sends=[];
    const outboundService=async request=>{sends.push(await request.json());return Response.json({ok:true});};
    const persistencePath=join(dir,'d1-'+kind);
    let h=await createMonitorRuntimeFixture(null,{persistencePath,...(isSSH?{outboundService}:{})});
    if(isSSH) await h.db.prepare("INSERT INTO settings(key,value) VALUES('notification_config',?)").bind(JSON.stringify(sshPolicy())).run();
    await h.db.prepare("UPDATE servers SET report_interval=30 WHERE id='node-a'").run();
    if(kind!=='standard') await h.db.batch([prepareMonitorReporting(h.db,'node-a',{collect_interval:2,report_interval:30,wss_report_interval:2,reset_day:1,connection_mode:'auto'},'')]);
    for(const [name,port] of [['actual success',listener.address().port],['actual refused timeout sentinel',refusedPort]]) await changeLatencyTasks(h.db,{},'save',{name,target:`127.0.0.1:${port}`,interval:5,auto_join:false,nodes:['node-a']});
    const inbound=[],outbound=[],requests=[],upstreams=[],clients=[],http=[];
    let dropACK=kind==='manual', dropSSH=isSSH, lostSSH=null, httpFail=kind==='manual',blockUpgrade=false;
    const relay=https.createServer({cert,key},async(req,res)=>{
      requests.push(req.url);
      if(req.url!=='/api/agent/cf-report'){res.writeHead(404);res.end();return;}
      const chunks=[];for await(const c of req)chunks.push(c);const raw=Buffer.concat(chunks).toString();
      const fail=httpFail;httpFail=false;
      if(fail) await h.control('fault',{telemetryRead:true});
      try {
        await h.control('drain',{serverId:'node-a'});
        const traceWindow={from:Date.now()-300000,to:Date.now()+1};
        const beforeReplay=await readMonitorRecoverySnapshot(h.db,'node-a',traceWindow);
        const response=await h.fetch(req.url,{method:'POST',headers:{Authorization:req.headers.authorization,'Content-Type':'application/json'},body:raw});
        const body=await response.text();
        const afterReplay=await readMonitorRecoverySnapshot(h.db,'node-a',traceWindow);
        assert.deepEqual(afterReplay,beforeReplay,'replay or failed receipt read must not change any D1 metric fact');
        http.push({raw,status:response.status,body,beforeReplay,afterReplay,fault:fail?'D1 receipt read unavailable':null});res.writeHead(response.status,{'Content-Type':'application/json'});res.end(body);
      }catch(e){http.push({raw,status:503,error:e.stack || String(e)});res.writeHead(503);res.end();}
      finally {if(fail) await h.control('fault',{telemetryRead:false});}
    });
    const wsServer=new WebSocketServer({noServer:true});
    wsServer.on('headers',(headers,request)=>{if(request.correctionVersion==='2')headers.push('X-CFSM-Reporting-Version: 2');});
    let lostCorrection=null;
    relay.on('upgrade',(req,socket,head)=>{
      requests.push(req.url);
      if(blockUpgrade){socket.end('HTTP/1.1 503 Test outage\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;}
      h.mf.ready.then(runtime=>{
        const target=new URL(req.url,runtime);target.protocol='ws:';
        const headers={'MF-Original-URL':`https://example.com${req.url}`};
        for(const name of ['authorization','user-agent','accept','x-agent-version','x-agent-config-schema','x-agent-config-md5'])if(req.headers[name])headers[name]=req.headers[name];
        if(kind==='correction' && req.headers['x-cfsm-reporting-version'])headers['x-cfsm-reporting-version']=req.headers['x-cfsm-reporting-version'];
        const upstream=new WebSocket(target,{headers});upstreams.push(upstream);
        upstream.on('upgrade',response=>{req.correctionVersion=response.headers['x-cfsm-reporting-version'];});
        upstream.on('error',()=>socket.destroy());
        upstream.on('unexpected-response',(_r,response)=>{socket.end(`HTTP/1.1 ${response.statusCode} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);response.resume();});
        upstream.on('open',()=>wsServer.handleUpgrade(req,socket,head,client=>{
          clients.push(client);
          client.on('message',(raw,binary)=>{
            if(!binary)inbound.push(raw.toString());
            if(kind==='standard'&&!binary){const f=JSON.parse(raw);if(f.method==='cf.capabilities'){f.params.supports=[];raw=Buffer.from(JSON.stringify(f));}}
            upstream.send(raw,{binary});
          });
          upstream.on('message',(raw,binary)=>{
            if(!binary)outbound.push(raw.toString());
            if(kind==='correction' && !lostCorrection && !binary && JSON.parse(raw).params?.trafficCorrection?.action==='committed') {
              lostCorrection=JSON.parse(raw);blockUpgrade=true;client.terminate();upstream.terminate();return;
            }
            if(dropACK&&!binary&&JSON.parse(raw).result?.durableThrough){dropACK=false;blockUpgrade=true;client.terminate();upstream.terminate();return;}
            if(dropSSH&&!binary&&JSON.parse(raw).result?.sequence===1){lostSSH=JSON.parse(raw);dropSSH=false;blockUpgrade=true;client.terminate();upstream.terminate();return;}
            client.send(raw,{binary});
          });
          client.on('close',()=>upstream.close());upstream.on('close',()=>client.close());client.on('error',()=>upstream.terminate());
        }));
      }).catch(()=>socket.destroy());
    });
    await new Promise(r=>relay.listen(0,'127.0.0.1',r));
    const stop=join(dir,`stop-${kind}`),state=join(stateParent,kind);
    const startChild=()=>run(binary,['-test.run=^TestMonitorWorkerEntryPoint$','-test.v'],{env:{...env,GODEBUG:'x509usefallbackroots=1',CFSM_REPORT_TEST_ROOT:join(dir,'root.pem'),CFSM_MONITOR_WORKER_URL:`https://127.0.0.1:${relay.address().port}`,CFSM_MONITOR_WORKER_TOKEN:h.nodes['node-a'].token,CFSM_MONITOR_RUN_KIND:kind,CFSM_MONITOR_WORKER_STATE:state,CFSM_MONITOR_STOP:stop}});
    let child=startChild();
    const queue=async()=>JSON.parse(await readFile(join(state,'monitor-queue.json'),'utf8')).Scopes.map(({Scope,...s})=>({...s,origin:Scope.Origin,node:Scope.Node}));
    let recovery=null;
    try {
      if(isSSH) {
        await waitFor(()=>lostSSH,'actual Go SSH reaches Worker/D1, ACK discarded by TLS relay');
        await waitFor(async()=> (await h.db.prepare('SELECT state FROM login_event_deliveries').first())?.state==='sent','fake channel once');
        const names=(await readdir(state)).filter(name=>/^monitor-ssh-[a-f0-9]{64}\.json$/.test(name));
        assert.equal(names.length,1);
        const sshQueue=async()=>JSON.parse(await readFile(join(state,names[0]),'utf8'));
        const retained=await sshQueue();
        assert.equal(retained.events.length,1);
        assert.deepEqual(lostSSH.result,{version:1,stream:retained.stream,sequence:1});
        assert.equal((await h.db.prepare('SELECT sequence FROM ssh_event_cursors').first()).sequence,1);
        child.child.kill();await child.done;
        const nodes=h.nodes;await h.dispose();h=await createMonitorRuntimeFixture(null,{persistencePath,seed:false,nodes,outboundService});
        assert.equal((await h.db.prepare('SELECT sequence FROM ssh_event_cursors').first()).sequence,1);
        blockUpgrade=false;child=startChild();
        await waitFor(async()=> (await sshQueue()).events.length===0,'bound SSH ACK clears restarted Go process private queue');
        const offers=inbound.map(JSON.parse).filter(f=>f.method==='cf.ssh.events' && f.params.events.length);
        assert.equal(offers.length,2);assert.notEqual(offers[0].id,offers[1].id);
        assert.deepEqual(offers[1].params.events,offers[0].params.events);
        assert.equal(offers[1].params.stream,offers[0].params.stream);
        await waitFor(async()=> (await h.db.prepare('SELECT state FROM ssh_event_sources').first())?.state==='unsupported','actual non-Linux source reports unsupported');
        assert.equal((await h.db.prepare('SELECT COUNT(*) n FROM login_events').first()).n,1);
        assert.equal((await h.db.prepare('SELECT COUNT(*) n FROM login_event_deliveries').first()).n,1);
        assert.equal(sends.length,1);
        const {sources}=await (await import('../src/database/loginEvents.js')).loginEventDiagnostics(h.db);
        assert.doesNotMatch(JSON.stringify(sources),/fixture-user|192\.0\.2\.8/);
        assert.ok(!requests.includes('/update'));
        const {channels,rules}=sshPolicy(false);
        await saveNotificationConfig(h.db,{expectedRevision:1,channels,rules});
        await h.control('config');
        await waitFor(async()=> (await h.db.prepare('SELECT state FROM ssh_event_sources').first())?.state==='disabled','revoked rule stops SSH collection and Go reports disabled');
        assert.equal((await queue())[0].Reporting.persistent.sshLoginEnabled,false);
        assert.equal(sends.length,1);
        await writeFile(stop,'observed');const result=await child.done;assert.equal(result.code,0,result.output);
        t.diagnostic('SSH: fixture collector → private Go queue → TLS Worker/DO/D1 → lost ACK → same DB + restarted Agent → one durable event and one fake delivery; Windows unsupported → disabled after policy revoke');
        continue;
      }
      if(kind==='manual') {
        await waitFor(()=>http.some(r=>r.status===500),'lost WS ACK → actual HTTP500');
        const retained=await queue();assert.equal(retained[0].Through,0);assert.equal(retained[0].Batches.length,1);
        child.child.kill();const crashed=await child.done;await save('S2-GoAgent-manual-before-restart.log',crashed.output);
        await h.control('drain',{serverId:'node-a'});
        const original=await readMonitorTelemetry(h.db,'node-a',{from:Date.now()-300000,to:Date.now()+1});
        const timestamps=[...original.rawSamples.map(s=>s.sampledAt),...original.probeSeries.flatMap(p=>p.samples.map(s=>s.sampledAt))];
        const fixedWindow={from:Math.min(...timestamps)-1,to:Math.max(...timestamps)+1};
        const beforeSnapshot=await readMonitorRecoverySnapshot(h.db,'node-a',fixedWindow),before=beforeSnapshot.core;
        const receiptsBefore=beforeSnapshot.receipts;
        assert.equal(Buffer.from(retained[0].Batches[0].Params,'base64').toString(),await monitorReceiptText(receiptsBefore[0].params));
        const nodes=h.nodes;await h.dispose();h=await createMonitorRuntimeFixture(null,{persistencePath,seed:false,nodes});
        const afterSnapshot=await readMonitorRecoverySnapshot(h.db,'node-a',fixedWindow),after=afterSnapshot.core;assert.deepEqual(afterSnapshot,beforeSnapshot);
        dropACK=true;blockUpgrade=false;child=startChild();
        await waitFor(()=>http.some(r=>r.status===200),'sameDB reconstructed DO → HTTP durable replay');
        await waitFor(async()=> (await queue())[0].Through===1,'matching HTTP ACK clears actual private queue');
        const cleared=await queue();assert.ok(cleared[0].Batches.every(b=>b.Sequence>cleared[0].Through));assert.equal(cleared[0].Stream,retained[0].Stream);
        await h.control('drain',{serverId:'node-a'});
        const replayedSnapshot=await readMonitorRecoverySnapshot(h.db,'node-a',fixedWindow),replayed=replayedSnapshot.core;
        assertOriginalMonitorFacts(beforeSnapshot,replayedSnapshot);
        const receiptsAfter=replayedSnapshot.receipts;assert.deepEqual(receiptsAfter,receiptsBefore);
        for(const entry of http) assert.equal(parseMonitorBatch(entry.raw).paramsRaw,await monitorReceiptText(receiptsBefore[0].params));
        const expanded=await readMonitorTelemetry(h.db,'node-a',{from:fixedWindow.from,to:Date.now()+1});
        const freshInputs={since:fixedWindow.to,factsBefore:before.facts,factsAfter:replayed.facts,clockBefore:before.clock,clockAfter:replayed.clock,
          sourceBefore:before.source,sourceAfter:replayed.source,
          probes:expanded.probeSeries.flatMap(p=>p.samples).filter(p=>p.sampledAt>=fixedWindow.to),samples:expanded.rawSamples.filter(s=>s.sampledAt>=fixedWindow.to)};
        await h.dispose();h=await createMonitorRuntimeFixture(null,{persistencePath,seed:false,nodes});
        const acknowledgedSnapshot=await readMonitorRecoverySnapshot(h.db,'node-a',fixedWindow),acknowledgedReopen=acknowledgedSnapshot.core;assert.deepEqual(acknowledgedSnapshot,replayedSnapshot);
        const originalRpc=http.find(r=>r.status===200).raw;
        const acknowledgedReplay=await h.fetch('/api/agent/cf-report',{method:'POST',headers:{Authorization:`Bearer ${nodes['node-a'].token}`,'Content-Type':'application/json'},body:originalRpc});
        assert.equal(acknowledgedReplay.status,200);
        assert.deepEqual(await readMonitorRecoverySnapshot(h.db,'node-a',fixedWindow),acknowledgedSnapshot);
        recovery={retained,cleared,fixedWindow,before,after,replayed,beforeSnapshot,afterSnapshot,replayedSnapshot,freshInputs,receiptsBefore,receiptsAfter,
          agentProcessRestarted:true,acknowledgedReopen,acknowledgedSnapshot,acknowledgedReplay:await acknowledgedReplay.json()};
        t.diagnostic(JSON.stringify({originalWindow:fixedWindow,originalSamples:before.coverage.sampleCount,originalProbes:before.coverage.probeCount,
          freshProbes:freshInputs.probes.length,freshSamples:freshInputs.samples.length,factGeneration:[before.facts?.generation,replayed.facts?.generation],replayChangedD1:false}));
        blockUpgrade=false;
      }
      if(kind==='standard') {
        await waitFor(async()=>{const core=await readMonitorTelemetry(h.db,'node-a',{from:Date.now()-300000,to:Date.now()+300000});return core.coverage.sampleCount>=2&&core.probeSeries.some(p=>p.timeouts>0)&&core.probeSeries.some(p=>p.mean>=0);},'real standard-only receiptless D1');
      }else {
        const expected=kind==='manual'?2:1;
        await waitFor(async()=> (await h.db.prepare("SELECT COUNT(*) n FROM monitor_telemetry_receipts WHERE server_id='node-a'").first()).n>=expected,'real CF batch D1');
        await waitFor(async()=> (await queue())[0].Through>=expected,'WS ACK clears private queue after reconnect');
      }
      if(kind==='correction') {
        const adminToken=await generateToken({}, {jwt_secret:'s'.repeat(64)});
        const admin=async data=>{const response=await h.fetch('/admin/api',{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json'},body:JSON.stringify(data)});assert.equal(response.status,200,await response.clone().text());return response.json();};
        const first=await admin({action:'traffic_correction_submit',serverId:'node-a',requestId:'actual-go-one',expectedOperationId:'0',rxGB:'10'});
        assert.equal(first.correctionApplied,false);
        await waitFor(()=>lostCorrection,'D1 committed; final decision dropped before real Go receives it');
        const committed=await readMonitorCorrection(h.db,'node-a');assert.equal(committed.status,'committed');
        const retained=(await queue())[0];assert.equal(retained.Correction.status,'prepared');
        assert.deepEqual(retained.Correction.cutoff,lostCorrection.params.trafficCorrection.cutoff);
        assert.equal((await admin({action:'traffic_correction_status',serverId:'node-a'})).month.rx,'10737418240');
        child.child.kill();await child.done;
        await h.control('rebuild');blockUpgrade=false;child=startChild();
        await waitFor(async()=>(await queue())[0].Correction?.status==='committed','same private queue reopened; committed decision persisted by real Go');
        const recovered=(await queue())[0];assert.deepEqual(recovered.Correction.cutoff,retained.Correction.cutoff);
        const replayed=await admin({action:'traffic_correction_submit',serverId:'node-a',requestId:'actual-go-one',expectedOperationId:'0',rxGB:'10'});
        assert.equal(replayed.operation.operationId,first.operation.operationId);assert.equal(replayed.correctionApplied,true);
        const second=await admin({action:'traffic_correction_submit',serverId:'node-a',requestId:'actual-go-two',expectedOperationId:'1',rxGB:'10'});
        assert.equal(second.operation.operationId,'2');
        await waitFor(async()=>(await queue())[0].Correction?.operationId==='2'&&(await queue())[0].Correction?.status==='committed','new same-amount correction commits with fresh cutoff');
        const status=await admin({action:'traffic_correction_status',serverId:'node-a'});assert.equal(status.correctionApplied,true);assert.equal(status.month.rx,'10737418240');
        const list=await admin({action:'list'});assert.equal(String(list.servers.find(n=>n.id==='node-a').net_rx_monthly),'10737418240');
        const detail=await h.fetch('/api/server?id=node-a',{headers:{Authorization:`Bearer ${adminToken}`}});assert.equal(detail.status,200);
        const detailData=await detail.json();assert.equal(String(detailData.server?.net_rx_monthly ?? detailData.net_rx_monthly),'10737418240');
        await save('S3-GoAgent-correction-closed-loop.json',JSON.stringify({first,committed,retained,recovered,replayed,second,status,detailData},null,2));
        if(process.env.CFSM_MONITOR_BROWSER_EVIDENCE) {
          const browser=await startCorrectionBrowserFixture(h,adminToken,process.env.CFSM_MONITOR_BROWSER_EVIDENCE);
          try {await waitFor(()=>browser.finished(),'same actual Go/D1 state read back in compiled Admin browser',300000);}finally{await browser.close();}
        }
      }
      const snapshot=await h.snapshot(),core=await readMonitorTelemetry(h.db,'node-a',{from:Date.now()-300000,to:Date.now()+300000});
      const frames=inbound.map(r=>JSON.parse(r)),replies=outbound.map(r=>JSON.parse(r)),caps=replies.find(r=>r.result?.accepted).result;
      assert.deepEqual(frames.slice(0,2).map(f=>f.method),['hello','report']);
      assert.ok(frames.filter(f=>f.method==='report').length>=(kind==='standard'?2:1));
      const first=frames.find(f=>f.method==='report');assert.equal(typeof first.params.net_rx_total,'number');
      assert.ok(core.probeSeries.some(p=>p.mean>=0));assert.ok(core.probeSeries.some(p=>p.timeouts>0));
      const q=await queue(),receipts=(await h.db.prepare('SELECT stream,sequence,params,ack,parts FROM monitor_telemetry_receipts ORDER BY sequence').all()).results;
      if(kind==='standard'){assert.deepEqual(caps.accepted,[]);assert.equal(caps.fallbackPath,null);assert.equal(receipts.length,0);assert.equal(core.source,'standard');}
      else {
        assert.deepEqual(caps.accepted.map(c=>c.method),['cf.report.batch','cf.reporting.configure','cf.ping.tasks','cf.ssh.events']);assert.equal(caps.fallbackPath,'/api/agent/cf-report');
        const originalParams=await Promise.all(receipts.map(r=>monitorReceiptText(r.params)));
        const samples=originalParams.flatMap(r=>JSON.parse(r).samples),probes=originalParams.flatMap(r=>JSON.parse(r).probes);
        const transitionProbes=core.probeSeries.flatMap(p=>p.samples).filter(p=>p.source==='standard').length;
        assert.equal(core.coverage.sampleCount,samples.length);assert.equal(core.coverage.probeCount,probes.length+transitionProbes);assert.equal(core.coverage.elapsedMs,samples.reduce((n,s)=>n+s.elapsedMs,0));
        assert.equal(core.traffic.totalRx,String(BigInt(JSON.parse(originalParams.at(-1)).samples.at(-1).report.net_rx_total)-BigInt(JSON.parse(originalParams[0]).samples[0].report.net_rx_total)));
        assert.equal(core.traffic.totalTx,String(BigInt(JSON.parse(originalParams.at(-1)).samples.at(-1).report.net_tx_total)-BigInt(JSON.parse(originalParams[0]).samples[0].report.net_tx_total)));
        assert.ok(frames.some(r=>r.result?.persisted&&r.result?.revision));assert.equal(q[0].Batches.length,0);
      }
      assert.equal((await h.db.prepare('SELECT COUNT(*) n FROM metrics_history').first()).n,0);
      const record={kind,route:'real Execute/Run → test TLS relay → current Worker/index/globalDO/MonitorAgentSession → atomic D1 → durable ACK → private queue',requests,inbound,outbound,http,core,receipts,queue:q,recovery,hostObserved:first.params,timeoutSource:'actual closed loopback TCP port; real prober returns protocol timeout sentinel -1',snapshot};
      assert.ok(!JSON.stringify(record).includes(h.nodes['node-a'].token));await save(`S2-GoAgent-${kind}.json`,JSON.stringify(record,null,2));
      t.diagnostic(JSON.stringify({kind,batches:receipts.length,samples:core.coverage.sampleCount,elapsedMs:core.coverage.elapsedMs,probes:core.coverage.probeCount,rx:core.traffic?.totalRx,tx:core.traffic?.totalTx,loss:core.probeSeries.map(p=>p.loss),through:q[0].Through,recovery:!!recovery}));
      await writeFile(stop,'observed');const result=await child.done;await save(`S2-GoAgent-${kind}.log`,result.output);assert.equal(result.code,0,result.output);
    } finally {
      await save(`S2-GoAgent-${kind}-network.json`,JSON.stringify({requests,inbound,outbound,http,queue:await queue().catch(()=>null)},null,2));
      if(child.child.exitCode===null){child.child.kill();await child.done;}
      for(const ws of [...clients,...upstreams])ws.terminate();await new Promise(r=>relay.close(r));wsServer.close();await h.dispose();
    }
  }
});

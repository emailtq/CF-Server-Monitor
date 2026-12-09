import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import WebSocket from 'ws';
import { issueNodeToken } from '../../src/database/nodeCredentials.js';
import { saveSiteOptions, clearSiteSettingsCache } from '../../src/utils/settings.js';

export const sshPolicy = (enabled = true) => ({ schema:1, revision:1, timezone:'UTC', language:'en',
  channels:[{ id:'channel', name:'Fixture', type:'telegram', enabled:true, config:{ chatId:'fixture' }, secrets:{ botToken:'fixture-token' }, template:'{{event}} {{message}} {{time}}' }],
  rules:[{ id:'rule', name:'Success', type:'sshLogin', enabled, scope:{ mode:'selected', serverIds:['node-a'] }, targetIds:['channel'], options:{} }] });

// Faults are below the production session/Worker boundary; all frames use actual ws networking.
export async function createMonitorRuntimeFixture(t, options = {}) {
  const output = await build({stdin:{contents:runtimeSource,resolveDir:process.cwd(),sourcefile:'monitor-runtime-worker.mjs'},
    bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:*']});
  const mf = new Miniflare({modules:true, script:output.outputFiles[0].text, compatibilityDate:'2024-12-01', compatibilityFlags:['nodejs_compat'],
    d1Databases:{DB:'monitor-session'}, durableObjects:{METRICS_BROADCASTER:{className:'TestMetricsBroadcaster', useSQLite:true}},
    ...(options.budget ? {bindings:{BUDGET_MEASURE:true}} : {}),
    ...(options.outboundService ? {outboundService:options.outboundService} : {}),
    ...(options.persistencePath ? {resourcePersistencePath:options.persistencePath} : {})});
  const clients = [];
  const dispose = async () => {for (const ws of clients) ws.terminate(); await mf.dispose(); clearSiteSettingsCache();};
  t?.after(dispose);
  const db = await mf.getD1Database('DB');
  const {initDatabase} = await import('../../src/database/schema.js?fixture=' + crypto.randomUUID());
  await initDatabase(db);
  if (options.seed !== false) await saveSiteOptions(db, {jwt_secret:'s'.repeat(64), wss_report_enabled:'true', terminal_enabled:'false', is_public:options.public ? 'true' : 'false',
    custom_ct:'',custom_cu:'',custom_cm:'',custom_bd:'',node_1:'',node_2:'',node_3:'',node_4:'',extra_ping_nodes:[]});
  const nodes = {};
  for (const [index, id] of (options.nodeIds || ['node-a','node-b']).entries()) {
    await db.prepare('INSERT OR IGNORE INTO servers(id,name,history_partition_id) VALUES(?,?,?)').bind(id,id,index+1).run();
    nodes[id] = options.nodes?.[id] || await issueNodeToken(db,id);
  }
  const fetch = (path, init) => mf.dispatchFetch(`https://example.com${path}`, init);
  const control = async (op, fields = {}) => (await fetch('/test/control', {method:'POST',body:JSON.stringify({op,...fields})})).json();
  async function socket(path = '/api/agent/ws', node = 'node-a', extra = {}) {
    const runtime = new URL(await mf.ready); runtime.protocol = 'ws:';
    const ws = new WebSocket(new URL(path,runtime), {headers:{'MF-Original-URL':`https://example.com${path}`,
      ...(node ? {Authorization:`Bearer ${nodes[node].token}`} : {}), ...extra}});
    const messages = [];
    let headers;
    ws.once('upgrade',response=>{headers=response.headers;});
    ws.on('error', () => {});
    ws.on('message', data => messages.push(data.toString()));
    return new Promise((resolve,reject) => {
      ws.once('error',reject);
      ws.once('open',() => {clients.push(ws); resolve({ws,messages,status:101,headers});});
      ws.once('unexpected-response',(request,response) => {
        request.on('error',reject);request.socket.on('error',reject);response.on('error',reject);
        response.resume(); response.once('end',() => {request.destroy(); resolve({messages,status:response.statusCode});});
      });
    });
  }
  const post = (body, node = 'node-a') => fetch('/update',{method:'POST',headers:{Authorization:`Bearer ${nodes[node].token}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
  return {mf,db,nodes,fetch,socket,post,control,dispose,snapshot:() => control('snapshot')};
}

export async function until(predicate, event = 'monitor event') {
  for (let i=0;i<200;i++) {if (await predicate()) return; await new Promise(resolve => setTimeout(resolve,10));}
  throw new Error(`Timed out waiting for ${event}`);
}
export const frames = peer => peer.messages.map(raw => JSON.parse(raw));
export const send = (peer, method, params, id) => peer.ws.send(JSON.stringify({jsonrpc:'2.0',method,params,...(id === undefined ? {} : {id})}));

const runtimeSource = `
import worker, {MetricsBroadcaster} from './src/index.js';
import {readMonitorTelemetry,reserveMonitorTrafficCorrection} from './src/database/monitorTelemetry.js';
import {loadMonitorStandardHistory} from './src/services/monitorCompatHistory.js';
const runtimeNow=Date.now;let clockOffset=0,budgetNow=null;Date.now=()=>budgetNow??runtimeNow()+clockOffset;
const runtimeTick=performance.now.bind(performance);let fixedTick=null;
Object.defineProperty(performance,'now',{value:()=>fixedTick ?? runtimeTick()});

const workerCounts={dbCalls:0,dbRowsRead:0,dbRowsWritten:0,requests:0,doFetches:0,scheduled:0};
let workerSql=null;
function budgetEnv(env) {
  const raw=env.DB, statements=new WeakMap();
  const record=(r,sql)=>{
    workerCounts.dbCalls++;workerCounts.dbRowsRead+=r.meta?.rows_read || 0;workerCounts.dbRowsWritten+=r.meta?.rows_written || 0;
    if(workerSql)workerSql.push({sql,rowsRead:r.meta.rows_read,rowsWritten:r.meta.rows_written,resultRows:r.results?.length ?? 0});
    return r;
  };
  const wrap=(s,sql)=>{
    const proxy=new Proxy(s,{get(target,key){
      if(key==='bind')return (...args)=>wrap(target.bind(...args),sql);
      if(key==='all'||key==='run')return async (...args)=>record(await target[key](...args),sql);
      if(key==='first')return async (...args)=>{const r=record(await target.all(),sql);return args.length?r.results[0]?.[args[0]]:r.results[0]??null;};
      return typeof target[key]==='function'?target[key].bind(target):target[key];
    }});
    statements.set(proxy,{s,sql});return proxy;
  };
  const DB=new Proxy(raw,{get(target,key){
    if(key==='prepare')return sql=>wrap(target.prepare(sql),sql);
    if(key==='batch')return async items=>(await target.batch(items.map(s=>statements.get(s)?.s || s)))
      .map((result,index)=>record(result,statements.get(items[index])?.sql));
    return typeof target[key]==='function'?target[key].bind(target):target[key];
  }});
  const namespace=env.METRICS_BROADCASTER;
  const METRICS_BROADCASTER=new Proxy(namespace,{get(target,key){
    if(key==='get')return (...args)=>{
      const stub=target.get(...args);
      return new Proxy(stub,{get(s,k){
        if(k==='fetch')return (...args)=>{workerCounts.doFetches++;return s.fetch(...args);};
        return typeof s[k]==='function'?s[k].bind(s):s[k];
      }});
    };
    return typeof target[key]==='function'?target[key].bind(target):target[key];
  }});
  return {...env,DB,METRICS_BROADCASTER};
}

export class TestMetricsBroadcaster extends MetricsBroadcaster {
  constructor(state,env) {
    const fault = {}, sshBatches = new WeakSet(), counts = {puts:0,alarms:0,dbRowsWritten:0,dbRowsRead:0,dbCalls:0,gets:0,lists:0,deletes:0,alarmReads:0};
    const context = new Proxy(state,{get(target,key) {
      if (key === 'storage') return new Proxy(target.storage,{get(storage,op) {
        if (op === 'setAlarm' && fault.missingAlarm) return undefined;
        if (op === 'put') return (...args) => {counts.puts++;return storage.put(...args);};
        if (op === 'get') return (...args) => {counts.gets++;return storage.get(...args);};
        if (op === 'list') return (...args) => {counts.lists++;return storage.list(...args);};
        if (op === 'delete') return (...args) => {counts.deletes++;return storage.delete(...args);};
        if (op === 'getAlarm') return async (...args)=>{counts.alarmReads++;const alarm=await storage.getAlarm(...args);if(fault.delayedAlarmRead){fault.delayedAlarmRead=false;clockOffset+=61000;}return alarm;};
        if (op === 'setAlarm') return async (...args) => {
          counts.alarms++; if (fault.alarm) throw Error('test alarm outage');
          const result = await storage.setAlarm(...args);
          if (fault.pauseAlarm) {fault.pauseAlarm=false;fault.paused=true;await new Promise(resolve=>fault.release=resolve);fault.paused=false;}
          return result;
        };
        return typeof storage[op]==='function'?storage[op].bind(storage):storage[op];
      }});
      return typeof target[key]==='function'?target[key].bind(target):target[key];
    }});
    const db=new Proxy(env.DB,{get(target,key) {
      if (key==='batch') return async statements=>{
        if (statements.some(s=>sshBatches.has(s))) {
          if (fault.sshBatch) return target.batch([...statements, target.prepare("SELECT json('test_ssh_transaction_failure')")]);
          if (fault.pauseSshBatch) {fault.pauseSshBatch=false;fault.paused=true;await new Promise(resolve=>fault.release=resolve);fault.paused=false;}
        }
        const results=await target.batch(statements);
        counts.dbRowsWritten+=results.reduce((n,r)=>n+(r.meta?.rows_written || 0),0);
        counts.dbRowsRead+=results.reduce((n,r)=>n+(r.meta?.rows_read || 0),0);counts.dbCalls+=statements.length;
        return results;
      };
      if (key==='prepare') return sql => {
        if (fault.auth && /n.token_version/.test(sql)) throw Error('test auth outage');
        if (fault.tasks && /latency_tasks/.test(sql)) throw Error('test tasks outage');
        if (fault.policy && /site_options/.test(sql)) throw Error('test policy outage');
        if (fault.telemetryRead && /monitor_telemetry_receipts/.test(sql)) throw Error('test D1 receipt unavailable');
        if (fault.sshRead && sql.startsWith('SELECT sequence FROM ssh_event_cursors')) throw Error('test SSH cursor read outage');
        const statement=target.prepare(sql);
        if(sql.includes('INSERT INTO ssh_event_sources')) return {bind(...args){const s=statement.bind(...args);sshBatches.add(s);return s;}};
        if(fault.pauseReset && sql.startsWith('SELECT reset_day FROM servers'))return new Proxy(statement,{get(s,operation){
          if(operation==='bind')return (...args)=>{const b=s.bind(...args);return {async first(){const row=await b.first();fault.pauseReset=false;fault.paused=true;await new Promise(r=>fault.release=r);fault.paused=false;return row;}};};
          return typeof s[operation]==='function'?s[operation].bind(s):s[operation];
        }});
        if (fault.pauseAuthorityNode && /n.token_version/.test(sql)) return new Proxy(statement,{get(s,operation) {
          if (operation==='bind') return (...args)=>{
            const bound=s.bind(...args);
            if (args[0]!==fault.pauseAuthorityNode) return bound;
            return new Proxy(bound,{get(b,key) {
              if (key==='first') return async (...values)=>{const row=await b.first(...values);fault.pauseAuthorityNode=null;fault.paused=true;fault.pausedNode=args[0];await new Promise(resolve=>fault.release=resolve);fault.paused=false;return row;};
              return typeof b[key]==='function'?b[key].bind(b):b[key];
            }});
          };
          return typeof s[operation]==='function'?s[operation].bind(s):s[operation];
        }});
        if (fault.pausePolicy && /site_options/.test(sql)) return new Proxy(statement,{get(s,operation) {
          if (operation==='first') return async (...args)=>{const row=await s.first(...args);fault.pausePolicy=false;fault.paused=true;await new Promise(resolve=>fault.release=resolve);fault.paused=false;return row;};
          return typeof s[operation]==='function'?s[operation].bind(s):s[operation];
        }});
        if (fault.pauseHistory && /INSERT INTO metrics_history/.test(sql)) {
          const wrap = s => new Proxy(s,{get(bound,operation) {
            if (operation==='bind') return (...args)=>wrap(bound.bind(...args));
            if (operation==='run') return async (...args)=>{fault.pauseHistory=false;fault.paused=true;await new Promise(resolve=>fault.release=resolve);fault.paused=false;return bound.run(...args);};
            return typeof bound[operation]==='function'?bound[operation].bind(bound):bound[operation];
          }});return wrap(statement);
        }
        if (fault.pauseTasks && /latency_tasks/.test(sql)) return new Proxy(statement,{get(s,operation) {
          if (operation==='all') return async (...args) => {const result=await s.all(...args);fault.pauseTasks=false;fault.paused=true;await new Promise(resolve=>fault.release=resolve);fault.paused=false;return result;};
          return typeof s[operation]==='function'?s[operation].bind(s):s[operation];
        }});
        const measured=s=>new Proxy(s,{get(s,op){
          if(op==='bind')return (...args)=>measured(s.bind(...args));
          if(['run','all'].includes(op))return async (...args)=>{const r=await s[op](...args);counts.dbCalls++;counts.dbRowsRead+=r.meta?.rows_read || 0;counts.dbRowsWritten+=r.meta?.rows_written || 0;return r;};
          if(op==='first')return async (...args)=>{const r=await s.all();counts.dbCalls++;counts.dbRowsRead+=r.meta?.rows_read || 0;return args.length?r.results[0]?.[args[0]]:r.results[0] ?? null;};
          return typeof s[op]==='function'?s[op].bind(s):s[op];
        }});
        return measured(statement);
      };
      return typeof target[key]==='function'?target[key].bind(target):target[key];
    }});
    super(context,{...env,DB:db});this.fault=fault;this.counts=counts;this.testStorage=state.storage;
  }
  async fetch(request) {
    const path=new URL(request.url).pathname;
    if (path==='/monitor-batch' && this.fault.pauseHttpBody) {
      const reader=request.body.getReader(),fault=this.fault;
      request=new Proxy(request,{get(target,key) {
        if(key==='body')return {getReader:()=>({cancel:()=>reader.cancel(),async read() {
          if(fault.pauseHttpBody){fault.pauseHttpBody=false;fault.paused=true;await new Promise(resolve=>fault.release=resolve);fault.paused=false;}
          return reader.read();
        }})};
        return typeof target[key]==='function'?target[key].bind(target):target[key];
      }});
    }
    if (path !== '/test/control') return super.fetch(request);
    const {op,...fields}=await request.json();
    if (op==='meter') return Response.json({counts:this.counts});
    if (op==='budgetNow') return Response.json({now:Date.now(),tick:performance.now()});
    if (op==='budgetTopology') return Response.json({standardLegacyAgents:this.standardAgentWebSockets.size,
      standardCompatViewers:this.monitorCompatSockets.size,hibernatableMonitorAgents:this.monitorAgentSession.sockets().length,
      compatTimerActive:!!this.monitorCompatTimer});
    if (op==='budgetClock') {budgetNow=fields.now;fixedTick=0;return Response.json({now:Date.now()});}
    if (op==='budgetLatest') return Response.json([...this.monitorAgentSession.inputs].map(([id,input])=>[id,input.latest?.report?.cpu ?? null]));
    if (op==='budgetAlarm') {await this.testStorage.deleteAlarm();await this.alarm();return Response.json({counts:this.counts});}
    if (op==='budgetRebuild') {this.monitorAgentSession=new this.monitorAgentSession.constructor(this);await this.monitorAgentSession.ready;return Response.json({counts:this.counts});}
    if (op==='budgetReserveCorrection' && this.env.BUDGET_MEASURE) return Response.json(await reserveMonitorTrafficCorrection(this.env.DB,fields.serverId,
      {requestId:'budget-correction',expectedOperationId:'0',rxGB:'0',txGB:'0'},[],fields.admin));
    if (op==='budgetRefresh') {const status=await this._refreshMonitorCompat(true);return Response.json({status});}
    if (op==='budgetDrain') {for(const serverId of fields.serverIds)await this.monitorAgentSession.run(serverId,async()=>{});return Response.json({counts:this.counts});}
    if (op==='tick') fixedTick=fields.value;
    if (op==='advance') {clockOffset+=fields.ms;if(budgetNow!==null)budgetNow+=fields.ms;fixedTick=(fixedTick ?? runtimeTick())+fields.ms;}
    if (op==='drain') await this.monitorAgentSession.run(fields.serverId || 'node-a',async()=>{});
    if (op==='fault') Object.assign(this.fault,fields);
    if (op==='release') this.fault.release?.();
    if (op==='config') await this._handleAgentConfigChanged(new Request('http://internal/agent-config-changed',{method:'POST',body:JSON.stringify({latencyTasksChanged:true})}));
    if (op==='rebuild') {this.monitorAgentSession=new this.monitorAgentSession.constructor(this);await this.monitorAgentSession.ready;}
    if (op==='reconstruct') {Object.assign(this,new MetricsBroadcaster(this.state,this.env));this.monitorAgentSession.host=this;await this.monitorAgentSession.ready;}
    if (op==='captureSocket') this.capturedSocket=[...this.state.getWebSockets(),...this._getAgentReportWebSockets()].find(ws=>ws.deserializeAttachment()?.serverId===fields.serverId);
    if (op==='staleCleanup') {this.webSocketClose(this.capturedSocket,1000,'old close');this.webSocketError(this.capturedSocket,new Error('old error'));await this.monitorAgentSession.run(fields.serverId,async()=>{});}
    if (op==='setAlarm') await this.state.storage.setAlarm(fields.at);
    if (op==='scheduleAlarm') await this._scheduleAgentWssHourAlarm();
    if (op==='alarm') {await this.state.storage.deleteAlarm();await this.alarm();}
    if (op==='removeAlarm') await this.state.storage.deleteAlarm();
    if (op==='resource') return super.fetch(new Request('http://internal/evaluate-resource-alerts',{method:'POST',body:JSON.stringify(fields)}));
    if (op==='latest') return super.fetch(new Request('http://internal/latest-report-updates',{method:'POST',body:JSON.stringify(fields)}));
    if (op==='broadcastLatest') this._broadcastBatch(this._getLatestReportUpdates(fields.serverIds));
    if (op==='orphanOwner') for(const [id,owner] of this.monitorAgentSession.owners) await this.state.storage.put('monitor-owner:'+id,{...owner,active:true});
    if (op==='batch') await super.fetch(new Request('http://internal/batch-push',{method:'POST',body:JSON.stringify({updates:fields.updates,latestReportOnly:true})}));
    if (op==='invalidate') await super.fetch(new Request('https://metrics.internal/node-invalidated',{method:'POST',body:JSON.stringify(fields)}));
    if (op==='expire') for(const ws of this.state.getWebSockets()) {const a=ws.deserializeAttachment();if(a?.kind==='monitor-agent') ws.serializeAttachment({...a,leaseUntil:Date.now()-1});}
    const agent=this.monitorAgentSession;
    return Response.json({fault:{paused:this.fault.paused===true,pausedNode:this.fault.pausedNode},counts:this.counts,
      attachments:this.state.getWebSockets().map(ws=>ws.deserializeAttachment()),alarm:await this.testStorage.getAlarm(),
      helperIdentity:agent ? (agent.testIdentity ||= crypto.randomUUID()) : null,
      owners:agent ? [...agent.owners.entries()] : [],inputs:agent ? [...agent.inputs.entries()] : [],
      latest:[...this.latestReportUpdates.entries()],durable:[...await this.state.storage.list({prefix:'monitor-owner:'})]});
  }
}
export default {async fetch(request,env,ctx) {
  const path=new URL(request.url).pathname;
  if(path==='/test/control') return env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global')).fetch(request);
  if(!env.BUDGET_MEASURE)return worker.fetch(request,env,ctx);
  if(path==='/test/budget-worker-meter')return Response.json(workerCounts);
  if(path==='/test/budget-worker-sql'){
    const previous=workerSql;
    workerSql=request.method==='POST'?[]:null;
    return Response.json(previous);
  }
  if(path==='/test/budget-worker-clock'){
    budgetNow=(await request.json()).now;
    return Response.json({now:Date.now()});
  }
  if(path==='/test/budget-history-core'){
    const {node,from,to}=await request.json();
    try {
      const result=await readMonitorTelemetry(budgetEnv(env).DB,node,{from,to,step:3600});
      return Response.json({coverage:result.coverage,resourceHours:result.resourceBuckets.length});
    } catch(error) {
      return Response.json({name:error.name,message:error.message},{status:503});
    }
  }
  if(path==='/test/budget-history-diagnosis'){
    const {id,now}=await request.json();
    try {
      const result=await loadMonitorStandardHistory(budgetEnv(env).DB,id,new URLSearchParams('hours=720'),{now,accessDays:30});
      return Response.json({coverage:result.coverage});
    } catch(error) {
      return Response.json({name:error.name,message:error.message,at:error.stack?.split('\\n')[1]?.trim()},{status:503});
    }
  }
  if(path==='/test/budget-scheduled'){
    const {cron}=await request.json(),jobs=[];
    workerCounts.scheduled++;
    await worker.scheduled({cron},budgetEnv(env),{waitUntil:job=>jobs.push(job)});
    await Promise.all(jobs);
    return Response.json(workerCounts);
  }
  workerCounts.requests++;
  return worker.fetch(request,budgetEnv(env),ctx);
}};
`;

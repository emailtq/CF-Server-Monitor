import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import WebSocket from 'ws';

import { generateToken } from '../src/middleware/auth.js';
import { enableTerminalNode } from '../src/database/terminal.js';
import { issueNodeToken } from '../src/database/nodeCredentials.js';
import { saveSiteOptions, clearSiteSettingsCache } from '../src/utils/settings.js';

export async function issueTestTerminalToken(db, serverId, now = Date.now()) {
  const issued = await issueNodeToken(db, serverId, now);
  if (!await enableTerminalNode(db, serverId, issued.version, now)) throw new Error('test terminal permission failed');
  return {...issued, enabled:true};
}

export async function harness({apiSecret = 'test-report-secret', traceD1 = false, outboundService, frontendMode} = {}) {
  const source = `
    import worker from './src/index.js';
    import { TerminalBroker } from './src/durable/TerminalBroker.js';
    import * as terminalDatabase from './src/database/terminal.js';
    import { MetricsBroadcaster } from './src/index.js';
    const counts = {d1:0, metadataWrites:0, authReads:0, authWrites:0, timeouts:0, intervals:0, terminalQueries:[], errors:[], queryTrace:[]};
    const nativeError = console.error;
    console.error = (...args) => {counts.errors.push(args.map(value=>value instanceof Error ? value.message : String(value))); nativeError(...args);};
    const nativeTimeout = globalThis.setTimeout, nativeInterval = globalThis.setInterval;
    const nativeNow = Date.now; let clockOffset = 0; let failSshPersistence = false;
    Date.now = () => nativeNow() + clockOffset;
    globalThis.setTimeout = (...args) => {counts.timeouts++; return nativeTimeout(...args);};
    globalThis.setInterval = (...args) => {counts.intervals++; return nativeInterval(...args);};
    // Trace mode preserves binding identity so instrumentation does not bypass the settings cache.
    const tracedDatabases = new WeakMap();
    function countedDb(db) {
      if (${JSON.stringify(traceD1)} && tracedDatabases.has(db)) return tracedDatabases.get(db);
      function statement(stmt, sql) {return new Proxy(stmt, {get(target,key) {
        if (key === 'bind') return (...args) => statement(target.bind(...args), sql);
        if (['run','first','all','raw'].includes(key)) return (...args) => {
          counts.d1++;
          if (sql.trim().startsWith('UPDATE servers') && sql.includes('SET terminal_local_enabled')) counts.metadataWrites++;
          if (/terminal_(audit|auth_sessions|nodes)/.test(sql)) counts.terminalQueries.push(sql.trim());
          if (sql.includes('terminal_auth_sessions')) {
            if (sql.trim().startsWith('SELECT')) counts.authReads++; else counts.authWrites++;
          }
          const started = performance.now();
          const result = target[key](...args);
          if (!${JSON.stringify(traceD1)}) return result;
          return result.then(value => {counts.queryTrace.push({sql, operation:key, startedMs:started, elapsedMs:performance.now()-started, sqlMs:value?.meta?.duration}); return value;});
        };
        return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
      }});}
      const counted = new Proxy(db, {get(target,key) {
        if (key === 'prepare') return sql => {if(failSshPersistence && /INSERT.*(ssh_event|login_events)/s.test(sql)) throw new Error('test SSH persistence unavailable');return statement(target.prepare(sql), sql);};
        if (key === 'batch' && ${JSON.stringify(traceD1)}) return async (...args) => {
          const started = performance.now(); const result = await target.batch(...args);
          counts.queryTrace.push({sql:'<atomic batch>', operation:'batch', statements:result.length, startedMs:started, elapsedMs:performance.now()-started, sqlMs:result.reduce((sum,value)=>sum+(value.meta?.duration || 0),0)});
          return result;
        };
        return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
      }});
      if (${JSON.stringify(traceD1)}) tracedDatabases.set(db, counted);
      return counted;
    }
    export class TestMetricsBroadcaster extends MetricsBroadcaster {
      constructor(state, env) {
        let broadcaster;
        const context=new Proxy(state,{get(target,key) {
          if(key==='storage' && broadcaster?.missingReportStorage) return undefined;
          if(key==='storage') return new Proxy(target.storage,{get(storage,operation) {
            if(operation==='setAlarm' && broadcaster?.missingReportSetAlarm) return undefined;
            if(operation==='setAlarm') return (...args)=> {if(broadcaster?.failReportAlarm) throw new Error('test report alarm outage');return storage.setAlarm(...args);};
            return typeof storage[operation]==='function'?storage[operation].bind(storage):storage[operation];
          }});
          return typeof target[key]==='function'?target[key].bind(target):target[key];
        }});
        super(context, {...env, DB:countedDb(env.DB)});
        broadcaster=this;
        const db=this.env.DB,self=this;
        this.env.DB=new Proxy(db,{get(target,key) {
          if(key==='prepare') return sql=> {
            if(self.failPanelEvents && sql.includes('INSERT OR IGNORE INTO login_events')) throw new Error('test panel-event D1 outage');
            if(sql.includes('n.token_version') && self.failNodeAuth) throw new Error('test node authority outage');
            const statement=target.prepare(sql);
            if(sql.includes('n.token_version') && self.delayAuthMs) return {bind(...args) {
              const bound=statement.bind(...args);return {async first() {const row=await bound.first();clockOffset+=self.delayAuthMs;self.delayAuthMs=0;return row;}};
            }};
            return statement;
          };
          return typeof target[key]==='function'?target[key].bind(target):target[key];
        }});
        const ns=this.env.TERMINAL_BROKER;
        this.env.TERMINAL_BROKER={idFromName:id=>ns.idFromName(id),get:id=>({fetch:async request=>{
          if (new URL(request.url).pathname==='/local-disable') {
            const node=JSON.parse(request.headers.get('X-CFSM-Terminal-Context')).serverId;
            if (this.failNode===node && this.failNotifications>0) {this.failNotifications--; return new Response('unavailable',{status:503});}
            if (this.pauseNode===node) {this.notificationPending=true; await new Promise(resolve=>{this.releaseNotification=resolve;});}
          }
          return ns.get(id).fetch(request);
        }})};
      }
      async fetch(request) {
        if (new URL(request.url).pathname === '/test/report-panel-db-fail') {this.failPanelEvents=new URL(request.url).searchParams.get('enabled')!=='0';return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-panel-spool') return Response.json({count:(await this.state.storage.list({prefix:'panel-login:'})).size,flushing:this.flushingPanelLogins===true});
        if (new URL(request.url).pathname === '/test/report-alarm-missing') {this.missingReportStorage=new URL(request.url).searchParams.get('storage')==='1';this.missingReportSetAlarm=!this.missingReportStorage;return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-alarm-fail') {await this.state.storage.deleteAlarm();this.failReportAlarm=true;return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-auth-delay') {this.delayAuthMs=Number(new URL(request.url).searchParams.get('advance'));return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-auth-fail') {this.failNodeAuth=new URL(request.url).searchParams.get('enabled')!=='0';return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-alarm') {await this.state.storage.deleteAlarm();await this.alarm();return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-snapshot') return Response.json({alarm:await this.state.storage.getAlarm(),attachments:this._getAgentReportWebSockets().map(ws=>ws.deserializeAttachment())});
        if (new URL(request.url).pathname === '/test/report-corrupt') {for(const ws of this._getAgentReportWebSockets()){const a=ws.deserializeAttachment();delete a.tokenVersion;delete a.leaseUntil;ws.serializeAttachment(a);}return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-config') return this._handleAgentConfigChanged(new Request('http://internal/agent-config-changed',{method:'POST',body:JSON.stringify({serverId:new URL(request.url).searchParams.get('node')||'node-a'})}));
        if (new URL(request.url).pathname === '/test/report-stats') return Response.json({...counts,queues:this.terminalObservationQueues.size,observations:this.terminalObservations.size,notificationPending:!!this.notificationPending,frontendSubscribers:this._getFrontendSubscriberCount(),pendingFrontendBroadcasts:this.pendingFrontendBroadcasts.size});
        if (new URL(request.url).pathname === '/test/report-fail') {const q=new URL(request.url).searchParams;this.failNode=q.get('node');this.failNotifications=Number(q.get('count'));return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-pause') {this.pauseNode=new URL(request.url).searchParams.get('node');return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-release') {this.pauseNode=null;this.notificationPending=false;this.releaseNotification?.();return new Response('OK');}
        if (new URL(request.url).pathname === '/test/report-clock') {clockOffset += Number(new URL(request.url).searchParams.get('advance')); return Response.json({now:Date.now()});}
        if (new URL(request.url).pathname === '/test/report-rebuild') {this.terminalObservations?.clear(); return new Response('OK');}
        return super.fetch(request);
      }
    }
    export class TestBroker {
      constructor(state, env) {
        this.state = state; this.stats = {reads:0, alarmReads:0, writes:0, alarms:0, d1:0, closes:0, closeErrors:0}; this.failAudit = false;
        const stats = this.stats, self = this;
        const storage = new Proxy(state.storage, {get(target, key) {
          if (typeof target[key] !== 'function') return target[key];
          return (...args) => {
            if (key === 'get') stats.reads++;
            if (key === 'getAlarm') stats.alarmReads++;
            if (key === 'put' || key === 'delete') stats.writes++;
            if (key === 'setAlarm' || key === 'deleteAlarm') stats.alarms++;
            if (key === 'get' && self.failStorageReads) return Promise.reject(new Error('test storage read outage'));
            if (key === (self.failStorageOperation || 'put') && self.failStorageIn > 0 && --self.failStorageIn === 0) {
              if (self.commitThenFail) return target[key](...args).then(() => {throw new Error('test ambiguous write acknowledgement');});
              return Promise.reject(new Error('test storage write outage'));
            }
            if (key === 'setAlarm' && self.pauseAlarmOnce) {
              self.pauseAlarmOnce=false;
              return target[key](...args).then(async result => {self.alarmPending=true; await new Promise(resolve=>{self.releaseAlarm=resolve;}); return result;});
            }
            return target[key](...args);
          };
        }});
        this.context = new Proxy(state, {get(target, key) {
          if (key === 'storage') return storage;
          if (key === 'acceptWebSocket') return (ws, tags) => {
            const close = ws.close.bind(ws);
            const send = ws.send.bind(ws);
            ws.send = (...args) => {if (self.failSendSession === ws.deserializeAttachment()?.sessionId) throw new Error('test peer write failure'); return send(...args);};
            const attach = ws.serializeAttachment.bind(ws);
            ws.serializeAttachment = value => {
              self.attachmentWrites = (self.attachmentWrites || 0) + 1;
              if (self.failAttachmentSession === value.sessionId) {self.failAttachmentSession=null; throw new Error('test attachment write failure');}
              return attach(value);
            };
            ws.close = (...args) => {stats.closes++; try {return close(...args);} catch (e) {stats.closeErrors++; throw e;}};
            return target.acceptWebSocket(ws, tags);
          };
          return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
        }});
        this.env = {...env, DB: new Proxy(env.DB, {get(target, key) {
          if (key === 'prepare') return sql => {
            stats.d1++;
            if (self.failLoginEvents && sql.includes('INSERT OR IGNORE INTO login_events')) throw new Error('test login-event D1 outage');
            if (self.failAudit && sql.includes('INSERT INTO terminal_audit')) throw new Error('test audit outage');
            const statement = target.prepare(sql);
            if (sql === 'SELECT value FROM settings WHERE key = ?' && self.loginPolicyDelay) return { bind(...values) {
              const bound = statement.bind(...values);
              if (values[0] !== 'notification_config') return bound;
              const delay = self.loginPolicyDelay; self.loginPolicyDelay = 0;
              return { first: async () => { await new Promise(resolve => setTimeout(resolve, delay)); return bound.first(); } };
            } };
            if (sql.includes('SELECT terminal_local_enabled') && self.pauseLocalObservation) return {bind(...values) {
              const bound=statement.bind(...values);return {async first() {
                const result=await bound.first();self.localObservationPending=true;
                await new Promise(resolve=>{self.releaseLocalObservation=resolve;});return result;
              }};
            }};
            if (sql.includes('FROM settings JOIN servers') && self.delayAuthorityOnceMs) return {bind(...values) {
              const bound=statement.bind(...values); return {async first() {
                const result=await bound.first();
                const delay=self.delayAuthorityOnceMs; self.delayAuthorityOnceMs=0;
                await target.prepare('UPDATE terminal_auth_sessions SET revoked_at=?').bind(Date.now()).run();
                clockOffset+=delay;
                return result;
              }};
            }};
            if (sql.includes('INSERT INTO terminal_audit')) return {bind(...values) {
              const bound = statement.bind(...values);
              return {async run() {
                if (self.pauseAudit && values[3] === 'start') {
                  self.auditPending = true;
                  await new Promise(resolve => { self.releaseAudit = resolve; });
                }
                return bound.run();
              }};
            }};
            return statement;
          };
          return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
        }})};
        this.broker = new TerminalBroker(this.context, this.env);
      }
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/test/fail-login-events') {this.failLoginEvents=new URL(request.url).searchParams.get('enabled')!=='0';return new Response('OK');}
        if (path === '/test/delay-login-policy') {this.loginPolicyDelay=200;return new Response('OK');}
        if (path === '/test/login-spool') return Response.json({count:(await this.state.storage.list({prefix:'login-success:'})).size,pending:this.broker.meta.loginEventsPending===true,flushing:this.broker.flushingLogins===true});
        if (path === '/test/stats') return Response.json(this.stats);
        if (path === '/test/pause-local-observation') {this.pauseLocalObservation=true;return new Response('OK');}
        if (path === '/test/local-observation-pending') return Response.json({pending:!!this.localObservationPending});
        if (path === '/test/release-local-observation') {this.pauseLocalObservation=false;this.localObservationPending=false;this.releaseLocalObservation?.();return new Response('OK');}
        if (path === '/test/pause-alarm') {this.pauseAlarmOnce=true; return new Response('OK');}
        if (path === '/test/alarm-pending') return Response.json({pending:!!this.alarmPending});
        if (path === '/test/release-alarm') {this.alarmPending=false; this.releaseAlarm?.(); return new Response('OK');}
        if (path === '/test/delay-authority') {this.delayAuthorityOnceMs=Number(new URL(request.url).searchParams.get('advance')); return new Response('OK');}
        if (path === '/test/attachment-stats') return Response.json({writes:this.attachmentWrites || 0});
        if (path === '/test/fail-attachment') {this.failAttachmentSession=new URL(request.url).searchParams.get('session'); return new Response('OK');}
        if (path === '/test/corrupt-attachment') {const query=new URL(request.url).searchParams; const ws=this.state.getWebSockets().find(ws=>ws.deserializeAttachment()?.sessionId===query.get('session') && ws.deserializeAttachment()?.role===query.get('role')); const a=ws.deserializeAttachment(); a.forwarded=Number(query.get('forwarded')); ws.serializeAttachment(a); return new Response('OK');}
        if (path === '/test/clock') {clockOffset += Number(new URL(request.url).searchParams.get('advance') || 0); return Response.json({now:Date.now()});}
        if (path === '/test/alarm') {await this.state.storage.deleteAlarm(); await this.broker.alarm(); return new Response('OK');}
        if (path === '/test/fail-send') {this.failSendSession=new URL(request.url).searchParams.get('session'); return new Response('OK');}
        if (path === '/test/fail-audit') { this.failAudit = true; return new Response('OK'); }
        if (path === '/test/fail-storage-once') {const query=new URL(request.url).searchParams; this.failStorageIn=Number(query.get('nth')||1); this.failStorageOperation=query.get('kind')||'put'; this.commitThenFail=query.get('commit')==='1'; return new Response('OK');}
        if (path === '/test/fail-storage-read') {this.failStorageReads=true; return new Response('OK');}
        if (path === '/test/restore-storage') {this.failStorageReads=false; this.failStorageIn=0; return new Response('OK');}
        if (path === '/test/pause-audit') { this.pauseAudit = true; return new Response('OK'); }
        if (path === '/test/audit-pending') return Response.json({pending:!!this.auditPending});
        if (path === '/test/release-audit') {this.pauseAudit = false; this.releaseAudit?.(); return new Response('OK');}
        if (path === '/test/internal') return this.broker.fetch(new Request('https://terminal.internal/' + new URL(request.url).searchParams.get('op'), request));
        if (path === '/test/snapshot') return Response.json({meta:await this.state.storage.get('terminal'), blocked:!!this.broker.blocked, alarm:await this.state.storage.getAlarm(), peers:this.broker.peers.size, attachments:this.state.getWebSockets().map(ws=>ws.deserializeAttachment())});
        if (path === '/test/legacy-capability') {const meta=await this.state.storage.get('terminal');delete meta.hello;await this.state.storage.put('terminal',meta);this.broker=new TerminalBroker(this.context,this.env);await this.broker.ready;return new Response('OK');}
        if (path === '/test/rebuild') { this.broker = new TerminalBroker(this.context, this.env); await this.broker.ready; return new Response('OK'); }
        if (path === '/test/expire') { await this.broker.ready; await this.broker.mutate((effects,meta) => {for (const s of meta.sessions) s.deadline = Date.now()-1;}); return new Response('OK'); }
        return this.broker.fetch(request);
      }
      webSocketMessage(...args) { return this.broker.webSocketMessage(...args); }
      webSocketClose(...args) { return this.broker.webSocketClose(...args); }
      webSocketError(...args) { return this.broker.webSocketError(...args); }
      alarm() { return this.broker.alarm(); }
    }
    export default {async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.pathname === '/test/ssh-db-fail') {failSshPersistence=url.searchParams.get('enabled')!=='0';return new Response('OK');}
      if (url.pathname === '/test/worker-stats') return Response.json(counts);
      if (url.pathname === '/test/report-stats') return env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global')).fetch(request);
      if (url.pathname.startsWith('/test/report-')) return env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global')).fetch(request);
      if (url.pathname === '/test/cleanup') return terminalDatabase.cleanupTerminalRecords(countedDb(env.DB), Number(url.searchParams.get('now'))).then(() => new Response('OK'));
      if (url.pathname === '/test/cron') {await worker.scheduled({cron:url.searchParams.get('cron')}, {...env,DB:countedDb(env.DB)}, ctx); return new Response('OK');}
      if (url.pathname.startsWith('/test/')) {
        return env.TERMINAL_BROKER.get(env.TERMINAL_BROKER.idFromName(url.searchParams.get('node') || 'node-a')).fetch(request);
      }
      return worker.fetch(request, {...env,DB:countedDb(env.DB)}, ctx);
    }};
  `;
  const output = await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: 'terminal-test.js' }, bundle: true, write: false, format: 'esm', platform: 'browser', external: ['cloudflare:*'] });
  const mf = new Miniflare({ ...(outboundService ? {outboundService} : {}), modules: true, script: output.outputFiles[0].text, compatibilityDate: '2024-12-01', compatibilityFlags: ['nodejs_compat'], d1Databases: { DB: 'terminal-test' }, durableObjects: { TERMINAL_BROKER: {className: 'TestBroker', useSQLite: true}, METRICS_BROADCASTER: {className: 'TestMetricsBroadcaster', useSQLite: true} }, bindings: { ...(apiSecret ? {API_SECRET:apiSecret} : {}), ...(frontendMode ? {MONITOR_FRONTEND_MODE:frontendMode} : {}) } });
  let db, token, otherToken, nodes, startupPhase = 'runtime-start';
  try {
    db = await mf.getD1Database('DB');
    startupPhase = 'schema-and-seed';
    const { initDatabase } = await import('../src/database/schema.js?fixture=' + crypto.randomUUID());
    await initDatabase(db);
    clearSiteSettingsCache();
    const sys = {jwt_secret: 's'.repeat(64), terminal_enabled: 'true', theme_url: ''};
    await saveSiteOptions(db, sys);
    for (const node of ['node-a', 'node-b']) await db.prepare('INSERT INTO servers (id, name) VALUES (?, ?)').bind(node, node).run();
    token = await generateToken({API_SECRET: 'test-report-secret'}, sys);
    otherToken = await generateToken({API_SECRET: 'test-report-secret'}, sys);
    nodes = { 'node-a': await issueTestTerminalToken(db, 'node-a'), 'node-b': await issueTestTerminalToken(db, 'node-b') };
  } catch (error) {
    error.harnessPhase = startupPhase;
    // Miniflare cleans up in finally, then may rethrow the same readiness error.
    try { await mf.dispose(); } catch (cleanupError) { if (cleanupError !== error) error.cleanupError = cleanupError; }
    clearSiteSettingsCache();
    throw error;
  }
  const clients = [];
  async function fetch(path, options = {}) { return mf.dispatchFetch(`https://example.com${path}`, options); }
  async function action(action, data = {}, options = {}) {
    return fetch('/admin/api', {method: 'POST', headers: {Cookie: `cfsm_auth=${encodeURIComponent(token)}`, Origin: 'https://example.com', 'Content-Type': 'application/json', ...options.headers}, body: JSON.stringify({action, ...data})});
  }
  async function socket(path, headers = {}) {
    const runtime = new URL(await mf.ready);
    runtime.protocol = runtime.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(new URL(path, runtime), {headers:{'MF-Original-URL':`https://example.com${path}`, ...headers}});
    const messages = [];
    ws.on('error', () => {});
    ws.on('message', (data, binary) => messages.push(binary ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.toString()));
    return new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () => { clients.push(ws); resolve({response:{status:101}, ws, messages}); });
      ws.once('unexpected-response', (request, response) => {
        request.on('error', reject);
        request.socket.on('error', reject);
        response.on('error', reject);
        response.once('end', () => {request.destroy(); resolve({response:{status:response.statusCode}});});
        response.resume();
      });
    });
  }
  function agentHeaders(node = 'node-a') { return {Authorization: `Bearer ${nodes[node].token}`, 'X-CFSM-Server-Id': node}; }
  async function control(node = 'node-a') {
    const peer = await socket('/api/agent/terminal/control', agentHeaders(node));
    if (peer.ws) { peer.ws.send(JSON.stringify({type:'hello', protocol:1, platform:'linux', capabilities:['terminal.pty.v1']})); await until(async () => (await (await action('terminal_status', {serverId:node})).json()).supported); }
    return peer;
  }
  return {mf, db, token, otherToken, nodes, fetch, action, socket, agentHeaders, control, clients, async dispose() {for (const ws of clients) {try {ws.terminate();} catch {}} await mf.dispose(); clearSiteSettingsCache();}};
}

export async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Timed out waiting for observable terminal event');
}
export const controls = peer => peer.messages.filter(value => typeof value === 'string').map(value => JSON.parse(value));

export async function openPair(h, control, requestId = crypto.randomUUID(), node = 'node-a') {
  const response = await h.action('terminal_open', {serverId:node, clientRequestId:requestId, cols:80, rows:24});
  const session = await response.json();
  if (response.status !== 200) throw new Error(`Open rejected: ${response.status} ${JSON.stringify(session)}`);
  await until(() => controls(control).some(frame => frame.sessionId === session.sessionId));
  const open = controls(control).find(frame => frame.sessionId === session.sessionId);
  const browser = await h.socket(session.browserPath, {Cookie:`cfsm_auth=${encodeURIComponent(h.token)}`, Origin:'https://example.com'});
  const agent = await h.socket(`/api/agent/terminal/session/${session.sessionId}`, {...h.agentHeaders(node), 'X-CFSM-Terminal-Ticket':open.ticket});
  return {session, open, browser, agent};
}

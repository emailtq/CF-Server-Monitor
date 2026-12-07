import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import WebSocket from 'ws';
import { createHistoryTableSql } from '../src/utils/historyFields.js';
import { buildHistoryId } from '../src/database/indexOptimization.js';
import { issueNodeToken } from '../src/database/nodeCredentials.js';
import { enableTerminalNode } from '../src/database/terminal.js';
import { saveSiteOptions, clearSiteSettingsCache } from '../src/utils/settings.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { generateToken } from '../src/middleware/auth.js';
import { encryptTurnstileData } from '../src/middleware/turnstile.js';
import {
  ensureMonitorTelemetrySchema,
  recordMonitorBatch,
  recordMonitorStandard,
  markMonitorLegacy,
  readMonitorTelemetry
} from '../src/database/monitorTelemetry.js';
import {
  loadMonitorCompatBaseline,
  projectMonitorCompatSnapshot
} from '../src/services/monitorCompatSnapshot.js';
import { stringifyMonitor } from '../src/services/monitorProjection.js';
import { handleServersAPI, handleServerAPI } from '../src/handlers/dashboard.js';
import { serializeAgentRpc } from '../src/shared/monitorAgentProtocol.js';

const ORIGIN = 'https://s2.example.test';
const COMPAT_HOST = 'compat.example.test';
const COMPAT_ORIGIN = `https://${COMPAT_HOST}`;
const JWT_SECRET = 's'.repeat(64);
const ALT_JWT_SECRET = 'r'.repeat(64);
const CF_SUPPORTS = ['cf.report.batch', 'cf.ping.tasks', 'cf.reporting.configure'].map(method => ({ method, version: 1 }));
const TERMINAL_WIRE = 'cf.terminal.v1';

const collectedMetrics = {};
test.after(() => {
  if (process.env.CFSM_S2_METRICS_OUT) {
    writeFileSync(process.env.CFSM_S2_METRICS_OUT, JSON.stringify(collectedMetrics, null, 2));
  }
});

async function until(predicate, label = 'condition', timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function wrapMeasuredDb(rawDb) {
  const stats = {
    dbCalls: 0,
    rowsRead: 0,
    rowsWritten: 0,
    historyQueries: 0,
    historyRowsRead: 0,
    historyRangeBinds: [],
    nativeLatestQueries: 0,
    nativeLatestRowsRead: 0
  };
  const reset = () => {
    stats.dbCalls = 0;
    stats.rowsRead = 0;
    stats.rowsWritten = 0;
    stats.historyQueries = 0;
    stats.historyRowsRead = 0;
    stats.historyRangeBinds = [];
    stats.nativeLatestQueries = 0;
    stats.nativeLatestRowsRead = 0;
  };
  const record = (sql, binds, result) => {
    const read = result?.meta?.rows_read || 0;
    const written = result?.meta?.rows_written || 0;
    stats.dbCalls++;
    stats.rowsRead += read;
    stats.rowsWritten += written;
    if (sql.includes('JOIN metrics_history AS m')) {
      stats.historyQueries++;
      stats.historyRowsRead += read;
      try {
        const parsed = JSON.parse(binds[0] || '[]');
        stats.historyRangeBinds.push(parsed.map(item => item[0]));
      } catch {
        stats.historyRangeBinds.push([]);
      }
    }
    if (sql.includes('FROM monitor_telemetry_nodes')) {
      stats.nativeLatestQueries++;
      stats.nativeLatestRowsRead += read;
    }
  };
  const wrapStmt = (stmt, sql, binds = []) => ({
    _stmt: stmt,
    _sql: sql,
    _binds: binds,
    bind(...args) {
      return wrapStmt(stmt.bind(...args), sql, args);
    },
    async all(...args) {
      const res = await stmt.all(...args);
      record(sql, binds, res);
      return res;
    },
    async first(...args) {
      const res = await stmt.all();
      record(sql, binds, res);
      return args.length ? res.results[0]?.[args[0]] : (res.results[0] ?? null);
    },
    async run(...args) {
      const res = await stmt.run(...args);
      record(sql, binds, res);
      return res;
    }
  });
  const db = {
    prepare(sql) {
      return wrapStmt(rawDb.prepare(sql), sql);
    },
    async batch(stmts) {
      const results = await rawDb.batch(stmts.map(s => s._stmt || s));
      results.forEach((res, idx) => {
        record(stmts[idx]?._sql || '<batch>', stmts[idx]?._binds || [], res);
      });
      return results;
    }
  };
  return { db, stats, reset, snapshot: () => structuredClone(stats) };
}

function makeBatchFrame(sequence, sampledAt, cpu, rx, tx, stream = 's2-stream') {
  return serializeAgentRpc({
    method: 'cf.report.batch',
    id: `batch-${sequence}`,
    params: {
      version: 1,
      stream,
      sequence,
      clock: { local_ts: sampledAt, accurate_ts: null, offset_ms: null, source: null, round_trip_ms: null, sample_age_ms: null },
      samples: [
        {
          sampledAt: sampledAt - 1000,
          elapsedMs: 1000,
          report: {
            boot_id: 'boot-1/eth0',
            uptime: 120,
            cpu,
            load: [0.5, 0.4, 0.3],
            mem_total: 268435456,
            mem_used: 67108864,
            swap_total: 0,
            swap_used: 0,
            disk_total: 10737418240,
            disk_used: 2147483648,
            net_rx_total: String(BigInt(rx) - 100n),
            net_tx_total: String(BigInt(tx) - 100n),
            net_rx: 1024,
            net_tx: 2048,
            tcp: 5,
            udp: 2,
            procs: 42
          },
          extra: {}
        },
        {
          sampledAt,
          elapsedMs: 1000,
          report: {
            boot_id: 'boot-1/eth0',
            uptime: 121,
            cpu,
            load: [0.5, 0.4, 0.3],
            mem_total: 268435456,
            mem_used: 67108864,
            swap_total: 0,
            swap_used: 0,
            disk_total: 10737418240,
            disk_used: 2147483648,
            net_rx_total: String(rx),
            net_tx_total: String(tx),
            net_rx: 1024,
            net_tx: 2048,
            tcp: 5,
            udp: 2,
            procs: 42
          },
          extra: {}
        }
      ],
      probes: []
    }
  }, {
    implemented: [{ method: 'cf.report.batch', version: 1 }],
    negotiated: [{ method: 'cf.report.batch', version: 1 }]
  });
}

const runtimeBundle = build({
  stdin: {
    resolveDir: process.cwd(),
    sourcefile: 's2-mixed-runtime-worker.mjs',
    contents: `
      import worker, { MetricsBroadcaster } from './src/index.js';
      import { TerminalBroker } from './src/durable/TerminalBroker.js';

      const nativeNow = Date.now;
      let clockOffset = 0;
      Date.now = () => nativeNow() + clockOffset;
      const nativeTick = performance.now.bind(performance);
      let tickOffset = 0;
      Object.defineProperty(performance, 'now', { value: () => nativeTick() + tickOffset });

      const nativeSetTimeout = globalThis.setTimeout;
      const nativeClearTimeout = globalThis.clearTimeout;
      const nativeSetInterval = globalThis.setInterval;
      const nativeClearInterval = globalThis.clearInterval;
      const activeTimeouts = new Set();
      const activeIntervals = new Set();
      let timeoutsCreated = 0;
      let intervalsCreated = 0;

      globalThis.setTimeout = (fn, delay, ...args) => {
        timeoutsCreated++;
        let handle;
        handle = nativeSetTimeout((...cbArgs) => {
          activeTimeouts.delete(handle);
          return fn(...cbArgs);
        }, delay, ...args);
        activeTimeouts.add(handle);
        return handle;
      };
      globalThis.clearTimeout = (handle) => {
        activeTimeouts.delete(handle);
        return nativeClearTimeout(handle);
      };
      globalThis.setInterval = (fn, delay, ...args) => {
        intervalsCreated++;
        const handle = nativeSetInterval(fn, delay, ...args);
        activeIntervals.add(handle);
        return handle;
      };
      globalThis.clearInterval = (handle) => {
        activeIntervals.delete(handle);
        return nativeClearInterval(handle);
      };

      function createCountedDb(rawDb) {
        const stats = {
          dbCalls: 0,
          rowsRead: 0,
          rowsWritten: 0,
          historyQueries: 0,
          historyRowsRead: 0,
          historyWrites: 0,
          authorityReads: 0
        };
        const reset = () => {
          stats.dbCalls = 0;
          stats.rowsRead = 0;
          stats.rowsWritten = 0;
          stats.historyQueries = 0;
          stats.historyRowsRead = 0;
          stats.historyWrites = 0;
          stats.authorityReads = 0;
        };
        const record = (sql, res) => {
          const read = res?.meta?.rows_read || 0;
          const written = res?.meta?.rows_written || 0;
          stats.dbCalls++;
          stats.rowsRead += read;
          stats.rowsWritten += written;
          if (sql.includes('JOIN metrics_history AS m')) {
            stats.historyQueries++;
            stats.historyRowsRead += read;
          }
          if (sql.includes('INSERT INTO metrics_history')) {
            stats.historyWrites++;
          }
          if (sql.includes('n.token_version')) {
            stats.authorityReads++;
          }
        };
        const wrap = (stmt, sql) => ({
          _stmt: stmt,
          _sql: sql,
          bind(...args) { return wrap(stmt.bind(...args), sql); },
          async all(...args) { const r = await stmt.all(...args); record(sql, r); return r; },
          async first(...args) {
            const r = await stmt.all();
            record(sql, r);
            return args.length ? r.results[0]?.[args[0]] : (r.results[0] ?? null);
          },
          async run(...args) { const r = await stmt.run(...args); record(sql, r); return r; }
        });
        const db = new Proxy(rawDb, {
          get(target, key) {
            if (key === 'prepare') return sql => wrap(target.prepare(sql), sql);
            if (key === 'batch') return async stmts => {
              const raw = stmts.map(s => s._stmt || s);
              const results = await target.batch(raw);
              results.forEach((r, idx) => record(stmts[idx]?._sql || '<batch>', r));
              return results;
            };
            return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
          }
        });
        return { db, stats, reset };
      }

      export class InstrumentedMetricsBroadcaster extends MetricsBroadcaster {
        constructor(state, env) {
          const storageCounts = { puts: 0, gets: 0, lists: 0, deletes: 0, alarms: 0, alarmReads: 0 };
          const wrappedStorage = new Proxy(state.storage, {
            get(target, op) {
              if (op === 'put') return (...args) => { storageCounts.puts++; return target.put(...args); };
              if (op === 'get') return (...args) => { storageCounts.gets++; return target.get(...args); };
              if (op === 'list') return (...args) => { storageCounts.lists++; return target.list(...args); };
              if (op === 'delete') return (...args) => { storageCounts.deletes++; return target.delete(...args); };
              if (op === 'getAlarm') return (...args) => { storageCounts.alarmReads++; return target.getAlarm(...args); };
              if (op === 'setAlarm') return (...args) => { storageCounts.alarms++; return target.setAlarm(...args); };
              return typeof target[op] === 'function' ? target[op].bind(target) : target[op];
            }
          });
          const wrappedState = new Proxy(state, {
            get(target, key) {
              if (key === 'storage') return wrappedStorage;
              return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
            }
          });
          const counted = createCountedDb(env.DB);
          super(wrappedState, { ...env, DB: counted.db });
          this._s2StorageCounts = storageCounts;
          this._s2Db = counted;
          this._s2RawStorage = state.storage;
          this._s2WsMessages = 0;
        }

        async webSocketMessage(ws, message) {
          this._s2WsMessages++;
          return super.webSocketMessage(ws, message);
        }

        _resetS2Counts() {
          this._s2WsMessages = 0;
          this._s2Db.reset();
          for (const k of Object.keys(this._s2StorageCounts)) this._s2StorageCounts[k] = 0;
          timeoutsCreated = 0;
          intervalsCreated = 0;
        }

        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === '/test/s2-control') {
            const { op, ...fields } = await request.json();
            if (op === 'resetCounts') this._resetS2Counts();
            if (op === 'advance') {
              clockOffset += Number(fields.ms || 0);
              tickOffset += Number(fields.ms || 0);
            }
            if (op === 'drain') {
              for (const id of fields.serverIds || ['node-1', 'node-2', 'node-3', 'node-4']) {
                await this.monitorAgentSession.run(id, async () => {});
              }
            }
            if (op === 'alarm') {
              await this.state.storage.deleteAlarm();
              await this.alarm();
            }
            if (op === 'reconstruct') {
              Object.assign(this, new MetricsBroadcaster(this.state, this.env));
              this.monitorAgentSession.host = this;
              await this.monitorAgentSession.ready;
            }
            if (op === 'refreshCompat') {
              await this._refreshMonitorCompat(Boolean(fields.checkAccess));
            }
            if (op === 'invalidate') {
              await super.fetch(new Request('https://metrics.internal/node-invalidated', {
                method: 'POST',
                body: JSON.stringify({ serverId: fields.serverId, tokenVersion: fields.tokenVersion })
              }));
            }
            const hibSockets = this.state.getWebSockets();
            return Response.json({
              now: Date.now(),
              wsMessages: this._s2WsMessages,
              db: { ...this._s2Db.stats },
              storage: { ...this._s2StorageCounts },
              timers: {
                activeTimeouts: activeTimeouts.size,
                activeIntervals: activeIntervals.size,
                timeoutsCreated,
                intervalsCreated,
                monitorCompatTimerActive: this.monitorCompatTimer !== null,
                frontendBroadcastTimerActive: this.frontendBroadcastTimer !== null
              },
              sockets: {
                hibernatableTotal: hibSockets.length,
                hibernatableMonitorAgents: hibSockets.filter(ws => ws.deserializeAttachment()?.kind === 'monitor-agent').length,
                hibernatableFrontendSubscribers: hibSockets.filter(ws => {
                  const a = ws.deserializeAttachment();
                  return !a || !['agent-report', 'monitor-agent'].includes(a.kind);
                }).length,
                standardLegacyAgents: this.standardAgentWebSockets.size,
                standardLegacyAgentCount: this.standardAgentWebSocketCount,
                standardCompatViewers: this.monitorCompatSockets.size
              },
              alarm: await this._s2RawStorage.getAlarm(),
              owners: [...this.monitorAgentSession.owners.entries()],
              latestIds: [...this.latestReportUpdates.keys()],
              latestEntries: [...this.latestReportUpdates.entries()],
              inputIds: [...this.monitorAgentSession.inputs.keys()]
            });
          }
          return super.fetch(request);
        }
      }

      export class InstrumentedTerminalBroker {
        constructor(state, env) {
          this.rawState = state;
          this.wsMessages = 0;
          this.attachmentWrites = 0;
          this.storageCounts = { gets: 0, puts: 0, deletes: 0, lists: 0, alarms: 0, alarmReads: 0 };
          const sc = this.storageCounts;
          const self = this;
          const wrappedStorage = new Proxy(state.storage, {
            get(target, op) {
              if (op === 'get') return (...args) => { sc.gets++; return target.get(...args); };
              if (op === 'put') return (...args) => { sc.puts++; return target.put(...args); };
              if (op === 'delete') return (...args) => { sc.deletes++; return target.delete(...args); };
              if (op === 'list') return (...args) => { sc.lists++; return target.list(...args); };
              if (op === 'getAlarm') return (...args) => { sc.alarmReads++; return target.getAlarm(...args); };
              if (op === 'setAlarm' || op === 'deleteAlarm') return (...args) => { sc.alarms++; return target[op](...args); };
              return typeof target[op] === 'function' ? target[op].bind(target) : target[op];
            }
          });
          const wrappedState = new Proxy(state, {
            get(target, key) {
              if (key === 'storage') return wrappedStorage;
              if (key === 'acceptWebSocket') return (ws, tags) => {
                const origSerialize = ws.serializeAttachment.bind(ws);
                ws.serializeAttachment = (value) => {
                  self.attachmentWrites++;
                  return origSerialize(value);
                };
                return target.acceptWebSocket(ws, tags);
              };
              return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
            }
          });
          this.countedDb = createCountedDb(env.DB);
          this.broker = new TerminalBroker(wrappedState, { ...env, DB: this.countedDb.db });
        }

        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname === '/test/broker-control') {
            const { op } = await request.json();
            await this.broker.ready;
            if (op === 'resetCounts') {
              this.wsMessages = 0;
              this.attachmentWrites = 0;
              this.countedDb.reset();
              for (const k of Object.keys(this.storageCounts)) this.storageCounts[k] = 0;
            }
            return Response.json({
              wsMessages: this.wsMessages,
              attachmentWrites: this.attachmentWrites,
              db: { ...this.countedDb.stats },
              storage: { ...this.storageCounts },
              peers: this.broker.peers.size,
              alarm: await this.rawState.storage.getAlarm(),
              attachments: this.rawState.getWebSockets().map(ws => ws.deserializeAttachment())
            });
          }
          return this.broker.fetch(request);
        }

        async webSocketMessage(ws, msg) {
          this.wsMessages++;
          return this.broker.webSocketMessage(ws, msg);
        }
        webSocketClose(ws) { return this.broker.webSocketClose(ws); }
        webSocketError(ws) { return this.broker.webSocketError(ws); }
        alarm() { return this.broker.alarm(); }
      }

      export default {
        fetch(request, env, ctx) {
          const url = new URL(request.url);
          if (url.pathname === '/test/s2-control') {
            return env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global')).fetch(request);
          }
          if (url.pathname === '/test/broker-control') {
            const node = url.searchParams.get('node') || 'node-1';
            return env.TERMINAL_BROKER.get(env.TERMINAL_BROKER.idFromName(node)).fetch(request);
          }
          if (url.searchParams.get('monitor_protocol') === '1') {
            return worker.fetch(request, { ...env, MONITOR_FRONTEND_MODE: 'monitor', MONITOR_COMPAT_HOST: undefined }, ctx);
          }
          return worker.fetch(request, env, ctx);
        }
      };
    `
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  external: ['cloudflare:*']
});

async function createS2Runtime(t, { nodeIds = ['node-1', 'node-2', 'node-3', 'node-4'], isPublic = true, frontendMode = 'monitor' } = {}) {
  const mf = new Miniflare({
    modules: true,
    script: (await runtimeBundle).outputFiles[0].text,
    compatibilityDate: '2024-12-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 's2-mixed-hibernation-' + crypto.randomUUID() },
    durableObjects: {
      METRICS_BROADCASTER: { className: 'InstrumentedMetricsBroadcaster', useSQLite: true },
      TERMINAL_BROKER: { className: 'InstrumentedTerminalBroker', useSQLite: true }
    },
    bindings: {
      MONITOR_FRONTEND_MODE: frontendMode,
      MONITOR_COMPAT_HOST: COMPAT_HOST,
      CORS_ALLOWED_ORIGINS: ORIGIN,
      API_SECRET: 'test-s2-report-secret'
    }
  });
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) {
      try { ws.terminate(); } catch {}
    }
    await mf.dispose();
    clearAllCaches();
    clearSiteSettingsCache();
  });
  const db = await mf.getD1Database('DB');
  const { initDatabase } = await import('../src/database/schema.js?s2=' + crypto.randomUUID());
  await initDatabase(db);
  await saveSiteOptions(db, {
    jwt_secret: JWT_SECRET,
    wss_report_enabled: 'true',
    terminal_enabled: 'true',
    is_public: isPublic ? 'true' : 'false',
    show_price: 'true',
    show_expire: 'true',
    show_tf: 'true',
    custom_ct: '', custom_cu: '', custom_cm: '', custom_bd: '',
    node_1: '', node_2: '', node_3: '', node_4: '', extra_ping_nodes: []
  });
  const nodes = {};
  for (const [idx, id] of nodeIds.entries()) {
    await db.prepare(
      `INSERT INTO servers (id, name, sort_order, history_partition_id, price, currency, billing_cycle, expire_date, traffic_limit, reset_day, public_remark, note, region)
       VALUES (?, ?, ?, ?, '9.99', '$', 'month', '2028-12-31', '5', 1, ?, 'SECRET_PRIVATE_NOTE', 'us')`
    ).bind(id, `Node ${idx + 1}`, idx + 1, idx + 10, `remark-${id}`).run();
    const issued = await issueNodeToken(db, id);
    await enableTerminalNode(db, id, issued.version);
    nodes[id] = issued;
  }

  const fetch = (path, init = {}, origin = ORIGIN) => mf.dispatchFetch(`${origin}${path}`, init);
  const control = async (op, fields = {}) => (await fetch('/test/s2-control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op, ...fields })
  })).json();
  const brokerControl = async (op, node = 'node-1') => (await fetch(`/test/broker-control?node=${encodeURIComponent(node)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op })
  })).json();

  async function openWs(path, { origin = ORIGIN, node = null, headers = {} } = {}) {
    const runtime = new URL(await mf.ready);
    runtime.protocol = runtime.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(new URL(path, runtime), {
      headers: {
        'MF-Original-URL': `${origin}${path}`,
        ...(node ? { Authorization: `Bearer ${nodes[node].token}` } : {}),
        ...headers
      }
    });
    sockets.push(ws);
    const messages = [];
    const closed = new Promise(resolve => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
    ws.on('error', () => {});
    ws.on('message', (data, binary) => messages.push(binary ? data : data.toString()));
    return new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () => resolve({ status: 101, ws, messages, closed }));
      ws.once('unexpected-response', (req, res) => {
        req.on('error', reject);
        req.socket.on('error', reject);
        res.on('error', reject);
        res.resume();
        res.once('end', () => {
          req.destroy();
          resolve({ status: res.statusCode, messages, closed });
        });
      });
    });
  }

  return { mf, db, nodes, fetch, control, brokerControl, openWs };
}

test('loadMonitorCompatBaseline and 10s refresh reuse authoritative native latest without scanning metrics_history, preserving legacy and rollback contracts', async t => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: 's2-baseline-20-' + crypto.randomUUID() }
  });
  t.after(async () => {
    await mf.dispose();
    clearAllCaches();
  });
  const rawDb = await mf.getD1Database('DB');
  await rawDb.batch([
    rawDb.prepare('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)'),
    rawDb.prepare(`CREATE TABLE servers (
      id TEXT PRIMARY KEY, name TEXT, sort_order INTEGER DEFAULT 0, is_hidden TEXT DEFAULT '0',
      server_group TEXT DEFAULT 'GroupA', region TEXT DEFAULT 'us', history_partition_id INTEGER,
      timestamp INTEGER DEFAULT 0, price TEXT DEFAULT '12.50', currency TEXT DEFAULT '$',
      billing_cycle TEXT DEFAULT 'month', expire_date TEXT DEFAULT '2028-06-01',
      traffic_limit TEXT DEFAULT '10', traffic_calc_type TEXT DEFAULT 'total',
      reset_day INTEGER DEFAULT 1, public_remark TEXT DEFAULT '', note TEXT DEFAULT 'private'
    )`),
    rawDb.prepare('CREATE TABLE terminal_nodes (server_id TEXT PRIMARY KEY, token_version INTEGER)'),
    rawDb.prepare(createHistoryTableSql('metrics_history')),
    rawDb.prepare("INSERT INTO settings VALUES ('site_options', '{\"is_public\":\"true\"}')")
  ]);
  await ensureMonitorTelemetrySchema(rawDb);

  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const legacyTs = now - 30_000;
  const nativeTs = now - 5_000;
  const rollbackTs = now - 1_000;

  // Seed 20 servers (node-01 .. node-20), each with 3 legacy metrics_history rows
  for (let i = 1; i <= 20; i++) {
    const id = `node-${String(i).padStart(2, '0')}`;
    const partition = 100 + i;
    await rawDb.batch([
      rawDb.prepare(
        'INSERT INTO servers (id, name, sort_order, history_partition_id, public_remark) VALUES (?, ?, ?, ?, ?)'
      ).bind(id, `Srv ${i}`, i, partition, `pub-${i}`),
      rawDb.prepare('INSERT INTO terminal_nodes (server_id, token_version) VALUES (?, 1)').bind(id)
    ]);
    for (const offset of [90_000, 60_000, 30_000]) {
      const ts = now - offset;
      await rawDb.prepare(`INSERT INTO metrics_history (
        id, server_id, timestamp, cpu, load_avg, ram_total, ram_used, swap_total, swap_used,
        disk_total, disk_used, net_in_speed, net_out_speed, net_rx, net_tx, net_rx_monthly, net_tx_monthly,
        processes, tcp_conn, udp_conn, cpu_cores, cpu_info, os, arch, kernel_version, boot_time, agent_version, region
      ) VALUES (?, ?, ?, ?, '0.2 0.2 0.2', 512, 128, 0, 0, 2048, 512, 100, 200, 5000, 6000, 1000, 2000,
        20, 3, 1, 2, 'EPYC', 'Debian 12', 'x86_64', '6.6', ?, 'v1.9', 'us')`)
        .bind(buildHistoryId(partition, ts), id, ts, 10 + i, ts - 120_000).run();
    }
  }

  // Promote all 20 servers to authoritative native core (10 CF batch + 10 standard native)
  for (let i = 1; i <= 20; i++) {
    const id = `node-${String(i).padStart(2, '0')}`;
    const principal = { serverId: id, tokenVersion: 1 };
    const session = {
      generation: 1,
      leaseUntil: Date.now() + 60_000,
      admitStream: true,
      assertCurrent: async () => true,
      isCurrent: () => true,
      facts: { os: 'Ubuntu 24.04', arch: 'arm64', virt: 'kvm', kernel: '6.8', cpu_name: 'Neoverse', cpu_cores: 4, agent_version: 'v2.9' },
      calendar: { resetDay: 1 },
      tasks: []
    };
    if (i <= 10) {
      await recordMonitorBatch(
        { DB: rawDb },
        principal,
        session,
        makeBatchFrame(1, nativeTs, 50 + i, String(9007199254740992n + BigInt(i * 100)), String(5000 + i * 100))
      );
    } else {
      await recordMonitorStandard(
        { DB: rawDb },
        principal,
        session,
        {
          receivedAt: nativeTs,
          facts: session.facts,
          report: {
            boot_id: 'std-boot/eth0',
            uptime: 300,
            cpu: 50 + i,
            load: [1.1, 0.9, 0.7],
            mem_total: 536870912,
            mem_used: 134217728,
            swap_total: 0,
            swap_used: 0,
            disk_total: 21474836480,
            disk_used: 4294967296,
            net_rx_total: String(10_000 + i),
            net_tx_total: String(20_000 + i),
            net_rx: 512,
            net_tx: 768,
            tcp: 8,
            udp: 4,
            procs: 55
          },
          byteTokens: {
            mem_total: '536870912',
            mem_used: '134217728',
            swap_total: '0',
            swap_used: '0',
            disk_total: '21474836480',
            disk_used: '4294967296',
            net_rx: '512',
            net_tx: '768'
          }
        }
      );
    }
  }

  // Prime monitor_compat_ids once so steady-state 10s refresh costs are measured cleanly
  await loadMonitorCompatBaseline(rawDb);

  const measured = wrapMeasuredDb(rawDb);
  const display = { showPrice: true, showExpire: true, showTraffic: true };
  const allNativeBaseline = await loadMonitorCompatBaseline(measured.db);
  const allNativeStats = measured.snapshot();
  const allNativeStandard = JSON.parse(stringifyMonitor(
    projectMonitorCompatSnapshot(allNativeBaseline, { display, latestReportUpdates: [], now, standard: true })
  ));
  const allNativeCompat = projectMonitorCompatSnapshot(allNativeBaseline, { display, latestReportUpdates: [], now, standard: false });

  assert.equal(allNativeStandard.nodes.length, 20);
  assert.equal(allNativeCompat.nodes.length, 20);
  assert.equal(allNativeStandard.nodes[0].metrics.cpu, 51);
  assert.equal(allNativeStandard.nodes[0].os, 'Ubuntu 24.04');
  assert.equal(allNativeStandard.nodes[0].virt, 'kvm');
  assert.equal(allNativeStandard.nodes[0].public_remark, 'pub-1');
  assert.equal(allNativeStandard.nodes[19].metrics.cpu, 70);

  // Now convert fleet to mixed:
  // - node-01..node-10 remain active native (5 CF batch + 5 standard native: adjust 6..10 to remain CF, 11..15 rollback to legacy, 16..20 reset to unmigrated legacy)
  // Specifically:
  //   * node-01..node-05 (CF batch) + node-11..node-15 (standard native) = 10 active native nodes
  //   * node-06..node-10: rolled back via markMonitorLegacy + fresher metrics_history rows (5 rollback legacy nodes)
  //   * node-16..node-20: pure unmigrated legacy nodes (delete from monitor_telemetry_nodes, keep metrics_history) (5 pure legacy nodes)
  //   * node-21: newly created server with partition 121 and NO samples anywhere
  //   * node-22: probe-only native server (ping.result recorded, no report yet) with an older metrics_history row
  for (let i = 6; i <= 10; i++) {
    const id = `node-${String(i).padStart(2, '0')}`;
    const partition = 100 + i;
    await markMonitorLegacy(rawDb, id, 2);
    await rawDb.prepare(`INSERT INTO metrics_history (
      id, server_id, timestamp, cpu, load_avg, ram_total, ram_used, swap_total, swap_used,
      disk_total, disk_used, net_in_speed, net_out_speed, net_rx, net_tx, net_rx_monthly, net_tx_monthly,
      processes, tcp_conn, udp_conn, cpu_cores, cpu_info, os, arch, kernel_version, boot_time, agent_version, region
    ) VALUES (?, ?, ?, ?, '0.7 0.6 0.5', 512, 256, 0, 0, 2048, 1024, 300, 400, 9000, 9500, 3333, 4444,
      30, 6, 2, 2, 'EPYC', 'Debian 12', 'x86_64', '6.6', ?, 'v1.9-legacy', 'us')`)
      .bind(buildHistoryId(partition, rollbackTs), id, rollbackTs, 80 + i, rollbackTs - 60_000).run();
  }
  for (let i = 16; i <= 20; i++) {
    const id = `node-${String(i).padStart(2, '0')}`;
    await rawDb.prepare('DELETE FROM monitor_telemetry_nodes WHERE server_id = ?').bind(id).run();
  }
  await rawDb.batch([
    rawDb.prepare("INSERT INTO servers (id, name, sort_order, history_partition_id, public_remark) VALUES ('node-21', 'Srv 21 Empty', 21, 121, 'empty')"),
    rawDb.prepare("INSERT INTO servers (id, name, sort_order, history_partition_id, public_remark) VALUES ('node-22', 'Srv 22 ProbeOnly', 22, 122, 'probe-only')"),
    rawDb.prepare("INSERT INTO terminal_nodes (server_id, token_version) VALUES ('node-22', 1)"),
    rawDb.prepare(`INSERT INTO metrics_history (
      id, server_id, timestamp, cpu, load_avg, ram_total, ram_used, swap_total, swap_used,
      disk_total, disk_used, net_in_speed, net_out_speed, net_rx, net_tx, net_rx_monthly, net_tx_monthly,
      processes, tcp_conn, udp_conn, cpu_cores, cpu_info, os, arch, kernel_version, boot_time, agent_version, region
    ) VALUES (?, 'node-22', ?, 37, '0.3 0.2 0.1', 256, 64, 0, 0, 1024, 256, 50, 60, 700, 800, 111, 222,
      12, 2, 1, 2, 'Xeon', 'Alpine', 'x86_64', '6.1', ?, 'v1.8', 'us')`)
      .bind(buildHistoryId(122, legacyTs), legacyTs, legacyTs - 60_000)
  ]);
  await recordMonitorStandard(
    { DB: rawDb },
    { serverId: 'node-22', tokenVersion: 1 },
    {
      generation: 1,
      leaseUntil: Date.now() + 60_000,
      assertCurrent: async () => true,
      isCurrent: () => true,
      calendar: { resetDay: 1 }
    },
    { receivedAt: nativeTs, probe: { taskId: 1, metricId: 'p_a', sampledAt: nativeTs, latencyMs: 12, latencyToken: '12' } }
  );

  // Prime compat IDs for node-21 and node-22 before steady-state measurement
  await loadMonitorCompatBaseline(rawDb);

  measured.reset();
  const mixedBaseline = await loadMonitorCompatBaseline(measured.db);
  const mixedStats = measured.snapshot();
  const mixedStandard = JSON.parse(stringifyMonitor(
    projectMonitorCompatSnapshot(mixedBaseline, { display, latestReportUpdates: [], now, standard: true })
  ));
  const mixedCompat = projectMonitorCompatSnapshot(mixedBaseline, { display, latestReportUpdates: [], now, standard: false });

  collectedMetrics.snapshotBaseline20 = {
    allNative20: allNativeStats,
    mixed10NativePlus12Fallback: mixedStats
  };

  // Contract preservation checks across all 4 node states in mixed fleet:
  const byName = name => mixedStandard.nodes.find(n => n.name === name);
  const byCompatName = name => mixedCompat.nodes.find(n => n.name === name);
  // 1) Active CF native node (node-01)
  assert.equal(byName('Srv 1').metrics.cpu, 51);
  assert.equal(byName('Srv 1').os, 'Ubuntu 24.04');
  // 2) Active standard native node (node-11)
  assert.equal(byName('Srv 11').metrics.cpu, 61);
  assert.equal(byCompatName('Srv 11').online, true);
  assert.equal(byCompatName('Srv 11').month_rx, 1000);
  // 3) Rolled-back native->legacy node via markMonitorLegacy (node-06): MUST read fresher metrics_history row!
  assert.equal(byName('Srv 6').metrics.cpu, 86);
  assert.equal(byCompatName('Srv 6').metrics.cpu, 86);
  assert.equal(byName('Srv 6').agent_version, 'v1.9-legacy');
  assert.equal(byName('Srv 6').last_seen, Math.floor(rollbackTs / 1000));
  assert.equal(byCompatName('Srv 6').month_rx, 3333);
  // 4) Pure unmigrated legacy node (node-16): reads metrics_history
  assert.equal(byName('Srv 16').metrics.cpu, 26);
  assert.equal(byName('Srv 16').last_seen, Math.floor(legacyTs / 1000));
  // 5) Newly created node with no samples (node-21)
  assert.deepEqual([byName('Srv 21 Empty').online, byName('Srv 21 Empty').last_seen, byName('Srv 21 Empty').metrics], [false, 0, null]);
  // 6) Probe-only native node before first resource report (node-22): projectMonitorLatest is null, preserves legacy fallback
  assert.equal(byName('Srv 22 ProbeOnly').metrics.cpu, 37);

  // Core S2 efficiency assertions (RED before fix, GREEN after fix):
  assert.equal(allNativeStats.historyQueries, 0, 'all-native 20-node refresh must execute 0 metrics_history queries');
  assert.equal(allNativeStats.historyRowsRead, 0, 'all-native 20-node refresh must read 0 rows from metrics_history');
  assert.equal(mixedStats.historyQueries, 1, 'mixed refresh queries metrics_history once for non-native partitions only');
  const queriedMixedIds = mixedStats.historyRangeBinds[0] || [];
  assert.equal(queriedMixedIds.length, 12, 'mixed refresh must exclude the 10 authoritative native nodes from metrics_history scan');
  for (const activeNativeId of ['node-01', 'node-05', 'node-11', 'node-15']) {
    assert.equal(queriedMixedIds.includes(activeNativeId), false, `${activeNativeId} already has core latest and must not scan metrics_history`);
  }
});

test('mixed vs all-native live MetricsBroadcaster workload, resident standard-socket boundaries and zero-timer idle state', async t => {
  // Run Scenario 1: mixed (2 legacy /update WS + 1 standard native + 1 negotiated CF native)
  const mixed = await createS2Runtime(t, { nodeIds: ['node-1', 'node-2', 'node-3', 'node-4'] });
  const leg1 = await mixed.openWs('/update', { node: 'node-1' });
  const leg2 = await mixed.openWs('/update', { node: 'node-2' });
  const natStd = await mixed.openWs('/api/agent/ws', { node: 'node-3' });
  const natCf = await mixed.openWs('/api/agent/ws', { node: 'node-4' });
  for (const p of [leg1, leg2, natStd, natCf]) assert.equal(p.status, 101);

  natCf.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'caps', method: 'cf.capabilities', params: { version: 1, supports: CF_SUPPORTS } }));
  await until(() => natCf.messages.some(m => JSON.parse(m).id === 'caps'), 'CF capabilities');

  // Connect one standard Monitor viewer and one legacy CF frontend subscriber
  const mixedViewer = await mixed.openWs('/api/ws?monitor_protocol=1');
  const mixedCfSub = await mixed.openWs('/api/ws?subscribe=all');
  assert.equal(mixedViewer.status, 101);
  assert.equal(mixedCfSub.status, 101);
  await until(() => mixedViewer.messages.length >= 1 && mixedCfSub.messages.length >= 1, 'initial viewer frames');
  mixedCfSub.ws.send(JSON.stringify({ type: 'subscribe', ids: ['node-1', 'node-2', 'node-3', 'node-4'] }));
  await until(() => mixedCfSub.messages.some(m => JSON.parse(m).type === 'subscribed'), 'legacy subscribed');

  await mixed.control('resetCounts');
  const reportTs = Date.now();
  for (const [idx, peer, id] of [[1, leg1, 'node-1'], [2, leg2, 'node-2']]) {
    peer.ws.send(JSON.stringify({
      type: 'update',
      id,
      payload: {
        metrics: {
          timestamp: reportTs,
          cpu: 20 + idx,
          load: [0.3, 0.2, 0.1],
          ram_total: 512,
          ram_used: 128,
          swap_total: 0,
          swap_used: 0,
          disk_total: 2048,
          disk_used: 512,
          net_in_speed: 100,
          net_out_speed: 200,
          net_rx: 1000,
          net_tx: 2000,
          net_rx_monthly: 500,
          net_tx_monthly: 600,
          processes: 15,
          tcp_conn: 3,
          udp_conn: 1,
          boot_time: String(reportTs - 60_000)
        }
      }
    }));
  }
  await until(() => leg1.messages.some(m => JSON.parse(m).type === 'ack') && leg2.messages.some(m => JSON.parse(m).type === 'ack'), 'legacy ACKs');

  natStd.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'hello', params: { os: 'Debian 12', arch: 'x86_64', cpu_cores: 2 } }));
  natStd.ws.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'report',
    params: {
      boot_id: 'b3/eth0', uptime: 100, cpu: 33, load: [0.4, 0.3, 0.2],
      mem_total: 268435456, mem_used: 67108864, swap_total: 0, swap_used: 0,
      disk_total: 1073741824, disk_used: 268435456, net_rx_total: 1000, net_tx_total: 2000,
      net_rx: 120, net_tx: 240, tcp: 4, udp: 1, procs: 20
    }
  }));
  natCf.ws.send(makeBatchFrame(1, reportTs, 44, '5000', '6000', 'mixed-cf-stream'));
  await until(() => natCf.messages.some(m => JSON.parse(m).id === 'batch-1'), 'CF batch ACK');
  await mixed.control('drain');

  // Verify nativeTakenOver blocks stale legacy /push on native-owned node-3
  const stalePush = await (await mixed.fetch('/__test_unused')).status;
  void stalePush;
  const ns = await mixed.mf.getDurableObjectNamespace('METRICS_BROADCASTER');
  const globalHub = ns.get(ns.idFromName('global'));
  const skippedPush = await (await globalHub.fetch('http://internal/push/node-3', {
    method: 'POST',
    body: JSON.stringify({ cpu: 99 })
  })).json();
  assert.equal(skippedPush.skipped, true, 'nativeTakenOver must suppress legacy /push');

  // Advance 11s and trigger 10s snapshot refresh while mixed connections are active
  await mixed.control('advance', { ms: 11_000 });
  await mixed.control('refreshCompat');
  const mixedActiveSnap = await mixed.control('noop');

  // Honest non-hibernatable boundary assertions while legacy /update & viewer standard sockets exist:
  assert.equal(mixedActiveSnap.sockets.standardLegacyAgents, 2, 'legacy /update keeps 2 non-hibernatable standard sockets');
  assert.equal(mixedActiveSnap.sockets.standardLegacyAgentCount, 2);
  assert.equal(mixedActiveSnap.sockets.standardCompatViewers, 1, 'viewer keeps 1 standard socket');
  assert.equal(mixedActiveSnap.timers.monitorCompatTimerActive, true, 'viewer keeps 2s frame timer active');
  assert.equal(mixedActiveSnap.timers.activeIntervals, 0, 'never uses setInterval');
  assert.equal(mixedActiveSnap.sockets.hibernatableMonitorAgents, 2, '2 native agents use hibernation WebSocket API');

  // Close viewer + legacy frontend + both legacy /update sockets => returns to pure native hibernatable idle state
  mixedViewer.ws.close();
  mixedCfSub.ws.close();
  leg1.ws.close();
  leg2.ws.close();
  await until(async () => {
    const s = await mixed.control('noop');
    return s.sockets.standardLegacyAgents === 0 && s.sockets.standardCompatViewers === 0 && s.timers.activeTimeouts === 0;
  }, 'mixed standard sockets & timers cleaned up');

  // Run Scenario 2: all-native (2 standard native + 2 negotiated CF native)
  const nativeOnly = await createS2Runtime(t, { nodeIds: ['node-1', 'node-2', 'node-3', 'node-4'] });
  const n1 = await nativeOnly.openWs('/api/agent/ws', { node: 'node-1' });
  const n2 = await nativeOnly.openWs('/api/agent/ws', { node: 'node-2' });
  const n3 = await nativeOnly.openWs('/api/agent/ws', { node: 'node-3' });
  const n4 = await nativeOnly.openWs('/api/agent/ws', { node: 'node-4' });
  for (const peer of [n3, n4]) {
    peer.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'caps', method: 'cf.capabilities', params: { version: 1, supports: CF_SUPPORTS } }));
    await until(() => peer.messages.some(m => JSON.parse(m).id === 'caps'), 'all-native CF caps');
  }
  const nativeViewer = await nativeOnly.openWs('/api/ws?monitor_protocol=1');
  await until(() => nativeViewer.messages.length >= 1, 'all-native viewer initial');

  await nativeOnly.control('resetCounts');
  const nativeNow = Date.now();
  for (const [idx, peer] of [[1, n1], [2, n2]]) {
    peer.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'hello', params: { os: 'Debian 12', arch: 'arm64', cpu_cores: 4 } }));
    peer.ws.send(JSON.stringify({
      jsonrpc: '2.0',
      method: 'report',
      params: {
        boot_id: `nb-${idx}/eth0`, uptime: 200, cpu: 20 + idx, load: [0.2, 0.2, 0.2],
        mem_total: 268435456, mem_used: 67108864, swap_total: 0, swap_used: 0,
        disk_total: 1073741824, disk_used: 268435456, net_rx_total: 2000 + idx, net_tx_total: 3000 + idx,
        net_rx: 100, net_tx: 200, tcp: 3, udp: 1, procs: 18
      }
    }));
  }
  n3.ws.send(makeBatchFrame(1, nativeNow, 33, '7000', '8000', 'all-native-3'));
  n4.ws.send(makeBatchFrame(1, nativeNow, 44, '9000', '10000', 'all-native-4'));
  await until(() => n3.messages.some(m => JSON.parse(m).id === 'batch-1') && n4.messages.some(m => JSON.parse(m).id === 'batch-1'), 'all-native batch ACKs');
  await nativeOnly.control('drain');

  await nativeOnly.control('advance', { ms: 11_000 });
  await nativeOnly.control('refreshCompat');
  const allNativeActiveSnap = await nativeOnly.control('noop');

  assert.equal(allNativeActiveSnap.sockets.standardLegacyAgents, 0, 'all-native has 0 non-hibernatable agent sockets');
  assert.equal(allNativeActiveSnap.db.historyWrites, 0, 'all-native writes 0 legacy metrics_history rows');
  // Close viewer so all-native becomes completely idle
  nativeViewer.ws.close();
  await until(async () => {
    const s = await nativeOnly.control('noop');
    return s.sockets.standardCompatViewers === 0 && s.timers.monitorCompatTimerActive === false;
  }, 'all-native viewer closed');

  const allNativeIdleSnap = await nativeOnly.control('noop');
  assert.equal(allNativeIdleSnap.sockets.hibernatableMonitorAgents, 4, 'all 4 native agents stay attached via acceptWebSocket');
  assert.equal(allNativeIdleSnap.sockets.standardLegacyAgents, 0);
  assert.equal(allNativeIdleSnap.sockets.standardCompatViewers, 0);
  assert.equal(allNativeIdleSnap.timers.monitorCompatTimerActive, false);
  assert.equal(allNativeIdleSnap.timers.frontendBroadcastTimerActive, false);
  assert.equal(allNativeIdleSnap.timers.activeTimeouts, 0, 'idle all-native MetricsBroadcaster holds zero setTimeout');
  assert.equal(allNativeIdleSnap.timers.activeIntervals, 0, 'idle all-native MetricsBroadcaster holds zero setInterval');
  assert.ok(Number.isSafeInteger(allNativeIdleSnap.alarm), 'shared DO storage alarm remains scheduled for lease recheck');

  collectedMetrics.liveModeComparison4Nodes = {
    mixedActive: {
      wsMessages: mixedActiveSnap.wsMessages,
      db: mixedActiveSnap.db,
      storage: mixedActiveSnap.storage,
      sockets: mixedActiveSnap.sockets,
      timers: mixedActiveSnap.timers
    },
    allNativeActive: {
      wsMessages: allNativeActiveSnap.wsMessages,
      db: allNativeActiveSnap.db,
      storage: allNativeActiveSnap.storage,
      sockets: allNativeActiveSnap.sockets,
      timers: allNativeActiveSnap.timers
    },
    allNativeIdle: {
      sockets: allNativeIdleSnap.sockets,
      timers: allNativeIdleSnap.timers,
      sharedAlarmScheduled: Number.isSafeInteger(allNativeIdleSnap.alarm)
    }
  };
});

test('quantifies 3 Monitor Agent heartbeats and 2 TerminalBroker control heartbeats (wakeup, D1 and lease semantics)', async t => {
  const h = await createS2Runtime(t, { nodeIds: ['node-1', 'node-2', 'node-3'] });

  // 1) Monitor Standard Native Agent: RFC6455 ping/pong control frame
  const stdAgent = await h.openWs('/api/agent/ws', { node: 'node-1' });
  assert.equal(stdAgent.status, 101);
  await h.control('resetCounts');
  for (let i = 0; i < 3; i++) {
    const pong = new Promise(resolve => stdAgent.ws.once('pong', resolve));
    stdAgent.ws.ping(`rfc-ping-${i}`);
    assert.equal((await pong).toString(), `rfc-ping-${i}`);
  }
  const monitorStdHb = await h.control('noop');
  assert.equal(monitorStdHb.wsMessages, 0, 'RFC6455 ping/pong does not enter webSocketMessage');
  assert.equal(monitorStdHb.db.dbCalls, 0, 'RFC6455 ping/pong makes 0 D1 calls');

  // 2) Monitor Negotiated CF Native Agent: setWebSocketAutoResponse text {"type":"ping"} -> {"type":"pong"}
  const cfAgent = await h.openWs('/api/agent/ws', { node: 'node-2' });
  cfAgent.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'caps', method: 'cf.capabilities', params: { version: 1, supports: CF_SUPPORTS } }));
  await until(() => cfAgent.messages.some(m => JSON.parse(m).id === 'caps'), 'CF caps');
  cfAgent.messages.length = 0;
  await h.control('resetCounts');
  for (let i = 0; i < 3; i++) {
    cfAgent.ws.send('{"type":"ping"}');
    await until(() => cfAgent.messages.filter(m => m === '{"type":"pong"}').length === i + 1, `CF autoresponse pong ${i + 1}`);
  }
  const monitorCfHb = await h.control('noop');
  assert.equal(monitorCfHb.wsMessages, 0, 'CF text ping hits setWebSocketAutoResponse without entering webSocketMessage');
  assert.equal(monitorCfHb.db.dbCalls, 0, 'CF text autoresponse makes 0 D1 calls');
  assert.equal(monitorCfHb.storage.puts + monitorCfHb.storage.gets + monitorCfHb.storage.alarms, 0);

  // 3) Monitor Legacy /update Agent: standard socket text {"type":"ping"} -> {"type":"pong"} (within half-lease vs past half-lease)
  const legAgent = await h.openWs('/update', { node: 'node-3' });
  await until(() => legAgent.messages.some(m => JSON.parse(m).type === 'hello'), 'legacy hello');
  legAgent.messages.length = 0;
  await h.control('resetCounts');
  legAgent.ws.send('{"type":"ping"}');
  await until(() => legAgent.messages.some(m => JSON.parse(m).type === 'pong'), 'legacy young pong');
  const monitorLegYoungHb = await h.control('noop');
  assert.equal(monitorLegYoungHb.db.dbCalls, 0, 'legacy ping within <30s half-lease uses cached lease without D1');

  legAgent.messages.length = 0;
  await h.control('advance', { ms: 31_000 });
  await h.control('resetCounts');
  legAgent.ws.send('{"type":"ping"}');
  await until(() => legAgent.messages.some(m => JSON.parse(m).type === 'pong'), 'legacy half-lease pong');
  const monitorLegRenewalHb = await h.control('noop');
  assert.equal(monitorLegRenewalHb.db.dbCalls, 1, 'legacy ping past 30s half-lease rechecks D1 token_version');
  assert.equal(monitorLegRenewalHb.db.authorityReads, 1);

  // 4) Task 6 Leftover: TerminalBroker Legacy Control Wire {"type":"ping"} -> {"type":"pong"} on node-1
  const termLegacy = await h.openWs('/api/agent/terminal/control', {
    node: 'node-1',
    headers: { 'X-CFSM-Server-Id': 'node-1' }
  });
  assert.equal(termLegacy.status, 101);
  termLegacy.ws.send(JSON.stringify({ type: 'hello', protocol: 1, platform: 'linux', capabilities: ['terminal.pty.v1'] }));
  // Wait for hello mutation to settle
  await sleep(50);
  termLegacy.messages.length = 0;
  await h.brokerControl('resetCounts', 'node-1');
  for (let i = 0; i < 3; i++) {
    termLegacy.ws.send('{"type":"ping"}');
    await until(() => termLegacy.messages.filter(m => JSON.parse(m).type === 'pong').length === i + 1, `legacy terminal pong ${i + 1}`);
  }
  const brokerLegacyHb = await h.brokerControl('stats', 'node-1');
  assert.equal(brokerLegacyHb.wsMessages, 3, 'legacy TerminalBroker ping wakes webSocketMessage to verify generation/credentialVersion');
  assert.equal(brokerLegacyHb.db.dbCalls, 0, 'legacy TerminalBroker ping performs 0 D1 queries');
  assert.equal(brokerLegacyHb.storage.puts, 0, 'legacy TerminalBroker ping performs 0 DO storage writes');
  assert.equal(brokerLegacyHb.attachmentWrites, 0);

  // 5) Task 6 Leftover: TerminalBroker Native TERMINAL_WIRE (cf.terminal.v1) JSON-RPC control ping -> pong on node-2
  const termNative = await h.openWs('/api/agent/terminal/control', {
    node: 'node-2',
    headers: { 'X-CFSM-Terminal-Protocol': TERMINAL_WIRE }
  });
  assert.equal(termNative.status, 101);
  termNative.ws.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'cf.terminal.hello',
    params: { version: 1, protocol: 1, platform: 'linux', capabilities: ['terminal.pty.v1', 'terminal.disable.v1'] }
  }));
  await until(() => termNative.messages.some(m => JSON.parse(m).method === 'cf.terminal.bound'), 'native terminal bound');
  termNative.messages.length = 0;
  await h.brokerControl('resetCounts', 'node-2');
  for (let i = 0; i < 3; i++) {
    termNative.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'cf.terminal.ping', params: { version: 1 } }));
    await until(
      () => termNative.messages.filter(m => JSON.parse(m).method === 'cf.terminal.pong').length === i + 1,
      `native terminal pong ${i + 1}`
    );
  }
  const brokerNativeHb = await h.brokerControl('stats', 'node-2');
  assert.equal(brokerNativeHb.wsMessages, 3, 'native TerminalBroker ping wakes webSocketMessage (no blind autoresponse)');
  assert.equal(brokerNativeHb.db.dbCalls, 3, 'each native cf.terminal.ping runs 1 D1 verifyTerminalAuthority query to renew validUntil');
  assert.equal(brokerNativeHb.db.authorityReads, 3);
  assert.equal(brokerNativeHb.attachmentWrites, 3, 'each native cf.terminal.ping renews attachment.validUntil');
  assert.equal(brokerNativeHb.storage.puts, 0, 'healthy native cf.terminal.ping writes 0 DO KV entries');

  // Verify why TerminalBroker does NOT configure unauthenticated {"type":"ping"} autoresponse:
  // (a) cross-wire {"type":"ping"} on cf.terminal.v1 fails closed instead of returning {"type":"pong"}
  termNative.ws.send('{"type":"ping"}');
  const wrongWireClose = await termNative.closed;
  assert.equal(wrongWireClose.code, 1000);
  assert.equal(termNative.messages.includes('{"type":"pong"}'), false, 'must never auto-respond legacy pong on cf.terminal.v1');

  // (b) revoking token_version in D1 causes the next cf.terminal.ping to reject and close control immediately
  const termRevoke = await h.openWs('/api/agent/terminal/control', {
    node: 'node-2',
    headers: { 'X-CFSM-Terminal-Protocol': TERMINAL_WIRE }
  });
  termRevoke.ws.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'cf.terminal.hello',
    params: { version: 1, protocol: 1, platform: 'linux', capabilities: ['terminal.pty.v1'] }
  }));
  await until(() => termRevoke.messages.some(m => JSON.parse(m).method === 'cf.terminal.bound'), 'rebound native control');
  await h.db.prepare("UPDATE terminal_nodes SET token_version = token_version + 1 WHERE server_id = 'node-2'").run();
  termRevoke.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'cf.terminal.ping', params: { version: 1 } }));
  await until(() => termRevoke.ws.readyState === WebSocket.CLOSED, 'revoked native terminal control closed on ping');

  collectedMetrics.heartbeats = {
    monitorStandardRfc6455_3Pings: {
      wsMessages: monitorStdHb.wsMessages,
      dbCalls: monitorStdHb.db.dbCalls,
      rowsRead: monitorStdHb.db.rowsRead,
      storageOps: 0
    },
    monitorCfAutoResponse_3Pings: {
      wsMessages: monitorCfHb.wsMessages,
      dbCalls: monitorCfHb.db.dbCalls,
      rowsRead: monitorCfHb.db.rowsRead,
      storageOps: 0
    },
    monitorLegacyUpdate_1PingYoungLease: {
      residentStandardSocket: true,
      dbCalls: monitorLegYoungHb.db.dbCalls,
      rowsRead: monitorLegYoungHb.db.rowsRead,
      storageAlarmReads: monitorLegYoungHb.storage.alarmReads
    },
    monitorLegacyUpdate_1PingHalfLeaseRenewal: {
      residentStandardSocket: true,
      dbCalls: monitorLegRenewalHb.db.dbCalls,
      rowsRead: monitorLegRenewalHb.db.rowsRead,
      storageAlarmReads: monitorLegRenewalHb.storage.alarmReads,
      storageAlarmSets: monitorLegRenewalHb.storage.alarms
    },
    terminalBrokerLegacyControl_3Pings: {
      wsMessages: brokerLegacyHb.wsMessages,
      dbCalls: brokerLegacyHb.db.dbCalls,
      rowsRead: brokerLegacyHb.db.rowsRead,
      attachmentWrites: brokerLegacyHb.attachmentWrites,
      storagePuts: brokerLegacyHb.storage.puts
    },
    terminalBrokerNativeWireControl_3Pings: {
      wsMessages: brokerNativeHb.wsMessages,
      dbCalls: brokerNativeHb.db.dbCalls,
      rowsRead: brokerNativeHb.db.rowsRead,
      attachmentWrites: brokerNativeHb.attachmentWrites,
      storagePuts: brokerNativeHb.storage.puts
    }
  };
});

test('visibility, display switches, IP masking, private/JWT/Turnstile policy refresh (<=10s) and token_version revocation stay bounded without state pollution', async t => {
  const h = await createS2Runtime(t, { nodeIds: ['node-1', 'node-2', 'node-3'] });

  // Connect CF native on node-1, standard native on node-2, legacy /update on node-3
  const cfPeer = await h.openWs('/api/agent/ws', { node: 'node-1' });
  cfPeer.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'caps', method: 'cf.capabilities', params: { version: 1, supports: CF_SUPPORTS } }));
  await until(() => cfPeer.messages.some(m => JSON.parse(m).id === 'caps'), 'node-1 caps');
  cfPeer.ws.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'hello',
    params: { hostname: 'SECRET-HOST-1', ipv4: '198.51.100.77', ipv6: '2001:db8::77', os: 'Ubuntu', arch: 'x86_64', virt: 'kvm', cpu_cores: 4 }
  }));
  const ts = Date.now();
  cfPeer.ws.send(makeBatchFrame(1, ts, 31, '40000', '50000', 'sec-stream-1'));
  await until(() => cfPeer.messages.some(m => JSON.parse(m).id === 'batch-1'), 'node-1 batch');

  const stdPeer = await h.openWs('/api/agent/ws', { node: 'node-2' });
  stdPeer.ws.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'hello',
    params: { hostname: 'SECRET-HOST-2', ipv4: '198.51.100.88', os: 'Debian', arch: 'arm64', cpu_cores: 2 }
  }));
  stdPeer.ws.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'report',
    params: {
      boot_id: 'b2/eth0', uptime: 90, cpu: 42, load: [0.5, 0.3, 0.1],
      mem_total: 268435456, mem_used: 67108864, swap_total: 0, swap_used: 0,
      disk_total: 1073741824, disk_used: 268435456, net_rx_total: 1000, net_tx_total: 2000,
      net_rx: 10, net_tx: 20, tcp: 2, udp: 1, procs: 12
    }
  }));

  const legPeer = await h.openWs('/update', { node: 'node-3' });
  await until(() => legPeer.messages.some(m => JSON.parse(m).type === 'hello'), 'node-3 hello');
  legPeer.ws.send(JSON.stringify({
    type: 'update',
    id: 'node-3',
    payload: {
      metrics: {
        timestamp: ts, cpu: 53, load: [0.6, 0.4, 0.2],
        ram_total: 512, ram_used: 128, swap_total: 0, swap_used: 0,
        disk_total: 2048, disk_used: 512, net_in_speed: 30, net_out_speed: 40,
        net_rx: 3000, net_tx: 4000, net_rx_monthly: 700, net_tx_monthly: 800,
        processes: 20, tcp_conn: 4, udp_conn: 2, ip_v4: '198.51.100.99', boot_time: String(ts - 60_000)
      }
    }
  }));
  await until(() => legPeer.messages.some(m => JSON.parse(m).type === 'ack'), 'node-3 ack');
  await h.control('drain');

  // Open public viewer + authenticated admin viewer
  const adminToken = await generateToken({}, { jwt_secret: JWT_SECRET });
  const adminHeaders = { Authorization: `Bearer ${adminToken}` };
  const pubViewer = await h.openWs('/api/ws?monitor_protocol=1');
  const authViewer = await h.openWs('/api/ws?monitor_protocol=1', { headers: adminHeaders });
  await until(() => pubViewer.messages.length >= 1 && authViewer.messages.length >= 1, 'initial snapshots');

  const initialRaw = pubViewer.messages.at(-1);
  assert.equal(/198\.51\.100|2001:db8|SECRET-HOST|SECRET_PRIVATE_NOTE/.test(initialRaw), false, 'never leak IPs, hostnames or private notes');
  assert.equal(JSON.parse(initialRaw).nodes.length, 3);

  // Also check CF /api/servers and /api/server mask IP to '1'/'0' and strip private note
  const ns = await h.mf.getDurableObjectNamespace('METRICS_BROADCASTER');
  const envForHandlers = { DB: h.db, METRICS_BROADCASTER: ns };
  const sysPublic = { jwt_secret: JWT_SECRET, is_public: 'true', show_price: 'true', show_expire: 'true', show_tf: 'true' };
  const cfAll = await (await handleServersAPI(new Request(`${ORIGIN}/api/servers`), envForHandlers, sysPublic)).json();
  const cfOne = await (await handleServerAPI(new Request(`${ORIGIN}/api/server?id=node-1`), envForHandlers, sysPublic)).json();
  assert.equal(/198\.51\.100|2001:db8|SECRET_PRIVATE_NOTE/.test(JSON.stringify([cfAll, cfOne])), false);
  assert.deepEqual([cfOne.ip_v4, cfOne.ip_v6], ['1', '1']);

  // A) Hide node-2 + toggle show_price/show_expire/show_tf + update public_remark -> immediate on REST, <=10s on active viewer
  await h.db.prepare("UPDATE servers SET is_hidden = '1' WHERE id = 'node-2'").run();
  await h.db.prepare("UPDATE servers SET public_remark = 'updated-public-tag' WHERE id = 'node-1'").run();
  await saveSiteOptions(h.db, {
    jwt_secret: JWT_SECRET,
    wss_report_enabled: 'true',
    terminal_enabled: 'true',
    is_public: 'true',
    show_price: 'false',
    show_expire: 'false',
    show_tf: 'false'
  });

  const restNodes = (await (await h.fetch('/api/nodes')).json()).nodes;
  assert.equal(restNodes.length, 2, 'REST /api/nodes immediately hides node-2');
  assert.equal(restNodes[0].public_remark, 'updated-public-tag');
  assert.deepEqual([restNodes[0].price, restNodes[0].expires_at, restNodes[0].total_rx, restNodes[0].month_rx], [0, null, 0, 0]);

  // Advance clock past MONITOR_REFRESH_MS (10s) and let the real 2s viewer frame timer push updated snapshot
  pubViewer.messages.length = 0;
  await h.control('advance', { ms: 10_500 });
  const refreshedRaw = await until(() => pubViewer.messages.find(m => JSON.parse(m).nodes.length === 2), '10s viewer visibility refresh');
  const refreshedNode = JSON.parse(refreshedRaw).nodes[0];
  assert.equal(refreshedNode.public_remark, 'updated-public-tag');
  assert.deepEqual([refreshedNode.price, refreshedNode.expires_at, refreshedNode.total_rx], [0, null, 0]);

  // B) Site turns private (is_public='false'): unauthenticated viewer closes (1008) within 10s, new unauth gets 401, admin stays open
  await saveSiteOptions(h.db, {
    jwt_secret: JWT_SECRET,
    wss_report_enabled: 'true',
    terminal_enabled: 'true',
    is_public: 'false',
    show_price: 'true',
    show_expire: 'true',
    show_tf: 'true'
  });
  await h.control('advance', { ms: 10_500 });
  const pubClosed = await pubViewer.closed;
  assert.equal(pubClosed.code, 1008, 'public viewer closed on private transition');
  assert.equal(authViewer.ws.readyState, WebSocket.OPEN, 'authenticated admin viewer remains open');
  assert.equal((await h.openWs('/api/ws?monitor_protocol=1')).status, 401);
  assert.equal((await h.fetch('/api/nodes')).status, 401);

  // C) Admin JWT secret rotation closes authenticated viewer (1008) within 10s and rejects old token with 401
  await saveSiteOptions(h.db, {
    jwt_secret: ALT_JWT_SECRET,
    wss_report_enabled: 'true',
    terminal_enabled: 'true',
    is_public: 'false'
  });
  await h.control('advance', { ms: 10_500 });
  const authClosed = await authViewer.closed;
  assert.equal(authClosed.code, 1008, 'admin viewer closed after jwt_secret rotation');
  assert.equal((await h.openWs('/api/ws?monitor_protocol=1', { headers: adminHeaders })).status, 401);

  // D) Turnstile enabled + receipt expiry closes viewer (1008) within 10s and rejects expired receipt with 403
  const tsSettings = {
    jwt_secret: ALT_JWT_SECRET,
    wss_report_enabled: 'true',
    terminal_enabled: 'true',
    is_public: 'true',
    turnstile_enabled: true
  };
  await saveSiteOptions(h.db, tsSettings);
  assert.equal((await h.openWs('/api/ws?monitor_protocol=1')).status, 403);
  const nowSec = Math.floor((await h.control('noop')).now / 1000);
  const receipt = await encryptTurnstileData({ verified: true, expires: nowSec + 5 }, {}, tsSettings);
  const tsViewer = await h.openWs('/api/ws?monitor_protocol=1', { headers: { 'X-Turnstile-Verified': receipt } });
  assert.equal(tsViewer.status, 101);
  await until(() => tsViewer.messages.length >= 1, 'Turnstile viewer initial');
  await h.control('advance', { ms: 10_500 });
  const tsClosed = await tsViewer.closed;
  assert.equal(tsClosed.code, 1008, 'expired Turnstile receipt closes viewer on 10s refresh');
  assert.equal((await h.openWs('/api/ws?monitor_protocol=1', { headers: { 'X-Turnstile-Verified': receipt } })).status, 403);

  // E) Node token revocation (token_version increment) bounded enforcement on CF native, standard native, and legacy /update
  // Open a fresh CF session on node-1 with a young (<30s) lease right before revoking token_version
  const cfYoung = await h.openWs('/api/agent/ws', { node: 'node-1' });
  cfYoung.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'caps-young', method: 'cf.capabilities', params: { version: 1, supports: CF_SUPPORTS } }));
  await until(() => cfYoung.messages.some(m => JSON.parse(m).id === 'caps-young'), 'young CF caps');

  const nowBeforeRevoke = (await h.control('noop')).now;
  const coreBefore = await readMonitorTelemetry(h.db, 'node-1', { from: ts - 5_000, to: nowBeforeRevoke + 60_000 });
  const histCountBefore = (await h.db.prepare("SELECT COUNT(*) AS n FROM metrics_history WHERE server_id = 'node-3'").first()).n;
  for (const id of ['node-1', 'node-2', 'node-3']) {
    await issueNodeToken(h.db, id, nowBeforeRevoke);
  }

  // E1) Immediate batch write rejection on young-lease CF native even BEFORE 30s half-lease elapses (0 core state / receipt pollution)
  cfYoung.ws.send(makeBatchFrame(2, nowBeforeRevoke, 99, '99999', '99999', 'sec-stream-1'));
  await until(
    () => cfYoung.messages.some(m => JSON.parse(m).id === 'batch-2') || cfYoung.ws.readyState === WebSocket.CLOSED,
    'revoked batch rejected or closed immediately'
  );
  if (cfYoung.messages.some(m => JSON.parse(m).id === 'batch-2')) {
    const batchErr = JSON.parse(cfYoung.messages.find(m => JSON.parse(m).id === 'batch-2'));
    assert.equal(batchErr.error.code, -32001);
    assert.match(batchErr.error.message, /monitor_authority_denied/);
  }
  const coreAfterRejectedBatch = await readMonitorTelemetry(h.db, 'node-1', { from: ts - 5_000, to: nowBeforeRevoke + 60_000 });
  assert.deepEqual(coreAfterRejectedBatch, coreBefore, 'revoked batch must not mutate monitor_telemetry_nodes or buckets');

  // E2) Bounded half-lease / shared alarm (30s) closes idle native sockets and blocks legacy /update writes & latestReportUpdates pollution
  await h.control('advance', { ms: 31_000 });
  await h.control('alarm');
  await until(
    () => cfYoung.ws.readyState === WebSocket.CLOSED && stdPeer.ws.readyState === WebSocket.CLOSED && legPeer.ws.readyState === WebSocket.CLOSED,
    'all agent sockets closed at bounded authorization alarm'
  );

  // Purge cached latest via /node-invalidated and verify no revoked socket can repopulate latestReportUpdates or metrics_history
  for (const id of ['node-1', 'node-2', 'node-3']) {
    await h.control('invalidate', { serverId: id, tokenVersion: 2 });
  }
  const afterRevoke = await h.control('noop');
  assert.deepEqual(afterRevoke.latestIds, [], 'latestReportUpdates purged and unpolluted after token revocation');
  const histCountAfter = (await h.db.prepare("SELECT COUNT(*) AS n FROM metrics_history WHERE server_id = 'node-3'").first()).n;
  assert.equal(histCountAfter, histCountBefore, 'revoked legacy socket wrote 0 additional metrics_history rows');

  // New handshakes with old revoked tokens fail with 401 on both native and legacy endpoints
  assert.equal((await h.openWs('/api/agent/ws', { node: 'node-1' })).status, 401);
  assert.equal((await h.openWs('/update', { node: 'node-3' })).status, 401);

  collectedMetrics.boundedSecurityAndVisibility = {
    visibilityAndSwitchesWindowMs: 10_000,
    privateSiteCloseCode: pubClosed.code,
    jwtRotationCloseCode: authClosed.code,
    turnstileExpiryCloseCode: tsClosed.code,
    nativeBatchRevocationImmediate: true,
    agentLeaseHalfWindowMs: 30_000,
    agentLeaseMaxWindowMs: 60_000,
    revokedLatestCacheEntries: afterRevoke.latestIds.length,
    revokedExtraHistoryRows: histCountAfter - histCountBefore
  };
});

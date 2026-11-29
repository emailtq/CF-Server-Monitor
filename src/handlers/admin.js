import { buildAuthCookie, buildClearAuthCookie, checkAuth, simpleAuthResponse, validateCredentials, generateToken } from '../middleware/auth.js';
import { getLatestMetrics, getLatestMetricsForAllServers, clearDashboardLatencyHistoryCache } from '../database/schema.js';
import { getAllServers, clearServersListCache, clearAllCaches } from '../utils/cache.js';
import { clearAppearanceSettingsCache, isValidThemeOptions, isWssReportConfigured, isWssReportEnabled, normalizeBooleanSetting, normalizeDefaultLanguage, normalizeDisplayMode, normalizeExpireNotificationTime, normalizeExpireReminder, normalizeFrontendWsTimeoutMinutes, normalizeLongHistoryPoints, normalizeNotificationLanguage, normalizeNotificationTemplate, normalizeNotificationTimezone, normalizeNotificationWebhookBody, normalizeNotificationWebhookFormat, normalizeNotificationWebhookHeaders, normalizeNotificationWebhookMethod, normalizePreferredTheme, normalizeResourceAlertRules, normalizeTgNotify, normalizeWssReportHours, saveSiteOptions, saveAppearanceOptions, saveThemeOptions, validateUserAgent, SITE_FIELDS, APPEARANCE_FIELDS, IMPORTABLE_SITE_FIELDS, IMPORTABLE_APPEARANCE_FIELDS, loadSiteSettings, loadAppearanceOptions } from '../utils/settings.js';
import { mergeMetricsIntoServer, createCFMetricsResponse } from '../utils/metrics.js';
import { normalizePctOrNull } from '../utils/traffic.js';
import { verifyTurnstileToken, hashPassword } from '../utils/common.js';
import { AppError, createSuccessResponse, createBadRequestResponse, createUnauthorizedResponse, createErrorResponse } from '../utils/errors.js';
import { addServerColumns } from '../database/updateDatabase.js';
import { clearResourceAlertState, isSmtpNotificationTarget, sendNotification } from '../services/notification.js';
import { getNotificationMessages } from '../services/notificationMessages.js';
import { queuePanelLoginEvent, scheduleLoginDelivery } from '../services/loginEvents.js';
import { loginEventDiagnostics } from '../database/loginEvents.js';
import { HISTORY_PARTITION_PICK_SQL, insertServerWithPartition, SERVER_INSERT_SQL } from '../database/indexOptimization.js';
import { isValidTrafficCorrection, normalizeConnectionMode, normalizePingMode, normalizeWssReportInterval, validateAgentConfigInput, validatePingNode, validateNetworkInterfaces } from '../utils/agentConfig.js';
import { validateExtraPingNodes } from '../shared/extraPing.js';
import { scheduleAgentConfigChanged, scheduleAgentReportModeChanged, scheduleLatencyTasksChanged } from '../utils/agentConfigNotify.js';
import { detectBillingCycle, detectCurrencySymbol, normalizeBillingCycle, normalizeCurrency, normalizePrice, renewExpireDateIfNeeded } from '../utils/serverBilling.js';
import { THEME_PREVIEW_AUTH_TTL_SECONDS } from '../utils/config.js';
import { getTerminalJwtPrincipal, getTerminalAdminPrincipal } from '../middleware/auth.js';
import { revokeTerminalAdmin } from '../database/terminal.js';
import { handleTerminalAdminAction, disableTerminalAccess } from './terminal.js';
import { handlePrepareRegistration } from './agentRegistration.js';
import { ensureNodeToken, issueNodeToken, prepareNodeCredential } from '../database/nodeCredentials.js';
import { notifyNodeCredentialsInvalidated } from '../utils/nodeCredentialNotify.js';
import { prepareMonitorReporting } from '../services/monitorReporting.js';
import { clearNodeReportCache } from './update.js';
import { loadNotificationConfig, saveNotificationConfig, prepareNotificationChannel, notificationChannelSettings, validateNotificationBackup, importNotificationConfig } from '../database/notifications.js';
import { assertNotificationObject, maskNotificationConfig, NOTIFICATION_CONFIG_MAX_BYTES, notificationConfigError, migrateLegacyNotifications } from '../shared/notificationConfig.js';
import { LEGACY_NOTIFICATION_FIELDS } from '../utils/settings.js';
import { checkAgentImage } from '../utils/agentImage.js';
import { changeLatencyTasks, migrateLatencyConfig, loadLatencyTasks } from '../database/latencyTasks.js';
import { validateLatencyBackup, withLegacyLatencyHistory } from '../shared/latencyTasks.js';
import { handleMonitorThemeAdmin } from './monitorThemeAdmin.js';
import { exportMonitorThemes, importMonitorThemes } from '../services/monitorThemes.js';
import { validMonitorThemeBackup } from '../shared/monitorThemes.js';
import { exportMonitorMetadata, importMonitorMetadata, validMonitorMetadata } from '../database/monitorBackup.js';
import { handleMonitorTrafficCorrection } from '../services/monitorTrafficCorrection.js';
import { readMonitorLatest } from '../database/monitorTelemetry.js';

const PING_NODE_FIELDS = ['custom_ct', 'custom_cu', 'custom_cm', 'custom_bd', 'node_1', 'node_2', 'node_3', 'node_4'];
const THEME_PREVIEW_AUTH_COOKIE = 'cfsm_theme_preview_auth';
const DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO = 20;

// 导入服务器：分区号在同一条 INSERT 内分配，优先沿用文件里的 history_partition_id（若空闲），
// 否则取最小空闲值。与新增共用同一套表达式，避免与并发新增撞号。
const IMPORT_SERVER_SQL = `
  WITH pref(p) AS (SELECT ?),
  next AS (
    SELECT ${HISTORY_PARTITION_PICK_SQL} AS pid
    FROM pref
  )
  INSERT INTO servers (id, name, server_group, region, tags, note, price, billing_cycle, auto_renewal,
    currency, expire_date,
    traffic_limit, traffic_calc_type, "interface", reset_day, collect_interval, report_interval, wss_report_interval, connection_mode, ping_mode,
    auto_update, custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4, rx_correction, tx_correction,
    offline_notify_disabled, is_hidden, sort_order, history_partition_id, timestamp, traffic_alert_percent, public_remark)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, pid, ?, ?, ?
  FROM next
  WHERE pid IS NOT NULL
`;

function toUsageNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function isDurableObjectsHibernationInvocationType(value) {
  const type = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!type) return false;
  return type.includes('hibernation') || (type.includes('websocket') && type.includes('message'));
}

function normalizeBooleanFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true' ? '1' : '0';
}

function normalizeServerRegion(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
}

function normalizeServerBillingData(data = {}) {
  const billingCycle = normalizeBillingCycle(data.billing_cycle || detectBillingCycle(data.price));
  const autoRenewal = normalizeBooleanFlag(data.auto_renewal);

  return {
    price: normalizePrice(data.price),
    billing_cycle: billingCycle,
    auto_renewal: autoRenewal,
    currency: normalizeCurrency(data.currency || detectCurrencySymbol(data.price) || '¥'),
    expire_date: renewExpireDateIfNeeded(
      data.expire_date || '',
      billingCycle,
      autoRenewal
    ).expire_date
  };
}

function isValidUUID(id) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

function isValidName(name) {
  return name && typeof name === 'string' && name.trim().length > 0 && name.length <= 100;
}

function isMissingColumnError(error) {
  const message = error?.message || String(error);
  return /no such column|has no column/i.test(message);
}

async function handleServerMutationError(db, error, fallbackMessage) {
  if (isMissingColumnError(error)) {
    console.warn('检测到数据库字段缺失，尝试添加缺失字段...');
    await addServerColumns(db);
    return createBadRequestResponse('dbColumnsAdded');
  }

  const errMsg = error?.message || String(error);
  return createBadRequestResponse(errMsg || fallbackMessage);
}

function sanitizeCspDomains(input) {
  if (!input || typeof input !== 'string') return '';
  return input
    .split(',')
    .map(s => s.trim())
    .map(normalizeCspOrigin)
    .filter(Boolean)
    .filter((domain, index, arr) => arr.indexOf(domain) === index)
    .join(',');
}

function normalizeCspOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw || /[\s;"']/.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return '';
    if (url.username || url.password || url.search || url.hash) return '';
    if (url.pathname && url.pathname !== '/') return '';
    return url.origin;
  } catch (_) {
    return '';
  }
}

function normalizePingNodeFields(source, fields = PING_NODE_FIELDS) {
  const values = {};
  for (const field of fields) {
    if (source?.[field] === undefined) continue;
    const result = validatePingNode(source[field]);
    if (!result.valid) {
      return { valid: false, field };
    }
    // Keep the disabled-node sentinel as text so D1 does not coerce it to 0.0 in TEXT columns.
    values[field] = source[field] === 0 || source[field] === '0' ? '0' : result.value;
  }
  return { valid: true, values };
}

function normalizeImportedPingNodeValue(value) {
  return value === null || value === undefined ? '' : value;
}

function normalizeNetworkInterfaceField(value) {
  const result = validateNetworkInterfaces(value);
  if (!result.valid) {
    return { valid: false, value: '' };
  }
  return { valid: true, value: result.value };
}

function hasAppearanceInput(settings) {
  if (settings.appearance_options !== undefined) return true;
  return APPEARANCE_FIELDS
    .filter(field => field !== 'theme_options')
    .some(field => settings[field] !== undefined);
}

function extractBearerToken(request) {
  const authHeader = request.headers.get('Authorization') || '';
  const parts = authHeader.trim().split(/\s+/);
  return parts[0] === 'Bearer' && parts[1] ? parts[1] : '';
}

function buildThemePreviewUrl(request, themeUrl) {
  const previewUrl = new URL('/', request.url);
  previewUrl.searchParams.set('theme_url', themeUrl);
  return previewUrl.toString();
}

function buildThemePreviewAuthCookie(request, token) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${THEME_PREVIEW_AUTH_COOKIE}=${encodeURIComponent(token)}; Max-Age=${THEME_PREVIEW_AUTH_TTL_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

function buildClearThemePreviewAuthCookie(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${THEME_PREVIEW_AUTH_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

function createSuccessResponseWithCookies(data, cookies = []) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  for (const cookie of cookies) {
    if (cookie) headers.append('Set-Cookie', cookie);
  }
  return new Response(JSON.stringify(data), { status: 200, headers });
}

function normalizeThemeUrl(value) {
  if (value === undefined) return undefined;
  const raw = String(value || '').trim();
  if (!raw) return '';

  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (url.hostname !== 'github.com') return null;
    if (url.username || url.password || url.search || url.hash) return null;

    const parts = url.pathname.split('/').filter(Boolean);
    const ref = parts[3];
    if (
      parts.length < 4 ||
      parts[2] !== 'tree' ||
      !/^[A-Za-z0-9._-]+$/.test(parts[0]) ||
      !/^[A-Za-z0-9._-]+$/.test(parts[1]) ||
      !/^[A-Za-z0-9._-]+$/.test(ref) ||
      parts.some(part => part === '.' || part === '..' || /[%\\]/.test(part))
    ) {
      return null;
    }

    return `https://github.com/${parts.join('/')}`;
  } catch (_) {
    return null;
  }
}

function getThemeRawIndexUrl(themeUrl) {
  const normalized = normalizeThemeUrl(themeUrl);
  if (!normalized) return '';

  const url = new URL(normalized);
  const parts = url.pathname.split('/').filter(Boolean);
  const owner = parts[0];
  const repo = parts[1];
  const ref = parts[3];
  const themePath = [owner, repo, ref, ...parts.slice(4)]
    .map(part => encodeURIComponent(part))
    .join('/');
  return `https://raw.githubusercontent.com/${themePath}/index.html`;
}

async function validateThemeUrlAvailable(themeUrl) {
  if (!themeUrl) return true;

  const rawIndexUrl = getThemeRawIndexUrl(themeUrl);
  if (!rawIndexUrl) return false;

  try {
    const res = await fetch(rawIndexUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'CFSM-Theme-Validate' }
    });
    return res.ok;
  } catch (_) {
    return false;
  }
}

async function deleteServer(db, id, env) {
  try {
    const stmt1 = db.prepare(`PRAGMA foreign_key_list(metrics_history)`);
    const result1 = await stmt1.all();
    if (result1.results.length > 0) {
      await db.prepare('DELETE FROM metrics_history WHERE server_id = ?').bind(id).run();
    }

    const stmt2 = db.prepare(`PRAGMA foreign_key_list(metrics_history_old)`);
    const result2 = await stmt2.all();
    if (result2.results.length > 0) {
      await db.prepare('DELETE FROM metrics_history_old WHERE server_id = ?').bind(id).run();
    }

    // Retain a revoked tombstone: re-importing the same ID can never revive the old hash.
    await db.batch([
      db.prepare(`UPDATE terminal_nodes SET token_hash = ?, token_ciphertext = NULL, enabled = 0,
        token_version = MIN(token_version + 1, 9007199254740991),
        credential_version = MIN(credential_version + 1, 9007199254740991), updated_at = ? WHERE server_id = ?`)
        .bind(`deleted:${crypto.randomUUID()}`, Date.now(), id),
      db.prepare('DELETE FROM servers WHERE id = ?').bind(id)
    ]);
    await loadLatencyTasks(db);
    clearServersListCache();
    clearNodeReportCache(id);
    try { await notifyNodeCredentialsInvalidated(env, id); }
    catch (_) { throw new AppError('node_revocation_notification_failed', 503); }
  } catch (err) {
    throw err;
  }
}

function getUtcTodayRange() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(start.getTime() + 86400000 - 1);
  return {
    date: start.toISOString().slice(0, 10),
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
    startTime: start.toISOString(),
    endTime: end.toISOString()
  };
}

function getUtcYesterdayRange() {
  const now = new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(todayStart.getTime() - 86400000);
  const end = new Date(todayStart.getTime() - 1);
  return {
    date: start.toISOString().slice(0, 10),
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
    startTime: start.toISOString(),
    endTime: end.toISOString()
  };
}

async function cloudflareGraphql(query, variables, token) {
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query, variables })
  });
  const data = await response.json();
  if (!response.ok || data.errors) {
    const message = data.errors && data.errors.length > 0 ? data.errors.map(e => e.message).join('; ') : 'Cloudflare GraphQL request failed';
    throw new Error(message);
  }
  return data.data;
}

function estimateDurableObjectsWebSocketBillableRequests(messages) {
  const count = toUsageNumber(messages);
  if (count <= 0) return 0;
  return Math.ceil(count / DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO);
}

export function estimateDurableObjectsBillableRequests(breakdown = {}) {
  if (breakdown === null || typeof breakdown !== 'object') {
    return estimateDurableObjectsWebSocketBillableRequests(breakdown);
  }

  const httpRequests = toUsageNumber(breakdown.httpRequests);
  const hibernationWakeups = toUsageNumber(breakdown.hibernationWakeups);
  const inboundWebSocketMessages = toUsageNumber(breakdown.inboundWebSocketMessages);

  return Math.ceil(httpRequests) +
    Math.ceil(hibernationWakeups) +
    estimateDurableObjectsWebSocketBillableRequests(inboundWebSocketMessages);
}

export function summarizeDurableObjectsUsage(invocationGroups = [], periodicGroups = []) {
  const summary = {
    httpRequests: 0,
    hibernationWakeups: 0,
    inboundWebSocketMessages: 0,
    outboundWebSocketMessages: 0,
    rawRequests: 0,
    billableRequests: 0
  };

  for (const group of invocationGroups || []) {
    const requests = toUsageNumber(group?.sum?.requests);
    summary.rawRequests += requests;
    if (isDurableObjectsHibernationInvocationType(group?.dimensions?.type)) {
      summary.hibernationWakeups += requests;
    } else {
      summary.httpRequests += requests;
    }
  }

  for (const group of periodicGroups || []) {
    summary.inboundWebSocketMessages += toUsageNumber(group?.sum?.inboundWebsocketMsgCount);
    summary.outboundWebSocketMessages += toUsageNumber(group?.sum?.outboundWebsocketMsgCount);
  }

  summary.billableRequests = estimateDurableObjectsBillableRequests(summary);
  return summary;
}

async function fetchCloudflareUsage(token, accountId, range) {
  const query = `query CloudflareUsage($accountTag: string!, $start: Date, $end: Date, $startTime: Time!, $endTime: Time!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        d1AnalyticsAdaptiveGroups(
          limit: 10000
          filter: { date_geq: $start, date_leq: $end }
        ) {
          sum { rowsRead rowsWritten }
          dimensions { databaseId }
        }
        workersInvocationsAdaptive(
          limit: 10000
          filter: { datetime_geq: $startTime, datetime_leq: $endTime }
        ) {
          sum { requests }
        }
        durableObjectsInvocationsAdaptiveGroups(
          limit: 10000
          filter: { date_geq: $start, date_leq: $end }
        ) {
          sum { requests }
          dimensions { type }
        }
        durableObjectsPeriodicGroups(
          limit: 10000
          filter: { date_geq: $start, date_leq: $end }
        ) {
          sum { duration inboundWebsocketMsgCount outboundWebsocketMsgCount }
        }
      }
    }
  }`;
  const data = await cloudflareGraphql(query, {
    accountTag: accountId,
    start: range.start,
    end: range.end,
    startTime: range.startTime,
    endTime: range.endTime
  }, token);
  const account = data.viewer?.accounts?.[0] || {};
  const groups = account.d1AnalyticsAdaptiveGroups || [];
  const usage = groups.reduce((total, group) => {
    total.rowsRead += Number(group.sum?.rowsRead || 0);
    total.rowsWritten += Number(group.sum?.rowsWritten || 0);
    return total;
  }, { rowsRead: 0, rowsWritten: 0 });
  const workersRequests = (account.workersInvocationsAdaptive || []).reduce((total, group) => {
    return total + Number(group.sum?.requests || 0);
  }, 0);
  const durableObjectsUsage = summarizeDurableObjectsUsage(
    account.durableObjectsInvocationsAdaptiveGroups || [],
    account.durableObjectsPeriodicGroups || []
  );
  const durableObjectsDuration = (account.durableObjectsPeriodicGroups || []).reduce((total, group) => {
    return total + Number(group.sum?.duration || 0);
  }, 0);
  return {
    rowsRead: usage.rowsRead,
    rowsWritten: usage.rowsWritten,
    workersRequests,
    durableObjectsRequests: durableObjectsUsage.billableRequests,
    durableObjectsHttpRequests: durableObjectsUsage.httpRequests,
    durableObjectsHibernationWakeups: durableObjectsUsage.hibernationWakeups,
    durableObjectsInboundWebSocketMessages: durableObjectsUsage.inboundWebSocketMessages,
    durableObjectsOutboundWebSocketMessages: durableObjectsUsage.outboundWebSocketMessages,
    durableObjectsRawRequests: durableObjectsUsage.rawRequests,
    durableObjectsRequestsEstimated: true,
    durableObjectsRequestBillingRatio: DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO,
    durableObjectsDuration,
    databaseCount: groups.length
  };
}

async function getD1DailyUsage(token, accountId) {
  if (!token) throw new Error('cloudflareTokenRequired');
  if (!accountId) throw new Error('cloudflareAccountIdRequired');

  const todayRange = getUtcTodayRange();
  const yesterdayRange = getUtcYesterdayRange();

  const [todayUsage, yesterdayUsage] = await Promise.all([
    fetchCloudflareUsage(token, accountId, todayRange),
    fetchCloudflareUsage(token, accountId, yesterdayRange)
  ]);

  const yesterday = {
    rowsRead: yesterdayUsage.rowsRead,
    rowsWritten: yesterdayUsage.rowsWritten,
    workersRequests: yesterdayUsage.workersRequests,
    durableObjectsRequests: yesterdayUsage.durableObjectsRequests,
    durableObjectsHttpRequests: yesterdayUsage.durableObjectsHttpRequests,
    durableObjectsHibernationWakeups: yesterdayUsage.durableObjectsHibernationWakeups,
    durableObjectsInboundWebSocketMessages: yesterdayUsage.durableObjectsInboundWebSocketMessages,
    durableObjectsOutboundWebSocketMessages: yesterdayUsage.durableObjectsOutboundWebSocketMessages,
    durableObjectsRawRequests: yesterdayUsage.durableObjectsRawRequests,
    durableObjectsRequestsEstimated: yesterdayUsage.durableObjectsRequestsEstimated,
    durableObjectsRequestBillingRatio: yesterdayUsage.durableObjectsRequestBillingRatio,
    durableObjectsDuration: yesterdayUsage.durableObjectsDuration
  };

  return {
    today: {
      rowsRead: todayUsage.rowsRead,
      rowsWritten: todayUsage.rowsWritten,
      workersRequests: todayUsage.workersRequests,
      durableObjectsRequests: todayUsage.durableObjectsRequests,
      durableObjectsHttpRequests: todayUsage.durableObjectsHttpRequests,
      durableObjectsHibernationWakeups: todayUsage.durableObjectsHibernationWakeups,
      durableObjectsInboundWebSocketMessages: todayUsage.durableObjectsInboundWebSocketMessages,
      durableObjectsOutboundWebSocketMessages: todayUsage.durableObjectsOutboundWebSocketMessages,
      durableObjectsRawRequests: todayUsage.durableObjectsRawRequests,
      durableObjectsRequestsEstimated: todayUsage.durableObjectsRequestsEstimated,
      durableObjectsRequestBillingRatio: todayUsage.durableObjectsRequestBillingRatio,
      durableObjectsDuration: todayUsage.durableObjectsDuration
    },
    yesterday
  };
}

async function handleLoginAction({ request, env, sys, data, ctx }) {
  const { username, password } = data;

  if (!username || !password) {
    return createBadRequestResponse('missingCredentials');
  }

  const turnstileEnabled = sys && (sys.turnstile_enabled === 'true' || sys.turnstile_enabled === true);
  const turnstileLoginEnabled = sys && (sys.turnstile_login_enabled === 'true' || sys.turnstile_login_enabled === true);
  const turnstileSecretKey = sys && sys.turnstile_secret_key || '';

  if (turnstileEnabled || turnstileLoginEnabled) {
    const turnstileToken = request.headers.get('X-Turnstile-Token');
    const isTurnstileVerified = await verifyTurnstileToken(turnstileToken, turnstileSecretKey);

    if (!isTurnstileVerified) {
      return createErrorResponse(new AppError('verificationFailed', 403));
    }
  }

  const credentialResult = await validateCredentials(username, password, env, sys);

  if (!credentialResult.valid) {
    return createUnauthorizedResponse('invalidCredentials');
  }

  if (credentialResult.needsPasswordUpgrade) {
    try {
      const upgradedPasswordHash = await hashPassword(password);
      await saveSiteOptions(env.DB, { password: upgradedPasswordHash });
      if (sys) {
        sys.password = upgradedPasswordHash;
      }
    } catch (e) {
      console.error('Password hash upgrade failed:', e);
    }
  }

  try {
    const token = await generateToken(env, sys);
    // Capture policy and durably enqueue; channel requests run in the background.
    try {
      await queuePanelLoginEvent(env, { type: 'panelLogin', id: `panel:${crypto.randomUUID()}`, occurredAt: Date.now() }, ctx);
    } catch (_) { console.error('[Login events] panel enqueue unavailable'); }
    return createSuccessResponse({
      success: true,
      token: token,
      message: 'loginSuccessful'
    }, {
      'Set-Cookie': buildAuthCookie(request, token)
    });
  } catch (e) {
    return createErrorResponse(e);
  }
}

export async function handleLogoutAction({ request, env, sys }) {
  const owners = new Map();
  const owner = await getTerminalJwtPrincipal(request, env, sys);
  if (owner) owners.set(owner.jti, owner);
  if (request.headers.has('Authorization') && request.headers.has('Cookie')) {
    const cookieOwner = await getTerminalJwtPrincipal(new Request(request.url, {
      headers:{Cookie:request.headers.get('Cookie')}
    }), env, sys);
    if (cookieOwner) owners.set(cookieOwner.jti, cookieOwner);
  }
  if (owners.size) {
    try { for (const principal of owners.values()) await revokeTerminalAdmin(env.DB, principal.jti, principal.exp); }
    catch (_) {
      const headers = new Headers({'Content-Type':'application/json'});
      headers.append('Set-Cookie', buildClearAuthCookie(request));
      headers.append('Set-Cookie', buildClearThemePreviewAuthCookie(request));
      return new Response(JSON.stringify({error:'terminal_revocation_failed', code:503}), {status:503, headers});
    }
  }
  return createSuccessResponseWithCookies({
    success: true
  }, [
    buildClearAuthCookie(request),
    buildClearThemePreviewAuthCookie(request)
  ]);
}

function handleClearThemePreviewAuthAction({ request }) {
  return createSuccessResponseWithCookies({
    success: true
  }, [
    buildClearThemePreviewAuthCookie(request)
  ]);
}

const PUBLIC_ADMIN_ACTION_HANDLERS = {
  login: handleLoginAction,
  logout: handleLogoutAction,
  clear_theme_preview_auth: handleClearThemePreviewAuthAction
};

export function sanitizeAdminSettings(fullSettings = {}, notificationConfigAuthoritative = false) {
  const { jwt_secret, password, notification_config, api_secret, ...safeSettings } = fullSettings || {};
  if (notificationConfigAuthoritative) {
    for (const field of ['tg_bot_token', 'notification_webhook_url', 'notification_webhook_headers']) delete safeSettings[field];
  }
  return {
    ...safeSettings,
    password_configured: Boolean(String(password || '').trim())
  };
}

async function handleGetSettingsAction({ env, sys, loadFullSettings }) {
  const fullSettings = loadFullSettings ? await loadFullSettings() : sys;
  const notificationConfigAuthoritative = Boolean(await env.DB.prepare("SELECT 1 AS present FROM settings WHERE key = 'notification_config'").first());
  const nameFields = PING_NODE_FIELDS.map(field => `${field}_name`);
  const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${['site_options', ...nameFields].map(() => '?').join(', ')})`).bind('site_options', ...nameFields).all();
  const rows = Object.fromEntries(results.map(row => [row.key, row.value]));
  let siteOptions = {};
  try { siteOptions = JSON.parse(rows.site_options || '{}') || {}; } catch (_) { /* Match loadSiteSettings' malformed JSON recovery. */ }
  // Admin needs persisted names, not SITE defaults; public/Agent/settings consumers retain those defaults.
  const configuredPingNodes = PING_NODE_FIELDS.filter(field => {
    const key = `${field}_name`, name = Object.hasOwn(siteOptions, key) ? siteOptions[key] : rows[key];
    return String(fullSettings[field] || '').trim() || String(name || '').trim();
  });
  return createSuccessResponse({
    success: true,
    settings: sanitizeAdminSettings(fullSettings, notificationConfigAuthoritative),
    configuredPingNodes
  });
}

async function handleStartThemePreviewAction({ request, data, env, sys }) {
  const normalizedThemeUrl = normalizeThemeUrl(data.theme_url);
  if (!normalizedThemeUrl) {
    return createBadRequestResponse('invalidThemeUrl');
  }
  if (!await validateThemeUrlAvailable(normalizedThemeUrl)) {
    return createBadRequestResponse('invalidThemeUrl');
  }

  const token = extractBearerToken(request);
  if (!token) {
    return simpleAuthResponse();
  }

  return createSuccessResponse({
    success: true,
    preview_url: buildThemePreviewUrl(request, normalizedThemeUrl)
  }, {
    'Set-Cookie': buildThemePreviewAuthCookie(request, token)
  });
}

async function handleSaveThemeOptionsAction({ env, sys, data }) {
  const themeOptions = data.theme_options ?? data.settings?.theme_options;
  if (!isValidThemeOptions(themeOptions)) {
    return createBadRequestResponse('invalidThemeOptionsFormat');
  }

  await saveThemeOptions(env.DB, themeOptions);
  if (sys) {
    sys.theme_options = themeOptions;
  }

  return createSuccessResponse({
    success: true,
    theme_options: themeOptions,
    message: 'updateSuccess'
  });
}

async function handleStartMonitorThemePreviewAction(context) {
  const token = extractBearerToken(context.request);
  if (!token) return simpleAuthResponse();
  return handleMonitorThemeAdmin({ ...context, previewAuthCookie: buildThemePreviewAuthCookie(context.request, token) });
}

async function handleListAction({ env, data, sys }) {
  if (data.metadataIds !== undefined) {
    const ids = data.metadataIds;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)) || new Set(ids).size !== ids.length) return createBadRequestResponse('invalidServerIds');
    if (data.metadataRefresh === true) {
      const metrics = await getLatestMetricsForAllServers(env.DB);
      return Response.json({metadata:Object.fromEntries(ids.filter(id => metrics.has(id)).map(id => {
        const item = metrics.get(id);
        return [id, {os:item.os || '', region:item.region || '', ip_v4:item.ip_v4 || '0', ip_v6:item.ip_v6 || '0', last_updated:item.timestamp || 0}];
      }))}, {headers:{'Cache-Control':'no-store'}});
    }
    const {results:queue} = await env.DB.prepare('SELECT id, history_partition_id, timestamp FROM servers WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all();
    const metadata = Object.create(null);
    // Only pending first reports bypass the dashboard's 30s cache; never reload node business configuration.
    await Promise.all(Array.from({length:Math.min(3, queue.length)}, async () => {
      while (queue.length) {
        const server = queue.shift();
        if (!(server.history_partition_id > 0)) continue;
        const metrics = await getLatestMetrics(env.DB, server.id, server);
        if (metrics) metadata[server.id] = {os:metrics.os || '', region:metrics.region || '', ip_v4:metrics.ip_v4 || '0', ip_v6:metrics.ip_v6 || '0', last_updated:metrics.timestamp || 0};
      }
    }));
    return Response.json({metadata}, {headers:{'Cache-Control':'no-store'}});
  }
  // 管理后台「刷新缓存」会带 refresh: true，跳过本 isolate 的 120 秒列表缓存直接读 D1
  if (data?.refresh === true) {
    clearServersListCache();
  }

  const servers = await getAllServers(env.DB);
  const latestMetricsMap = await getLatestMetricsForAllServers(env.DB);

  const now = Date.now();
  const ONLINE_THRESHOLD = 300000;
  const stats = {
    total: servers.length,
    online: 0,
    offline: 0,
    total_cpu: 0,
    total_net_in: 0,
    total_net_out: 0,
    avg_cpu: 0
  };

  const serversWithStatus = servers.map(server => {
    const latestMetrics = latestMetricsMap.get(server.id);
    const item = { ...server, region_override: server.region || '' };
    let isOnline = false;

    if (latestMetrics) {
      isOnline = (now - latestMetrics.timestamp) < ONLINE_THRESHOLD;
      mergeMetricsIntoServer(item, withLegacyLatencyHistory(latestMetrics, server.id, sys.latency_tasks));
    } else {
      item.last_updated = 0;
      item.is_online = false;
      item.cpu_cores = 0;
      item.cpu_info = '';
      item.arch = '';
      item.os = '';
      item.agent_version = '';
      item.ip_v4 = '0';
      item.ip_v6 = '0';
      item.boot_time = '';
    }

    item.is_online = isOnline;
    if (!item.region) item.region = server.region || '';
    delete item.bandwidth;

    if (isOnline) {
      stats.online++;
      stats.total_cpu += parseFloat(item.cpu) || 0;
      stats.total_net_in += parseFloat(item.net_in_speed) || 0;
      stats.total_net_out += parseFloat(item.net_out_speed) || 0;
    } else {
      stats.offline++;
    }

    return item;
  });

  if (stats.online > 0) {
    stats.avg_cpu = (stats.total_cpu / stats.online).toFixed(2);
  }

  return createCFMetricsResponse({
    success: true,
    servers: serversWithStatus,
    stats
  });
}

async function handleD1UsageAction({ data, sys }) {
  const hasCloudflareToken = Object.prototype.hasOwnProperty.call(data, 'cloudflare_token');
  const hasCloudflareAccountId = Object.prototype.hasOwnProperty.call(data, 'cloudflare_account_id');
  const cloudflareToken = hasCloudflareToken ? data.cloudflare_token : (sys?.cloudflare_token || '');
  const cloudflareAccountId = hasCloudflareAccountId ? data.cloudflare_account_id : (sys?.cloudflare_account_id || '');

  try {
    const usage = await getD1DailyUsage(String(cloudflareToken || '').trim(), String(cloudflareAccountId || '').trim());
    return createSuccessResponse({
      success: true,
      usage,
      message: 'd1UsageQueried'
    });
  } catch (e) {
    return createBadRequestResponse(e.message);
  }
}

async function handleSendTestNotificationAction({ env, data }) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('notification_config').first();
  if (row) return new Response(JSON.stringify({ error: 'notification_config_authoritative', code: 409 }), { status: 409, headers: { 'Content-Type': 'application/json' } });
  const {
    tg_bot_token,
    tg_chat_id,
    notification_webhook_enabled,
    notification_webhook_url,
    notification_webhook_method,
    notification_webhook_format,
    notification_webhook_headers,
    notification_webhook_body,
    notification_template,
    notification_timezone,
    notification_language,
    expire_notification_time
  } = data;
  const webhookEnabled = normalizeBooleanSetting(notification_webhook_enabled) === 'true';
  if (webhookEnabled) {
    if (!notification_webhook_url || String(notification_webhook_url).trim().length === 0) {
      return createBadRequestResponse('notificationWebhookUrlRequired');
    }
  } else if (isSmtpNotificationTarget(tg_bot_token)) {
    // SMTP 邮件渠道（smtp:// 前缀）视为有效的内置通知目标
  } else if (!tg_bot_token || tg_bot_token.trim().length === 0) {
    return createBadRequestResponse('tgBotTokenRequired');
  }
  try {
    const notificationLanguage = normalizeNotificationLanguage(notification_language);
    const messages = getNotificationMessages({ notification_language: notificationLanguage });
    const result = await sendNotification({
      tg_bot_token,
      tg_chat_id: tg_chat_id || '',
      notification_webhook_enabled: normalizeBooleanSetting(notification_webhook_enabled),
      notification_webhook_url: notification_webhook_url || '',
      notification_webhook_method: normalizeNotificationWebhookMethod(notification_webhook_method),
      notification_webhook_format: normalizeNotificationWebhookFormat(notification_webhook_format),
      notification_webhook_headers: normalizeNotificationWebhookHeaders(notification_webhook_headers),
      notification_webhook_body: normalizeNotificationWebhookBody(notification_webhook_body),
      notification_template: normalizeNotificationTemplate(notification_template),
      notification_timezone: normalizeNotificationTimezone(notification_timezone),
      notification_language: notificationLanguage,
      expire_notification_time: normalizeExpireNotificationTime(expire_notification_time)
    }, messages.testMessage, {
      event: messages.events.test,
      emoji: '✅',
      clients: ['CF Server Monitor'],
      count: 1,
      message: messages.testMessage
    });
    if(result) {
      return createBadRequestResponse('testNotificationFailed');
    }
    return createSuccessResponse({ success: true, message: 'testNotificationSent' });
  } catch (_) {
    return createBadRequestResponse('testNotificationFailed');
  }
}

const AUTHENTICATED_ADMIN_ACTION_HANDLERS = {
  get_monitor_themes: handleMonitorThemeAdmin,
  get_monitor_theme_thumbnail: handleMonitorThemeAdmin,
  install_monitor_theme: handleMonitorThemeAdmin,
  update_monitor_theme: handleMonitorThemeAdmin,
  delete_monitor_theme: handleMonitorThemeAdmin,
  select_monitor_theme: handleMonitorThemeAdmin,
  save_monitor_theme_config: handleMonitorThemeAdmin,
  start_monitor_theme_preview: handleStartMonitorThemePreviewAction,
  agent_install_image: async ({data}) => createSuccessResponse(await checkAgentImage(data.tag)),
  get_notification_config: handleNotificationConfigAction,
  get_login_event_status: handleNotificationConfigAction,
  save_notification_config: handleNotificationConfigAction,
  test_notification_channel: handleNotificationConfigAction,
  get_settings: handleGetSettingsAction,
  start_theme_preview: handleStartThemePreviewAction,
  save_theme_options: handleSaveThemeOptionsAction,
  list: handleListAction,
  d1_usage: handleD1UsageAction,
  send_test_notification: handleSendTestNotificationAction
};

export async function testNotificationChannel(db, input) {
  const {channel,config}=await prepareNotificationChannel(db,input);
  const settings=notificationChannelSettings(channel,config),messages=getNotificationMessages(settings);
  const result=await sendNotification(settings,messages.testMessage,{event:messages.events.test,message:messages.testMessage,client:'CF Server Monitor'});
  if(result)throw notificationConfigError('notification_test_failed',502);
}

async function handleNotificationConfigAction({ env, data, ctx }) {
  try {
    if (new TextEncoder().encode(JSON.stringify(data)).length > NOTIFICATION_CONFIG_MAX_BYTES) throw notificationConfigError();
    if (data.action === 'get_login_event_status') {
      assertNotificationObject(data, ['action']);
      return createSuccessResponse(await loginEventDiagnostics(env.DB));
    }
    if (data.action === 'get_notification_config') {
      assertNotificationObject(data, ['action']);
      return createSuccessResponse(maskNotificationConfig(await loadNotificationConfig(env.DB)));
    }
    if (data.action === 'save_notification_config') {
      const { action, ...input } = data;
      const config = await saveNotificationConfig(env.DB, input);
      scheduleLatencyTasksChanged(env, ctx);
      if (config.rules.some(rule => ['sshLogin','panelLogin','terminalConnected'].includes(rule.type))) scheduleLoginDelivery(env, ctx);
      return createSuccessResponse(config);
    }
    assertNotificationObject(data, ['action', 'channel']);
    await testNotificationChannel(env.DB,data.channel);
    return createSuccessResponse({ success: true });
  } catch (error) {
    // Never return/log transport, URL, parser or D1 exception text from the secret-bearing path.
    const statuses = { notification_config_invalid: 400, notification_revision_conflict: 409, notification_channel_referenced: 409, notification_test_failed: 502 };
    const code = Object.hasOwn(statuses, error?.code) ? error.code : 'notification_config_unavailable';
    const status = statuses[code] || 500;
    return new Response(JSON.stringify({ error: code, code: status }), { status, headers: { 'Content-Type': 'application/json' } });
  }
}

// 导出时只取与部署无关的站点/外观字段，避免把凭据和环境绑定配置写进备份文件。
function pickExportableSettings(siteSettings = {}, appearanceSettings = {}) {
  const site = {};
  for (const field of IMPORTABLE_SITE_FIELDS) {
    if (!LEGACY_NOTIFICATION_FIELDS.includes(field) && siteSettings[field] !== undefined) site[field] = siteSettings[field];
  }
  const appearance = {};
  for (const field of IMPORTABLE_APPEARANCE_FIELDS) {
    if (appearanceSettings[field] !== undefined) appearance[field] = appearanceSettings[field];
  }
  return { site, appearance };
}

function pickImportableFields(source, allowedFields) {
  const picked = {};
  const ignoredFields = [];
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { picked, ignoredFields };
  }
  for (const [field, value] of Object.entries(source)) {
    if (allowedFields.includes(field)) picked[field] = value;
    else ignoredFields.push(field);
  }
  return { picked, ignoredFields };
}

// 导入设置时只写白名单字段，并按现有保存流程做归一化，避免旧备份把新站点的凭据、
// Turnstile、UA、告警规则等环境相关配置一起覆盖掉。
async function applyImportedSettings({ env, sys, settings, notificationConfig, serverIdMap }) {
  const siteSource = settings && typeof settings === 'object' ? settings.site : null;
  const appearanceSource = settings && typeof settings === 'object' ? settings.appearance : null;
  const site = pickImportableFields(siteSource, IMPORTABLE_SITE_FIELDS);
  if (notificationConfig) for (const field of LEGACY_NOTIFICATION_FIELDS) delete site.picked[field];
  const appearance = pickImportableFields(appearanceSource, IMPORTABLE_APPEARANCE_FIELDS);
  if (site.picked.extra_ping_nodes !== undefined) {
    const extra = validateExtraPingNodes(site.picked.extra_ping_nodes, validatePingNode);
    if (extra.valid) site.picked.extra_ping_nodes = extra.value;
    else { delete site.picked.extra_ping_nodes; site.ignoredFields.push('extra_ping_nodes'); }
  }

  // 主题配置必须是对象，否则整份外观设置会写坏，直接丢弃该字段。
  if (appearance.picked.theme_options !== undefined && !isValidThemeOptions(appearance.picked.theme_options)) {
    delete appearance.picked.theme_options;
    appearance.ignoredFields.push('theme_options');
  }

  // 主题地址必须是合法的 GitHub tree 地址，非法值直接丢弃，避免写进库里再被前端忽略。
  if ('theme_url' in site.picked) {
    const normalizedThemeUrl = normalizeThemeUrl(site.picked.theme_url);
    if (normalizedThemeUrl === null) {
      delete site.picked.theme_url;
      site.ignoredFields.push('theme_url');
    } else {
      site.picked.theme_url = normalizedThemeUrl;
    }
  }

  const siteFields = Object.keys(site.picked);
  const appearanceFields = Object.keys(appearance.picked);
  const ignoredFields = [...new Set([...site.ignoredFields, ...appearance.ignoredFields])];

  const notification = notificationConfig ? await importNotificationConfig(env.DB, notificationConfig, serverIdMap) : null;
  const monitorTheme = settings && Object.hasOwn(settings, 'monitor_theme');
  if (monitorTheme) await importMonitorThemes(env.DB, settings.monitor_theme);
  if (siteFields.length === 0 && appearanceFields.length === 0 && !notification && !monitorTheme) {
    return { imported: false, site: 0, appearance: 0, ignoredFields };
  }

  if (siteFields.length > 0) {
    await saveSiteOptions(env.DB, site.picked);
    if (site.picked.extra_ping_nodes !== undefined) {
      clearAllCaches();
      clearDashboardLatencyHistoryCache();
    }
  }
  if (appearanceFields.length > 0) {
    await saveAppearanceOptions(env.DB, appearance.picked);
  }
  if (sys) {
    Object.assign(sys, appearance.picked, site.picked);
  }

  return {
    imported: true,
    site: siteFields.length,
    appearance: appearanceFields.length,
    ignoredFields,
    ...(notification ? { notification } : {})
  };
}

export async function handleAdminAPI(request, env, sys, loadFullSettings = null, ctx = null) {
  let nodeCredentialAction = false;
  try {
    const data = await request.json();
    nodeCredentialAction = data.action === 'node_read_install' || data.action === 'node_reset_token' || data.action === 'node_prepare_registration';

    const publicActionHandler = PUBLIC_ADMIN_ACTION_HANDLERS[data.action];
    if (publicActionHandler) {
      return publicActionHandler({ request, env, sys, data, loadFullSettings, ctx });
    }

    if (!await checkAuth(request, env, sys)) {
      if (nodeCredentialAction) return Response.json({error:'node_login_required'}, {status:401, headers:{'Cache-Control':'no-store'}});
      return simpleAuthResponse();
    }

    return await executeAdminAction({request,env,sys,data,loadFullSettings,ctx});
  } catch (e) {
    if (nodeCredentialAction) return Response.json({error:'node_credential_unavailable'}, {status:503, headers:{'Cache-Control':'no-store'}});
    if (e instanceof SyntaxError) return createBadRequestResponse('invalidRequest');
    console.error('Admin API 错误:', e);
    return createErrorResponse(e);
  }
}

// Both HTTP contracts invoke the same authorized business dispatch, without self-fetching.
export async function executeAdminAction({request,env,sys,data,loadFullSettings=null,ctx=null,nativePatch=null}) {
  const nodeCredentialAction=['node_read_install','node_reset_token','node_prepare_registration'].includes(data.action);
  try {
    if(['traffic_correction_status','traffic_correction_submit','traffic_correction_cancel'].includes(data.action)) {
      const result=await handleMonitorTrafficCorrection(env,data,request,sys);
      if(data.action!=='traffic_correction_status')scheduleAgentConfigChanged(env,ctx,data.serverId);
      return createSuccessResponse(result,{'Cache-Control':'no-store'});
    }
    if (data.action?.startsWith('latency_')) {
      const actions = { latency_list: 'reconcile', latency_save: 'save', latency_node: 'node', latency_order: 'order', latency_delete: 'delete' };
      if (!actions[data.action]) return createBadRequestResponse('invalidAction');
      const activated = !sys.latency_tasks;
      const document = await changeLatencyTasks(env.DB, sys, actions[data.action], data.task || data);
      const changed = activated || document.revision !== sys.latency_tasks.revision;
      if (data.action !== 'latency_list' || changed) {
        clearAllCaches();
        clearDashboardLatencyHistoryCache();
      }
      Object.assign(sys, { latency_tasks: document });
      if (data.action !== 'latency_list' || changed) scheduleLatencyTasksChanged(env, ctx);
      return createSuccessResponse({ tasks: document.tasks, revision: document.revision });
    }

    if (data.action === 'node_prepare_registration') return handlePrepareRegistration(request, env, data);

    if (nodeCredentialAction) {
      const headers = {'Cache-Control':'no-store'};
      if (new URL(request.url).protocol !== 'https:' || request.headers.get('Origin') !== new URL(request.url).origin) return Response.json({error:'node_origin_denied'}, {status:403, headers});
      if (typeof data.serverId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.serverId)) return Response.json({error:'node_invalid_id'}, {status:400, headers});
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'site_options'").first();
      const authority = row ? JSON.parse(row.value) : {};
      if (!await getTerminalAdminPrincipal(request, env, authority)) return Response.json({error:'node_login_required'}, {status:401, headers});
      if (!await env.DB.prepare('SELECT id FROM servers WHERE id = ?').bind(data.serverId).first()) return Response.json({error:'node_missing'}, {status:404, headers});
      const issued = data.action === 'node_reset_token'
        ? await issueNodeToken(env.DB, data.serverId, Date.now(), authority.jwt_secret)
        : await ensureNodeToken(env.DB, data.serverId, authority.jwt_secret);
      if (issued.needsRotation) return Response.json({error:'node_token_reset_required'}, {status:409, headers});
      if (data.action === 'node_reset_token') {
        clearNodeReportCache(data.serverId);
        try { await notifyNodeCredentialsInvalidated(env, data.serverId); }
        catch (_) { return Response.json({error:'node_revocation_notification_failed', revoked:true}, {status:503, headers}); }
      }
      return Response.json(issued, {headers});
    }

    const terminalAction = await handleTerminalAdminAction({request, env, sys, data});
    if (terminalAction) return terminalAction;

    const authenticatedActionHandler = AUTHENTICATED_ADMIN_ACTION_HANDLERS[data.action];
    if (authenticatedActionHandler) {
      return authenticatedActionHandler({ request, env, sys, data, loadFullSettings, ctx });
    }

    if (data.action === 'save_settings') {
      const settings = data.settings || {};
      if (sys?.latency_tasks && [...PING_NODE_FIELDS, 'extra_ping_nodes', ...PING_NODE_FIELDS.map(field => `${field}_name`)].some(field => Object.hasOwn(settings, field))) {
        return new Response(JSON.stringify({ error: 'latency_tasks_authoritative', code: 409 }), { status: 409, headers: { 'Content-Type': 'application/json' } });
      }
      if (Object.keys(settings).some(field => LEGACY_NOTIFICATION_FIELDS.includes(field)) && await env.DB.prepare("SELECT 1 AS present FROM settings WHERE key = 'notification_config'").first()) {
        return new Response(JSON.stringify({ error: 'notification_config_authoritative', code: 409 }), { status: 409, headers: { 'Content-Type': 'application/json' } });
      }
      if (!String(sys?.password || '').trim() && !String(settings.password || '')) {
        return createBadRequestResponse('passwordRequired');
      }
      const normalizedThemeUrl = normalizeThemeUrl(settings.theme_url);
      if (normalizedThemeUrl === null) {
        return createBadRequestResponse('invalidThemeUrl');
      }
      if (normalizedThemeUrl && !await validateThemeUrlAvailable(normalizedThemeUrl)) {
        return createBadRequestResponse('invalidThemeUrl');
      }

      // 如果 turnstile_enabled 或 turnstile_login_enabled 开启，验证 turnstile_site_key 和 turnstile_secret_key 都不为空
      if (settings.turnstile_enabled === 'true' || settings.turnstile_enabled === true || settings.turnstile_login_enabled === 'true' || settings.turnstile_login_enabled === true) {
        if (!settings.turnstile_site_key || settings.turnstile_site_key.trim().length === 0) {
          return createBadRequestResponse('turnstileSiteKeyRequired');
        }
        if (!settings.turnstile_secret_key || settings.turnstile_secret_key.trim().length === 0) {
          return createBadRequestResponse('turnstileSecretKeyRequired');
        }
      }

      // 如果 tg_notify 或 expire_reminder 开启，验证 tg_bot_token 不为空
      const hasResourceAlertRulesInput = settings.resource_alert_rules !== undefined;
      const tgNotify = settings.tg_notify !== undefined
        ? normalizeTgNotify(settings.tg_notify)
        : normalizeTgNotify(sys?.tg_notify);
      const expireReminder = settings.expire_reminder !== undefined
        ? normalizeExpireReminder(settings.expire_reminder)
        : normalizeExpireReminder(sys?.expire_reminder);
      const currentResourceAlertRules = normalizeResourceAlertRules(sys?.resource_alert_rules);
      const normalizedResourceAlertRules = hasResourceAlertRulesInput
        ? normalizeResourceAlertRules(settings.resource_alert_rules)
        : currentResourceAlertRules;
      const resourceAlertEnabled = normalizedResourceAlertRules.length > 0;
      if (tgNotify !== '0' || expireReminder !== '0' || resourceAlertEnabled) {
        const webhookEnabled = settings.notification_webhook_enabled !== undefined
          ? normalizeBooleanSetting(settings.notification_webhook_enabled) === 'true'
          : normalizeBooleanSetting(sys?.notification_webhook_enabled) === 'true';
        const effectiveWebhookUrl = settings.notification_webhook_url !== undefined
          ? settings.notification_webhook_url
          : sys?.notification_webhook_url;
        const effectiveTgBotToken = settings.tg_bot_token !== undefined
          ? settings.tg_bot_token
          : sys?.tg_bot_token;
        if (webhookEnabled) {
          if (!effectiveWebhookUrl || String(effectiveWebhookUrl).trim().length === 0) {
            return createBadRequestResponse('notificationWebhookUrlRequired');
          }
        } else if (isSmtpNotificationTarget(effectiveTgBotToken)) {
          // SMTP 邮件渠道（smtp:// 前缀）视为有效的内置通知目标，允许通过告警门槛校验
        } else if (!effectiveTgBotToken || String(effectiveTgBotToken).trim().length === 0) {
          return createBadRequestResponse('tgBotTokenRequired');
        }
      }

      const pingNodes = normalizePingNodeFields(settings);
      if (!pingNodes.valid) {
        return createBadRequestResponse('invalidPingNodeFormat');
      }
      const extraPingNodes = settings.extra_ping_nodes === undefined ? null : validateExtraPingNodes(settings.extra_ping_nodes, validatePingNode);
      if (extraPingNodes && !extraPingNodes.valid) return createBadRequestResponse(extraPingNodes.error === 'too_large' ? 'pingConfigTooLarge' : 'invalidPingNodeFormat');

      // UA 必须在任何写库动作之前校验：否则非法值会留下「外观已保存、站点设置未保存」的半成品状态。
      let normalizedUserAgent = '';
      if (settings.ua !== undefined) {
        const uaResult = validateUserAgent(settings.ua);
        if (!uaResult.valid) {
          return createBadRequestResponse('invalidUserAgent');
        }
        normalizedUserAgent = uaResult.value;
      }

      if (settings.appearance_options !== undefined && (
        settings.appearance_options === null ||
        typeof settings.appearance_options !== 'object' ||
        Array.isArray(settings.appearance_options)
      )) {
        return createBadRequestResponse('invalidThemeOptionsFormat');
      }

      const shouldSaveAppearanceOptions = hasAppearanceInput(settings);
      const appearanceOptions = {};

      if (shouldSaveAppearanceOptions) {
        const nestedAppearanceOptions = settings.appearance_options || {};
        for (const field of APPEARANCE_FIELDS) {
          const value = field === 'theme_options' ? nestedAppearanceOptions.theme_options : settings[field];
          if (value !== undefined) {
            // CSP 字段格式校验：只允许 https:// 开头的域名，逗号分隔
            if (field === 'csp_static' || field === 'csp_api') {
              appearanceOptions[field] = sanitizeCspDomains(value);
            } else if (field === 'display_mode') {
              appearanceOptions[field] = normalizeDisplayMode(value);
            } else if (field === 'preferred_theme') {
              appearanceOptions[field] = normalizePreferredTheme(value);
            } else if (field === 'default_language') {
              appearanceOptions[field] = normalizeDefaultLanguage(value);
            } else if (field === 'theme_options') {
              if (!isValidThemeOptions(value)) {
                return createBadRequestResponse('invalidThemeOptionsFormat');
              }
              appearanceOptions[field] = value;
            } else {
              appearanceOptions[field] = value;
            }
          }
        }
        await env.DB.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).bind('appearance_options', JSON.stringify(appearanceOptions)).run();
        clearAppearanceSettingsCache();
      }

      const siteOptions = {};
      for (const field of SITE_FIELDS) {
        // Terminal consent is changed only by the dedicated, freshly authenticated action.
        if (field === 'terminal_enabled') continue;
        if (settings[field] !== undefined) {
          if (field === 'password') {
            if (settings[field] && settings[field].length > 0) {
              siteOptions[field] = await hashPassword(settings[field]);
            }
          } else if (PING_NODE_FIELDS.includes(field)) {
            siteOptions[field] = pingNodes.values[field];
          } else if (field === 'extra_ping_nodes') {
            siteOptions[field] = extraPingNodes.value;
          } else if (field === 'tg_notify') {
            siteOptions[field] = tgNotify;
          } else if (field === 'expire_reminder') {
            siteOptions[field] = expireReminder;
          } else if (field === 'long_history_points') {
            siteOptions[field] = normalizeLongHistoryPoints(settings[field]);
          } else if (field === 'frontend_ws_timeout_minutes') {
            siteOptions[field] = normalizeFrontendWsTimeoutMinutes(settings[field]);
          } else if (field === 'resource_alert_rules') {
            siteOptions[field] = normalizedResourceAlertRules;
          } else if (field === 'wss_report_enabled') {
            siteOptions[field] = normalizeBooleanSetting(settings[field]);
          } else if (field === 'wss_report_hours') {
            siteOptions[field] = normalizeWssReportHours(settings[field]);
          } else if (field === 'auto_discovery') {
            siteOptions[field] = normalizeBooleanSetting(settings[field]);
          } else if (field === 'show_three_net_details') {
            siteOptions[field] = normalizeBooleanSetting(settings[field]);
          } else if (field === 'notification_timezone') {
            siteOptions[field] = normalizeNotificationTimezone(settings[field]);
          } else if (field === 'notification_language') {
            siteOptions[field] = normalizeNotificationLanguage(settings[field]);
          } else if (field === 'expire_notification_time') {
            siteOptions[field] = normalizeExpireNotificationTime(settings[field]);
          } else if (field === 'notification_webhook_enabled') {
            siteOptions[field] = normalizeBooleanSetting(settings[field]);
          } else if (field === 'notification_webhook_method') {
            siteOptions[field] = normalizeNotificationWebhookMethod(settings[field]);
          } else if (field === 'notification_webhook_format') {
            siteOptions[field] = normalizeNotificationWebhookFormat(settings[field]);
          } else if (field === 'notification_webhook_headers') {
            siteOptions[field] = normalizeNotificationWebhookHeaders(settings[field]);
          } else if (field === 'notification_webhook_body') {
            siteOptions[field] = normalizeNotificationWebhookBody(settings[field]);
          } else if (field === 'notification_template') {
            siteOptions[field] = normalizeNotificationTemplate(settings[field]);
          } else if (field === 'theme_url') {
            siteOptions[field] = normalizedThemeUrl;
          } else if (field === 'ua') {
            siteOptions[field] = normalizedUserAgent;
          } else {
            siteOptions[field] = settings[field];
          }
        }
      }
      if (settings.terminal_enabled === false || settings.terminal_enabled === 'false') await disableTerminalAccess(env, sys);
      await saveSiteOptions(env.DB, siteOptions);
      if (extraPingNodes && JSON.stringify(extraPingNodes.value) !== JSON.stringify(sys?.extra_ping_nodes || [])) {
        clearAllCaches();
        clearDashboardLatencyHistoryCache();
      }
      // 保存设置后非致命补列：确保 servers 表的告警相关列存在，避免启用月流量阈值后
      // 告警状态因缺列无法持久化而重复发送通知。设置已保存成功，补列失败不回滚、不报错。
      try {
        await addServerColumns(env.DB);
      } catch (e) {
        console.error('[settings-save] 保存设置后补列失败:', e);
      }
      const shouldCloseAgentWssReports = !isWssReportEnabled({ ...sys, ...siteOptions });
      // Keep existing states on rule edits so threshold increases can emit recovery notifications.
      // checkResourceAlerts prunes states for removed rules or servers on the next evaluation.
      if (hasResourceAlertRulesInput && !resourceAlertEnabled) {
        await clearResourceAlertState(env.DB);
      }
      Object.assign(sys, shouldSaveAppearanceOptions ? appearanceOptions : {}, siteOptions);
      if (shouldCloseAgentWssReports && (
        settings.wss_report_enabled !== undefined ||
        settings.wss_report_hours !== undefined
      )) {
        scheduleAgentReportModeChanged(env, ctx);
      }
      return createSuccessResponse({
        success: true,
        message: 'updateSuccess'
      });
    } 
    else if (data.action === 'add') {
      const name = data.name || 'New Server';
      if (!isValidName(name)) {
        return createBadRequestResponse('invalidServerName');
      }
      const networkInterfaces = normalizeNetworkInterfaceField(data.interface);
      if (!networkInterfaces.valid) {
        return createBadRequestResponse('invalidNetworkInterface');
      }
      
      const id = crypto.randomUUID();
      const group = nativePatch ? nativePatch.server_group : data.server_group || 'Default';
      const region = normalizeServerRegion(data.region);

      try {
        // 分区号与 sort_order 在同一条 INSERT 内分配，避免并发建号算出同一个分区号。
        if(nativePatch) {
          const credential=await prepareNodeCredential(id,sys.jwt_secret);
          const entries=Object.entries(nativePatch).filter(([key])=>!['name','server_group','region'].includes(key));
          const statements=[env.DB.prepare(SERVER_INSERT_SQL).bind(0,id,name,group,region,networkInterfaces.value,Date.now()),
            env.DB.prepare(`INSERT INTO terminal_nodes(server_id,token_hash,token_ciphertext,token_version,credential_version,enabled,updated_at)
              VALUES (?,CASE WHEN changes()=1 THEN ? ELSE NULL END,?,1,1,0,?)`).bind(id,credential.hash,credential.ciphertext,Date.now())];
          if(entries.length)statements.push(env.DB.prepare(`UPDATE servers SET ${entries.map(([key])=>`"${key}" = ?`).join(', ')} WHERE id=?`).bind(...entries.map(([,value])=>value),id));
          if(Object.hasOwn(nativePatch,'reset_day'))statements.push(prepareMonitorReporting(env.DB,id,{collect_interval:0,report_interval:60,wss_report_interval:2,reset_day:nativePatch.reset_day,connection_mode:'auto'},networkInterfaces.value));
          await env.DB.batch(statements);
        } else {
          await insertServerWithPartition(env.DB, {
          id,
          name,
          group,
          region,
          iface: networkInterfaces.value
          });
          await issueNodeToken(env.DB, id, Date.now(), sys.jwt_secret);
        }
      } catch (e) {
        return handleServerMutationError(env.DB, e, 'serverAddFailed');
      }
      
      clearServersListCache();
      
      return createSuccessResponse({ 
        success: true, 
        id: id,
        message: 'serverAdded'
      });
    } 
    else if (data.action === 'delete') {
      const { id } = data;
      if (!id || !isValidUUID(id)) {
        return createBadRequestResponse('invalidServerId');
      }
      
      await deleteServer(env.DB, id, env);
      
      clearServersListCache();
      
      return createSuccessResponse({ 
        success: true, 
        message: 'serverDeleted'
      });
    } 
    else if (data.action === 'save_order') {
      const { orders } = data;
      if (!orders || !Array.isArray(orders) || orders.length === 0) {
        return createBadRequestResponse('missingSortData');
      }
      
      for (let i = 0; i < orders.length; i++) {
        if (!isValidUUID(orders[i])) {
          return createBadRequestResponse('invalidSortId');
        }
      }

      const statements=orders.map((id,i)=>env.DB.prepare('UPDATE servers SET sort_order = ? WHERE id = ?').bind(i,id));
      if(nativePatch) {
        // A failing final assertion rolls back all renumbering, including a concurrent membership change.
        statements.push(env.DB.prepare(`INSERT INTO monitor_compat_ids(id,server_id)
          SELECT CASE WHEN (SELECT COUNT(*) FROM servers)=? AND (SELECT COUNT(*) FROM servers WHERE id IN(SELECT value FROM json_each(?)))=? THEN ? ELSE 0 END, ?
          ON CONFLICT(server_id) DO NOTHING`).bind(orders.length,JSON.stringify(orders),orders.length,nativePatch.publicId,orders[0]));
      }
      try { await env.DB.batch(statements); }
      catch(error) {
        if(nativePatch&&/CHECK constraint failed: id BETWEEN/.test(error.message))return createBadRequestResponse('sortOrderConflict');
        throw error;
      }
      
      clearServersListCache();
      
      return createSuccessResponse({ 
        success: true, 
        message: 'sortOrderSaved'
      });
    }
    else if (data.action === 'edit') {
      if (sys.latency_tasks && !nativePatch && PING_NODE_FIELDS.some(field => Object.hasOwn(data, field))) throw new AppError('latency_tasks_authoritative', 409);
      const { id, name, server_group, region, tags, note, price, billing_cycle, auto_renewal, currency, expire_date, traffic_limit, traffic_calc_type, traffic_alert_percent, interface: networkInterfaceInput, reset_day, collect_interval, report_interval, wss_report_interval, connection_mode, ping_mode, auto_update, custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4, rx_correction, tx_correction, offline_notify_disabled, is_hidden } = data;
      if (!id || !isValidUUID(id)) {
        return createBadRequestResponse('invalidServerId');
      }
      const effectiveConnectionMode = isWssReportConfigured(sys) ? connection_mode : 'http';
      const agentConfigResult = validateAgentConfigInput({
        collect_interval,
        report_interval,
        wss_report_interval,
        reset_day,
        connection_mode: effectiveConnectionMode,
        ping_mode
      });
      if (!agentConfigResult.valid) {
        return createBadRequestResponse(agentConfigResult.error);
      }
      const normalizedAgentConfig = agentConfigResult.config;

      const pingNodes = normalizePingNodeFields({ custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4 });
      if (!pingNodes.valid) {
        return createBadRequestResponse('invalidPingNodeFormat');
      }
      const networkInterfaces = normalizeNetworkInterfaceField(networkInterfaceInput);
      if (!networkInterfaces.valid) {
        return createBadRequestResponse('invalidNetworkInterface');
      }
      const safeTags = String(tags || '')
        .split(',')
        .map(tag => tag.trim().replace(/[^\p{L}\p{N} ._\-]/gu, '').slice(0, 32))
        .filter(Boolean)
        .slice(0, 12)
        .join(',');
      const safeNote = String(note || '').trim().slice(0, 500);

      const toNullCorrection = (v) => {
        if (v === null || v === undefined || v === '') return null;
        return isValidTrafficCorrection(v) ? Number(v) : undefined;
      };
      const safeRx = toNullCorrection(rx_correction);
      const safeTx = toNullCorrection(tx_correction);
      if (safeRx === undefined || safeTx === undefined) {
        return createBadRequestResponse('invalidTrafficCorrection');
      }
      const nativeCorrection=!nativePatch && !!(await readMonitorLatest(env.DB,[id])).get(id);
      if(nativeCorrection && (safeRx!==null || safeTx!==null))return createBadRequestResponse('monitor_correction_use_submission');

      const billingData = normalizeServerBillingData({
        price,
        billing_cycle,
        auto_renewal,
        currency,
        expire_date
      });
      const editedPingFields = nativePatch ? [] : PING_NODE_FIELDS.filter(field => Object.hasOwn(data, field));
      
      try {
        const values={name:name||'',server_group:server_group||'Default',region:normalizeServerRegion(region),tags:safeTags,note:safeNote,
          price:billingData.price,billing_cycle:billingData.billing_cycle,auto_renewal:billingData.auto_renewal,currency:billingData.currency,expire_date:billingData.expire_date,
          traffic_limit:traffic_limit||'',traffic_calc_type:traffic_calc_type||'total',interface:networkInterfaces.value,
          ...Object.fromEntries(['reset_day','collect_interval','report_interval','wss_report_interval','connection_mode','ping_mode'].map(key=>[key,normalizedAgentConfig[key]])),auto_update:normalizeBooleanFlag(auto_update),
          ...Object.fromEntries(editedPingFields.map(field=>[field,pingNodes.values[field]??null])),
          rx_correction:safeRx,tx_correction:safeTx,offline_notify_disabled:normalizeBooleanFlag(offline_notify_disabled),is_hidden:normalizeBooleanFlag(is_hidden),traffic_alert_percent:normalizePctOrNull(traffic_alert_percent)};
        if(Object.hasOwn(data,'public_remark')) {
          if(typeof data.public_remark!=='string'||data.public_remark.length>500)return createBadRequestResponse('invalidPublicRemark');
          values.public_remark=data.public_remark;
        }
        const entries=Object.entries(values).filter(([key])=>(!nativePatch||Object.hasOwn(nativePatch,key)) && (!nativeCorrection || !['rx_correction','tx_correction'].includes(key)));
        if(entries.length) {
          const statements=[env.DB.prepare(`UPDATE servers SET ${entries.map(([key])=>`"${key}" = ?`).join(', ')} WHERE id = ?`).bind(...entries.map(([key,value])=>nativePatch?nativePatch[key]:value),id)];
          if(!nativePatch||Object.hasOwn(nativePatch,'reset_day'))statements.push(prepareMonitorReporting(env.DB,id,normalizedAgentConfig,networkInterfaces.value));
          await env.DB.batch(statements);
        }
      } catch (e) {
        return handleServerMutationError(env.DB, e, 'serverUpdateFailed');
      }
      
      clearServersListCache();
      scheduleAgentConfigChanged(env, ctx, id);
      
      return createSuccessResponse({ 
        success: true, 
        message: 'serverUpdated'
      });
    }
    else if (data.action === 'batch_group' || data.action === 'batch_metadata') {
      const { ids, server_group } = data;
      const patch=data.action==='batch_group'?{server_group}:data.patch;
      if (!Array.isArray(ids) || !ids.length) return createBadRequestResponse('selectServersToEdit');
      if (new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !isValidUUID(id))) return createBadRequestResponse('invalidServerIdInList');
      if (!patch || !Object.keys(patch).length || Object.keys(patch).some(k=>!['server_group','offline_notify_disabled'].includes(k)) || (Object.hasOwn(patch,'server_group')&&typeof patch.server_group!=='string') || (Object.hasOwn(patch,'offline_notify_disabled')&&!['0','1'].includes(patch.offline_notify_disabled))) return createBadRequestResponse('invalidGroupName');
      const selected = JSON.stringify(ids);
      // One statement is atomic; a deleted/stale selected node must prevent every update.
      const result = await env.DB.prepare(`UPDATE servers SET ${Object.keys(patch).map(k=>`${k} = ?`).join(', ')}
        WHERE id IN (SELECT value FROM json_each(?))
        AND (SELECT COUNT(*) FROM servers WHERE id IN (SELECT value FROM json_each(?))) = ?`)
        .bind(...Object.values(patch).map(v=>v.trim()), selected, selected, ids.length).run();
      if (result.meta.changes !== ids.length) return createBadRequestResponse('invalidServerIdInList');
      clearServersListCache();
      return createSuccessResponse({ success: true, updated: ids.length });
    }
    else if (data.action === 'batch_delete') {
      const { ids } = data;
      if (!ids || !Array.isArray(ids) || ids.length === 0) {
        return createBadRequestResponse('selectServersToDelete');
      }
      
      for (const id of ids) {
        if (!isValidUUID(id)) {
          return createBadRequestResponse('invalidServerIdInList');
        }
      }
      
      for (const id of ids) {
        await deleteServer(env.DB, id, env);
      }
      
      clearServersListCache();
      
      return createSuccessResponse({ 
        success: true, 
        message: 'batchDeleted'
      });
    }
    
    else if (data.action === 'export_servers') {
      try {
        if (data.includeNotificationSecrets !== undefined && typeof data.includeNotificationSecrets !== 'boolean') return createBadRequestResponse('notification_config_invalid');
        // Settings use their cache; monitor metadata additionally preserves reserved identities and ledger baselines.
        const servers = await env.DB.prepare('SELECT * FROM servers ORDER BY sort_order ASC').all();
        const siteSettings = await loadSiteSettings(env.DB);
        const appearanceSettings = await loadAppearanceOptions(env.DB);
        const notificationConfig = data.includeNotificationSecrets ? await loadNotificationConfig(env.DB, siteSettings) : null;
        const monitorTheme = await exportMonitorThemes(env.DB);
        const monitorMetadata=await exportMonitorMetadata(env.DB,(servers.results || []).map(s=>s.id));
        return createSuccessResponse({
          success: true,
          servers: (servers.results || []).map(({terminal_local_enabled, terminal_local_observed_at, terminal_local_report_at, ...server}) => server),
          settings: { ...pickExportableSettings(siteSettings, appearanceSettings), monitor_theme: monitorTheme, monitor_metadata:monitorMetadata, ...(siteSettings.latency_tasks ? { latency_tasks: siteSettings.latency_tasks } : {}), ...(notificationConfig ? { notification_config: notificationConfig } : {}) },
          ...(notificationConfig ? { notificationBackup: { sensitive: true, warning: 'notification_backup_contains_credentials' } } : {}),
          message: 'serversExported'
        });
      } catch (e) {
        console.error('[export_servers] 导出失败:', e);
        return createBadRequestResponse('serversExportFailed');
      }
    }
    else if (data.action === 'import_servers') {
      const { servers: importData, settings: importSettings } = data;
      if(importSettings?.monitor_metadata && !validMonitorMetadata(importSettings.monitor_metadata))return createBadRequestResponse('serversImportFailed');
      if (importSettings && Object.hasOwn(importSettings, 'monitor_theme') && !validMonitorThemeBackup(importSettings.monitor_theme)) return createBadRequestResponse('monitorThemeInvalid');
      if (importSettings?.latency_tasks && !validateLatencyBackup(importSettings.latency_tasks, validatePingNode)) return createBadRequestResponse('invalidLatencyTask');
      let notificationConfig;
      try {
        if (importSettings && Object.hasOwn(importSettings, 'notification_config')) notificationConfig = validateNotificationBackup(importSettings.notification_config);
        else if (importSettings?.site && LEGACY_NOTIFICATION_FIELDS.some(field => Object.hasOwn(importSettings.site, field))) {
          const legacy = await loadSiteSettings(env.DB);
          notificationConfig = validateNotificationBackup(migrateLegacyNotifications({ ...legacy, ...Object.fromEntries(LEGACY_NOTIFICATION_FIELDS.filter(field => Object.hasOwn(importSettings.site, field)).map(field => [field, importSettings.site[field]])) }));
        }
      } catch (_) { return createBadRequestResponse('notification_config_invalid'); }
      const hasServers = Array.isArray(importData) && importData.length > 0;
      const hasSettings = Boolean(importSettings) && typeof importSettings === 'object' && !Array.isArray(importSettings);
      // 允许只导入设置（服务器全部重复时也仍然写入设置）
      if (!hasServers && !hasSettings) {
        return createBadRequestResponse('noServersToImport');
      }

      // 导入前先补列：INSERT 显式写入 traffic_alert_percent，缺列会导致每条导入全部跳过
      // 且不自动补列，与单个新增/编辑的行为不一致。此处先确保列存在（非致命，失败仍继续导入）。
      // 只导入设置时完全不碰服务器表。
      if (hasServers) {
        try {
          await addServerColumns(env.DB);
        } catch (e) {
          console.error('[import_servers] 导入前补列失败:', e);
        }
      }

      const existingServers = hasServers
        ? await env.DB.prepare('SELECT id FROM servers').all()
        : { results: [] };
      const existingIds = new Set((existingServers.results || []).map(s => s.id));

      let imported = 0;
      let skipped = 0;
      const skippedIds = [];
      const serverIdMap = new Map();

      for (const server of hasServers ? importData : []) {
        // 手改过的备份里可能出现 null / 字符串，先挡掉，避免 server.id 直接抛到外层变成 500
        if (!server || typeof server !== 'object' || Array.isArray(server)) {
          skipped++;
          skippedIds.push('(invalid)');
          continue;
        }

        if (!server.id || !isValidUUID(server.id)) {
          skipped++;
          skippedIds.push(server.id || '(invalid)');
          continue;
        }

        if (existingIds.has(server.id)) {
          skipped++;
          skippedIds.push(server.id);
          continue;
        }

        existingIds.add(server.id);

        const billingData = normalizeServerBillingData(server);
        const networkInterfaces = normalizeNetworkInterfaceField(server.interface);
        if (!networkInterfaces.valid) {
          skipped++;
          skippedIds.push(server.id);
          continue;
        }

        try {
          const result = await env.DB.prepare(IMPORT_SERVER_SQL).bind(
            Number(server.history_partition_id) || 0,
            server.id,
            server.name || '',
            server.server_group || 'Default',
            normalizeServerRegion(server.region),
            server.tags || '',
            server.note || '',
            billingData.price,
            billingData.billing_cycle,
            billingData.auto_renewal,
            billingData.currency,
            billingData.expire_date,
            server.traffic_limit || '',
            server.traffic_calc_type || 'total',
            networkInterfaces.value,
            server.reset_day ?? 1,
            server.collect_interval ?? 0,
            server.report_interval ?? 60,
            normalizeWssReportInterval(server.wss_report_interval),
            normalizeConnectionMode(server.connection_mode) || 'auto',
            normalizePingMode(server.ping_mode) || 'tcp',
            normalizeBooleanFlag(server.auto_update),
            normalizeImportedPingNodeValue(server.custom_ct),
            normalizeImportedPingNodeValue(server.custom_cu),
            normalizeImportedPingNodeValue(server.custom_cm),
            normalizeImportedPingNodeValue(server.custom_bd),
            normalizeImportedPingNodeValue(server.node_1), normalizeImportedPingNodeValue(server.node_2),
            normalizeImportedPingNodeValue(server.node_3), normalizeImportedPingNodeValue(server.node_4),
            server.rx_correction ?? null,
            server.tx_correction ?? null,
            normalizeBooleanFlag(server.offline_notify_disabled),
            normalizeBooleanFlag(server.is_hidden),
            server.sort_order ?? 0,
            server.timestamp || Date.now(),
            normalizePctOrNull(server.traffic_alert_percent),
            typeof server.public_remark === 'string' ? server.public_remark.slice(0, 500) : ''
          ).run();
          // 分区号被并发占用或 900 个已用满时 SELECT 不返回行，按跳过处理。
          // 只在明确的 0 行写入时跳过，缺少 meta 不能当成失败。
          if (result?.meta?.changes === 0) {
            skipped++;
            skippedIds.push(server.id);
            continue;
          }
          const issued = await issueNodeToken(env.DB, server.id, Date.now(), sys.jwt_secret);
          clearNodeReportCache(server.id);
          if (issued.tokenVersion > 1) await notifyNodeCredentialsInvalidated(env, server.id);
          imported++;
          serverIdMap.set(server.id, server.id);
        } catch (e) {
          console.error('[import_servers] 导入失败:', server.id, e);
          skipped++;
          skippedIds.push(server.id);
        }
      }

      if (hasServers) {
        clearServersListCache();
      }
      if(importSettings?.monitor_metadata) {
        try {await importMonitorMetadata(env.DB,importSettings.monitor_metadata,[...serverIdMap.values()]);}
        catch (_) {return createBadRequestResponse('serversImportFailed');}
      }

      let settingsResult;
      try { settingsResult = await applyImportedSettings({ env, sys, settings: importSettings, notificationConfig, serverIdMap }); }
      catch (_) { return createBadRequestResponse('notification_import_failed'); }
      if (importSettings?.latency_tasks || (sys.latency_tasks && [...PING_NODE_FIELDS, 'extra_ping_nodes'].some(field => Object.hasOwn(importSettings?.site || {}, field)))) {
        try {
          const document = importSettings.latency_tasks || migrateLatencyConfig(sys, (await env.DB.prepare('SELECT * FROM servers').all()).results);
          sys.latency_tasks = await changeLatencyTasks(env.DB, sys, 'import', { document, serverIdMap });
          clearAllCaches();
          clearDashboardLatencyHistoryCache();
          scheduleLatencyTasksChanged(env, ctx);
        } catch (_) { return createBadRequestResponse('invalidLatencyTask'); }
      } else if (notificationConfig) scheduleLatencyTasksChanged(env, ctx);
      // 上报开关/时段被覆盖后通知探针切换模式，与保存设置的行为保持一致。
      // 这里用原始输入判断，必须先确认 site 是对象：字符串用 in 会直接抛 TypeError。
      const importedSite = importSettings?.site;
      const reportModeChanged = Boolean(
        importedSite &&
        typeof importedSite === 'object' &&
        !Array.isArray(importedSite) &&
        ('wss_report_enabled' in importedSite || 'wss_report_hours' in importedSite)
      );
      if (settingsResult.imported && reportModeChanged) {
        scheduleAgentReportModeChanged(env, ctx);
      }

      let message = 'noServersImported';
      if (imported > 0) message = 'serversImported';
      else if (settingsResult.imported) message = 'settingsImported';

      return createSuccessResponse({
        success: true,
        imported,
        skipped,
        skippedIds,
        settings: settingsResult,
        message
      });
    }
    
    return createBadRequestResponse('unknownAction');
    
  } catch(e) {
    if(nodeCredentialAction)return Response.json({error:'node_credential_unavailable'},{status:503,headers:{'Cache-Control':'no-store'}});
    if(e instanceof SyntaxError)return createBadRequestResponse('invalidRequest');
    return createErrorResponse(e);
  }
}

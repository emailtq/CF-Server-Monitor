import {ensureMonitorTelemetrySchema,readMonitorCorrection,readMonitorLatest,reserveMonitorTrafficCorrection,cancelMonitorTrafficCorrection} from '../database/monitorTelemetry.js';
import {AppError} from '../utils/errors.js';
import {getTerminalAdminPrincipal} from '../middleware/auth.js';

export async function monitorTrafficCorrectionStatus(env,serverId) {
  if(typeof serverId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(serverId))throw new AppError('monitor_correction_invalid',400);
  if(!await env.DB.prepare('SELECT id FROM servers WHERE id=?').bind(serverId).first())throw new AppError('monitor_node_not_found',404);
  let peer={mode:null,supported:null};
  if(env.METRICS_BROADCASTER) {
    const stub=env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global'));
    const response=await stub.fetch('https://metrics.internal/monitor-correction-status',{method:'POST',body:JSON.stringify({serverId})});
    if(!response.ok)throw new AppError('monitor_correction_status_unavailable',503);
    peer=await response.json();
  }
  const native=(await readMonitorLatest(env.DB,[serverId])).get(serverId);
  const exists=await env.DB.prepare("SELECT name FROM sqlite_master WHERE name='monitor_traffic_corrections'").first();
  const operation=exists ? await readMonitorCorrection(env.DB,serverId) : null;
  const month=native?.monitor?.month || null;
  const applied=operation?.status==='committed' ? await env.DB.prepare("SELECT json_extract(state,'$.monthCorrection.operationId') AS operation_id FROM monitor_telemetry_nodes WHERE server_id=?").bind(serverId).first():null;
  const correctionApplied=operation?.status==='committed' && applied?.operation_id===operation.operationId && native?.monitor?.month?.periodStart===operation.periodStart;
  return {mode:native || peer.mode==='native' ? 'native':'legacy',supported:peer.supported,operation,month,correctionApplied};
}

export async function handleMonitorTrafficCorrection(env,data,request,sys) {
  const owner=await getTerminalAdminPrincipal(request,env,sys);
  if(!owner)throw new AppError('Unauthorized',401);
  const status=await monitorTrafficCorrectionStatus(env,data.serverId);
  if(!await getTerminalAdminPrincipal(request,env,sys))throw new AppError('Unauthorized',401);
  if(data.action==='traffic_correction_status')return status;
  if(status.mode!=='native')throw new AppError('monitor_correction_use_legacy',409);
  await ensureMonitorTelemetrySchema(env.DB);
  // Checked inside the same transaction as the operation and legacy-column writes.
  const authorization=()=>env.DB.prepare(`SELECT CASE WHEN EXISTS(
    SELECT 1 FROM terminal_auth_sessions WHERE jti=? AND expires_at=? AND revoked_at IS NULL
      AND expires_at>unixepoch()) THEN 1 ELSE json('monitor_correction_admin_denied') END`).bind(owner.jti,owner.exp);
  try {
    const operation=data.action==='traffic_correction_cancel'
      ? await cancelMonitorTrafficCorrection(env.DB,data.serverId,{expectedOperationId:data.expectedOperationId},[authorization()])
      : await reserveMonitorTrafficCorrection(env.DB,data.serverId,{requestId:data.requestId,expectedOperationId:data.expectedOperationId,rxGB:data.rxGB ?? '0',txGB:data.txGB ?? '0'},
        [authorization(),env.DB.prepare('UPDATE servers SET rx_correction=NULL,tx_correction=NULL WHERE id=?').bind(data.serverId)],owner);
    const result=await monitorTrafficCorrectionStatus(env,data.serverId);
    if(!await getTerminalAdminPrincipal(request,env,sys))throw new AppError('Unauthorized',401);
    return {...result,operation,correctionApplied:operation.status==='committed' && result.correctionApplied};
  } catch(error) {
    if(!await getTerminalAdminPrincipal(request,env,sys))throw new AppError('Unauthorized',401);
    if(error.code?.startsWith?.('monitor_'))throw new AppError(error.code,error.code.includes('invalid')?400:409);
    throw error;
  }
}

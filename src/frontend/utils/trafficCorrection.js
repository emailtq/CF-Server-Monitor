export function trafficCorrectionSubmission(form, state, previous) {
  const rx = String(form.rx_correction ?? '').trim(), tx = String(form.tx_correction ?? '').trim()
  if (!rx && !tx) return null
  const amounts = { rxGB: rx || '0', txGB: tx || '0' }
  if (previous?.serverId === form.id && previous.rxGB === amounts.rxGB && previous.txGB === amounts.txGB) return previous
  return { serverId: form.id, requestId: crypto.randomUUID(), expectedOperationId: state.operation?.operationId || '0', ...amounts }
}

export function trafficCorrectionDisplay(state, now = Date.now()) {
  const operation = state?.operation
  if (!operation) return null
  if (!['queued', 'prepared'].includes(operation.status)) return operation
  return { ...operation, status: now >= operation.expiresAt ? 'expired' : state.supported === false ? 'unsupported' : operation.status }
}

import {
  PENDING, READY, SIGNED, TRANSFERRED,
  REVIEW_PENDING, REVIEW_READY,
  applyRound, attemptIncomplete, cloneMaterials, createState, currentAttemptFor,
  effectiveReportFor, finalizeAttempt, materialsFor, needsManifest, normalizeState,
  refreshAdoptedManifest,
} from './state.js'

const KEY = 'bundle-audit-desk:browser-evidence-v1'

function persist(state) {
  // evidence 是旧版台账的读取视图：同一批办理按原编号原样镜像，方便旧页面/导出继续读取。
  const evidence = state.attempts.map(attempt => ({
    id: attempt.id,
    registration: attempt.registration,
    target: attempt.target,
    detail: attempt.detail,
    label: attempt.label,
    facts: attempt.facts,
    buildEntry: attempt.buildEntry,
    entryURL: attempt.entryURL,
    transferred: attempt.transferred,
    resources: attempt.resources,
    state: attempt.state,
    incomplete: attempt.incomplete ?? [],
    manifestSnapshot: attempt.manifest ?? null,
    createdAt: attempt.createdAt,
    sessionId: attempt.sessionId,
  }))
  localStorage.setItem(KEY, JSON.stringify({ ...state, evidence }))
  return state
}

export function readLedger() {
  let stored = null
  try {
    stored = localStorage.getItem(KEY)
    return persist(normalizeState(stored ? JSON.parse(stored) : createState()))
  } catch {
    return persist(createState())
  }
}

function save(state) {
  return persist(state)
}

function stamp() {
  return new Date().toISOString()
}

function newAttemptId() {
  return `attempt-${crypto.randomUUID()}`
}

function reviewFor(state, attemptId) {
  return state.reviews.find(review => review.attemptId === attemptId) ?? null
}

/**
 * 保存一次采集。每次从表单发起的采集都是一笔新的办理，失败也保存：首轮已到的
 * 图谱分块、登记编号和所属办理都留在原编号下，之后可按同一编号续办而不是重采。
 * 同一原编号下允许并存多套证据，由「改领」决定哪一套生效。
 */
export function saveEvidence(record) {
  const state = readLedger()
  const now = stamp()
  const registration = record.registration
  const attempt = {
    id: newAttemptId(),
    registration,
    target: record.target,
    detail: record.detail === true,
    state: PENDING,
    resources: [],
    rounds: [],
    manifestSnapshots: [],
    manifest: null,
    facts: [],
    sessionId: record.sessionId,
    createdAt: now,
    updatedAt: now,
  }
  state.attempts.push(attempt)

  attempt.sessionId = record.sessionId ?? attempt.sessionId
  attempt.startedAt = record.startedAt

  // 首轮失败时已到的资源请求同样入账；清单只在本轮真正拿到时记入快照。
  applyRound(attempt, {
    ...record.round,
    startedAt: record.startedAt,
    resources: record.round?.resources ?? record.resources ?? [],
    observedRequests: record.round?.observedRequests ?? record.observedRequests ?? [],
    completed: record.completed === true,
    error: record.error ?? '',
    manifestSnapshot: record.manifestSnapshot ?? null,
  }, { label: record.label, facts: record.facts, entryURL: record.entryURL, buildEntry: record.buildEntry })

  save(state)
  return {
    attemptId: attempt.id,
    registration: attempt.registration,
    state: attempt.state,
    incomplete: attempt.incomplete,
    resources: attempt.resources,
    transferred: attempt.transferred,
    manifest: attempt.manifest,
    label: attempt.label,
    facts: attempt.facts,
    rounds: attempt.rounds,
  }
}

/**
 * 按原编号续办：重新进入当前生产清单，补齐上次未到的材料。
 */
export function resumeAttempt(attemptId, round = {}) {
  const state = readLedger()
  const attempt = state.attempts.find(item => item.id === attemptId)
  if (!attempt) throw new Error('没有找到可续办的采集记录')
  if (attempt.state === TRANSFERRED) throw new Error('该原次采集已转交，不能再按原编号续办')
  if (attempt.state === SIGNED) throw new Error('该采集已签发，不能再续办')

  const review = reviewFor(state, attempt.id)
  if (review?.approved) {
    throw new Error('该采集已完成复核，如需补充请重新登记')
  }

  if (round.sessionId) attempt.sessionId = round.sessionId
  attempt.detail = attempt.detail || Boolean(round.detail)

  applyRound(attempt, round, {
    label: round.label,
    facts: round.facts?.length ? round.facts : undefined,
    entryURL: round.entryURL,
    buildEntry: round.buildEntry,
  })

  if (review) {
    Object.assign(review, {
      status: REVIEW_PENDING,
      approved: false,
      materials: null,
      signature: '',
      message: '材料已续办补齐，等待重新复核',
      updatedAt: stamp(),
    })
  }
  save(state)
  return attempt
}

/**
 * 预算复核：在任何状态下都可以先打开核对同一笔采集。
 * 材料未齐时只能得到「待补」结论，不能视为通过，也不能据此签发。
 */
export function reviewBudget(attemptId, limit) {
  const state = readLedger()
  const attempt = state.attempts.find(item => item.id === attemptId)
  if (!attempt) throw new Error('请先选择一条浏览器采集记录')
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('请输入非负整数字节上限')
  if (attempt.state === TRANSFERRED) throw new Error('该原次采集已转交，不能再取得签发资格')
  if (attempt.state === SIGNED) throw new Error('该采集已签发，不能重复复核')

  finalizeAttempt(attempt)
  const incomplete = attemptIncomplete(attempt)
  const pending = incomplete.length > 0
  const previous = reviewFor(state, attempt.id)
  const materials = pending ? null : materialsFor(attempt)

  const review = {
    id: `review-${attempt.id}`,
    attemptId: attempt.id,
    registration: attempt.registration,
    target: attempt.target,
    limit,
    transferred: attempt.transferred,
    status: pending ? REVIEW_PENDING : REVIEW_READY,
    approved: !pending && attempt.transferred <= limit,
    incomplete: pending ? incomplete : [],
    materials,
    signature: materials?.signature ?? '',
    message: pending
      ? `材料未齐，保留为待补：${incomplete.join('、')}`
      : attempt.transferred <= limit ? '预算复核通过' : '超过传输上限',
    createdAt: previous?.createdAt ?? stamp(),
    updatedAt: stamp(),
  }

  if (previous) Object.assign(previous, review)
  else state.reviews.push(review)
  save(state)
  return review
}

/**
 * 签发：只有同一笔采集的「已齐且通过」复核才能签发，
 * 且一次办理最终只保留一份生效结论。
 */
export function publishReport(reviewId) {
  const state = readLedger()
  const review = state.reviews.find(item => item.id === reviewId)
  if (!review) throw new Error('请先选择一条预算复核结果')
  if (review.status !== REVIEW_READY) throw new Error('材料未齐，保留为待补，不能签发')
  if (!review.approved) throw new Error('只能使用已通过的预算复核签发')
  const attempt = state.attempts.find(item => item.id === review.attemptId)
  if (!attempt) throw new Error('该复核的浏览器采集记录已不可用')
  if (attempt.state === TRANSFERRED) throw new Error('该原次采集已转交，不能再取得签发资格')
  if (attempt.state === SIGNED) throw new Error('该采集已签发，不能重复签发')
  finalizeAttempt(attempt)
  if (attempt.manifest?.fingerprint !== review.materials?.manifestFingerprint) {
    throw new Error('采集材料已变化，请重新复核后再签发')
  }

  const existing = state.reports.find(report => report.attemptId === attempt.id)
  const report = {
    id: existing?.id ?? `report-${crypto.randomUUID()}`,
    reviewId: review.id,
    attemptId: attempt.id,
    registration: attempt.registration,
    target: attempt.target,
    transferred: review.transferred,
    limit: review.limit,
    manifestFingerprint: review.materials.manifestFingerprint,
    manifestUrl: review.materials.manifestUrl,
    materials: cloneMaterials(review.materials),
    decidedAt: stamp(),
    effective: true,
    supersedes: existing?.id ?? null,
  }
  if (existing) Object.assign(existing, { ...report, id: existing.id })
  else state.reports.push(report)

  attempt.state = SIGNED
  attempt.signedReportId = report.id
  attempt.signedAt = report.decidedAt
  // 同一原编号只保留一份生效结论；另一次已经签发的证明按其原依据留档。
  for (const other of state.reports) {
    if (other.registration !== attempt.registration || other.id === report.id) continue
    if (other.effective) {
      other.effective = false
      other.supersededBy = report.id
      other.supersededAt = report.decidedAt
    }
  }
  save(state)
  return state.reports.find(item => item.id === report.id)
}

/**
 * 在同一原编号下改领另一位值班人已经完成的整套新版证据。
 * 原尝试保留为「已转交」，只作留档，不再具备签发资格。
 * 新证据若已签发，继续沿用其原有签发依据；未签发的，后续只能按新版材料复核签发。
 */
export function takeOver(attemptId) {
  const state = readLedger()
  const attempt = state.attempts.find(item => item.id === attemptId)
  if (!attempt) throw new Error('没有找到要接手的采集记录')
  if (attempt.state === TRANSFERRED) throw new Error('该原次采集已经转交')
  if (attempt.state === SIGNED) throw new Error('该采集已签发，不能再改领')

  const current = currentAttemptFor(state, attempt.registration)
  const candidates = state.attempts.filter(item => (
    item.id !== attemptId
    && item.registration === attempt.registration
    && item.state !== TRANSFERRED
    && (item.incomplete ?? attemptIncomplete(item)).length === 0
    && item.manifest
  ))
  const replacement = candidates
    .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))[0] ?? null
  if (!replacement) throw new Error('同一原编号下还没有可接手的完整证据')
  if (current && current.id !== attemptId && current.id !== replacement.id) {
    throw new Error('同一原编号下已有另一笔生效办理，不能同时接手')
  }

  attempt.state = TRANSFERRED
  attempt.transferredTo = replacement.id
  attempt.transferredAt = stamp()
  attempt.updatedAt = stamp()

  const review = reviewFor(state, attempt.id)
  if (review) {
    Object.assign(review, {
      status: REVIEW_PENDING,
      approved: false,
      materials: null,
      signature: '',
      message: '原次采集已转交，复核结论失效',
      updatedAt: stamp(),
    })
  }
  save(state)
  return { transferred: attempt, replacement }
}

/** 恢复时重新核对所有版本清单与本次采集分块是否同版，保留首轮在前的轮次顺序。 */
export function revalidateLedger() {
  const state = readLedger()
  for (const attempt of state.attempts) {
    if (attempt.state === TRANSFERRED || attempt.state === SIGNED) continue
    const before = attempt.updatedAt
    finalizeAttempt(attempt)
    attempt.updatedAt = before
    const review = reviewFor(state, attempt.id)
    if (review?.approved) {
      const stillValid = review.materials?.signature && attempt.manifest
      if (!stillValid || materialsFor(attempt).signature !== review.signature) {
        Object.assign(review, {
          status: REVIEW_PENDING,
          approved: false,
          materials: null,
          signature: '',
          message: '恢复后材料与复核依据不一致，需重新核对',
          updatedAt: stamp(),
        })
      }
    }
  }
  save(state)
  return state
}

export function ledgerSnapshot() {
  const state = readLedger()
  return {
    attempts: state.attempts,
    reviews: state.reviews,
    reports: state.reports,
  }
}

export { PENDING, READY, SIGNED, TRANSFERRED, REVIEW_PENDING, REVIEW_READY, refreshAdoptedManifest, needsManifest, effectiveReportFor }

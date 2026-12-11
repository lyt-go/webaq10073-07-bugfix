import { mergeResources } from './measurement.js'

export const PENDING = '待补'
export const READY = '已齐'
export const TRANSFERRED = '已转交'
export const SIGNED = '已签发'

export const REVIEW_PENDING = '待补'
export const REVIEW_READY = '已齐'

export function createState() {
  return { attempts: [], reviews: [], reports: [], version: 2 }
}

function pathnameOf(url) {
  try {
    return new URL(url, globalThis.location?.href ?? 'http://localhost/').pathname
  } catch {
    return String(url)
  }
}

function isDevServer() {
  if (typeof location === 'undefined') return false
  // Vite dev server 在为页面提供 /@vite/client；生产构建不会出现这个路径。
  try {
    return [...document.querySelectorAll('script[src]')].some(script => new URL(script.src, location.href).pathname === '/@vite/client')
  } catch {
    return false
  }
}

function manifestEntryKeys(target) {
  if (target === 'graph') return ['audit-lab/targets/graph.js', 'audit-lab/targets/graph-details.js']
  if (target === 'catalogue') return ['audit-lab/targets/catalogue.js']
  return []
}

/**
 * 清单是否与这次采集实际加载的分块同版。只有同一个生产构建的清单才能
 * 与本次图谱资源一起作为复核依据，避免把新版清单拼到旧版图谱上。
 */
export function manifestCompatibility(target, snapshot, resources = [], pool = null) {
  if (!snapshot?.data) return { compatible: false, note: '没有可用的构建清单' }
  const keys = manifestEntryKeys(target)
  if (!keys.length) return { compatible: true, note: '' }
  const files = keys
    .map(key => snapshot.data[key]?.file)
    .filter(Boolean)
    .map(file => String(file).replace(/^\//, ''))
  if (!files.length) return { compatible: true, note: '清单未列出该入口文件，无法核对分块版本' }

  // 同版核对既看本次采集的请求，也看本页面此前已经加载过的分块：
  // 浏览器缓存命中的模块不会再产生新的请求记录。
  const observed = [...resources, ...(pool ?? [])]
  const paths = observed.map(resource => pathnameOf(typeof resource === 'string' ? resource : resource.url))
  if (files.some(file => paths.some(path => path === `/${file}` || path.endsWith(`/${file}`)))) {
    return { compatible: true, note: '' }
  }
  // 只有在清单本身就按源码路径列举入口时，才按源码路径核对；带散列的产物
  // 清单必须能在本次资源里找到同名分块，避免把不同版本的清单拼到图谱上。
  const sourceManifest = keys.some(key => {
    const file = snapshot.data[key]?.file
    return file && String(file).replace(/^\//, '') === key
  })
  if (sourceManifest && keys.some(key => paths.some(path => path.endsWith(`/${key}`)))) {
    return { compatible: true, note: '源码模式：清单与已加载的源码分块一致' }
  }
  if (isDevServer()) {
    // 开发服务器只会按源码路径提供入口，清单里的产物散列无法在本地核对。
    return { compatible: true, note: '开发模式：按源码入口核对' }
  }
  return {
    compatible: false,
    note: `清单指向的另一版分块（${files.join('、')}）不在本次资源请求中，不能与本次图谱拼接`,
  }
}

/** 补齐旧版本浏览器里留下的数据，避免续办时字段缺失。 */
export function normalizeState(state) {
  const next = { ...createState(), ...(state && typeof state === 'object' ? state : {}) }
  for (const key of ['attempts', 'reviews', 'reports']) {
    if (!Array.isArray(next[key])) next[key] = []
  }
  // 旧版台账把每次采集存在 evidence 里：原样接收为可按原编号续办的办理。
  if (Array.isArray(next.evidence)) {
    for (const evidence of next.evidence) {
      if (next.attempts.some(attempt => attempt.id === evidence.id)) continue
      next.attempts.push({
        id: evidence.id,
        registration: evidence.registration ?? '',
        target: evidence.target ?? 'graph',
        detail: evidence.detail === true,
        state: PENDING,
        resources: evidence.resources ?? [],
        rounds: [{
          startedAt: evidence.startedAt ?? 0,
          createdAt: evidence.createdAt ?? new Date().toISOString(),
          resources: evidence.resources ?? [],
          observedRequests: evidence.resources ?? [],
          completed: Boolean(evidence.label),
          error: '',
          manifestFingerprint: evidence.manifestSnapshot?.fingerprint ?? '',
        }],
        manifestSnapshots: evidence.manifestSnapshot ? [evidence.manifestSnapshot] : [],
        manifest: evidence.manifestSnapshot ?? null,
        label: evidence.label ?? '',
        facts: evidence.facts ?? [],
        buildEntry: evidence.buildEntry ?? '',
        entryURL: evidence.entryURL ?? '',
        sessionId: evidence.sessionId ?? '',
        createdAt: evidence.createdAt ?? new Date().toISOString(),
        updatedAt: evidence.createdAt ?? new Date().toISOString(),
      })
    }
  }
  for (const attempt of next.attempts) {
    attempt.registration ??= ''
    attempt.status ??= PENDING
    attempt.state = attempt.state ?? attempt.status
    attempt.resources ??= []
    attempt.rounds ??= []
    attempt.manifestSnapshots ??= attempt.manifest ? [attempt.manifest] : []
    attempt.manifest ??= null
    attempt.transferredTo ??= null
    attempt.transferredAt ??= null
    attempt.signedReportId ??= null
    attempt.facts ??= []
    attempt.detail = attempt.detail === true
  }
  for (const review of next.reviews) {
    review.attemptId ??= review.evidenceId ?? null
    review.status ??= review.approved ? REVIEW_READY : REVIEW_PENDING
    review.materials ??= null
    review.approved = review.approved === true && review.status === REVIEW_READY
  }
  for (const report of next.reports) {
    report.attemptId ??= report.evidenceId ?? null
    report.materials ??= null
    report.effective = report.effective !== false
  }
  return next
}

export function needsManifest(attempt) {
  return attempt.detail && (attempt.target === 'graph' || attempt.target === 'catalogue')
}

export function attemptIncomplete(attempt) {
  const missing = []
  if (!attempt.resources?.length) missing.push('资源请求记录')
  if (needsManifest(attempt) && !attempt.manifest) missing.push('与本次图谱同版的构建清单')
  const anyCompleted = (attempt.rounds ?? []).some(round => round.completed)
  if (!anyCompleted && !(needsManifest(attempt) && attempt.manifest)) {
    const last = (attempt.rounds ?? []).at(-1)
    missing.push(last?.error ? `入口采集：${last.error}` : '入口采集未完成')
  }
  return Array.from(new Set(missing))
}

/**
 * 重新评估已收到的清单快照：保留全部版本，只把与本次采集分块同版的最新一份
 * 作为采用依据；其余版本只留档，不能与本次资源拼接。
 */
export function refreshAdoptedManifest(attempt) {
  for (const snapshot of attempt.manifestSnapshots ?? []) {
    const result = manifestCompatibility(attempt.target, snapshot, attempt.resources ?? [], attempt.observedRequests ?? [])
    snapshot.compatible = result.compatible
    snapshot.note = result.note
  }
  const adopted = [...(attempt.manifestSnapshots ?? [])]
    .filter(snapshot => snapshot.compatible)
    .sort((left, right) => String(right.fetchedAt ?? '').localeCompare(String(left.fetchedAt ?? '')))[0] ?? null
  attempt.manifest = adopted
  return attempt
}

export function finalizeAttempt(attempt) {
  attempt.resources = mergeResources([], attempt.resources ?? [])
  attempt.transferred = attempt.resources.reduce((sum, resource) => sum + resource.transferred, 0)
  const seen = new Set()
  attempt.observedRequests = [
    ...(attempt.rounds ?? []).flatMap(round => round.observedRequests ?? []),
    ...(attempt.observedRequests ?? []),
  ].filter(resource => {
    const key = `${resource.url}|${resource.started}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  refreshAdoptedManifest(attempt)
  attempt.incomplete = attemptIncomplete(attempt)
  if (attempt.state !== TRANSFERRED && attempt.state !== SIGNED) {
    attempt.state = attempt.incomplete.length ? PENDING : READY
  }
  attempt.updatedAt = new Date().toISOString()
  return attempt
}

/** 同一登记编号当前生效的办理：已转交的原尝试不再计入，但已签发的仍计入。 */
export function currentAttemptFor(state, registration) {
  return state.attempts
    .filter(attempt => attempt.registration === registration && attempt.state !== TRANSFERRED)
    .sort((left, right) => {
      const signed = (attempt) => attempt.state === SIGNED ? 1 : 0
      return signed(right) - signed(left)
        || String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
    })[0] ?? null
}

export function attemptForAdmission(state, admissionId) {
  const admission = state.reviews.find(item => item.id === admissionId) ?? state.reports.find(item => item.id === admissionId)
  return state.attempts.find(attempt => attempt.id === admission?.attemptId) ?? null
}

export function effectiveReportFor(state, attemptId) {
  return state.reports.find(report => report.attemptId === attemptId && report.effective) ?? null
}

export function materialsFor(attempt) {
  const manifest = attempt.manifest ?? null
  const resources = attempt.resources ?? []
  const signature = [
    attempt.id,
    manifest?.fingerprint ?? 'no-manifest',
    ...resources.map(resource => `${resource.url}|${resource.started}`),
  ].join('::')
  return {
    attemptId: attempt.id,
    registration: attempt.registration,
    target: attempt.target,
    manifestFingerprint: manifest?.fingerprint ?? '',
    manifestUrl: manifest?.url ?? '',
    manifest: manifest ? JSON.parse(JSON.stringify(manifest)) : null,
    resources: resources.map(resource => ({ ...resource })),
    transferred: resources.reduce((sum, resource) => sum + resource.transferred, 0),
    signature,
  }
}

export function cloneMaterials(materials) {
  return JSON.parse(JSON.stringify(materials))
}

/**
 * 续办：在原编号下保留原次采集，只把这一轮新到的请求接到后面。
 * 续办轮次拿到清单时按同版规则决定是否采用，未拿到的沿用原快照。
 */
export function applyRound(attempt, round, meta = {}) {
  const roundNumber = (attempt.rounds ?? []).length
  const incoming = (round.resources ?? []).map(resource => ({ ...resource, round: roundNumber }))
  attempt.resources = mergeResources(attempt.resources ?? [], incoming, roundNumber)
  const snapshots = [...(attempt.manifestSnapshots ?? [])]
  if (round.manifestSnapshot) {
    const existing = snapshots.find(item => item.fingerprint === round.manifestSnapshot.fingerprint)
    if (existing) {
      existing.fetchedAt = round.manifestSnapshot.fetchedAt
      existing.data = round.manifestSnapshot.data
      existing.url = round.manifestSnapshot.url
    } else {
      snapshots.push({ ...round.manifestSnapshot, id: round.manifestSnapshot.id ?? round.manifestSnapshot.fingerprint })
    }
  }
  attempt.manifestSnapshots = snapshots
  attempt.label = meta.label ?? attempt.label
  attempt.facts = meta.facts ?? attempt.facts
  attempt.entryURL = meta.entryURL ?? attempt.entryURL
  attempt.buildEntry = meta.buildEntry ?? attempt.buildEntry
  attempt.rounds = [...(attempt.rounds ?? []), {
    ...round,
    manifestSnapshot: undefined,
    round: roundNumber,
    observedRequests: round.observedRequests ?? [],
    appliedAt: new Date().toISOString(),
  }]
  return finalizeAttempt(attempt)
}

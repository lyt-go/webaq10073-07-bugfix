import { fetchBuildManifest } from './targets/build-material.js'

const SESSION_KEY = 'bundle-audit-desk:capture-session'
const MANIFEST_SUFFIX = 'audit-build-manifest.json'

function pageSessionId() {
  try {
    const existing = window.sessionStorage.getItem(SESSION_KEY)
    if (existing) return existing
    const created = crypto.randomUUID()
    window.sessionStorage.setItem(SESSION_KEY, created)
    return created
  } catch {
    return 'session-' + Math.random().toString(16).slice(2)
  }
}

export function currentSessionId() {
  return PAGE_SESSION
}

const PAGE_SESSION = pageSessionId()

function simpleEntry(entry) {
  return {
    url: entry.name,
    initiator: entry.initiatorType,
    started: Math.round(entry.startTime * 10) / 10,
    ended: Math.round(entry.responseEnd * 10) / 10,
    transferred: entry.transferSize,
    body: entry.encodedBodySize,
  }
}

function resourceKey(resource) {
  return `${resource.url}|${resource.started}`
}

/**
 * 合并多个轮次观察到资源请求。同一时刻的同一请求只保留一条；
 * 续办时重复看到的首轮请求会被去重，新发出的清单请求则接在后面。
 * 轮次决定核对顺序：先首轮已到的图谱资源，再接续后来收到的清单。
 */
export function mergeResources(base = [], incoming = [], roundIndex = null) {
  const seen = new Map()
  for (const resource of base) {
    const key = resourceKey(resource)
    if (!seen.has(key)) seen.set(key, { ...resource, round: resource.round ?? 0 })
  }
  for (const resource of incoming) {
    const key = resourceKey(resource)
    if (!seen.has(key)) seen.set(key, { ...resource, round: resource.round ?? roundIndex ?? 0 })
  }
  return Array.from(seen.values()).sort((left, right) => (
    (left.round ?? 0) - (right.round ?? 0)
    || left.started - right.started
    || String(left.url).localeCompare(String(right.url))
  ))
}

export function collectResources(startedAt) {
  const finished = performance.now()
  return performance.getEntriesByType('resource')
    .filter(entry => entry.startTime >= startedAt && entry.startTime <= finished)
    .map(simpleEntry)
}

/** 本页面加载过的全部资源，缓存命中的模块不会再记一条新请求。 */
export function observedRequests() {
  return performance.getEntriesByType('resource').map(simpleEntry)
}

function captureContext() {
  const facts = []
  let manifestSnapshot = null
  let manifestRequested = false
  let manifestError = ''
  return {
    facts,
    recordFact(...values) {
      for (const value of values) {
        if (value !== undefined && value !== null && value !== '') facts.push(String(value))
      }
    },
    async readManifest() {
      manifestRequested = true
      if (manifestSnapshot) return manifestSnapshot.data
      try {
        manifestSnapshot = await fetchBuildManifest()
        return manifestSnapshot.data
      } catch (error) {
        manifestError = error instanceof Error ? error.message : '生产构建清单读取失败'
        throw error
      }
    },
    snapshot() {
      return { manifestSnapshot, manifestRequested, manifestError }
    },
  }
}

/**
 * 采集一个入口。无论成功还是失败都会返回本轮实际发生的资源请求，
 * 失败时由调用方按原编号保存为「待补」，续办时再沿同一轮次补齐。
 */
export async function captureTarget(load, { detail, registration, target }) {
  const startedAt = performance.now()
  const context = captureContext()
  let feature = null
  let result = null
  let completed = false
  let errorMessage = ''

  try {
    feature = await load()
    result = await feature.inspect(detail, context)
    completed = true
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : '入口采集失败'
  }

  const roundResources = collectResources(startedAt)
  const { manifestSnapshot, manifestRequested, manifestError } = context.snapshot()

  return {
    registration,
    target,
    detail,
    sessionId: PAGE_SESSION,
    startedAt,
    completed,
    error: errorMessage,
    label: result?.label ?? (target === 'graph' ? '依赖图谱' : target === 'compat' ? '补丁验证' : '资源目录'),
    facts: result?.facts?.length ? result.facts : context.facts,
    buildEntry: feature?.entryURL ?? '',
    entryURL: feature?.entryURL ?? '',
    manifestRequested,
    manifestSnapshot,
    manifestError,
    resources: roundResources,
    observedRequests: observedRequests(),
    round: {
      startedAt,
      createdAt: new Date().toISOString(),
      resources: roundResources,
      observedRequests: observedRequests(),
      completed,
      error: errorMessage,
      manifestFingerprint: manifestSnapshot?.fingerprint ?? '',
      manifestRequested,
    },
  }
}

/**
 * 续办只重试构建清单请求，不再加载首轮已经成功的图谱分块：
 * 浏览器不会重复下载这些分块，恢复时按原轮次顺序展示已有资源和新到的清单。
 */
export async function retryManifest({ label = '依赖图谱', target = 'graph', attempt = null } = {}) {
  const startedAt = performance.now()
  const context = captureContext()
  let completed = false
  let errorMessage = ''
  let manifestSnapshot = null

  try {
    await context.readManifest()
    manifestSnapshot = context.snapshot().manifestSnapshot
    completed = true
    if (target === 'graph' && manifestSnapshot?.data) {
      context.recordFact(...(attempt?.facts ?? []))
      context.recordFact(...edgesFromManifest(manifestSnapshot.data))
    } else if (target === 'catalogue' && manifestSnapshot?.data) {
      const { manifestSummary } = await import('./targets/graph-details.js')
      const artifacts = manifestSummary(manifestSnapshot.data)
      context.recordFact(`构建清单记录 ${artifacts.length} 份发布资源`, ...artifacts.slice(0, 4))
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : '生产构建清单读取失败'
  }

  const roundResources = collectResources(startedAt)
  const facts = context.facts.length ? context.facts : (attempt?.facts ?? [])
  const snapshotState = context.snapshot()

  return {
    sessionId: PAGE_SESSION,
    startedAt,
    completed,
    error: errorMessage,
    label: attempt?.label ?? label,
    facts,
    entryURL: attempt?.entryURL ?? '',
    buildEntry: attempt?.buildEntry ?? '',
    manifestSnapshot,
    resources: roundResources,
    observedRequests: observedRequests(),
    round: {
      startedAt,
      createdAt: new Date().toISOString(),
      resources: roundResources,
      observedRequests: observedRequests(),
      completed,
      error: errorMessage,
      manifestFingerprint: manifestSnapshot?.fingerprint ?? '',
      manifestRequested: snapshotState.manifestRequested,
    },
  }
}

/** 从清单直接核对图谱依赖边，续办时无需重新下载图谱详情分块。 */
export function edgesFromManifest(manifest) {
  const root = manifest?.['audit-lab.html']
  if (!root) return []
  const seen = new Set()
  const result = []
  function visit(parent) {
    if (!parent || seen.has(parent.file)) return
    seen.add(parent.file)
    const edges = [
      ...(parent.imports ?? []).map(key => [key, '同步']),
      ...(parent.dynamicImports ?? []).map(key => [key, '按需']),
    ]
    for (const [key, child] of edges.map(([key]) => [key, manifest[key]])) {
      if (!child) continue
      result.push(`${key.startsWith('_') ? '共享' : ''}${parent.file} → ${child.file}`.trim())
      visit(child)
    }
  }
  visit(root)
  return result
}

export function isManifestRequest(resource) {
  try {
    return new URL(resource.url, globalThis.location?.href ?? 'http://localhost/').pathname.endsWith(MANIFEST_SUFFIX)
  } catch {
    return String(resource.url).endsWith(MANIFEST_SUFFIX)
  }
}

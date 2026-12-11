import './style.css'
import { publishReport, readLedger, resumeAttempt, reviewBudget, revalidateLedger, saveEvidence, takeOver } from './ledger.js'
import { captureTarget, retryManifest } from './measurement.js'

const TARGETS = {
  graph: () => import('./targets/graph.js'),
  compat: () => import('./targets/compat.js'),
  catalogue: () => import('./targets/catalogue.js'),
}

export const TARGET_LABELS = { graph: '依赖图谱', compat: '补丁验证', catalogue: '资源目录' }

const captureForm = document.querySelector('#capture-form')
const evidenceSelect = document.querySelector('#evidence-select')
const reviewSelect = document.querySelector('#review-select')
const reportList = document.querySelector('#report-list')

function setStatus(id, message) {
  document.getElementById(id).textContent = message
}

function textItems(element, labels) {
  element.replaceChildren(...labels.map(label => {
    const item = document.createElement('li')
    item.textContent = label
    return item
  }))
}

function stateLabel(attempt) {
  if (attempt.state === '已转交') return '已转交'
  if (attempt.state === '已签发') return '已签发'
  return attempt.incomplete?.length ? `待补（${attempt.incomplete.length} 项）` : '已齐'
}

function attemptSummary(attempt) {
  return `${attempt.registration} · ${TARGET_LABELS[attempt.target] ?? attempt.target} · ${stateLabel(attempt)}`
}

function reflectEvidence() {
  const state = readLedger()
  const attempt = state.attempts.find(item => item.id === evidenceSelect.value)
  const result = document.querySelector('#result')
  const body = document.querySelector('#resources')
  body.replaceChildren()
  result.replaceChildren()
  if (!attempt) return

  const title = document.createElement('strong')
  title.textContent = `${attempt.registration} · ${attempt.label ?? TARGET_LABELS[attempt.target]} · ${attempt.transferred} B · ${stateLabel(attempt)}`
  const facts = document.createElement('ul')
  textItems(facts, attempt.facts ?? [])
  result.append(title, facts)

  if (attempt.incomplete?.length) {
    const pending = document.createElement('p')
    pending.className = 'pending-note'
    pending.textContent = `待补材料：${attempt.incomplete.join('、')}`
    result.append(pending)
  }

  if (attempt.manifest) {
    const adopted = document.createElement('p')
    adopted.textContent = `采用清单：${attempt.manifest.fingerprint.slice(0, 12)} · 于 ${attempt.manifest.fetchedAt}`
    result.append(adopted)
  }
  for (const snapshot of attempt.manifestSnapshots ?? []) {
    if (snapshot.fingerprint === attempt.manifest?.fingerprint) continue
    const note = document.createElement('p')
    note.className = 'hint'
    note.textContent = `留档清单 ${snapshot.fingerprint.slice(0, 12)}：${snapshot.compatible ? '与本次图谱同版，可供核对' : snapshot.note || '与本次图谱不同版，不参与拼接'}`
    result.append(note)
  }

  // 资源按轮次顺序展示：首轮已到的图谱资源在前，续办收到的清单接在后面。
  for (const resource of attempt.resources ?? []) {
    const row = body.insertRow()
    let path = resource.url
    try { path = new URL(resource.url, location.href).pathname } catch { /* 保留原样 */ }
    const values = [
      `第 ${(resource.round ?? 0) + 1} 轮`,
      path,
      resource.initiator,
      resource.started,
      resource.ended,
      resource.transferred,
      resource.body,
    ]
    for (const value of values) row.insertCell().textContent = value
  }
}

function loadSelections(attemptId = evidenceSelect.value, reviewId = reviewSelect.value) {
  const state = revalidateLedger()
  evidenceSelect.replaceChildren(...state.attempts.map(item => new Option(attemptSummary(item), item.id)))
  reviewSelect.replaceChildren(...state.reviews.map(item => new Option(
    `${item.registration} · ${TARGET_LABELS[item.target] ?? item.target} · ${item.status === '已齐' ? (item.approved ? '已通过' : '超限') : '待补'}`,
    item.id,
  )))
  if (state.attempts.some(item => item.id === attemptId)) evidenceSelect.value = attemptId
  if (state.reviews.some(item => item.id === reviewId)) reviewSelect.value = reviewId
  reflectEvidence()
  textItems(document.querySelector('#reviews'), state.reviews.map(item => (
    `${item.registration} · ${TARGET_LABELS[item.target] ?? item.target} · ${item.transferred} / ${item.limit} B · ${item.status === '已齐' ? (item.approved ? '通过' : '超限') : `待补：${item.incomplete?.join('、') ?? ''}`}`
  )))
  textItems(reportList, state.reports.map(item => (
    `${item.registration} · ${TARGET_LABELS[item.target] ?? item.target} · ${item.transferred} B · 采用清单 ${item.manifestFingerprint?.slice(0, 12) ?? '—'} · ${item.effective ? '当前生效' : '按原依据留档'} · 签发编号 ${item.id}`
  )))
  document.querySelector('#takeover-button').disabled = !canTakeOver(state)
  return state
}

function canTakeOver(state) {
  const attempt = state.attempts.find(item => item.id === evidenceSelect.value)
  return Boolean(attempt)
    && !['已转交', '已签发'].includes(attempt.state)
    && state.attempts.some(item => (
      item.id !== attempt.id
      && item.registration === attempt.registration
      && !['已转交', '已签发'].includes(item.state)
      && (item.incomplete ?? []).length === 0
      && item.manifest
    ))
}

function selectedAttempt() {
  return readLedger().attempts.find(item => item.id === evidenceSelect.value) ?? null
}

captureForm.addEventListener('submit', async event => {
  event.preventDefault()
  const button = captureForm.querySelector('button')
  button.disabled = true
  setStatus('capture-status', '正在采集所选入口…')
  try {
    const input = new FormData(captureForm)
    const registration = String(input.get('registration')).trim()
    const target = input.get('target')
    if (!registration) throw new Error('登记编号不能为空')
    const record = await captureTarget(TARGETS[target], { detail: input.has('detail'), registration, target })
    const stored = saveEvidence(record)
    loadSelections(stored.attemptId)
    setStatus(
      'capture-status',
      record.completed
        ? `已保存 ${stored.resources.length} 条资源请求，状态「${stateLabel(stored)}」`
        : `${record.error}。首轮已到的 ${stored.resources.length} 条资源已按 ${registration} 保留，可点「按原编号续办」补齐`,
    )
  } catch (error) {
    setStatus('capture-status', error.message)
  } finally {
    button.disabled = false
  }
})

document.querySelector('#resume-form').addEventListener('submit', async event => {
  event.preventDefault()
  const attempt = selectedAttempt()
  if (!attempt) {
    setStatus('resume-status', '请先选择一条采集记录')
    return
  }
  if (attempt.state === '已转交') {
    setStatus('resume-status', '该原次采集已转交，不能再按原编号续办')
    return
  }
  if (attempt.state === '已签发') {
    setStatus('resume-status', '该采集已签发，无需续办')
    return
  }
  const button = event.currentTarget.querySelector('button')
  button.disabled = true
  setStatus('resume-status', '正在按原编号重试构建清单，已成功加载的分块不会重复下载…')
  try {
    const round = await retryManifest({ target: attempt.target, attempt })
    const updated = resumeAttempt(attempt.id, {
      resources: round.resources,
      completed: round.completed,
      error: round.error,
      manifestSnapshot: round.manifestSnapshot,
      sessionId: round.sessionId,
      label: round.label,
      facts: round.facts,
      entryURL: round.entryURL,
      buildEntry: round.buildEntry,
    })
    loadSelections(updated.id)
    setStatus(
      'resume-status',
      updated.incomplete.length
        ? `仍缺材料，保留为待补：${updated.incomplete.join('、')}`
        : `已补齐同一笔采集，共 ${updated.resources.length} 条资源请求，现在可以做预算复核`,
    )
  } catch (error) {
    setStatus('resume-status', error.message)
  } finally {
    button.disabled = false
  }
})

document.querySelector('#takeover-button').addEventListener('click', () => {
  const attempt = selectedAttempt()
  if (!attempt) return
  if (!window.confirm('确认改领同一原编号下另一位值班人完成的整套新版证据？原尝试将保留为「已转交」。')) return
  try {
    const { replacement } = takeOver(attempt.id)
    loadSelections(replacement.id)
    setStatus('resume-status', `原尝试已转交并留档，现按新版证据 ${replacement.registration} 继续办理`)
  } catch (error) {
    setStatus('resume-status', error.message)
  }
})

document.querySelector('#review-form').addEventListener('submit', event => {
  event.preventDefault()
  try {
    const review = reviewBudget(evidenceSelect.value, Number(document.querySelector('#limit').value))
    loadSelections(evidenceSelect.value, review.id)
    setStatus('review-status', review.message)
  } catch (error) {
    setStatus('review-status', error.message)
  }
})

document.querySelector('#publish-form').addEventListener('submit', event => {
  event.preventDefault()
  try {
    publishReport(reviewSelect.value)
    loadSelections()
    setStatus('publish-status', '已签发审计报告')
  } catch (error) {
    setStatus('publish-status', error.message)
  }
})

evidenceSelect.addEventListener('change', () => loadSelections(evidenceSelect.value))
loadSelections()

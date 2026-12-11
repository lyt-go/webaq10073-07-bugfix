const MANIFEST_PATH = 'audit-build-manifest.json'

async function fingerprint(text) {
  if (globalThis.crypto?.subtle) {
    try {
      const bytes = new TextEncoder().encode(text)
      const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
      return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
    } catch {
      // 某些环境禁用了 SubtleCrypto，退回本地摘要，仍然能区分两份清单。
    }
  }
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * 读取生产构建清单。除了清单内容，还保留请求地址、抓取时刻和内容摘要，
 * 用来判断同一登记下先后收到的是否是同一版清单。
 */
export async function fetchBuildManifest() {
  const url = `${import.meta.env.BASE_URL}${MANIFEST_PATH}`
  const response = await fetch(url, { cache: 'no-cache' })
  if (!response.ok) throw new Error('未找到生产构建清单，请从生产预览进入')
  const raw = await response.text()
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('生产构建清单格式无效，请从生产预览重新进入')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('生产构建清单格式无效，请从生产预览重新进入')
  }
  return {
    url,
    data,
    fingerprint: await fingerprint(raw),
    fetchedAt: new Date().toISOString(),
  }
}

export async function readBuildManifest() {
  return (await fetchBuildManifest()).data
}

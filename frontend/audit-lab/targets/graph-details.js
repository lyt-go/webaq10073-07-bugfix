import { readBuildManifest } from './build-material.js'

export async function graphEdges(manifestOrPromise) {
  const manifest = manifestOrPromise ? await manifestOrPromise : await readBuildManifest()
  const root = manifest['audit-lab.html']
  if (!root) throw new Error('构建清单缺少取证入口')

  const seen = new Set()
  const result = []
  function visit(parent) {
    if (seen.has(parent.file)) return
    seen.add(parent.file)
    const edges = [
      ...(parent.imports ?? []).map(key => [key, '同步']),
      ...(parent.dynamicImports ?? []).map(key => [key, '按需']),
    ]
    for (const [key, label] of edges) {
      const child = manifest[key]
      if (!child) continue
      result.push(`${label} ${parent.file} → ${child.file}`)
      visit(child)
    }
  }
  visit(root)
  return result
}

export function manifestSummary(manifest) {
  const artifacts = new Set(Object.values(manifest).flatMap(entry => [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]))
  return Array.from(artifacts)
}

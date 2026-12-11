export const entryURL = import.meta.url

export async function inspect(detail, context) {
  const { entryNames } = await import('./placement.js')
  const facts = [`资源入口 ${entryNames.catalogue}`]
  if (detail) {
    const { manifestSummary } = await import('./graph-details.js')
    const manifest = context ? await context.readManifest() : await (await import('./build-material.js')).readBuildManifest()
    const artifacts = manifestSummary(manifest)
    facts.push(`构建清单记录 ${artifacts.length} 份发布资源`, ...artifacts.slice(0, 4))
  }
  return { label: '资源目录', facts }
}

export const entryURL = import.meta.url

export async function inspect(detail, context) {
  const shared = await import('./placement.js')
  const facts = [`入口模块 ${shared.entryNames.graph}`, '发现共享依赖：资源归属判断']
  if (detail) {
    const { graphEdges } = await import('./graph-details.js')
    const manifest = await context.readManifest()
    facts.push(...await graphEdges(manifest))
  }
  return { label: '依赖图谱', facts }
}

/** Isolated CLI check. Read the active registry, assemble once and exit without a model request. */
export const name = 'ptc-assembly-probe'
export const inject = ['tools', 'systemPrompt', 'appReady', 'appExit']

export function apply(ctx) {
  ctx.appReady.onReady(async () => {
    try {
      const declarations = ctx.tools.getAll()
      // This smoke test has no Agent or Session. The test suite uses real ToolStep instances.
      const toolStep = { declarations, agent: undefined, declares: d => declarations.includes(d) }
      const assembly = await ctx.systemPrompt.assemble({ toolStep })
      const sdk = assembly.sections.filter(s => s.name.startsWith('tools:sdk') && !s.retire && s.text)
      const grouped = sdk.filter(s => s.name.startsWith('tools:sdk:inc:g'))
      const report = {
        directTools: assembly.tools.map(t => t.name),
        guide: sdk.some(s => s.name === 'tools:sdk:inc:base'),
        groups: grouped.length,
        bindings: grouped.reduce((n, s) => n + (s.text.match(/^Available `run_code` tool /gm)?.length ?? 0), 0),
        sdkChars: sdk.reduce((n, s) => n + s.text.length, 0),
        monolith: sdk.some(s => s.name === 'tools:sdk'),
      }
      console.log('PTC-SMOKE', JSON.stringify(report))
      const ok = report.guide && report.groups > 0 && report.bindings > 0 && !report.monolith &&
        report.directTools.length === 1 && report.directTools[0] === 'run_code'
      ctx.appExit(ok ? 0 : 1)
    } catch (error) {
      console.error('PTC-PROBE-ERROR', error)
      ctx.appExit(1)
    }
  })
}

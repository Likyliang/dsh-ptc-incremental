// Cordis 4.3.0 (rc.2) and 4.3.1-alpha.1 use different loader APIs.
// Only source tests and benchmarks mount plugins themselves. The installed
// bundle is loaded by the host and does not depend on this helper.
export async function mountPlugin(ctx, plugin, ...args) {
  if (typeof ctx.use === 'function') {
    const fiber = await ctx.use(plugin, ...args)
    fiber.assertLive()
    return fiber
  }
  const fiber = await ctx.plugin(plugin, ...args)
  fiber.assertActive()
  return fiber
}

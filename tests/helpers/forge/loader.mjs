/**
 * Node module loader hook for the Phase 3 automated live-scenario tests.
 *
 * The Forge-side code in src/ is bundled by Forge, so it imports Forge
 * packages and writes relative imports without the `.js` extension. Node
 * cannot load that as it is. This hook (registered with `module.register`
 * by tests/helpers/forgeRuntime.mjs) changes only how modules are found:
 *   - `@forge/api`, `@forge/kvs`, `@forge/events` load the in-memory fakes
 *     in this folder;
 *   - an extensionless relative import inside src/ gets `.js` added.
 * The source files themselves run unchanged.
 */
const FAKES = {
  '@forge/api': './api.mjs',
  '@forge/kvs': './kvs.mjs',
  '@forge/events': './events.mjs',
};

export async function resolve(specifier, context, nextResolve) {
  if (FAKES[specifier]) return { url: new URL(FAKES[specifier], import.meta.url).href, shortCircuit: true };
  const relative = specifier.startsWith('./') || specifier.startsWith('../');
  const fromSrc = context.parentURL?.includes('/src/');
  if (relative && fromSrc && !/\.(m?js|cjs|json)$/.test(specifier)) {
    return nextResolve(`${specifier}.js`, context);
  }
  return nextResolve(specifier, context);
}

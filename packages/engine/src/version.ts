/** Replaced by esbuild's `define` in scripts/build.mjs; undefined when run unbundled or bundled elsewhere (tests, soak). */
declare const __RELAY_BUILD_VERSION__: string | undefined;

/** The engine's release, which relay-mcp also reports as its `serverInfo.version`. */
export const ENGINE_VERSION = typeof __RELAY_BUILD_VERSION__ === 'string' ? __RELAY_BUILD_VERSION__ : '0.0.0-dev';

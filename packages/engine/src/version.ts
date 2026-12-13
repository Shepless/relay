/** Replaced by esbuild's `define` in scripts/build.mjs (and by vitest.config.ts under test). */
declare const __RELAY_BUILD_VERSION__: string;

/** The engine's release, which relay-mcp also reports as its `serverInfo.version`. */
export const ENGINE_VERSION = __RELAY_BUILD_VERSION__;

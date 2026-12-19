// Defined by the web build (scripts/build.mjs) with the same version the server programs carry; absent in dev and tests.
declare const __RELAY_BUILD_VERSION__: string | undefined;

/** The version this web bundle was built as, or null when it was not built by a release build (dev server, tests). */
export const BUNDLE_VERSION: string | null = typeof __RELAY_BUILD_VERSION__ === 'string' ? __RELAY_BUILD_VERSION__ : null;

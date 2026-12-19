import { compareSemver, parseSemver } from '@relay-v3/contract';

// Defined by the web build (scripts/build.mjs) with the same version the server programs carry; absent in dev and tests.
declare const __RELAY_BUILD_VERSION__: string | undefined;

/** The version this web bundle was built as, or null when it was not built by a release build (dev server, tests). */
export const BUNDLE_VERSION: string | null = typeof __RELAY_BUILD_VERSION__ === 'string' ? __RELAY_BUILD_VERSION__ : null;

/**
 * Whether a tab built as `bundle` runs different web code than the server at `host`. The build strips the leading `v`
 * the host reports, so the two are compared as versions, never as strings; a missing or unparseable one never counts.
 */
export function bundleIsBehind(bundle: string | null, host: string): boolean {
  const built = bundle === null ? null : parseSemver(bundle);
  const running = parseSemver(host);
  return built !== null && running !== null && compareSemver(built, running) !== 0;
}

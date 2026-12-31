// The daemon's recent log lines, kept in memory so the owner can read them from Relay. Bounded in lines and in
// characters, and scrubbed of secrets before a line is kept.
import { WORKER_LIMITS } from '@relay-v3/contract';
import { stripVTControlCharacters } from 'node:util';

const REDACTED = '[REDACTED]';

/** Names whose assigned value is a credential, shared with the source check. */
export const CREDENTIAL_NAMES = 'credential|token|secret|password|passwd|api[_-]?key|authorization|pairing[ _-]?code|user_code|device_code';

/** Values recognizable as credentials without a name, and what stays of each. */
const FORMATS: readonly (readonly [RegExp, string])[] = [
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/([a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s"'@]{1,512}@/gi, `$1${REDACTED}@`],
  [/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AIza[\w-]{30,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, REDACTED],
];
const ASSIGNMENT = new RegExp(`((?:${CREDENTIAL_NAMES}|[?&]code)["']?\\s*[:=]\\s*["']?)(?!\\[REDACTED\\]|Bearer |Basic )[^\\s"',;&}]+`, 'gi');

/** `text` without known secrets or credential formats. Named assignments are left alone. */
export function scrubFormats(text: string, known: readonly string[]): string {
  let clean = stripVTControlCharacters(text);
  for (const secret of known) clean = clean.replaceAll(secret, REDACTED);
  return FORMATS.reduce((out, [pattern, kept]) => out.replace(pattern, kept), clean);
}

/** `text` with every secret removed: those known by value, then whatever looks like one. */
export function scrub(text: string, known: readonly string[]): string {
  return scrubFormats(text, known).replace(ASSIGNMENT, `$1${REDACTED}`);
}

export interface LogRing {
  add(text: string): void;
  /** The latest `count` lines, oldest first; `truncated` when older ones were left out or already dropped. */
  tail(count: number): { readonly lines: readonly string[]; readonly truncated: boolean };
}

export function createLogRing({ secrets = [], now = Date.now }: { readonly secrets?: readonly string[]; readonly now?: () => number } = {}): LogRing {
  const known = secrets.filter((secret) => secret !== '');
  const kept: string[] = [];
  let dropped = false;
  return {
    add(text) {
      const at = new Date(now()).toISOString();
      // scrubbed whole and before cutting, so no secret survives by being split
      for (const line of scrub(text, known).split(/\r?\n/)) {
        if (line.trim() !== '') kept.push(`${at} ${line}`.slice(0, WORKER_LIMITS.logLine));
      }
      const over = kept.length - WORKER_LIMITS.logLines;
      if (over > 0) {
        kept.splice(0, over);
        dropped = true;
      }
    },
    tail(count) {
      let from = kept.length;
      let chars = 0;
      while (from > 0 && kept.length - from < count && chars + kept[from - 1]!.length <= WORKER_LIMITS.logChars) chars += kept[--from]!.length;
      return { lines: kept.slice(from), truncated: dropped || from > 0 };
    },
  };
}

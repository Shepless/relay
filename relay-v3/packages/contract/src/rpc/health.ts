import { array, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { limit, name, none, procedure, timestamp } from './common';

const finding = object({ id: name, severity: oneOf(['info', 'warning', 'error']), title: string(), detail: string(), at: timestamp });

/** What Relay found wrong with itself: now (the last look) and earlier, and when it last looked. */
const report = object({ now: array(finding), earlier: array(finding), checkedAt: nullable(timestamp) });

/** Health: Relay's own faults and logs. */
export const HEALTH_PROCEDURES = {
  'health.get': procedure(none, report),
  /** `look` looks now rather than at the next turn; `dismiss` puts one finding away, or every one without an id. */
  'health.act': procedure(
    discriminated('op', object({ op: literal('look') }), object({ op: literal('dismiss'), issueId: optional(name) })),
    report,
  ),
  /** The server's log, a project's log (the first project without an id) or the ops log, newest `lines` of it. */
  'health.logs': procedure(
    object({ source: oneOf(['server', 'project', 'ops']), projectId: optional(name), lines: optional(limit) }),
    object({ lines: array(string()) }),
  ),
} as const;

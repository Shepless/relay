import type { UsageRow } from './contracts/usage';

/** A limit is nearly used up from here, in percent. */
export const NEAR_PERCENT = 85;

/**
 * How one usage limit stands: THE rule for it, for every bar, mark and count. It is reached when the AI tool
 * refused on it or it is fully used, unless the time it starts again has passed (it is then free again, which is
 * how agents are routed too); it is near from 85%; otherwise it is fine.
 */
export function limitStanding(row: Pick<UsageRow, 'usedPercent' | 'resetsAt' | 'status'>, now: number): 'reached' | 'near' | 'ok' {
  if (row.resetsAt && row.resetsAt <= now) {
    return 'ok';
  }
  return row.status === 'rejected' || row.usedPercent >= 100 ? 'reached' : row.usedPercent >= NEAR_PERCENT ? 'near' : 'ok';
}

/** The colour of a limit's bar, from how it stands: red when reached, amber when near. */
export const limitTone = (row: Pick<UsageRow, 'usedPercent' | 'resetsAt' | 'status'>, now: number): 'bad' | 'needs' | undefined => ({ reached: 'bad', near: 'needs', ok: undefined } as const)[limitStanding(row, now)];

import type { UsageRow } from './contracts/usage';

/** A limit is nearly used up from here, in percent: its bar turns amber, and the tool says "Nearly used up". */
export const NEAR_PERCENT = 75;

/**
 * How one usage limit stands: THE rule for it, for every bar, mark and count. It is reached when the AI tool
 * refused on it or it is fully used, unless the time it starts again has passed (it is then free again, which is
 * how agents are routed too); it is near from 75%; otherwise it is fine.
 */
export function limitStanding(row: Pick<UsageRow, 'usedPercent' | 'resetsAt' | 'status'>, now: number): 'reached' | 'near' | 'ok' {
  if (row.resetsAt && row.resetsAt <= now) {
    return 'ok';
  }
  return row.status === 'rejected' || row.usedPercent >= 100 ? 'reached' : row.usedPercent >= NEAR_PERCENT ? 'near' : 'ok';
}

/** A nearly used-up limit is shown red from here, as one reached is (the owner, 2026-11-29). */
export const FULL_PERCENT = 90;

/** The colour of a limit's bar: red when reached or from 90%, amber from 75%, plain below. */
export const limitTone = (row: Pick<UsageRow, 'usedPercent' | 'resetsAt' | 'status'>, now: number): 'bad' | 'needs' | undefined => {
  const stands = limitStanding(row, now);
  if (stands === 'reached') {
    return 'bad';
  }
  // (one whose time to start again has passed is free again: plain)
  if (row.resetsAt && row.resetsAt <= now) {
    return undefined;
  }
  return fullnessTone(row.usedPercent);
};

/**
 * The colour of a bar that says how full something is, by percent: plain, amber from 75%, red from 90%. The one rule
 * for a usage limit's bar and for the bar of an agent's memory beside a chat's message box.
 */
export const fullnessTone = (percent: number): 'bad' | 'needs' | undefined => (percent >= FULL_PERCENT ? 'bad' : percent >= NEAR_PERCENT ? 'needs' : undefined);

/**
 * Relay starts a chat's agent fresh by itself once its AI tool says its memory is this full, in percent, and it has
 * finished its reply (`SessionManager.freshDue`): between amber and red, so the owner sees it coming.
 */
export const FRESH_PERCENT = 80;

import type { TurnEnd } from '../runners/RunnerAdapter';

/** How an AI tool says "this model or account is out of usage for now", in an error or in a short reply. */
const OUT_OF_USAGE = /rate.?limit|usage limit|limit reached|reached your .{0,30}limit|hit your .{0,30}limit|out of (?:extra )?usage|quota (?:exceeded|exhausted)|resource.?exhausted|too many requests|\b429\b/i;

/**
 * Whether a reply was cut short by a usage limit: the tool failed the reply with an error that says
 * so, or it ended the reply with nothing but a short line that says so. A long reply that merely
 * mentions limits is not one.
 */
export function cutOffByUsage(end: TurnEnd, reply: string): boolean {
  if (end.state === 'failed') {
    return OUT_OF_USAGE.test(end.error ?? '');
  }
  return end.state === 'ended' && reply.trim().length > 0 && reply.trim().length < 300 && OUT_OF_USAGE.test(reply);
}

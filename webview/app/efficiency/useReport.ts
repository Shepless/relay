import type { MilestoneReport } from '../../../src/shared/contracts/efficiency';
import type { Bridge } from '../bridge';
import { useView } from '../views';

const NONE: Bridge = { peekView: () => undefined, watchView: () => () => undefined } as unknown as Bridge;

/** A milestone's report over that project's line: `undefined` while it loads or without a line, null when it has none. */
export const useReport = (bridge: Bridge | undefined, milestoneId: string | undefined): MilestoneReport | null | undefined =>
  useView<MilestoneReport | null>(bridge ?? NONE, `efficiency:report:${milestoneId ?? ''}`);

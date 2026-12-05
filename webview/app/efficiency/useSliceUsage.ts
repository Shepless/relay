import type { SliceUsage } from '../../../src/shared/contracts/efficiency';
import type { Bridge } from '../bridge';
import { useView } from '../views';

/** A slice's usage, the one view the Usage tab and the slice header both read: `undefined` while it loads, null when there is none. */
export const useSliceUsage = (bridge: Bridge, specPath: string): SliceUsage | null | undefined => useView<SliceUsage | null>(bridge, `efficiency:slice:${specPath}`);

/** Every token the slice spent: the one total the header and the tab both say. */
export const usageTotal = (usage: Pick<SliceUsage, 'tokens'>): number => usage.tokens.input + usage.tokens.cached + usage.tokens.written + usage.tokens.output;

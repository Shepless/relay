/** What kind of problem a review finding is, so the reasons reviews send work back can be counted. */
export const FINDING_KINDS = ['bug', 'missing_test', 'missed_file', 'unmet_check', 'style'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** One point a reviewer raises. The kind is optional on purpose: a forgotten one reads as "Not sorted" and never bounces a verdict. */
export interface VerdictFinding {
  text: string;
  severity?: 'must' | 'small';
  file?: string;
  line?: number;
  kind?: FindingKind;
}

/** How each kind is said to the owner. */
export const FINDING_KIND_WORD: Record<FindingKind, string> = { bug: 'Bug', missing_test: 'Missing test', missed_file: 'Missed file', unmet_check: 'Did not meet the check', style: 'Style' };

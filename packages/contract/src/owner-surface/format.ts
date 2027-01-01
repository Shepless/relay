/** Markers used when a single stored text field carries extracted highlights or raw technical details. */
const DETAILS_MARK = '\n\nTechnical details:\n';
const HIGHLIGHTS_MARK = '\n\nHighlights:\n';

/** Bounds applied when storing or rendering extracted failure highlights. */
const SURFACE_HIGHLIGHT_LIMITS = { maxItems: 20, maxChars: 240 } as const;

interface ParsedSurfaceDetails {
  readonly sentence: string;
  readonly highlights: readonly string[];
  readonly details: string | null;
}

/** Normalizes extracted highlight lines into compact, single-line entries without dropping leading context. */
export function cleanHighlights(highlights?: readonly string[]): string[] {
  if (!highlights || highlights.length === 0) return [];
  const out: string[] = [];
  for (const item of highlights) {
    if (out.length >= SURFACE_HIGHLIGHT_LIMITS.maxItems) break;
    const singleLine = item.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
    if (singleLine === '') continue;
    out.push(singleLine.length > SURFACE_HIGHLIGHT_LIMITS.maxChars
      ? `${singleLine.slice(0, SURFACE_HIGHLIGHT_LIMITS.maxChars - 1)}…`
      : singleLine);
  }
  return out;
}

/**
 * Encodes a plain sentence with optional extracted highlights and optional raw technical details into one string.
 * When `highlights` is omitted or empty, the output is byte-identical to legacy `withDetails(sentence, detail)`.
 */
export function encodeSurfaceDetails(sentence: string, detail?: string, highlights?: readonly string[]): string {
  const cleaned = cleanHighlights(highlights);
  const withHighlights = cleaned.length > 0 ? `${sentence}${HIGHLIGHTS_MARK}${cleaned.join('\n')}` : sentence;
  return detail ? `${withHighlights}${DETAILS_MARK}${detail}` : withHighlights;
}

/**
 * Splits a string encoded by `encodeSurfaceDetails` or legacy `withDetails`.
 * Always splits on `DETAILS_MARK` first so raw logs containing `Highlights:` are never misread.
 */
export function parseSurfaceDetails(value: string): ParsedSurfaceDetails {
  const detailsAt = value.indexOf(DETAILS_MARK);
  const head = detailsAt === -1 ? value : value.slice(0, detailsAt);
  const details = detailsAt === -1 ? null : value.slice(detailsAt + DETAILS_MARK.length);
  const highlightsAt = head.indexOf(HIGHLIGHTS_MARK);
  if (highlightsAt === -1) return { sentence: head, highlights: [], details };
  const sentence = head.slice(0, highlightsAt);
  const rawHighlights = head.slice(highlightsAt + HIGHLIGHTS_MARK.length).split('\n');
  return { sentence, highlights: cleanHighlights(rawHighlights), details };
}

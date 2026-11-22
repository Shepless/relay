import { z } from 'zod';

/**
 * What a run cost (design, section 5.6). Read from the store, so "faster" and "cheaper" can be
 * shown rather than claimed. Characters are counts of text Relay itself sent, never the text.
 */
export const measuresSchema = z.object({
  /** From the run's start to its end, or to now. */
  wallMs: z.number(),
  /** Time agents spent replying, summed (it can exceed the wall time when they work in parallel). */
  replyMs: z.number(),
  checkMs: z.number(),
  tries: z.number(),
  attempts: z.number(),
  agents: z.array(z.object({ agent: z.string(), replies: z.number(), replyMs: z.number(), sentChars: z.number() })),
  sent: z.object({
    /** Everything Relay sent to start replies. */
    total: z.number(),
    /** Of that: the once-per-chat preamble (rules, instructions, the knowledge index). */
    preamble: z.number(),
    /** Messages between agents. */
    mail: z.number(),
    /** Knowledge text agents fetched. */
    knowledge: z.number(),
    /** Knowledge text that was asked for again and not sent again. */
    knowledgeSaved: z.number(),
  }),
});
export type Measures = z.infer<typeof measuresSchema>;

import { useState } from 'react';

/** What a screen says after something was done: a problem (why it did not happen), or that it was done. */
export type Said = { text: string; bad: boolean } | undefined;

/** Any answer from the host or the engine, as one shape. */
type Answer = { ok: true; value?: unknown } | { ok: false; error?: { issues?: string[]; code?: string } } | { ok: boolean; error?: { issues?: string[]; code?: string } };

/**
 * Why an action did not happen, from whatever came back: a refusal from the engine (its first issue, or
 * its code), or a host answer that carries a `problem`. Undefined when it went through.
 */
export function problemOf(answer: Answer, fallback = 'That could not be done.'): string | undefined {
  if (!answer.ok) {
    const error = (answer as { error?: { issues?: string[]; code?: string } }).error;
    // (one error, said once: the chat already says it in a line of its own)
    if (error?.code === 'said_in_chat') {
      return undefined;
    }
    return error?.issues?.[0] || error?.code || fallback;
  }
  const value = (answer as { value?: unknown }).value;
  const problem = value && typeof value === 'object' && 'problem' in value ? (value as { problem?: unknown }).problem : undefined;
  return typeof problem === 'string' && problem ? problem : undefined;
}

/** What a host answer says was done, when it says (a `said` line); undefined otherwise. */
function saidOf(answer: Answer): string | undefined {
  const value = answer.ok ? (answer as { value?: unknown }).value : undefined;
  const said = value && typeof value === 'object' && 'said' in value ? (value as { said?: unknown }).said : undefined;
  return typeof said === 'string' && said ? said : undefined;
}

/**
 * The one way a Relay screen tells the user how an action went, shown where it was done (with
 * <Feedback>). `tell` takes any answer: a problem shows as one; otherwise `done` (or what the answer
 * says it did), or nothing.
 */
export function useFeedback(): { said: Said; tell(answer: Answer, done?: string, fallback?: string): boolean; fail(text: string): void; done(text: string): void; clear(): void } {
  const [said, setSaid] = useState<Said>();
  return {
    said,
    tell(answer, done, fallback) {
      const problem = problemOf(answer, fallback);
      const told = saidOf(answer) ?? done;
      setSaid(problem ? { text: problem, bad: true } : told ? { text: told, bad: false } : undefined);
      return !problem;
    },
    fail: (text) => setSaid({ text, bad: true }),
    done: (text) => setSaid({ text, bad: false }),
    clear: () => setSaid(undefined),
  };
}

/** How an action went, where it was done: a problem as an alert, anything else quietly. */
export function Feedback({ said }: { said: Said }) {
  if (!said) {
    return null;
  }
  return said.bad ? (
    <div className="problem" role="alert">
      {said.text}
    </div>
  ) : (
    <div className="said" role="status">
      {said.text}
    </div>
  );
}

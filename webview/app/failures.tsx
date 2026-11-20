import { Button } from './Button';
import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * What a broken screen leaves behind. Only facts that hold no content: the kind of error, where in
 * Relay's own code it happened, and a short fingerprint of its message (never the message itself,
 * which can quote a user's text or file).
 */
export interface FailureFacts {
  kind: string;
  where: string;
  fingerprint: string;
}

/** A short, stable fingerprint of a text (FNV-1a, as hex): the same message gives the same mark. */
export function fingerprintOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** The first place in Relay's own code a stack names, as "file:line" (the bundle's, so no user path). */
export function whereFrom(stack: string | undefined): string {
  const frame = (stack ?? '').split('\n').map((line) => /([\w.-]+\.(?:js|tsx?)):(\d+)(?::\d+)?\)?\s*$/.exec(line.trim())).find(Boolean);
  return frame ? `${frame[1]}:${frame[2]}` : 'unknown';
}

export function factsOf(error: unknown): FailureFacts {
  // (something thrown that is not an error has no stack of its own: where it came from is not known)
  if (!(error instanceof Error)) {
    return { kind: 'Error', where: 'unknown', fingerprint: fingerprintOf(`Error:${typeof error === 'string' ? error : 'non-error thrown'}`) };
  }
  return { kind: (error.name || 'Error').slice(0, 80), where: whereFrom(error.stack), fingerprint: fingerprintOf(`${error.name}:${error.message}`) };
}

/**
 * Around a whole screen: if drawing it throws, the screen says so plainly and offers to draw it
 * again, instead of going blank; and the failure is reported to the log.
 */
export class ScreenGuard extends Component<{ report(facts: FailureFacts, fatal: boolean): void; children: ReactNode }, { broken: boolean }> {
  state = { broken: false };

  static getDerivedStateFromError(): { broken: boolean } {
    return { broken: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const facts = factsOf(error);
    // (where React says it broke, when the error's own stack names nothing of ours)
    this.props.report(facts.where === 'unknown' ? { ...facts, where: whereFrom(info.componentStack ?? undefined) } : facts, true);
  }

  render(): ReactNode {
    if (!this.state.broken) {
      return this.props.children;
    }
    return (
      <div className="screen-broke" role="alert">
        <p>
          <b>Something on this screen broke.</b> It has been noted in Relay's log (the Relay output channel), without any of your text.
        </p>
        <Button size="md" onClick={() => this.setState({ broken: false })}>
          Draw it again
        </Button>
      </div>
    );
  }
}

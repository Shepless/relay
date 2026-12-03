import { useState } from 'react';
import { PageTitle } from '../inside';
import { Button, Chip, Spinner } from '../kit';
import type { AddingAction, AddingView } from '../../../src/shared/contracts/adding';
import type { Baseline } from '../../../src/shared/contracts/core';

/** What the adding screen asks the engine to do (`host.adding.act`). */
export type AddingAct = (action: AddingAction, input?: { start?: string; stop?: string; url?: string; command?: string }) => unknown;

const CANCEL_TITLE = (name: string) => `Don’t add ${name}; nothing in the folder changed`;

const SERIAL_STEPS = [
  { n: '1', title: 'How it runs', text: 'Lead learns how to start, stop, and preview the project.' },
  { n: '2', title: 'How it’s tested', text: 'Lead learns how to test it and runs the tests to verify.' },
  { n: '3', title: 'Project knowledge', text: 'Lead reads the project’s docs and builds knowledge for your team.' },
] as const;

/**
 * Instant 1-card setup confirmation shown ONLY before the owner confirms Add.
 * Zero LLM calls, zero test/run forms or toggles: clicking "Add <name>" immediately opens
 * the Project Lead chat where Lead onboards the project strictly in serial order (1 -> 2 -> 3).
 */
export function AddingPage({ view, act }: { view: AddingView; baseline?: Baseline | null | undefined; now?: number; act: AddingAct }) {
  const [submitting, setSubmitting] = useState<'add' | 'cancel' | null>(null);

  const submit = async (kind: 'add' | 'cancel') => {
    if (submitting) {
      return;
    }
    setSubmitting(kind);
    try {
      await act(kind);
    } finally {
      setSubmitting(null);
    }
  };

  if (view.stage === 'looking') {
    return (
      <>
        <PageTitle>{`Add ${view.name}`}</PageTitle>
        <div className="rl-onboard">
          <section className="k-box rl-onboard-sheet" aria-label={`Checking ${view.name}`}>
            <div className="k-line">
              <Spinner label="Checking" />
              <b>Checking {view.name}…</b>
            </div>
            <p className="rl-muted">
              Reading <span className="add-path">{view.root}</span>
            </p>
            <footer className="rl-onboard-foot">
              <span className="k-grow" />
              <Button variant="quiet" disabled={submitting !== null} title={CANCEL_TITLE(view.name)} onClick={() => void submit('cancel')}>
                {submitting === 'cancel' ? 'Cancelling…' : 'Cancel'}
              </Button>
            </footer>
          </section>
        </div>
      </>
    );
  }

  const git = view.look.git;
  const changedText = git?.repo ? (git.changed ? `${git.changed} uncommitted` : 'clean') : null;

  return (
    <>
      <PageTitle>{`Add ${view.name}`}</PageTitle>
      <div className="rl-onboard">
        <section className="k-box rl-onboard-sheet" aria-label={`Add ${view.name}`}>
          <header className="rl-onboard-head">
            <h2>{view.name}</h2>
            <p className="rl-muted add-path">{view.root}</p>
            {git ? (
              <div className="k-line rl-onboard-meta">
                {git.repo ? (
                  <>
                    <Chip tone="done">{git.branch ?? 'detached HEAD'}</Chip>
                    {changedText ? <Chip>{changedText}</Chip> : null}
                    {git.remoteUrl ? <span className="rl-muted">{git.remoteUrl}</span> : null}
                  </>
                ) : (
                  <Chip tone="needs">Not a git repo</Chip>
                )}
              </div>
            ) : null}
          </header>

          <div className="rl-onboard-body">
            <p className="rl-onboard-lead">Once added, Lead will set this up in chat — one step at a time:</p>
            <ol className="rl-onboard-steps" aria-label="Onboarding steps">
              {SERIAL_STEPS.map((step) => (
                <li key={step.n} className="rl-onboard-step">
                  <span className="rl-onboard-num" aria-hidden="true">
                    {step.n}
                  </span>
                  <div className="rl-onboard-copy">
                    <b>{step.title}</b>
                    <span className="rl-muted">{step.text}</span>
                  </div>
                </li>
              ))}
            </ol>
            <p className="rl-muted rl-onboard-note">Nothing is written in your folder. You can watch, steer, or skip any step right in chat.</p>
          </div>

          <footer className="rl-onboard-foot">
            <Button variant="quiet" disabled={submitting !== null} title={CANCEL_TITLE(view.name)} onClick={() => void submit('cancel')}>
              {submitting === 'cancel' ? 'Cancelling…' : 'Cancel'}
            </Button>
            <span className="k-grow" />
            <Button variant="primary" disabled={submitting !== null} onClick={() => void submit('add')}>
              {submitting === 'add' ? `Adding ${view.name}…` : `Add ${view.name}`}
            </Button>
          </footer>
        </section>
      </div>
    </>
  );
}

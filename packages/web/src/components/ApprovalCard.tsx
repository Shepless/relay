import type { QuestionDetailBlock } from '@relay-v3/contract';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type KeyboardEvent } from 'react';
import { Checkbox } from '../ui/checkbox';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { AttachmentChips, AttachmentStore, useAttachments, useFileDrop, useFilePicker, type Attachments, type Upload } from './attachments';
import { CardDraftStore, type ApprovalDraft, type StepDraft } from './card-draft-store';
import type { QuestionItem } from './chat-exchanges';
import type { DecisionOption } from './chat-text';
import { CardActions, CardError, cardHead, InlineCard, useCardAction } from './InlineCard';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { plainTitle } from './display-subject';
import { Icon } from './relay/Icon';

/**
 * How a question is answered: one option or a written answer (`choice`), several options and a written one (`multi`),
 * only in writing (`text`), or strictly one of its options, with nothing written (`approval`).
 */
type QuestionKind = 'choice' | 'multi' | 'text' | 'approval';
const KINDS: readonly string[] = ['choice', 'multi', 'text', 'approval'] satisfies QuestionKind[];

/** `value` as a question kind; anything else is none, so the question's options decide. */
const asQuestionKind = (value: string): QuestionKind | undefined => (KINDS.includes(value) ? (value as QuestionKind) : undefined);

/** One question of a wizard: the key its answer is sent under, what it asks, its options, and how it is answered. */
export interface WizardQuestion {
  readonly key: string;
  readonly title: string;
  readonly options: readonly DecisionOption[];
  readonly detail?: readonly QuestionDetailBlock[] | undefined;
  /** Without one: `choice`. With no options, only `approval` stays itself: anything else is answered in writing. */
  readonly questionKind?: QuestionKind | undefined;
  readonly skipped?: boolean;
}

export function wizardQuestion(item: QuestionItem): WizardQuestion {
  return {
    key: item.title || String(item.id),
    title: item.title,
    detail: item.detail,
    options: item.options.map(({ label }) => ({ label, description: '' })),
    questionKind: asQuestionKind(item.questionKind),
    skipped: item.state === 'skipped',
  };
}

/** Ties a wizard's draft and per-step attachments to socket-scoped stores across unmounts and chat switches. */
export interface ApprovalDraftScope {
  readonly store: CardDraftStore;
  readonly attachments: AttachmentStore;
  readonly key: string;
}

const kindOf = (question: WizardQuestion | undefined): QuestionKind =>
  question?.questionKind === 'approval' ? 'approval' : question?.options.length === 0 ? 'text' : (question?.questionKind ?? 'choice');

interface ApprovalCardProps {
  readonly stepJump?: { readonly step: number; readonly claim: () => boolean } | undefined;
  readonly questions: readonly WizardQuestion[];
  /** Whether the server still waits on these questions; null until that is known, when nothing can be sent. */
  readonly open: boolean | null;
  /** What was answered: just sent from this card (kept by the feed), or as the chat recorded it. */
  readonly resolved: string | undefined;
  /** What the chat recorded for each question, by its key: lets a settled card pair every question with its own answer. Absent while only the optimistic `resolved` hint is known. */
  readonly answers?: Readonly<Record<string, string>> | undefined;
  readonly onResolved: (summary: string) => void;
  /** Sends the answers to Lead (`chat.send { kind: 'answer' }`). */
  readonly answer: (answers: Readonly<Record<string, string>>) => Promise<unknown>;
  readonly upload: Upload;
  /** Persists step, answers, drafts, and per-step attachments across unmounts and chat switches. */
  readonly draftScope?: ApprovalDraftScope;
  /** The chat settled these questions itself because their target changed elsewhere: `resolved` says how, as history, not a choice. */
  readonly settledExternally?: boolean;
  readonly skipped?: boolean;
}

/** How many options a number key picks. */
const SHORTCUTS = 4;
const LOCAL_WIZARD_KEY = '__local__';
const EMPTY_APPROVAL: ApprovalDraft = { step: 0, picks: {}, drafts: {}, skipped: [] };
const stepAttachmentKey = (wizardKey: string, questionKey: string) => `${wizardKey}:step:${questionKey}`;

const allSkipped = (questions: readonly WizardQuestion[]) =>
  questions.length > 0 && questions.every((item) => item.skipped);

export function ApprovalCard({
  questions, stepJump, open, resolved, answers, onResolved, answer, upload, draftScope,
  settledExternally = false, skipped = allSkipped(questions),
}: ApprovalCardProps) {
  const settled = settledExternally || skipped || resolved !== undefined || open === false;
  const wizard = useWizard(questions, open, settled, answer, onResolved, upload, draftScope);
  const { question, step, kind, blocked, jumpTo } = wizard;
  useLayoutEffect(() => {
    if (!settled && !blocked && stepJump?.claim()) jumpTo(stepJump.step);
  }, [settled, blocked, stepJump, jumpTo]);
  if (settled || !question) {
    return <Outcome questions={questions} resolved={resolved} answers={answers} settledExternally={settledExternally} skipped={skipped} />;
  }
  const lone = questions.length === 1;
  const approval = kind === 'approval';
  const heading = lone
    ? headingOf(kind, question)
    : cardHead('warning', `Question ${step + 1} of ${questions.length}`, <StepDots questions={questions} step={step} picks={wizard.picks} skipped={wizard.skipped} />);
  return (
    <InlineCard icon={<Icon name={approval ? 'shield' : 'message-square'} className={lone ? undefined : 'text-warning'} />} {...heading}>
      {!lone && (
        <StepStrip
          questions={questions}
          step={step}
          picks={wizard.picks}
          skipped={wizard.skipped}
          blocked={wizard.blocked}
          onJump={wizard.jumpTo}
        />
      )}
      <OpenStep wizard={wizard} question={question} questions={questions} lone={lone} />
      <CardError error={wizard.action.error} />
    </InlineCard>
  );
}

function StepDots({ questions, step, picks, skipped }: Pick<ApprovalCardProps, 'questions'> & Pick<Wizard, 'step' | 'picks' | 'skipped'>) {
  return (
    <span role="status" className="inline-flex items-center gap-2">
      <span className="sr-only">Step {step + 1} of {questions.length}</span>
      <span className="flex flex-wrap items-center gap-1">
        {questions.map(({ key }, index) => {
          const answered = index !== step && picks[key] !== undefined;
          const wasSkipped = index !== step && !answered && skipped.includes(key);
          return (
            <span key={key} className={cn('h-1.5 rounded-full',
              index === step ? 'w-4 bg-warning' : answered ? 'w-1.5 bg-success' : wasSkipped ? 'w-1.5 bg-muted-foreground/25' : 'w-1.5 bg-muted-foreground/40')}>
              {(answered || wasSkipped) && <span className="sr-only">Step {index + 1} {answered ? 'answered' : 'skipped'}</span>}
            </span>
          );
        })}
      </span>
      <span aria-hidden="true" className="whitespace-nowrap tabular-nums">{step + 1} / {questions.length}</span>
    </span>
  );
}

function pillClass(active: boolean, answered: boolean, wasSkipped: boolean): string {
  if (active) return 'border-warning/60 bg-warning/15 text-warning';
  if (answered) return 'border-success/40 bg-success/10 text-success hover:bg-success/15';
  if (wasSkipped) return 'border-hairline bg-secondary/50 text-muted-foreground hover:bg-secondary';
  return 'border-hairline bg-secondary/30 text-muted-foreground hover:bg-secondary hover:text-foreground';
}

function StepStrip({
  questions,
  step,
  picks,
  skipped,
  blocked,
  onJump,
}: {
  readonly questions: readonly WizardQuestion[];
  readonly step: number;
  readonly picks: Readonly<Record<string, string>>;
  readonly skipped: readonly string[];
  readonly blocked: boolean;
  readonly onJump: (index: number) => void;
}) {
  return (
    <nav aria-label="Questions progress" className="grid w-full grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-1.5">
      {questions.map(({ key }, index) => {
        const active = index === step;
        const answered = picks[key] !== undefined;
        const wasSkipped = !answered && skipped.includes(key);
        const stateLabel = active ? 'current' : answered ? 'answered' : wasSkipped ? 'skipped' : 'pending';
        return (
          <button
            key={key}
            type="button"
            disabled={blocked}
            aria-pressed={active}
            onClick={() => onJump(index)}
            className={cn(
              'caption flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md border px-2 py-1 font-medium tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 md:min-h-7',
              pillClass(active, answered, wasSkipped),
            )}
          >
            {answered && <Icon name="check" size={12} />}
            {wasSkipped && <Icon name="minus" size={12} />}
            <span className="truncate">Question {index + 1}</span>
            <span className="sr-only"> ({stateLabel})</span>
          </button>
        );
      })}
    </nav>
  );
}

function headingOf(kind: QuestionKind, question: WizardQuestion) {
  switch (kind) {
    case 'approval': return cardHead('secondary', plainTitle(question.title), 'Needs approval');
    case 'choice': return cardHead('secondary', 'Single choice', 'Needs an answer');
    case 'multi': return cardHead('secondary', 'Multiple choice', 'Select all that apply');
    case 'text': return cardHead('secondary', 'Written answer');
  }
}

type OutcomeProps = Pick<ApprovalCardProps, 'questions' | 'resolved' | 'answers' | 'settledExternally' | 'skipped'>;

// Approval tools put the affirmative action first and append its execution outcome.
function approvalResult(question: WizardQuestion, answer: string | undefined) {
  const action = question.options[0]?.label;
  if (!action || !answer) return;
  if (/^(?:Action|Save) unconfirmed\./.test(answer)) return 'Unconfirmed';
  if (answer === action) return 'Approved';
  const prefix = `${action} — `;
  if (!answer.startsWith(prefix)) return;
  const result = answer.slice(prefix.length);
  if (result.startsWith('failed:') || result.startsWith('not run:')) return 'Failed';
  if (result.includes('unconfirmed')) return 'Unconfirmed';
  return commandFailed(question.detail?.[0], result) ? 'Failed' : 'Approved';
}

// Match the exact command so exit messages in the script or its output cannot decide the status.
function commandFailed(command: QuestionDetailBlock | undefined, result: string) {
  if (command?.kind !== 'code') return false;
  const header = `\`${command.text}\` exited `;
  return result.startsWith(header) && /^-?[1-9]\d*(?::|$)/.test(result.slice(header.length));
}

const needsAttention = (label: string) => label === 'Failed' || label === 'Unconfirmed';

function outcomeLabel({ questions, resolved, answers, settledExternally, skipped }: OutcomeProps) {
  if (settledExternally) return 'Settled';
  if (skipped) return 'Skipped';
  const lone = questions.length === 1;
  for (const question of questions) {
    if (question.questionKind !== 'approval') continue;
    const result = approvalResult(question, lone ? resolved : answers?.[question.key]);
    if (result && (lone || needsAttention(result))) return result;
  }
  return 'Answered';
}

/** Skipped questions are not counted: a card with one answer among several reads as that answer, not as "2 questions". Without the chat's record, every question counts. */
const answeredCount = (questions: readonly WizardQuestion[], answers: ApprovalCardProps['answers']) =>
  answers === undefined ? questions.length : questions.filter((item) => answers[item.key] !== undefined).length;

/** How a settled card reads: its label, its one-line summary, and whether it opens to question/answer pairs. */
function outcomeOf(props: OutcomeProps) {
  const { questions, resolved, answers } = props;
  const label = outcomeLabel(props);
  const success = Boolean(resolved) && ['Approved', 'Answered'].includes(label);
  const answered = answeredCount(questions, answers);
  const grouped = label !== 'Settled' && label !== 'Skipped' && questions.length > 1;
  const summary = grouped && resolved && answered > 1 ? `${answered} questions` : resolved || plainTitle(questions[0]?.title ?? label);
  return { label, success, summary, paired: grouped && answers !== undefined && answered > 0 };
}

function Outcome(props: OutcomeProps) {
  const { questions, resolved, answers } = props;
  const { label, success, summary, paired } = outcomeOf(props);
  return (
    <InlineCard label={label} summary={summary} success={success} failed={needsAttention(label)}>
      {paired && answers !== undefined ? (
        <PairedAnswers questions={questions} answers={answers} />
      ) : (
        <>
          {questions.map((item) => (
            <Fragment key={item.key}>
              <p>{plainTitle(item.title)}</p>
              <QuestionDetails detail={item.detail} />
            </Fragment>
          ))}
          {resolved && <p className="whitespace-pre-wrap text-foreground">{resolved}</p>}
        </>
      )}
    </InlineCard>
  );
}

/** Each question with its own answer beneath it, hairline-divided; a question left unanswered says so. */
function PairedAnswers({ questions, answers }: { readonly questions: readonly WizardQuestion[]; readonly answers: Readonly<Record<string, string>> }) {
  return (
    <dl className="flex flex-col divide-y divide-hairline">
      {questions.map((item) => {
        const given = answers[item.key];
        return (
          <div key={item.key} className="flex min-w-0 flex-col gap-0.5 py-1.5 first:pt-0 last:pb-0">
            <dt>{plainTitle(item.title)}</dt>
            {!!item.detail?.length && <dd><QuestionDetails detail={item.detail} /></dd>}
            <dd className="text-foreground">{given === undefined ? <span className="text-muted-foreground">Skipped</span> : <AnswerText question={item} answer={given} />}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** A `multi` answer as a bullet per option, anything else as written. */
function AnswerText({ question, answer }: { readonly question: WizardQuestion; readonly answer: string }) {
  if (kindOf(question) !== 'multi') return <span className="whitespace-pre-wrap">{answer}</span>;
  return (
    <ul className="list-inside list-disc">
      {answer.replace(/^- /gm, '').split('\n').filter(Boolean).map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}
    </ul>
  );
}

const NO_DRAFT: StepDraft = { choice: '', ticks: [], text: '', other: false };

function useWizardStores(draftScope: ApprovalDraftScope | undefined) {
  const localDrafts = useRef<CardDraftStore | null>(null);
  const localAttachments = useRef<AttachmentStore | null>(null);
  const external = draftScope !== undefined;
  if (!external && localDrafts.current === null) localDrafts.current = new CardDraftStore();
  if (!external && localAttachments.current === null) localAttachments.current = new AttachmentStore();
  const store = external ? draftScope.store : (localDrafts.current as CardDraftStore);
  const attachStore = external ? draftScope.attachments : (localAttachments.current as AttachmentStore);
  const wizardKey = external ? draftScope.key : LOCAL_WIZARD_KEY;
  useEffect(() => () => {
    if (!external) localAttachments.current?.disposeAll();
  }, [external]);
  return { store, attachStore, wizardKey };
}

/** Commits the current step's live answer (and uploaded files) into `picks`, or drops it when empty. */
function withStepAnswer(
  picks: Readonly<Record<string, string>>,
  key: string,
  live: string,
  files: readonly string[],
  ready: boolean,
): Readonly<Record<string, string>> {
  if (!ready) return without(picks, key);
  return { ...without(picks, key), [key]: live, ...filesOf(key, files) };
}

const withoutSkipped = (skipped: readonly string[], keys: readonly string[]) => skipped.filter((each) => !keys.includes(each));

/** The wizard's state across its steps, and what each control on a step does. */
function useWizard(
  questions: readonly WizardQuestion[],
  open: boolean | null,
  settled: boolean,
  answer: ApprovalCardProps['answer'],
  onResolved: (summary: string) => void,
  upload: Upload,
  draftScope: ApprovalDraftScope | undefined,
) {
  const action = useCardAction();
  const { store, attachStore, wizardKey } = useWizardStores(draftScope);
  const getState = useCallback(() => store.getApproval(wizardKey) ?? EMPTY_APPROVAL, [store, wizardKey]);
  const state = useSyncExternalStore(store.subscribe, getState);
  const step = Math.min(Math.max(0, state.step), Math.max(0, questions.length - 1));
  const question = questions[step];
  const key = question?.key ?? '';
  const stepScope = useMemo(() => ({ store: attachStore, key: stepAttachmentKey(wizardKey, key) }), [attachStore, wizardKey, key]);
  const attachments = useAttachments(upload, stepScope);
  const questionKeys = useMemo(() => questions.map((item) => item.key), [questions]);
  const clearAllDrafts = useCallback(() => {
    store.clearApproval(wizardKey);
    for (const qKey of questionKeys) attachStore.clear(stepAttachmentKey(wizardKey, qKey));
  }, [store, attachStore, wizardKey, questionKeys]);
  useEffect(() => {
    if (settled) clearAllDrafts();
  }, [settled, clearAllDrafts]);

  const { picks, drafts, skipped } = state;
  const kind = kindOf(question);
  const draft = drafts[key] ?? NO_DRAFT;
  const writing = draft.other || kind === 'text';
  const last = step === questions.length - 1;
  const blocked = action.pending || attachments.uploading || open !== true;
  const live = liveAnswer(kind, draft, writing);
  const files = writing ? attachments.paths : [];
  const ready = live !== '' || files.length > 0;

  const writeState = (next: ApprovalDraft) => store.setApproval(wizardKey, next);
  const edit = (change: Partial<StepDraft>) => writeState({ ...state, step, drafts: { ...drafts, [key]: { ...draft, ...change } } });
  const submit = (all: Readonly<Record<string, string>>) => action.run(() => answer(all), () => {
    clearAllDrafts();
    onResolved(summaryOf(questions, all));
  });
  const advance = (all: Readonly<Record<string, string>>, nextDrafts = drafts, nextSkipped = skipped) => {
    const cleaned = withoutSkipped(nextSkipped, [key, ...(last ? [] : [questions[step + 1]?.key ?? ''])]);
    const finalSkipped = nextSkipped.includes(key) ? [key, ...cleaned] : cleaned;
    if (last) {
      writeState({ step, picks: all, drafts: nextDrafts, skipped: finalSkipped });
      submit(all);
    } else {
      writeState({ step: step + 1, picks: all, drafts: nextDrafts, skipped: finalSkipped });
    }
  };
  const choose = (choice: string) => {
    if (question === undefined || blocked || kind === 'text') return;
    if (kind === 'approval') advance({ ...without(picks, key), [key]: choice });
    else {
      attachments.clear();
      edit({ other: false, choice });
    }
  };
  const tick = (label: string) => question !== undefined && !blocked && edit({ ticks: toggled(draft.ticks, label) });
  /** Sends what the step shows. */
  const next = () => {
    if (question === undefined || blocked || !ready) return;
    advance(withStepAnswer(picks, key, live, files, true), drafts, withoutSkipped(skipped, [key]));
  };
  /** Closing Other lets go of the files dropped beside it, so nothing hidden is sent. */
  const toggleOther = () => {
    if (draft.other) attachments.clear();
    edit({ other: !draft.other });
  };
  const skip = () => {
    attachments.clear();
    const nextSkipped = skipped.includes(key) ? skipped : [...skipped, key];
    advance(without(picks, key), without(drafts, key), nextSkipped);
  };
  const jumpTo = (target: number) => {
    if (blocked || target === step || target < 0 || target >= questions.length) return;
    const targetKey = questions[target]?.key ?? '';
    const nextPicks = kind === 'approval' ? picks : withStepAnswer(picks, key, live, files, ready);
    const drop = kind !== 'approval' && ready ? [key, targetKey] : [targetKey];
    writeState({ ...state, step: target, picks: nextPicks, skipped: withoutSkipped(skipped, drop) });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const option = shortcutOf(event, question);
    if (option === null) return;
    event.preventDefault();
    if (kind === 'multi') tick(option);
    else choose(option);
  };
  /** Back commits the step it leaves, as a jump does, so a file removed there is not sent from an earlier visit. */
  const back = () => jumpTo(step - 1);
  const skippable = !last || Object.keys(picks).some((field) => field !== key && field !== `${key}.files`);
  return { action, attachments, skippable, step, question, kind, draft, writing, picks, skipped, last, blocked, ready, edit, choose, tick, next, toggleOther, skip, onKeyDown, back, jumpTo };
}

type Wizard = ReturnType<typeof useWizard>;

/** The answer a step's controls show now: its ticks and written answer, or the option picked before Back; empty for none. */
function liveAnswer(kind: QuestionKind, draft: StepDraft, writing: boolean): string {
  const typed = writing ? draft.text.trim() : '';
  if (kind === 'multi') return listOf([...draft.ticks, typed].filter(Boolean));
  return writing ? typed : draft.choice;
}

const changeLabels = { added: 'Added', updated: 'Updated', removed: 'Removed' };

function QuestionDetails({ detail }: Pick<WizardQuestion, 'detail'>) {
  if (!detail?.length) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2 wrap-anywhere text-muted-foreground">
      {detail.map((block, index) => {
        switch (block.kind) {
          case 'note':
            return <p key={index} className="whitespace-pre-wrap">{block.text}</p>;
          case 'code':
            return (
              <figure key={index} className="min-w-0">
                {block.location && <figcaption className="caption mb-1">{block.location}</figcaption>}
                <pre className="overflow-x-auto rounded-md border border-hairline bg-secondary p-2 font-mono whitespace-pre text-foreground"><code>{block.text}</code></pre>
              </figure>
            );
          case 'list':
            return (
              <ul key={index} className="divide-y divide-hairline">
                {block.items.map(({ label, tag, lines }, row) => (
                  <li key={row} className="space-y-0.5 py-2 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-medium text-foreground">{label}</span>
                      {tag && tag !== 'unchanged' && <Badge className="rounded-full">{changeLabels[tag]}</Badge>}
                    </div>
                    {lines?.map((line, i) => <p key={i} className="whitespace-pre-wrap">{line}</p>)}
                  </li>
                ))}
              </ul>
            );
        }
      })}
    </div>
  );
}

function OpenStep({ wizard, question, questions, lone }: { readonly wizard: Wizard; readonly question: WizardQuestion; readonly questions: readonly WizardQuestion[]; readonly lone: boolean }) {
  const { kind, draft, writing } = wizard;
  return (
    <div className="flex flex-col gap-2" onKeyDown={wizard.onKeyDown}>
      {(!lone || kind !== 'approval') && <p aria-current={lone ? undefined : 'step'}>{plainTitle(question.title)}</p>}
      <QuestionDetails detail={question.detail} />
      {!lone && kind === 'multi' && <p className="caption text-muted-foreground">Select all that apply</p>}
      <Choices question={question} wizard={wizard} />
      {writing && <AnswerBox lone={lone} attachments={wizard.attachments} text={draft.text} onText={(text) => wizard.edit({ text })} />}
      <WizardNav wizard={wizard} questions={questions} lone={lone} />
    </div>
  );
}

/** The option a bare number key (1–4) picks; none while writing an answer, or for a browser shortcut like Cmd+1. */
function shortcutOf(event: KeyboardEvent, question: WizardQuestion | undefined): string | null {
  if (event.target instanceof HTMLTextAreaElement || event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key)) return null;
  const index = Number(event.key) - 1;
  return index < SHORTCUTS ? (question?.options[index]?.label ?? null) : null;
}

/** The uploaded paths of files sent with question `key`'s written answer, one per line under `<key>.files`; none, nothing. */
const filesOf = (key: string, paths: readonly string[]): Readonly<Record<string, string>> => (paths.length > 0 ? { [`${key}.files`]: paths.join('\n') } : {});

const toggled = (ticks: readonly string[], label: string): readonly string[] => (ticks.includes(label) ? ticks.filter((each) => each !== label) : [...ticks, label]);

function Choices({ question, wizard }: { readonly question: WizardQuestion; readonly wizard: Wizard }) {
  const { kind, draft, blocked, choose, tick, toggleOther } = wizard;
  if (kind === 'text') return null;
  const title = plainTitle(question.title);
  if (kind === 'approval') return (
    <div role="group" aria-label={title}>
      <CardActions>
        {question.options.map(({ label }, index) => (
          <Button key={label} size="sm" variant={index ? 'outline' : /^(Remove|Delete|Stop)\b/.test(label) ? 'danger' : 'primary'}
            disabled={blocked} onClick={() => choose(label)}>{label}</Button>
        ))}
      </CardActions>
    </div>
  );
  return (
    <div role="group" aria-label={title} className="flex flex-col gap-1.5">
      {question.options.map((option, index) =>
        kind === 'multi' ? (
          <TickRow key={option.label} option={option} ticked={draft.ticks.includes(option.label)} disabled={blocked} onTick={tick} />
        ) : (
          <OptionRow key={option.label} option={option} index={index} picked={!draft.other && draft.choice === option.label} disabled={blocked} onPick={choose} />
        ),
      )}
      <Button variant="outline" size="sm" disabled={blocked} aria-expanded={draft.other} onClick={toggleOther} className={cn(ROW, draft.other && PICKED)}>
        <Icon name="pen-line" size={12} /> Other…
      </Button>
    </div>
  );
}

/** The answers (or drafts) without one question's: its pick or written answer, and the files sent with it. */
function without<T>(picks: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  const rest = { ...picks };
  delete rest[key];
  delete rest[`${key}.files`];
  return rest;
}

const ROW = 'flex h-auto min-h-11 w-full min-w-0 max-w-full cursor-pointer items-center justify-start gap-1.5 rounded-lg border border-hairline bg-secondary px-3 py-1 text-left whitespace-normal hover:bg-selected md:min-h-7 touch-row pointer-coarse:h-auto';
const PICKED = 'border-primary bg-selection';

/** A `multi` step's answers as sent: one `- <label>` line each, so a label with a comma stays whole. */
const listOf = (items: readonly string[]): string => items.map((item) => `- ${item}`).join('\n');

/** An answer as the settled card shows it: a `multi` step's list read back as one comma-separated line. */
export const shownAnswer = (question: WizardQuestion, answer: string): string => (kindOf(question) === 'multi' ? answer.replace(/^- /gm, '').split('\n').filter(Boolean).join(', ') : answer);

const summaryOf = (questions: readonly WizardQuestion[], picks: Readonly<Record<string, string>>): string =>
  questions
    .flatMap((q) => {
      const picked = picks[q.key];
      if (picked === undefined) return [];
      return [questions.length === 1 ? shownAnswer(q, picked) : `${q.title} ${shownAnswer(q, picked)}`];
    })
    .join(' · ');

function OptionRow({
  option,
  index,
  picked,
  disabled,
  onPick,
}: {
  readonly option: DecisionOption;
  readonly index: number;
  readonly picked: boolean;
  readonly disabled: boolean;
  readonly onPick: (label: string) => void;
}) {
  const shortcut = index < SHORTCUTS ? String(index + 1) : undefined;
  return (
    <Button variant="outline" size="sm" disabled={disabled} aria-pressed={picked} aria-keyshortcuts={shortcut}
      onClick={() => onPick(option.label)} className={cn(ROW, picked && PICKED)}>
      <span className={cn('size-3.5 shrink-0 rounded-full border border-muted-foreground', picked && 'border-4 border-primary')} />
      <OptionText option={option} />
    </Button>
  );
}

function OptionText({ option }: { readonly option: DecisionOption }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="label break-words">{option.label}</span>
      {option.description !== '' && <span className="caption text-muted-foreground">{option.description}</span>}
    </span>
  );
}

/** An option of a `multi` step: its row ticks or unticks it, highlighted while ticked. */
function TickRow({ option, ticked, disabled, onTick }: { readonly option: DecisionOption; readonly ticked: boolean; readonly disabled: boolean; readonly onTick: (label: string) => void }) {
  return (
    <label className={cn(ROW, ticked && PICKED, disabled && 'pointer-events-none opacity-50')}>
      <Checkbox className="cursor-pointer" checked={ticked} disabled={disabled} onCheckedChange={() => onTick(option.label)} />
      <OptionText option={option} />
    </label>
  );
}

const progressHint = (answered: number, total: number): string => {
  const remaining = total - answered;
  return remaining === 0 ? `All ${total} answered` : `${answered} of ${total} answered · ${remaining} remaining`;
};

function WizardNextButton({ wizard, lone }: { readonly wizard: Wizard; readonly lone: boolean }) {
  const { last, blocked, ready, next, action } = wizard;
  return (
    <Button variant="primary" size="sm" disabled={blocked || !ready} loading={lone && action.pending} aria-busy={action.pending || undefined} onClick={next}>
      {last ? 'Answer' : <>Next <Icon name="arrow-right" size={14} /></>}
    </Button>
  );
}

function WizardNav({ wizard, questions, lone }: { readonly wizard: Wizard; readonly questions: readonly WizardQuestion[]; readonly lone: boolean }) {
  const { kind, step, blocked, skippable, picks, back, skip } = wizard;
  if (lone && kind === 'approval') return null;
  const answeredTotal = questions.filter((item) => picks[item.key] !== undefined).length;
  return (
    <div className="flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch [&>button]:rounded-full">
      {!lone && <Button variant="ghost" size="sm" icon="arrow-left" disabled={step === 0 || blocked} onClick={back}>Back</Button>}
      <div className="flex flex-1 items-center justify-center max-md:order-first max-md:justify-start">
        {!lone && <span className="caption tabular-nums text-muted-foreground">{progressHint(answeredTotal, questions.length)}</span>}
      </div>
      {!lone && <Button variant="ghost" size="sm" disabled={blocked || !skippable} onClick={skip}>Skip</Button>}
      {kind !== 'approval' && <WizardNextButton wizard={wizard} lone={lone} />}
    </div>
  );
}

interface AnswerBoxProps {
  readonly lone: boolean;
  readonly attachments: Attachments;
  readonly text: string;
  readonly onText: (text: string) => void;
}

/** A written answer, with files dropped or picked beside it; files alone are an answer too. The step's button sends it. */
function AnswerBox({ lone, attachments, text, onText }: AnswerBoxProps) {
  const drop = useFileDrop(attachments.add);
  const picker = useFilePicker(attachments.add);
  return (
    <div {...drop.handlers} className={cn('flex flex-col gap-2 rounded-lg border border-transparent', drop.highlight)}>
      <Textarea aria-label="Your answer" placeholder="Write your answer…" value={text} onChange={(event) => onText(event.target.value)} className="bg-background" />
      <AttachmentChips attachments={attachments} showUploadSpinner={lone} />
      {picker.element}
      <Button variant="ghost" size="sm" icon="paperclip" className="self-start rounded-full" onClick={picker.open}>
        Attach files
      </Button>
    </div>
  );
}

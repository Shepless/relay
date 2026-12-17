import { useState, type KeyboardEvent } from 'react';
import { Checkbox } from '../ui/checkbox';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { AttachmentChips, useAttachments, useFileDrop, useFilePicker, type Attachments, type Upload } from './attachments';
import type { DecisionOption } from './chat-text';
import { CardActions, CardError, cardHead, InlineCard, pastOutcome, useCardAction } from './InlineCard';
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
export const asQuestionKind = (value: string): QuestionKind | undefined => (KINDS.includes(value) ? (value as QuestionKind) : undefined);

/** One question of a wizard: the key its answer is sent under, what it asks, its options, and how it is answered. */
export interface WizardQuestion {
  readonly key: string;
  readonly title: string;
  readonly options: readonly DecisionOption[];
  /** Without one: `choice`. With no options, only `approval` stays itself: anything else is answered in writing. */
  readonly questionKind?: QuestionKind | undefined;
}

const kindOf = (question: WizardQuestion | undefined): QuestionKind =>
  question?.questionKind === 'approval' ? 'approval' : question?.options.length === 0 ? 'text' : (question?.questionKind ?? 'choice');

interface ApprovalCardProps {
  readonly questions: readonly WizardQuestion[];
  /** Whether the server still waits on these questions; null until that is known, when nothing can be sent. */
  readonly open: boolean | null;
  /** What was answered: just sent from this card (kept by the feed), or as the chat recorded it. */
  readonly resolved: string | undefined;
  readonly onResolved: (summary: string) => void;
  /** Sends the answers to Lead (`chat.send { kind: 'answer' }`). */
  readonly answer: (answers: Readonly<Record<string, string>>) => Promise<unknown>;
  readonly upload: Upload;
  /** The chat settled these questions itself because their target changed elsewhere: `resolved` says how, as history, not a choice. */
  readonly settledExternally?: boolean;
}

/** How many options a number key picks. */
const SHORTCUTS = 4;

/**
 * Questions Lead needs answered, one step at a time (`1 of N`, Back, Next, Skip): a click on an option row (or its
 * number key, 1–4) answers the step and moves on, and the last step sends every answer together. Other opens a written
 * answer with files dropped or picked beside it; their uploaded paths go under `<key>.files`, one per line. A `multi`
 * step ticks options instead, sent together with any written answer as one `- <label>` line each, so a comma in an
 * option never splits it; a `text` step
 * opens its written answer at once; an `approval` step offers only its options. Each step has one Next (or Send)
 * button, which sends what the step shows: its ticks, written answer and files.
 */
export function ApprovalCard({ questions, open, resolved, onResolved, answer, upload, settledExternally = false }: ApprovalCardProps) {
  const wizard = useWizard(questions, open, answer, onResolved, upload);
  const { question, step } = wizard;
  const decided = settledExternally || resolved !== undefined || open === false;
  const closed = decided || question === undefined;
  return (
    <InlineCard
      icon={<Icon name="ChatCircleDots" />}
      {...headOf(decided, settledExternally, resolved, questions.length > 1 ? `${step + 1} of ${questions.length}` : undefined)}
      settled={closed ? settledExternally ? pastOutcome(resolved || 'Settled elsewhere.') : <Answered summary={resolved} /> : undefined}
    >
      {closed ? (
        questions.map((each) => (
          <p key={each.key} className="label break-words">
            {plainTitle(each.title)}
          </p>
        ))
      ) : (
        <OpenStep wizard={wizard} question={question} lone={questions.length === 1} />
      )}
      <CardError error={wizard.action.error} />
    </InlineCard>
  );
}

/** The card's head: settled elsewhere (history), answered, or still asking (with its step, for a wizard). */
function headOf(decided: boolean, settledExternally: boolean, resolved: string | undefined, step: string | undefined) {
  if (settledExternally) return cardHead('secondary', 'Settled');
  if (decided) return cardHead(resolved === undefined ? 'secondary' : 'success', 'Answered');
  return cardHead('warning', 'Needs your answer', step);
}

/** What the owner has done on one step so far, kept across Back: its ticked options, written answer and whether Other is open. */
interface StepDraft {
  readonly ticks: readonly string[];
  readonly text: string;
  readonly other: boolean;
}
const NO_DRAFT: StepDraft = { ticks: [], text: '', other: false };

/** The wizard's state across its steps, and what each control on a step does. */
function useWizard(questions: readonly WizardQuestion[], open: boolean | null, answer: ApprovalCardProps['answer'], onResolved: (summary: string) => void, upload: Upload) {
  const action = useCardAction();
  const attachments = useAttachments(upload);
  const [step, setStep] = useState(0);
  const [picks, setPicks] = useState<Readonly<Record<string, string>>>({});
  const [drafts, setDrafts] = useState<Readonly<Record<string, StepDraft>>>({});
  const question = questions[step];
  const key = question?.key ?? '';
  const kind = kindOf(question);
  const draft = drafts[key] ?? NO_DRAFT;
  const writing = draft.other || kind === 'text';
  const last = step === questions.length - 1;
  const blocked = action.pending || attachments.uploading || open !== true;
  const live = liveAnswer(question, kind, draft, writing, picks);
  const files = writing ? attachments.paths : [];
  const ready = live !== '' || files.length > 0;

  const edit = (change: Partial<StepDraft>) => setDrafts({ ...drafts, [key]: { ...draft, ...change } });
  const submit = (all: Readonly<Record<string, string>>) => action.run(() => answer(all), () => onResolved(summaryOf(questions, all)));
  /** Moves to the next step (or sends, on the last); files attached on this step went with its answer. */
  const advance = (all: Readonly<Record<string, string>>) => {
    setPicks(all);
    attachments.clear();
    if (last) submit(all);
    else setStep(step + 1);
  };
  const choose = (choice: string) => {
    if (question === undefined || blocked) return;
    edit({ other: false });
    advance({ ...without(picks, key), [key]: choice });
  };
  const tick = (label: string) => question !== undefined && !blocked && edit({ ticks: toggled(draft.ticks, label) });
  /** Sends what the step shows; an answer left as it was keeps the files sent with it before Back. */
  const next = () => {
    if (question === undefined || blocked || !ready) return;
    const kept = files.length === 0 && live === picks[key] ? (picks[`${key}.files`]?.split('\n') ?? []) : files;
    advance({ ...without(picks, key), [key]: live, ...filesOf(key, kept) });
  };
  /** Closing Other lets go of the files dropped beside it, so nothing hidden is sent. */
  const toggleOther = () => {
    if (draft.other) attachments.clear();
    edit({ other: !draft.other });
  };
  const skip = () => {
    setDrafts(without(drafts, key));
    advance(without(picks, key));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const option = shortcutOf(event, question);
    if (option === null) return;
    event.preventDefault();
    if (kind === 'multi') tick(option);
    else choose(option);
  };
  const back = () => {
    attachments.clear();
    setStep(step - 1);
  };
  return { action, attachments, step, question, kind, draft, writing, picks, last, blocked, ready, edit, choose, tick, next, toggleOther, skip, onKeyDown, back };
}

type Wizard = ReturnType<typeof useWizard>;

/** The answer a step's controls show now: its ticks and written answer, or the option picked before Back; empty for none. */
function liveAnswer(question: WizardQuestion | undefined, kind: QuestionKind, draft: StepDraft, writing: boolean, picks: Readonly<Record<string, string>>): string {
  if (question === undefined) return '';
  const typed = writing ? draft.text.trim() : '';
  if (kind === 'multi') return listOf([...draft.ticks, typed].filter(Boolean));
  if (writing) return typed;
  const picked = picks[question.key];
  return question.options.some((option) => option.label === picked) ? (picked ?? '') : '';
}

/** The step being answered: its question, choices, written answer and its one Next or Send button. */
function OpenStep({ wizard, question, lone }: { readonly wizard: Wizard; readonly question: WizardQuestion; readonly lone: boolean }) {
  const { kind, draft, writing, picks, blocked, last } = wizard;
  return (
    <div className="flex flex-col gap-3" onKeyDown={wizard.onKeyDown}>
      <div className="flex flex-col gap-0.5">
        <p className="label break-words">{plainTitle(question.title)}</p>
        {kind === 'multi' && <p className="caption text-muted-foreground">Pick any</p>}
      </div>
      <Choices question={question} kind={kind} picked={picks[question.key]} ticks={draft.ticks} other={draft.other} blocked={blocked} onPick={wizard.choose} onTick={wizard.tick} onOther={wizard.toggleOther} />
      {writing && <AnswerBox attachments={wizard.attachments} text={draft.text} onText={(text) => wizard.edit({ text })} />}
      <WizardNav
        step={wizard.step}
        lone={lone}
        last={last}
        blocked={blocked}
        ready={wizard.ready}
        sends={kind === 'multi' || writing}
        skippable={!last || Object.keys(without(picks, question.key)).length > 0}
        onBack={wizard.back}
        onNext={wizard.next}
        onSkip={wizard.skip}
      />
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

interface ChoicesProps {
  readonly question: WizardQuestion;
  readonly kind: QuestionKind;
  readonly picked: string | undefined;
  readonly ticks: readonly string[];
  readonly other: boolean;
  readonly blocked: boolean;
  readonly onPick: (label: string) => void;
  readonly onTick: (label: string) => void;
  readonly onOther: () => void;
}

/** A step's option rows (ticked on a `multi` step) and its built-in Other row; none on a `text` step, no Other on an `approval` one. */
function Choices({ question, kind, picked, ticks, other, blocked, onPick, onTick, onOther }: ChoicesProps) {
  if (kind === 'text') return null;
  return (
    <div role="group" aria-label={plainTitle(question.title)} className="flex flex-col gap-1.5">
      {question.options.map((option, index) =>
        kind === 'multi' ? (
          <TickRow key={option.label} option={option} ticked={ticks.includes(option.label)} disabled={blocked} onTick={onTick} />
        ) : (
          <OptionRow key={option.label} option={option} index={index} picked={picked === option.label} disabled={blocked} onPick={onPick} />
        ),
      )}
      {kind !== 'approval' && <OtherRow open={other} disabled={blocked} onToggle={onOther} />}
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

/** Every option row's frame: a full-width bordered button that shows it can be clicked. */
const ROW =
  'flex min-h-11 w-full min-w-0 cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5 text-left transition-colors hover:bg-secondary focus-visible:outline-2 focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-50';
const PICKED = 'border-primary bg-primary/10';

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
    <button
      type="button"
      disabled={disabled}
      aria-keyshortcuts={shortcut}
      onClick={() => onPick(option.label)}
      className={cn(ROW, picked && PICKED)}
    >
      <span className="code mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm border border-border text-muted-foreground">{shortcut ?? '·'}</span>
      <OptionText option={option} />
    </button>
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
      <Checkbox className="mt-0.5 cursor-pointer" checked={ticked} disabled={disabled} onCheckedChange={() => onTick(option.label)} />
      <OptionText option={option} />
    </label>
  );
}

/** The built-in last option: it opens (or closes) the written answer. */
function OtherRow({ open, disabled, onToggle }: { readonly open: boolean; readonly disabled: boolean; readonly onToggle: () => void }) {
  return (
    <button type="button" disabled={disabled} aria-expanded={open} onClick={onToggle} className={cn(ROW, open && PICKED)}>
      <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm border border-border text-muted-foreground">
        <Icon name="PencilSimple" size={12} />
      </span>
      <span className="label">Other…</span>
    </button>
  );
}

interface WizardNavProps {
  readonly step: number;
  readonly lone: boolean;
  readonly last: boolean;
  readonly blocked: boolean;
  /** The step's controls hold an answer to send. */
  readonly ready: boolean;
  /** The step is sent by its button, not by a click on an option: it ticks options or has a written answer open. */
  readonly sends: boolean;
  /** False on the last step when nothing else was answered: skipping it would send an empty answer. */
  readonly skippable: boolean;
  readonly onBack: () => void;
  readonly onNext: () => void;
  readonly onSkip: () => void;
}

/**
 * Back, Skip and the step's one Next (Send answers, on the last). One question alone has only its Send answer, and that
 * only when picking an option does not already send it. Skipping the last step sends what was answered, so with nothing
 * answered at all it is not offered.
 */
function WizardNav({ step, lone, last, blocked, ready, sends, skippable, onBack, onNext, onSkip }: WizardNavProps) {
  const send = (
    <Button variant="primary" size="sm" className={cn(lone && 'md:self-end')} disabled={blocked || !ready} onClick={onNext}>
      {lone ? 'Send answer' : last ? 'Send answers' : 'Next'}
    </Button>
  );
  if (lone) return sends ? <CardActions>{send}</CardActions> : null;
  return (
    <div className="flex items-center gap-2 border-t border-border pt-3 max-md:flex-col-reverse max-md:items-stretch max-md:[&>button]:h-11 max-md:[&>button]:w-full">
      <Button variant="ghost" size="sm" icon="ArrowLeft" disabled={step === 0 || blocked} onClick={onBack}>
        Back
      </Button>
      <div className="flex-1 max-md:hidden" />
      <Button variant="ghost" size="sm" disabled={blocked || !skippable} onClick={onSkip}>
        Skip
      </Button>
      {send}
    </div>
  );
}

/** What the owner answered to questions no longer open, when it is known. */
function Answered({ summary }: { readonly summary: string | undefined }) {
  return (
    <>
      <Icon name="Check" className={summary === undefined ? 'text-muted-foreground' : 'text-success'} />
      <span>
        {summary === undefined || summary === '' ? (
          'Answered.'
        ) : (
          <>
            You chose <span className="font-medium">{summary}</span>.
          </>
        )}
      </span>
    </>
  );
}

interface AnswerBoxProps {
  readonly attachments: Attachments;
  readonly text: string;
  readonly onText: (text: string) => void;
}

/** A written answer, with files dropped or picked beside it; files alone are an answer too. The step's button sends it. */
function AnswerBox({ attachments, text, onText }: AnswerBoxProps) {
  const drop = useFileDrop(attachments.add);
  const picker = useFilePicker(attachments.add);
  return (
    <div {...drop.handlers} className={cn('flex flex-col gap-2 rounded-md border border-dashed border-input p-2', drop.highlight)}>
      <Textarea aria-label="Your answer" placeholder="Write your answer…" value={text} onChange={(event) => onText(event.target.value)} className="min-h-12 resize-none" />
      <AttachmentChips attachments={attachments} />
      {picker.element}
      <Button variant="ghost" size="sm" icon="ArrowUp" className="self-start" onClick={picker.open}>
        Drop files or browse
      </Button>
    </div>
  );
}

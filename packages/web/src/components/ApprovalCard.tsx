import { useState, type KeyboardEvent } from 'react';
import { Checkbox } from '../ui/checkbox';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { AttachmentChips, useAttachments, useFileDrop, useFilePicker, type Attachments, type Upload } from './attachments';
import type { DecisionOption } from './chat-text';
import { CardActions, CardError, cardHead, InlineCard, useCardAction } from './InlineCard';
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
  /** What the chat recorded for each question, by its key: lets a settled card pair every question with its own answer. Absent while only the optimistic `resolved` hint is known. */
  readonly answers?: Readonly<Record<string, string>> | undefined;
  readonly onResolved: (summary: string) => void;
  /** Sends the answers to Lead (`chat.send { kind: 'answer' }`). */
  readonly answer: (answers: Readonly<Record<string, string>>) => Promise<unknown>;
  readonly upload: Upload;
  /** The chat settled these questions itself because their target changed elsewhere: `resolved` says how, as history, not a choice. */
  readonly settledExternally?: boolean;
}

/** How many options a number key picks. */
const SHORTCUTS = 4;

export function ApprovalCard({ questions, open, resolved, answers, onResolved, answer, upload, settledExternally = false }: ApprovalCardProps) {
  const wizard = useWizard(questions, open, answer, onResolved, upload);
  const { question, step, kind } = wizard;
  if (settledExternally || resolved !== undefined || open === false || !question) {
    return <Outcome questions={questions} resolved={resolved} answers={answers} external={settledExternally} />;
  }
  const lone = questions.length === 1;
  const approval = kind === 'approval';
  const heading = lone ? headingOf(kind, question) : cardHead('secondary', 'Questions', <StepDots questions={questions} step={step} picks={wizard.picks} />);
  return (
    <InlineCard icon={<Icon name={approval ? 'shield' : 'message-square'} />} {...heading}>
      <OpenStep wizard={wizard} question={question} lone={lone} />
      <CardError error={wizard.action.error} />
    </InlineCard>
  );
}

function StepDots({ questions, step, picks }: Pick<ApprovalCardProps, 'questions'> & Pick<Wizard, 'step' | 'picks'>) {
  return (
    <span role="status" className="inline-flex items-center gap-2">
      <span className="sr-only">Step {step + 1} of {questions.length}</span>
      <span className="flex flex-wrap items-center gap-1">
        {questions.map(({ key }, index) => {
          const answered = index < step && picks[key] !== undefined;
          return (
            <span key={key} className={cn('h-1.5 rounded-full',
              index === step ? 'w-4 bg-foreground' : answered ? 'w-1.5 bg-success' : 'w-1.5 bg-muted-foreground/40')}>
              {index < step && <span className="sr-only">Step {index + 1} {answered ? 'answered' : 'skipped'}</span>}
            </span>
          );
        })}
      </span>
      <span aria-hidden="true" className="whitespace-nowrap">{step + 1} / {questions.length}</span>
    </span>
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

function approvedChoice(questions: readonly WizardQuestion[], resolved: string | undefined) {
  const first = questions[0];
  // Approval tools put the affirmative action first and may append an execution outcome.
  const action = questions.length === 1 && first?.questionKind === 'approval' ? first.options[0]?.label : undefined;
  return action && (resolved === action || resolved?.startsWith(`${action} — `));
}

/** Skipped questions are not counted: a card with one answer among several reads as that answer, not as "2 questions". Without the chat's record, every question counts. */
const answeredCount = (questions: readonly WizardQuestion[], answers: ApprovalCardProps['answers']) =>
  answers === undefined ? questions.length : questions.filter((item) => answers[item.key] !== undefined).length;

/** How a settled card reads: its label, its one-line summary, and whether it opens to question/answer pairs. */
function outcomeOf(questions: readonly WizardQuestion[], resolved: string | undefined, answers: ApprovalCardProps['answers'], external: boolean) {
  const label = external ? 'Settled' : approvedChoice(questions, resolved) ? 'Approved' : 'Answered';
  const answered = answeredCount(questions, answers);
  const summary = !external && Boolean(resolved) && answered > 1 ? `${answered} questions` : resolved || plainTitle(questions[0]?.title ?? label);
  return { label, summary, paired: !external && questions.length > 1 && answers !== undefined && answered > 0 };
}

function Outcome({ questions, resolved, answers, external }: Pick<ApprovalCardProps, 'questions' | 'resolved' | 'answers'> & { readonly external: boolean }) {
  const { label, summary, paired } = outcomeOf(questions, resolved, answers, external);
  return (
    <InlineCard label={label} summary={summary} success={!external && !!resolved}>
      {paired && answers !== undefined ? (
        <PairedAnswers questions={questions} answers={answers} />
      ) : (
        <>
          {questions.map((item) => <p key={item.key}>{plainTitle(item.title)}</p>)}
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

/** What the owner has done on one step so far, kept across Back: its ticked options, written answer and whether Other is open. */
interface StepDraft {
  readonly choice: string;
  readonly ticks: readonly string[];
  readonly text: string;
  readonly other: boolean;
}
const NO_DRAFT: StepDraft = { choice: '', ticks: [], text: '', other: false };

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
  const live = liveAnswer(kind, draft, writing);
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
    if (question === undefined || blocked || kind === 'text') return;
    if (kind === 'approval') advance({ ...without(picks, key), [key]: choice });
    else {
      attachments.clear();
      edit({ other: false, choice });
    }
  };
  const tick = (label: string) => question !== undefined && !blocked && edit({ ticks: toggled(draft.ticks, label) });
  /** Sends what the step shows; an answer left as it was keeps the files sent with it before Back. */
  const next = () => {
    if (question === undefined || blocked || !ready) return;
    const kept = writing && files.length === 0 && live === picks[key] ? (picks[`${key}.files`]?.split('\n') ?? []) : files;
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
  const skippable = !last || Object.keys(picks).some((field) => field !== key && field !== `${key}.files`);
  return { action, attachments, skippable, step, question, kind, draft, writing, picks, last, blocked, ready, edit, choose, tick, next, toggleOther, skip, onKeyDown, back };
}

type Wizard = ReturnType<typeof useWizard>;

/** The answer a step's controls show now: its ticks and written answer, or the option picked before Back; empty for none. */
function liveAnswer(kind: QuestionKind, draft: StepDraft, writing: boolean): string {
  const typed = writing ? draft.text.trim() : '';
  if (kind === 'multi') return listOf([...draft.ticks, typed].filter(Boolean));
  return writing ? typed : draft.choice;
}

function OpenStep({ wizard, question, lone }: { readonly wizard: Wizard; readonly question: WizardQuestion; readonly lone: boolean }) {
  const { kind, draft, writing } = wizard;
  return (
    <div className="flex flex-col gap-2" onKeyDown={wizard.onKeyDown}>
      {(!lone || kind !== 'approval') && <p aria-current={lone ? undefined : 'step'}>{plainTitle(question.title)}</p>}
      {!lone && kind === 'multi' && <p className="caption text-muted-foreground">Select all that apply</p>}
      <Choices question={question} wizard={wizard} />
      {writing && <AnswerBox lone={lone} attachments={wizard.attachments} text={draft.text} onText={(text) => wizard.edit({ text })} />}
      <WizardNav wizard={wizard} lone={lone} />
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

const ROW = 'flex h-auto min-h-11 w-full min-w-0 max-w-full cursor-pointer items-center justify-start gap-1.5 rounded-lg border border-hairline bg-secondary px-3 py-1 text-left whitespace-normal hover:bg-selected md:min-h-7 pointer-coarse:h-auto pointer-coarse:min-h-11';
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

function WizardNav({ wizard, lone }: { readonly wizard: Wizard; readonly lone: boolean }) {
  const { kind, last, step, blocked, ready, skippable, next, back, skip } = wizard;
  if (lone && kind === 'approval') return null;
  return (
    <div className="flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch max-md:[&>button]:min-h-11 [&>button]:rounded-full">
      {!lone && <Button variant="ghost" size="sm" icon="arrow-left" disabled={step === 0 || blocked} onClick={back}>Back</Button>}
      <div className="flex-1 max-md:hidden" />
      {!lone && <Button variant="ghost" size="sm" disabled={blocked || !skippable} onClick={skip}>Skip</Button>}
      {kind !== 'approval' && (
        <Button variant="primary" size="sm" disabled={blocked || !ready} loading={lone && wizard.action.pending} aria-busy={wizard.action.pending || undefined} onClick={next}>
          {last ? 'Answer' : <>Next <Icon name="arrow-right" size={14} /></>}
        </Button>
      )}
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
      <Button variant="ghost" size="sm" icon="paperclip" className="self-start rounded-full max-md:min-h-11" onClick={picker.open}>
        Attach files
      </Button>
    </div>
  );
}

import { Check, ChevronLeft, CircleHelp, PenLine, Upload as UploadIcon } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { AttachmentChips, useAttachments, useFilePicker, type Attachments, type Upload } from './attachments';
import type { DecisionOption } from './chat-text';
import { CardError, InlineCard, useCardAction } from './InlineCard';

/** One question of a wizard: the key its answer is sent under, what it asks, and its options. */
export interface WizardQuestion {
  readonly key: string;
  readonly title: string;
  readonly options: readonly DecisionOption[];
}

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
}

/** How many options a number key picks. */
const SHORTCUTS = 4;

/**
 * Questions Lead needs answered, one step at a time (`1 of N`, Back, Next, Skip): a click on an option row (or its
 * number key, 1–4) answers the step and moves on, and the last step sends every answer together. Other opens a written
 * answer with files dropped or picked beside it; their uploaded paths go under `<key>.files`, one per line.
 */
export function ApprovalCard({ questions, open, resolved, onResolved, answer, upload }: ApprovalCardProps) {
  const action = useCardAction();
  const attachments = useAttachments(upload);
  const [step, setStep] = useState(0);
  const [picks, setPicks] = useState<Readonly<Record<string, string>>>({});
  const [other, setOther] = useState(false);
  const question = questions[step];
  const last = step === questions.length - 1;
  const decided = resolved !== undefined || open === false;
  const blocked = action.pending || attachments.uploading || open !== true;

  const submit = (all: Readonly<Record<string, string>>) => action.run(() => answer(all), () => onResolved(summaryOf(questions, all)));
  /** Moves to the next step (or sends, on the last); files attached to this step's written answer stay with it. */
  const advance = (all: Readonly<Record<string, string>>) => {
    setPicks(all);
    setOther(false);
    attachments.clear();
    if (last) submit(all);
    else setStep(step + 1);
  };
  const choose = (choice: string) => question !== undefined && !blocked && advance({ ...without(picks, question.key), [question.key]: choice });
  /** A written answer: the files dropped beside it go with it, under its question's key. */
  const write = (text: string) => {
    if (question === undefined || blocked) return;
    const files = attachments.paths.length > 0 ? { [`${question.key}.files`]: attachments.paths.join('\n') } : {};
    advance({ ...without(picks, question.key), [question.key]: text, ...files });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const option = shortcutOf(event, question);
    if (option === null) return;
    event.preventDefault();
    choose(option);
  };
  const back = () => {
    setOther(false);
    attachments.clear();
    setStep(step - 1);
  };

  return (
    <InlineCard
      className={cn(!decided && 'border-warning/40')}
      icon={<CircleHelp className={decided ? undefined : 'text-warning'} />}
      badge={<WizardBadge decided={decided} step={step} total={questions.length} />}
    >
      {decided || question === undefined ? (
        <Answered questions={questions} summary={resolved} />
      ) : (
        <div className="flex flex-col gap-3" onKeyDown={onKeyDown}>
          <p className="text-sm font-medium break-words">{question.title}</p>
          <div role="group" aria-label={question.title} className="flex flex-col gap-1.5">
            {question.options.map((option, index) => (
              <OptionRow key={option.label} option={option} index={index} picked={picks[question.key] === option.label} disabled={blocked} onPick={choose} />
            ))}
          </div>
          {other ? (
            <AnswerBox key={question.key} attachments={attachments} blocked={blocked} last={last} onSend={write} />
          ) : (
            <Button variant="ghost" size="sm" className="self-start text-muted-foreground" onClick={() => setOther(true)}>
              <PenLine /> Other…
            </Button>
          )}
          <WizardNav
            step={step}
            last={last}
            blocked={blocked}
            picked={picks[question.key] !== undefined}
            skippable={!last || Object.keys(without(picks, question.key)).length > 0}
            onBack={back}
            onNext={() => advance(picks)}
            onSkip={() => advance(without(picks, question.key))}
          />
        </div>
      )}
      <CardError error={action.error} />
    </InlineCard>
  );
}

/** The option a bare number key (1–4) picks; none while writing an answer, or for a browser shortcut like Cmd+1. */
function shortcutOf(event: KeyboardEvent, question: WizardQuestion | undefined): string | null {
  if (event.target instanceof HTMLTextAreaElement || event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key)) return null;
  const index = Number(event.key) - 1;
  return index < SHORTCUTS ? (question?.options[index]?.label ?? null) : null;
}

/** The answers without one question's: its pick or written answer, and the files sent with it. */
function without(picks: Readonly<Record<string, string>>, key: string): Readonly<Record<string, string>> {
  const rest = { ...picks };
  delete rest[key];
  delete rest[`${key}.files`];
  return rest;
}

function WizardBadge({ decided, step, total }: { readonly decided: boolean; readonly step: number; readonly total: number }) {
  if (decided) return <Badge variant="success">Answered</Badge>;
  return (
    <>
      <Badge variant="warning">Needs your answer</Badge>
      {total > 1 && <span className="ml-auto text-xs tabular-nums">{`${step + 1} of ${total}`}</span>}
    </>
  );
}

const summaryOf = (questions: readonly WizardQuestion[], picks: Readonly<Record<string, string>>): string =>
  questions.length === 1 ? (picks[questions[0]?.key ?? ''] ?? '') : questions.flatMap((q) => (picks[q.key] === undefined ? [] : [`${q.title} ${picks[q.key]}`])).join(' · ');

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
      className={cn(
        'flex w-full min-w-0 items-start gap-3 rounded-lg border px-3 py-2.5 text-left outline-none transition-colors hover:border-ring/60 hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50',
        picked && 'border-primary bg-primary/5',
      )}
    >
      <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded border font-mono text-[10px] text-muted-foreground">{shortcut ?? '·'}</span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm font-medium break-words">{option.label}</span>
        {option.description !== '' && <span className="text-xs text-muted-foreground">{option.description}</span>}
      </span>
    </button>
  );
}

interface WizardNavProps {
  readonly step: number;
  readonly last: boolean;
  readonly blocked: boolean;
  readonly picked: boolean;
  /** False on the last step when nothing else was answered: skipping it would send an empty answer. */
  readonly skippable: boolean;
  readonly onBack: () => void;
  readonly onNext: () => void;
  readonly onSkip: () => void;
}

/**
 * Back, Skip and Next; one question alone has none, since picking an option or writing an answer sends it. Skipping the
 * last step sends what was answered, so with nothing answered at all it is not offered.
 */
function WizardNav({ step, last, blocked, picked, skippable, onBack, onNext, onSkip }: WizardNavProps) {
  if (step === 0 && last) return null;
  return (
    <div className="flex items-center gap-2 border-t pt-3">
      <Button variant="ghost" size="sm" disabled={step === 0 || blocked} onClick={onBack}>
        <ChevronLeft /> Back
      </Button>
      <div className="flex-1" />
      <Button variant="ghost" size="sm" disabled={blocked || !skippable} onClick={onSkip}>
        Skip
      </Button>
      <Button size="sm" disabled={blocked || !picked} onClick={onNext}>
        {last ? 'Send answers' : 'Next'}
      </Button>
    </div>
  );
}

/** Questions no longer open: what the owner answered, when it is known. */
function Answered({ questions, summary }: { readonly questions: readonly WizardQuestion[]; readonly summary: string | undefined }) {
  return (
    <div className="flex flex-col gap-1.5">
      {questions.map((question) => (
        <p key={question.key} className="text-sm font-medium break-words">
          {question.title}
        </p>
      ))}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Check className="size-4 text-success" />
        <span className="min-w-0 break-words">
          {summary === undefined || summary === '' ? (
            'Answered.'
          ) : (
            <>
              You chose <span className="font-medium">{summary}</span>.
            </>
          )}
        </span>
      </div>
    </div>
  );
}

/** A written answer, with files dropped or picked beside it; files alone are an answer too. */
function AnswerBox({ attachments, blocked, last, onSend }: { readonly attachments: Attachments; readonly blocked: boolean; readonly last: boolean; readonly onSend: (text: string) => void }) {
  const [text, setText] = useState('');
  const [dragging, setDragging] = useState(false);
  const picker = useFilePicker(attachments.add);
  const written = text.trim();
  return (
    <div
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        attachments.add(Array.from(event.dataTransfer.files));
      }}
      className={cn('flex flex-col gap-2 rounded-lg border border-dashed p-2', dragging && 'border-primary bg-primary/5')}
    >
      <Textarea aria-label="Your answer" placeholder="Write your answer…" value={text} onChange={(event) => setText(event.target.value)} className="min-h-12 resize-none" />
      <AttachmentChips attachments={attachments} />
      <div className="flex flex-wrap items-center gap-2">
        {picker.element}
        <Button variant="ghost" size="sm" onClick={picker.open}>
          <UploadIcon /> Drop files or browse
        </Button>
        <div className="flex-1" />
        <Button size="sm" disabled={blocked || (written === '' && attachments.paths.length === 0)} onClick={() => onSend(written)}>
          {last ? 'Send answer' : 'Next'}
        </Button>
      </div>
    </div>
  );
}

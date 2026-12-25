// "How it works": the walkthroughs to choose from, and the chosen one's numbered steps in plain words.
import { cn } from '../../ui/cn';
import { SegmentedControl } from '../relay/SegmentedControl';
import type { MapJourney } from './system-map-data';
import { StepNumbers } from './SystemMapNodes';
import { FILTER_SCROLL } from './tone';

const OVERVIEW = 'overview';

interface JourneyPickerProps {
  readonly journeys: readonly MapJourney[];
  /** The chosen walkthrough; null is the overview. */
  readonly chosen: MapJourney | null;
  /** On a phone the bar runs edge to edge and scrolls sideways. */
  readonly narrow: boolean;
  readonly onChoose: (id: string | null) => void;
}

export function JourneyPicker({ journeys, chosen, narrow, onChoose }: JourneyPickerProps) {
  const items = [{ value: OVERVIEW, label: 'Overview' }, ...journeys.map((journey) => ({ value: `journey:${journey.id}`, label: journey.title }))];
  return (
    <div className="flex min-w-0 items-center gap-3">
      {!narrow && <span className="text-xs font-medium whitespace-nowrap text-muted-foreground max-[1239px]:hidden">How it works</span>}
      <div className={cn(FILTER_SCROLL, 'min-w-0', narrow && 'w-full px-4 [&>div]:min-w-full')}>
        <SegmentedControl
          aria-label="How it works" items={items} value={chosen ? `journey:${chosen.id}` : OVERVIEW}
          onValueChange={(value) => onChoose(value === OVERVIEW ? null : value.slice('journey:'.length))}
        />
      </div>
    </div>
  );
}

interface JourneyStepsProps {
  readonly chosen: MapJourney | null;
  /** The overview's words, shown while no walkthrough is chosen. */
  readonly summary: string | null;
  /** The step lit on its own, by position; null lights the whole walkthrough. */
  readonly step: number | null;
  readonly narrow: boolean;
  readonly onStep: (step: number | null) => void;
}

export function JourneySteps({ chosen, summary, step, narrow, onStep }: JourneyStepsProps) {
  if (!chosen) return summary ? <p className="m-0 px-4 text-[13px] text-muted-foreground">{summary}</p> : null;
  return (
    <ol aria-label={`${chosen.title}, step by step`} className={cn('m-0 flex list-none p-0', narrow ? 'mx-4 flex-col rounded-lg bg-foreground/[0.035] px-3 py-1' : 'flex-wrap items-center gap-x-2 gap-y-1 px-3')}>
      {chosen.steps.map(({ summary: words }, index) => (
        <li key={index} className="flex min-w-0 items-center gap-2">
          {!narrow && index > 0 && <span aria-hidden className="text-muted-foreground">→</span>}
          <button
            type="button" aria-pressed={step === index} onClick={() => onStep(step === index ? null : index)}
            className={cn(
              'flex min-h-7 min-w-0 cursor-pointer items-center gap-2 rounded-sm px-1 text-left text-[13px] touch-target pointer-coarse:min-h-9 hover:bg-secondary focus-visible:outline-2 focus-visible:outline-primary',
              step === index && 'bg-secondary',
            )}
          >
            <StepNumbers numbers={[index + 1]} />
            <span>{words}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

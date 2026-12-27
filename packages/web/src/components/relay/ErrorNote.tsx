import { describeFailure } from '../../transport/error';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';

interface ErrorNoteProps {
  /** Anything that was thrown or refused; it is worded here, so raw text never reaches the sentence. */
  readonly failure: unknown;
  /** What was being done, e.g. "Not saved"; shown before the sentence. */
  readonly prefix?: string;
}

/** A failure in plain English with what to do next, and the raw system text folded under "Technical details". */
export function ErrorNote({ failure, prefix }: ErrorNoteProps) {
  const { message, nextStep, details } = describeFailure(failure);
  return (
    <div role="alert" className="flex min-w-0 flex-col gap-1 text-destructive">
      <p className="small m-0 wrap-anywhere">{prefix === undefined ? message : `${prefix}: ${message}`}{nextStep === undefined ? '' : ` ${nextStep}`}</p>
      {details === undefined ? null : (
        <Collapsible>
          <CollapsibleTrigger className="caption rounded-sm text-muted-foreground hover:text-foreground">Technical details</CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="caption m-0 mt-1 whitespace-pre-wrap wrap-anywhere text-muted-foreground">{details}</pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

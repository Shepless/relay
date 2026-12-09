import { createContext, use, useId, useState, type ComponentProps } from 'react';
import { cn } from './cn';

// shadcn's Collapsible API (Root, Trigger, Content, `data-state`) as a plain disclosure: a button with `aria-expanded`
// and `aria-controls`, and a region drawn only while open, so a folded panel costs nothing and reads as nothing.
interface Disclosure {
  readonly open: boolean;
  readonly toggle: () => void;
  readonly contentId: string;
}

const DisclosureContext = createContext<Disclosure | null>(null);

function useDisclosure(part: string): Disclosure {
  const disclosure = use(DisclosureContext);
  if (disclosure === null) throw new Error(`${part} must be inside a Collapsible`);
  return disclosure;
}

const stateOf = (open: boolean) => (open ? 'open' : 'closed');

/** `defaultOpen` starts it unfolded; after that only its trigger folds and unfolds it. */
export function Collapsible({ className, defaultOpen = false, ...props }: ComponentProps<'div'> & { readonly defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  return (
    <DisclosureContext value={{ open, toggle: () => setOpen(!open), contentId }}>
      <div data-slot="collapsible" data-state={stateOf(open)} className={className} {...props} />
    </DisclosureContext>
  );
}

export function CollapsibleTrigger({ className, ...props }: Omit<ComponentProps<'button'>, 'onClick' | 'type'>) {
  const { open, toggle, contentId } = useDisclosure('CollapsibleTrigger');
  return (
    <button
      type="button"
      data-slot="collapsible-trigger"
      data-state={stateOf(open)}
      aria-expanded={open}
      aria-controls={contentId}
      onClick={toggle}
      className={cn('outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50', className)}
      {...props}
    />
  );
}

/** The panel: it eases open from the trigger in the overlay motion, which reduced motion makes instant. */
export function CollapsibleContent({ className, ...props }: ComponentProps<'div'>) {
  const { open, contentId } = useDisclosure('CollapsibleContent');
  if (!open) return null;
  return (
    <div
      id={contentId}
      data-slot="collapsible-content"
      data-state="open"
      className={cn('overlay-motion animate-in fade-in-0 slide-in-from-top-1', className)}
      {...props}
    />
  );
}

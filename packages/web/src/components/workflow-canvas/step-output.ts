import type { StepOutputKind, WorkflowStep } from '@relay-v3/contract';
import { Code2, FileText, LayoutTemplate, ListTree, Minus, Scale, type LucideIcon } from 'lucide-react';

/** How each typed step output reads: its short canvas label (none for `none`), its menu label, icon and one-line description. */
export const STEP_OUTPUT: Readonly<Record<StepOutputKind, { readonly short: string | null; readonly label: string; readonly icon: LucideIcon; readonly description: string }>> = {
  none: { short: null, label: 'None / Freeform', icon: Minus, description: 'Free text; nothing is passed on as a typed result.' },
  report: { short: 'Report', label: 'Report (Markdown)', icon: FileText, description: 'A Markdown report the next step reads.' },
  design: { short: 'Design', label: 'Design (HTML mock-up)', icon: LayoutTemplate, description: 'A saved HTML mock-up.' },
  verdict: { short: 'Verdict', label: 'Verdict (Review)', icon: Scale, description: 'Approve, changes needed… Review steps only.' },
  slices: { short: 'Slices', label: 'Proposed Slices', icon: ListTree, description: 'A report proposing slices, written for Lead to take on.' },
  code: { short: 'Code', label: 'Code Changes', icon: Code2, description: 'A diff in the slice’s worktree.' },
};

/**
 * The output a step is drawn with: a review always gives its verdict; any other step only the output it names (an
 * absent one is whatever its step type and worktree imply, which the canvas does not guess at).
 */
export const shownOutput = (step: WorkflowStep): StepOutputKind | undefined => (step.step_type === 'review' ? 'verdict' : step.output);

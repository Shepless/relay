
/** What the roadmap's buttons do, beyond the Plan's own. */
export interface RoadmapActions {
  retry(specPath: string): void;
  retryMilestone(id: string): void;
  commitFirst(): void;
  /** Deletes a milestone and its slices, after asking once. */
  deleteMilestone?(id: string): void;
  /** "Review plan": a chat with the agent in charge about this milestone and its slices' plans. */
  reviewMilestone?(id: string): void;
  /** The owner's go on a milestone that is ready to release (or trying a failed release again); "Not yet"; a failed release given to Lead. */
  release?(id: string): void;
  releaseNotYet?(id: string): void;
  fixRelease?(id: string): void;
  /** "Fix it with Lead": a milestone that could not be merged is handed to the agent in charge, then merged again by itself. */
  fixMilestone?(id: string): void;
  /** The owner settles what was theirs to settle (switch back to its branch, allow the tests); then it is merged again. */
  settleMilestone?(id: string, action: 'switch' | 'allow'): void;
}

import type { ReactNode } from 'react';
import type { GalleryData } from './Gallery';

/** A milestone and a slice of the gallery's project, as the gallery's cases are given them. */
export type GalleryMilestone = GalleryData['milestones'][number];
export type GallerySlice = GalleryMilestone['slices'][number] & { milestone: GalleryMilestone };

export const noop = () => undefined;

export function Piece({ name, what, children }: { name: string; what: string; children: ReactNode }) {
  return (
    <section className="kg-piece" id={name.toLowerCase().replace(/[^a-z]+/g, '-')}>
      <div className="kg-say">
        <h2>{name}</h2>
        <p>{what}</p>
      </div>
      <div className="kg-show">{children}</div>
    </section>
  );
}

export const Case = ({ says, children, narrow }: { says: string; children: ReactNode; narrow?: boolean }) => (
  <div className={`kg-case${narrow ? ' kg-narrow' : ''}`}>
    <span className="kg-cap">{says}</span>
    {children}
  </div>
);

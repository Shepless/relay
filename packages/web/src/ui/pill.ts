/*
 * The one calm, flat-raised pill surface: a recessed track, a quiet interactive pill and the raised active pill.
 * Every segmented control, toolbar pill, filter pill and active navigation item takes its surface from here.
 * Prefixed copies are spelled out in full because Tailwind only sees literal class names.
 */

/** A recessed track or static capsule: calm dark fill under a subtle hairline. */
export const pillTrack = 'rounded-full border border-edge bg-track';

/** A quiet pill you can press, lifting on hover and while its menu is open. */
export const pillControl = 'rounded-full border border-edge bg-track text-foreground not-disabled:hover:border-raised-edge not-disabled:hover:bg-secondary aria-expanded:border-raised-edge aria-expanded:bg-secondary';

/** The chosen pill: raised by fill, a 1px inset rim and a whisper shadow. */
export const pillActive = 'border-transparent bg-secondary text-foreground shadow-pill ring-1 ring-inset ring-raised-edge not-disabled:hover:border-transparent not-disabled:hover:bg-secondary';

/** `pillControl` for a wrapper whose child button it cannot class directly. */
export const pillControlChild = '[&>button]:rounded-full [&>button]:border-edge [&>button]:bg-track [&>button]:text-foreground [&>button:hover]:border-raised-edge [&>button:hover]:bg-secondary [&>button[aria-expanded=true]]:border-raised-edge [&>button[aria-expanded=true]]:bg-secondary';

/** `pillActive` below `md` only. */
export const pillActivePhone = 'max-md:bg-secondary max-md:text-foreground max-md:shadow-pill max-md:ring-1 max-md:ring-inset max-md:ring-raised-edge';

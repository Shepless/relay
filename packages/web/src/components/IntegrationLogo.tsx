import type { INTEGRATION_CATALOG } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { cn } from '../ui/cn';
import { RelayLogo } from '../ui/relay-logo';

type Logo = (typeof INTEGRATION_CATALOG)[number]['logo'];

/** The whale's container blocks, as [x, y] on a 24-unit grid: four on the deck, three above, one on top. */
const BLOCKS = [[3.6, 8.2], [6.6, 8.2], [9.6, 8.2], [12.6, 8.2], [6.6, 5.5], [9.6, 5.5], [12.6, 5.5], [12.6, 2.8]] as const;

/** Each catalog logo but Relay's own on a 24-unit grid: Docker's blue whale and a plain OCI image cube in the text colour. */
const MARKS: Readonly<Record<Exclude<Logo, 'relay'>, ReactNode>> = {
  docker: (
    <g fill="var(--provider-docker)">
      {BLOCKS.map(([x, y]) => (
        <rect key={`${x},${y}`} x={x} y={y} width="2.5" height="2.2" rx=".3" />
      ))}
      <path d="M1.6 11.1h16.6c.5-1.5 1.7-2.3 2.6-2.4.5.4.9 1.1.8 1.9.8-.1 1.6.2 2 .6-.5 1-1.6 1.5-3 1.4-1.4 4.4-5.2 7.7-11 7.7-4.3 0-7.2-2.6-8-6.4-.1-.9-.1-1.9 0-2.8z" />
    </g>
  ),
  oci: (
    <g fill="currentColor">
      <path d="M12 2.5 20.5 7.2 12 12 3.5 7.2z" />
      <path d="M3.5 7.2 12 12v9.5l-8.5-4.8z" opacity=".55" />
      <path d="M20.5 7.2 12 12v9.5l8.5-4.8z" opacity=".3" />
      <path d="M12 2.5 20.5 7.2v9.5L12 21.5l-8.5-4.8V7.2z" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
    </g>
  ),
};

/** An integration's brand mark, drawn inline so it stays crisp at any size; decorative, so the name beside it is what is read out. */
export function IntegrationLogo({ logo, className }: { readonly logo: Logo; readonly className?: string }) {
  if (logo === 'relay') return <RelayLogo className={cn('size-5', className)} />;
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" data-integration-logo={logo} className={cn('size-5 shrink-0 text-foreground', className)}>
      {MARKS[logo]}
    </svg>
  );
}

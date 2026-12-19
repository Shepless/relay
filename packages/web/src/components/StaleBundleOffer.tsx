import { useState } from 'react';
import { Toast } from '../ui/toast';
import { shownVersion } from '../layouts/AppShell';
import { Button } from './relay/Button';

interface StaleBundleOfferProps {
  /** The version this page's web code was built as; null for a build that does not know it, which never offers. */
  readonly bundleVersion: string | null;
  /** The version the host reports now. */
  readonly hostVersion: string;
  readonly reload: () => void;
}

/**
 * A quiet notice for a tab still running an older web bundle than the server it talks to (it missed the update's
 * lifecycle message). It never reloads by itself, so unsent work stays until the owner chooses; dismissing hides it
 * until the host's version changes again.
 */
export function StaleBundleOffer({ bundleVersion, hostVersion, reload }: StaleBundleOfferProps) {
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  if (bundleVersion === null || bundleVersion === hostVersion || dismissedFor === hostVersion) return null;
  return (
    <Toast wrap onDismiss={() => setDismissedFor(hostVersion)} action={<Button variant="primary" size="sm" onClick={reload}>Reload</Button>}>
      Relay was updated to {shownVersion(hostVersion)}. Reload to use the new version.
    </Toast>
  );
}

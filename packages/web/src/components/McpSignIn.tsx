import type { RenderedSurface, McpServer } from '@relay-v3/contract';
import { useState } from 'react';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Input } from './relay/Form';
import { Column, Row, Text } from './relay/Layout';

/** An OAuth refresh failure lives on `oauth`, leaving the server's own probe status untouched. */
export const oauthFailed = (server: McpServer) => server.authMode === 'oauth' && server.oauth?.status === 'error';

/**
 * OAuth sign-in. The tab opens synchronously in the click so popup blockers allow it; if it was blocked the authorization
 * address is shown as a link instead, with a field to paste the address the server sent the owner back to.
 */
export function SignIn({ server }: { readonly server: McpServer }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
  const [pasted, setPasted] = useState('');
  const reconnect = oauthFailed(server);
  const start = () => {
    const tab = window.open('', '_blank');
    // the third-party sign-in page must not be able to script this one
    if (tab !== null) tab.opener = null;
    setBusy(true);
    setError(null);
    setBlockedUrl(null);
    socket.call('integrations.mcp', { op: 'oauthStart', id: server.id, redirectOrigin: window.location.origin }).then(
      ({ authorizationUrl }) => {
        if (authorizationUrl === undefined) throw new Error('the server gave no sign-in address');
        if (tab === null || tab.closed) setBlockedUrl(authorizationUrl);
        else tab.location.href = authorizationUrl;
      },
    ).catch((failure: unknown) => {
      tab?.close();
      setError(describeSurface(failure));
    }).finally(() => setBusy(false));
  };
  const finish = () => {
    setBusy(true);
    setError(null);
    socket.call('integrations.mcp', { op: 'oauthFinish', id: server.id, callbackUrl: pasted.trim() })
      .then(() => { setBlockedUrl(null); setPasted(''); })
      .catch((failure: unknown) => setError(describeSurface(failure)))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <Button size="sm" icon="key-round" disabled={busy} onClick={start}>{reconnect ? 'Reconnect' : 'Sign in'}</Button>
      {blockedUrl !== null && (
        <Column gap={2} className="w-full">
          <Text variant="small" as="p">Your browser blocked the sign-in tab. <a className="underline" href={blockedUrl} target="_blank" rel="noreferrer">Open the sign-in page</a>, then paste the address you were sent back to.</Text>
          <Row gap={2}>
            <Input size="sm" aria-label="Paste the address you were sent back to" placeholder="Paste the address you were sent back to" value={pasted} onChange={(event) => setPasted(event.target.value)} />
            <Button size="sm" disabled={busy || pasted.trim() === ''} onClick={finish}>Finish</Button>
          </Row>
        </Column>
      )}
      {error !== null && <OwnerSurface variant="inline" prefix="Sign-in failed" surface={error} />}
    </>
  );
}

// A preview page read as text an agent can take: shared by every adapter whose product answers over HTTP.
import { PreviewError } from './errors';

/** The most page text a snapshot hands an agent. */
const SNAPSHOT_CHARS = 32_000;

/** The page at `path` under `upstream` (the running preview's address), refused outside it and never following a redirect. */
export async function snapshotPage(upstream: string | null, path: string | undefined): Promise<{ url: string; snapshot: string }> {
  if (upstream === null) throw new PreviewError('conflict', 'The preview is not running');
  const url = new URL(path ?? '/', upstream);
  if (url.origin !== new URL(upstream).origin) throw new PreviewError('invalid', 'The path must stay inside the preview');
  // a redirect is never followed: it could lead the server to another internal host
  const page = await fetch(url, { redirect: 'manual' }).catch((error: unknown) => {
    throw new PreviewError('failed', `The preview did not answer: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (page.status >= 300 && page.status < 400) {
    await page.body?.cancel();
    throw new PreviewError('invalid', `The page redirects to ${page.headers.get('location') ?? 'another address'}; snapshot that path instead`);
  }
  return { url: url.pathname + url.search, snapshot: pageText(await page.text()) };
}

/** A page's readable text: scripts, styles and tags dropped, whitespace collapsed, cut to a size an agent can take. */
function pageText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SNAPSHOT_CHARS);
}

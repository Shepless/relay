import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { measureViewport } from '../../testing/measure-viewport';
import { TooltipProvider } from '../../ui/tooltip';
import { Banner } from './Extras';
import { ToastRegion } from './ToastRegion';

const message = 'Connection refused while reaching the remote registry after three automatic retries on this host. Check the connection and try again.';

test.each(['warning', 'destructive'] as const)('%s banner includes the full message and action', (tone) => {
  const html = renderToStaticMarkup(<Banner tone={tone} actions={<button>Retry</button>}>{message}</Banner>);
  expect(html).toContain(message);
  expect(html).toContain('Retry');
});

// Runs inside the phone viewport. Hit-test both ends of each line to catch clipping by any ancestor.
function measure() {
  const readable = (element: Element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const lines = Array.from(range.getClientRects());
    return lines.length > 1 && element.checkVisibility({ opacityProperty: true }) && lines.every((line) =>
      [line.left + 1, line.right - 1].every((x) => element.contains(document.elementFromPoint(x, line.top + line.height / 2))));
  };
  return {
    width: innerWidth,
    banners: Array.from(document.querySelectorAll('span[data-message]'), readable),
    toasts: Array.from(document.querySelectorAll('[data-toast-id] p:last-child'), readable),
  };
}

test('390px viewport shows both multiline banners and both actionless urgent toasts', async (context) => {
  const content = renderToStaticMarkup(<TooltipProvider>
    <Banner tone="warning"><span data-message>{message}</span></Banner>
    <Banner tone="destructive"><span data-message>{message}</span></Banner>
    <ToastRegion toasts={(['warning', 'error'] as const).map((tone) => ({
      id: tone, title: tone, body: message, tone, at: 1,
    }))} onDismiss={() => undefined} />
  </TooltipProvider>);
  const output = await measureViewport({ createServer, fs, run: promisify(execFile), tempDir: tmpdir(), pathToFileURL },
    context, content, 390, 844, measure);
  expect(output).toContain(JSON.stringify({ width: 390, banners: [true, true], toasts: [true, true] }));
});

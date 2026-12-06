import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { stepTitle } from './Items';
import { buildTranscript, exchangesOf } from './model';
import { ExchangeView } from './Exchange';
import { DECK_START, Deck, KEPT, deckNext, deckPick } from './Deck';
import { UploadTray } from './UploadTray';
import { formatBytes, safeAcceptAttr } from '../uploads';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { actions, item, turn } from './chatTestKit';

suite('Question-card & chat file uploads UI', () => {
  test('safeAcceptAttr preserves standard MIME/ext and omits dotfiles or custom binary extensions', () => {
    assert.equal(safeAcceptAttr(undefined), undefined);
    assert.equal(safeAcceptAttr('   '), undefined);
    assert.equal(safeAcceptAttr('image/*,.pdf,.json'), 'image/*,.pdf,.json');
    assert.equal(safeAcceptAttr('.env'), undefined);
    assert.equal(safeAcceptAttr('.apk,.so'), undefined);
    assert.equal(safeAcceptAttr('image/*,.env'), undefined);
  });

  test('formatBytes formats byte sizes cleanly', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(12 * 1024 * 1024), '12.0 MB');
    assert.equal(formatBytes(1.25 * 1024 * 1024 * 1024), '1.25 GB');
  });

  test('UploadTray renders dropzone with macOS dotfile tip, progress Bar, Retry, and compact attach mode', () => {
    const noop = () => undefined;
    const dropHtml = renderToStaticMarkup(
      <UploadTray
        mode="dropzone"
        upload={{ label: 'Upload TikTok files', hint: 'APK, .so libs, and routing suffix', multiple: true }}
        entries={[
          { localId: 'u1', name: 'tiktok.apk', size: 100 * 1024 * 1024, loaded: 50 * 1024 * 1024, status: 'uploading' },
          { localId: 'u2', name: '.env', size: 120, loaded: 0, status: 'error', error: 'Network error' },
        ]}
        onAddFiles={noop}
        onRetry={noop}
        onRemove={noop}
      />,
    );
    assert.match(dropHtml, /Upload TikTok files/);
    assert.match(dropHtml, /APK, \.so libs, and routing suffix/);
    assert.match(dropHtml, /⌘⇧\./);
    assert.match(dropHtml, /50%/);
    assert.match(dropHtml, /Retry/);
    assert.match(dropHtml, /Network error/);

    const compactHtml = renderToStaticMarkup(
      <UploadTray mode="compact" entries={[]} onAddFiles={noop} onRetry={noop} onRemove={noop} />,
    );
    assert.match(compactHtml, /Attach files/);
    assert.doesNotMatch(compactHtml, /⌘⇧\./);
  });

  test('Deck preserves uploaded files across deckPick and deckNext and renders UploadTray when projectId is set', () => {
    const file = { uploadId: 'u-1', path: '/relay/uploads/u-1/tiktok.apk', name: 'tiktok.apk', size: 1024, sha256: 'abc' };
    const picked = deckPick(DECK_START, ['q1', 'q2'], 'yes', [file]);
    assert.deepEqual(picked.answers.q1, { optionId: 'yes', files: [file] });
    const advanced = deckNext(DECK_START, ['q1', 'q2'], 'Here it is', [file]);
    assert.equal(advanced.at, 1);
    assert.deepEqual(advanced.answers.q1, { text: 'Here it is', files: [file] });

    KEPT.clear();
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    try {
      const deckHtml = renderToStaticMarkup(
        <Deck
          agent="Lead"
          initial={DECK_START}
          questions={[
            item('question', 't1', {
              questionId: 'q1',
              questionKind: 'choice',
              title: 'Provide TikTok artifacts?',
              options: [{ id: 'have', label: 'Use uploaded files' }],
              upload: { label: 'Upload artifacts', hint: 'Select APK and .env' },
              state: 'pending',
              ownQuestion: true,
            }),
            item('question', 't1', {
              questionId: 'q2',
              questionKind: 'choice',
              title: 'Start worker now?',
              options: [{ id: 'go', label: 'Start' }],
              state: 'pending',
              ownQuestion: true,
            }),
          ]}
          projectId="proj-1"
          onSend={async () => true}
        />,
      );
      assert.match(deckHtml, /Upload artifacts/);
      assert.match(deckHtml, /Select APK and \.env/);
    } finally {
      KEPT.clear();
      registerHostAdapter(null);
    }
  });

  test('ExchangeView renders non-previewable binary uploads as metadata chips instead of clickable Viewer links', () => {
    const turns = [turn('t1', 1, 'user', 'ended')];
    const items = [
      item('user_message', 't1', {
        text: 'Here are the files.',
        files: [
          { uploadId: 'u1', path: '/relay/uploads/u1/tiktok.apk', name: 'tiktok.apk', size: 200 * 1024 * 1024, sha256: 'abc' },
          { uploadId: 'u2', path: '/relay/uploads/u2/.env', name: '.env', size: 256, sha256: 'def' },
        ],
      }),
    ];
    const ex = exchangesOf(buildTranscript(turns, items), '/work/project', stepTitle);
    const html = renderToStaticMarkup(<ExchangeView exchange={ex[0]} actions={{ ...actions, projectId: 'proj-1' }} agent="Lead" loopTitles={[]} />);
    // Binary .apk is a span chip with size, NOT a clickable link button
    assert.match(html, /<span[^>]*>.*tiktok\.apk.*200\.0 MB.*<\/span>/);
    // Text .env IS a clickable button opening in Viewer
    assert.match(html, /<button[^>]*>.*\.env.*256 B.*<\/button>/);
  });
});

import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Mark, Pip, slicePip, sliceStatus, statusOfLoop, statusOfWork } from './status';
import { SidePanel, Timeline } from './SidePanel';

suite('The redesign: one status language', () => {
  test('every state the engine reports is one of five: needs you, working, done, problem, not started', () => {
    assert.deepEqual(
      (['starting', 'working', 'waiting', 'done', 'idle', 'failed', 'stopped', 'cut_off', 'unknown'] as const).map(statusOfWork),
      ['work', 'work', 'needs', 'done', 'idle', 'prob', 'idle', 'prob', 'needs'],
    );
    assert.deepEqual((['running', 'approved', 'changes_needed', 'failed', 'stopped', 'interrupted'] as const).map((state) => statusOfLoop({ state })), ['work', 'done', 'needs', 'prob', 'idle', 'prob']);
    assert.match(renderToStaticMarkup(<Mark of="needs" />), /^<span class="mk mk-needs" role="img" aria-label="Needs you" title="Needs you"><span class="codicon codicon-bell"/);
    assert.match(renderToStaticMarkup(<Mark of="work" title="Writer is working" />), /aria-label="Writer is working".*<span class="mk-spin"><\/span>/);
    assert.equal(renderToStaticMarkup(<Pip steps={['done', 'work', '', '']} label="Built" />), '<span class="pip" role="img" aria-label="Built"><i class="pip-done"></i><i class="pip-work"></i><i class=""></i><i class=""></i></span>');
  });

  test('a slice goes Agreed · Built · Checked · In project, and its one mark follows', () => {
    const slice = (more: Partial<Parameters<typeof slicePip>[0]> & { blockedOn?: string[] }) => ({ status: 'draft' as const, checked: false, landing: null, runId: null, blockedOn: [], ...more });
    const cases = [
      slice({}),
      slice({ blockedOn: ['Trig'] }),
      slice({ status: 'agreed' }),
      slice({ status: 'building', runId: 'r1' }),
      slice({ status: 'verified' }),
      slice({ status: 'verified', landing: { state: 'adding', files: [], text: '' } }),
      slice({ status: 'verified', landing: { state: 'clash', files: ['a.js'], text: '' } }),
      slice({ status: 'shipped' }),
      slice({ checked: true }),
    ];
    assert.deepEqual(cases.map(slicePip), [
      ['needs', '', '', ''],
      ['needs', '', '', ''],
      ['done', '', '', ''],
      ['done', 'work', '', ''],
      ['done', 'done', 'done', ''],
      ['done', 'done', 'done', 'work'],
      ['done', 'done', 'done', 'prob'],
      ['done', 'done', 'done', 'done'],
      ['done', 'done', 'done', 'done'],
    ]);
    assert.deepEqual(cases.map(sliceStatus), ['needs', 'idle', 'idle', 'work', 'idle', 'work', 'prob', 'done', 'done']);
  });

  test('the side panel: its kind, title and status, the main action first, then what it is and what happened', () => {
    const html = renderToStaticMarkup(
      <SidePanel
        subject={{ kind: 'Slice · M1', title: 'Trigonometry', status: 'prob', actions: [{ label: 'Have it fixed', run: () => undefined }, { label: 'Stop', danger: true, run: () => undefined }], body: <Timeline entries={[{ status: 'done', text: 'Built', when: '10:12' }]} />, said: { text: 'Sent to the chat.', bad: false } }}
        onClose={() => undefined}
      />,
    );
    assert.match(html, /^<section class="side-panel open" aria-label="Details" aria-hidden="false"><header class="sp-head"><span class="mk mk-prob"/);
    assert.match(html, /<div class="sp-kind">Slice · M1<\/div><h3>Trigonometry<\/h3>/);
    assert.match(html, /<div class="sp-actions"><button type="button" class="btn sm primary">[^<]*Have it fixed<\/button><button type="button" class="btn sm danger">[^<]*Stop<\/button><\/div><div class="said" role="status">Sent to the chat\.<\/div>/);
    assert.match(html, /<li><span class="mk mk-done"[^>]*>.*<\/span><span class="tln-text">Built<\/span><span class="tln-when">10:12<\/span><\/li>/);
    assert.equal(renderToStaticMarkup(<SidePanel subject={undefined} onClose={() => undefined} />), '<section class="side-panel" aria-label="Details" aria-hidden="true"></section>');
  });
});

import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { AddingPage } from './Adding';
import { DidNote } from '../kit';
import { InsideRelay } from '../inside';
import type { AddingView } from '../../../src/shared/contracts/adding';

const noop = () => undefined;
const NOW = new Date(2026, 10, 30, 6, 0).getTime();

const view = (patch: Partial<AddingView>): AddingView => ({
  stage: 'found',
  name: 'relay',
  root: '/home/relay/Development/relay',
  startedAt: NOW - 200,
  addedAt: null,
  rows: [],
  look: {
    git: { repo: true, branch: 'main', changed: 0, remote: 'origin', remoteUrl: 'github.com/Shepless/relay', ahead: 0, behind: 0 },
  },
  run: null,
  plan: 'out',
  brought: null,
  knowledge: { topics: [], done: 0 },
  lead: null,
  withoutTests: false,
  ...patch,
});

const draw = (one: AddingView) => renderToStaticMarkup(<InsideRelay.Provider value={{ actions: null, title: null }}><AddingPage view={one} act={noop} /></InsideRelay.Provider>);

suite('Adding a project: instant 1-card confirm', () => {
  test('looking stage shows a minimal spinner card and safe Cancel button', () => {
    const html = draw(view({ stage: 'looking', look: {} }));
    assert.match(html, /Checking relay…/);
    assert.match(html, /\/home\/relay\/Development\/relay/);
    assert.match(html, />Cancel<\/button>/);
    assert.doesNotMatch(html, /<input/);
  });

  test('found stage renders one clean confirm card with git metadata, 3 serial Lead steps, no inputs/toggles, Cancel, and Add button', () => {
    const html = draw(view({}));
    assert.match(html, /<h2>relay<\/h2>/);
    assert.match(html, /\/home\/relay\/Development\/relay/);
    assert.match(html, /<span class="k-chip k-chip-done">main<\/span>/);
    assert.match(html, /<span class="k-chip">clean<\/span>/);
    assert.match(html, /github\.com\/Shepless\/relay/);
    assert.match(html, /one step at a time/);
    assert.match(html, /<b>How it runs<\/b>/);
    assert.match(html, /<b>How it’s tested<\/b>/);
    assert.match(html, /<b>Project knowledge<\/b>/);
    assert.match(html, />Cancel<\/button>/);
    assert.match(html, /class="k-btn k-btn-primary"[^>]*>Add relay<\/button>/);
    assert.doesNotMatch(html, /<input/, 'zero run/test form inputs on the confirm card');
    assert.doesNotMatch(html, /Bring it in/, 'zero plan toggles on the confirm card');
  });

  test('non-git folder shows a clear chip without blocking', () => {
    const html = draw(view({ look: { git: { repo: false, branch: null, changed: 0, remote: null, remoteUrl: null, ahead: null, behind: null } } }));
    assert.match(html, /<span class="k-chip k-chip-needs">Not a git repo<\/span>/);
    assert.match(html, />Add relay<\/button>/);
  });

  test('DidNote kit primitive still renders legacy "What Relay did" notes cleanly', () => {
    const html = renderToStaticMarkup(
      <DidNote
        head="What Relay did"
        when="just now"
        lines={[
          { text: 'Added relay. Nothing was written in its folder.', working: false },
          { text: 'Knowledge is being built in the background: 1 of 2 topics.', working: true },
        ]}
        action={{ id: 'planLead', label: 'Plan with Lead' }}
        onAct={noop}
        hint="Lead plans M1 into slices."
      />,
    );
    assert.match(html, /What Relay did/);
    assert.match(html, /Plan with Lead/);
  });
});

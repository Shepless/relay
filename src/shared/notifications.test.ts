import * as assert from 'node:assert/strict';
import {
  DEFAULT_NOTIFICATION_PREFS,
  NOTIFICATION_EVENT_KEYS,
  NOTIFICATION_EVENTS,
  NOTIFICATION_GROUPS,
  normalizeNotificationPrefs,
  shouldNotify,
  type NotificationEvent,
} from './notifications';
import { hostRequests } from './contracts/webviewProtocol';
import { validate } from './validate';

suite('Notification preferences contract', () => {
  test('defines all 9 curated events, two groups, plain-English labels, and expected defaults', () => {
    assert.deepEqual([...NOTIFICATION_EVENT_KEYS], [
      'questions',
      'failures',
      'usageLimit',
      'releaseReady',
      'milestoneReleased',
      'sliceCompleted',
      'updateAvailable',
      'previewFailed',
      'leadReplied',
    ]);
    assert.deepEqual(
      NOTIFICATION_GROUPS.map((g) => g.id),
      ['attention', 'updates'],
    );
    assert.equal(NOTIFICATION_EVENTS.length, 9);
    assert.deepEqual(
      NOTIFICATION_EVENTS.map((e) => e.key),
      [...NOTIFICATION_EVENT_KEYS],
    );
    for (const meta of NOTIFICATION_EVENTS) {
      assert.ok(meta.label.trim().length > 0, `${meta.key} has label`);
      assert.ok(meta.description.trim().length > 0, `${meta.key} has description`);
      assert.ok(meta.group === 'attention' || meta.group === 'updates');
    }
    assert.deepEqual(DEFAULT_NOTIFICATION_PREFS, {
      questions: true,
      failures: true,
      usageLimit: true,
      releaseReady: true,
      milestoneReleased: true,
      sliceCompleted: false,
      updateAvailable: false,
      previewFailed: false,
      leadReplied: false,
    });
  });

  test('normalizeNotificationPrefs merges partial/untrusted inputs cleanly with defaults or base', () => {
    assert.deepEqual(normalizeNotificationPrefs(), DEFAULT_NOTIFICATION_PREFS);
    assert.deepEqual(normalizeNotificationPrefs(null), DEFAULT_NOTIFICATION_PREFS);
    assert.deepEqual(normalizeNotificationPrefs(['questions']), DEFAULT_NOTIFICATION_PREFS);
    assert.deepEqual(normalizeNotificationPrefs('invalid'), DEFAULT_NOTIFICATION_PREFS);

    const partial = normalizeNotificationPrefs({
      questions: false,
      sliceCompleted: true,
      leadReplied: 'yes',
      unknownKey: true,
    });
    assert.deepEqual(partial, {
      ...DEFAULT_NOTIFICATION_PREFS,
      questions: false,
      sliceCompleted: true,
    });
    assert.equal('unknownKey' in partial, false);

    // Merging a subsequent partial patch onto an already-customized base keeps prior overrides
    const updated = normalizeNotificationPrefs({ updateAvailable: true }, partial);
    assert.deepEqual(updated, {
      ...DEFAULT_NOTIFICATION_PREFS,
      questions: false,
      sliceCompleted: true,
      updateAvailable: true,
    });

    // Returns fresh copies without mutating DEFAULT_NOTIFICATION_PREFS
    assert.equal(Object.isFrozen(DEFAULT_NOTIFICATION_PREFS), true);
    updated.questions = false;
    assert.equal(DEFAULT_NOTIFICATION_PREFS.questions, true);
  });

  test('shouldNotify gates on masterEnabled, honors per-event overrides, and falls back to defaults', () => {
    // Master disabled suppresses everything, even enabled events
    for (const key of NOTIFICATION_EVENT_KEYS) {
      assert.equal(shouldNotify(false, { [key]: true }, key), false);
    }

    // Undefined or empty prefs use curated defaults
    assert.equal(shouldNotify(true, undefined, 'questions'), true);
    assert.equal(shouldNotify(true, undefined, 'milestoneReleased'), true);
    assert.equal(shouldNotify(true, {}, 'sliceCompleted'), false);
    assert.equal(shouldNotify(true, {}, 'leadReplied'), false);

    // Explicit overrides win when master is enabled
    assert.equal(shouldNotify(true, { questions: false, sliceCompleted: true }, 'questions'), false);
    assert.equal(shouldNotify(true, { questions: false, sliceCompleted: true }, 'sliceCompleted'), true);

    // Unknown runtime keys return false
    assert.equal(shouldNotify(true, DEFAULT_NOTIFICATION_PREFS, 'nonexistent' as NotificationEvent), false);
  });

  test('webviewProtocol host.app.get / host.app.set schemas support notifyEvents and remain backward compatible', () => {
    // Legacy get result without notifyEvents still validates
    const legacyGet = validate(hostRequests['host.app.get'].result, { startAtLogin: true, notify: true });
    assert.equal(legacyGet.ok, true);

    // Full get result with notifyEvents validates
    const fullGet = validate(hostRequests['host.app.get'].result, {
      startAtLogin: false,
      notify: true,
      notifyEvents: DEFAULT_NOTIFICATION_PREFS,
      newCore: true,
    });
    assert.equal(fullGet.ok, true);

    // Partial notifyEvents in host.app.set validates
    const partialSet = validate(hostRequests['host.app.set'].params, {
      notifyEvents: { sliceCompleted: true, questions: false },
    });
    assert.equal(partialSet.ok, true);

    // Legacy host.app.set without notifyEvents still validates
    const legacySet = validate(hostRequests['host.app.set'].params, { notify: false });
    assert.equal(legacySet.ok, true);

    // Non-boolean event value is rejected
    const badSet = validate(hostRequests['host.app.set'].params, {
      notifyEvents: { sliceCompleted: 'yes' },
    });
    assert.equal(badSet.ok, false);
  });
});

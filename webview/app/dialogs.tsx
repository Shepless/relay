import { useEffect, useState } from 'react';
import type { Question } from '../../src/shared/contracts/dialogs';
import type { Bridge } from './bridge';
import { AskDialog, ConfirmDialog, Notices, PickDialog } from './kit';

/** Words on a button that throw something away: its dialog's button is red. */
const DANGER = /^(delete|remove|revert|discard|stop|drop)\b/i;

/**
 * The app's dialogs (docs/plans/relay-app.md, A.5): what the engine asks the owner is shown here, one question at a
 * time in the order asked, and answered back over the bridge. Notices show at the bottom right and go by themselves.
 * In VS Code nothing comes here: VS Code asks in its own dialogs.
 */
export function DialogHost({ bridge }: { bridge: Bridge }) {
  const [asked, setAsked] = useState<{ id: number; question: Exclude<Question, { kind: 'notice' }> }[]>([]);
  const [notices, setNotices] = useState<{ id: number; message: string }[]>([]);
  useEffect(() => {
    const offAsk = bridge.onAsk((id, question) => {
      if (question.kind === 'notice') {
        setNotices((now) => [...now.slice(-3), { id, message: question.message }]);
      } else {
        setAsked((now) => (now.some((entry) => entry.id === id) ? now : [...now, { id, question }]));
      }
    });
    const offSettled = bridge.onSettled((id) => setAsked((now) => now.filter((entry) => entry.id !== id)));
    return () => {
      offAsk();
      offSettled();
    };
  }, [bridge]);
  const first = asked[0];
  const answer = (value: boolean | string | number | null) => {
    bridge.answer(first.id, value);
    setAsked((now) => now.filter((entry) => entry.id !== first.id));
  };
  return (
    <>
      {first?.question.kind === 'confirm' ? (
        <ConfirmDialog key={first.id} message={first.question.message} detail={first.question.detail} action={first.question.action} danger={DANGER.test(first.question.action)} onAnswer={answer} />
      ) : first?.question.kind === 'ask' ? (
        <AskDialog key={first.id} title={first.question.title} prompt={first.question.prompt} placeHolder={first.question.placeHolder} value={first.question.value} onAnswer={answer} />
      ) : first?.question.kind === 'pick' ? (
        <PickDialog key={first.id} title={first.question.title} placeHolder={first.question.placeHolder} items={first.question.items} onAnswer={answer} />
      ) : null}
      <Notices notices={notices} onGone={(id) => setNotices((now) => now.filter((notice) => notice.id !== id))} />
    </>
  );
}

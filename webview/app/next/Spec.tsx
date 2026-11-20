import type { Bridge } from '../bridge';
import { Markdown } from '../Markdown';
import { useQuery } from '../query';

/** A slice's plan (its spec file) as the page it makes, read where it is agreed. */
export function SpecText({ bridge, specPath }: { bridge: Bridge; specPath: string }) {
  const text = useQuery(bridge, async () => {
    const answer = await bridge.host('host.plan.spec', { path: specPath });
    return answer.ok ? (answer.value.text ?? '') : '';
  }, { topics: ['plan'], key: [specPath] }).value;
  if (text === undefined) {
    return <p className="sp-note">Reading it…</p>;
  }
  return text ? (
    <div className="pb-spec">
      <Markdown text={text} />
    </div>
  ) : (
    <p className="sp-note">It could not be read.</p>
  );
}

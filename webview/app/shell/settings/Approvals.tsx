import { useCallback, useEffect, useRef, useState } from 'react';
import type { Bridge, HostResult } from '../../bridge';
import { useView } from '../../views';
import type { RuntimeResult } from '../../../../src/shared/contracts/runtimeApi';
import { Button } from '../../Button';
import { Code, Disclosure, Empty, Select, Switch, TextInput } from '../../kit';
import { FieldRow, FieldRows } from '../FieldRow';

export function ApprovalsTab({ bridge, initialApprovals }: { bridge: Bridge; initialApprovals?: { leaving?: HostResult<'host.release.settings'>; editingRegistry?: boolean } }) {
  // How work leaves Relay, for this project: release by itself, pull requests in place of merging, and how it is released
  const [leaving, setLeaving] = useState<HostResult<'host.release.settings'> | undefined>(initialApprovals?.leaving);
  const [leavingSaid, setLeavingSaid] = useState<{ pullRequests?: string; recipe?: string }>({});
  const initialRegistryDraft = (() => {
    const saved = initialApprovals?.leaving?.saved;
    const suggested = initialApprovals?.leaving?.suggestion;
    return saved?.kind === 'registry' ? saved : suggested?.kind === 'registry' ? suggested : undefined;
  })();
  const [editingRegistry, setEditingRegistry] = useState(Boolean(initialApprovals?.editingRegistry));
  const [regHost, setRegHost] = useState(initialRegistryDraft?.registry ?? '');
  const [regImage, setRegImage] = useState(initialRegistryDraft?.image ?? '');
  const [regDockerfile, setRegDockerfile] = useState(initialRegistryDraft?.dockerfile ?? 'Dockerfile');
  const [savingRegistry, setSavingRegistry] = useState(false);
  const [registryError, setRegistryError] = useState<string | undefined>();
  const mountedRef = useRef(true);
  const readLeaving = useCallback(() => {
    void bridge.host('host.release.settings', {}).then((answer) => {
      if (mountedRef.current && answer.ok) {
        setLeaving(answer.value);
      }
    });
  }, [bridge]);
  useEffect(() => {
    mountedRef.current = true;
    readLeaving();
    return () => {
      mountedRef.current = false;
    };
  }, [readLeaving]);
  const setLeave = (change: { byItself?: boolean; pullRequests?: boolean }) =>
    void bridge.host('host.release.set', change).then((answer) => {
      // (pull requests cannot be turned on without gh, signed in: said under the switch, which stays off)
      setLeavingSaid((now) => ({ ...now, pullRequests: answer.ok ? (answer.value.problem ?? undefined) : 'It could not be saved.' }));
      readLeaving();
    });
  const setRecipe = (action: 'releaseFound' | 'releaseTag' | 'releaseOther' | 'releaseNone') => {
    setEditingRegistry(false);
    setRegistryError(undefined);
    void bridge.host('host.release.recipe', { action }).then((answer) => {
      setLeavingSaid((now) => ({ ...now, recipe: answer.ok ? (answer.value.problem ?? answer.value.said ?? undefined) : 'It could not be saved.' }));
      readLeaving();
    });
  };
  const savedRecipe = leaving?.saved ?? null;
  const suggestedRecipe = leaving?.suggestion ?? null;
  const savedRegistry = savedRecipe?.kind === 'registry' ? savedRecipe : undefined;
  const openRegistryEditor = () => {
    const source = savedRecipe?.kind === 'registry' ? savedRecipe : suggestedRecipe?.kind === 'registry' ? suggestedRecipe : undefined;
    setRegHost(source?.registry ?? '');
    setRegImage(source?.image ?? '');
    setRegDockerfile(source?.dockerfile ?? 'Dockerfile');
    setRegistryError(undefined);
    setEditingRegistry(true);
  };
  const saveRegistry = () => {
    if (savingRegistry) {
      return;
    }
    const registry = regHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const image = regImage.trim().replace(/^\/+|\/+$/g, '');
    const dockerfile = regDockerfile.trim();
    if (!registry || !image) {
      setRegistryError('Enter both a registry host (e.g. 10.99.0.1:5000) and an image name (e.g. shepless/my-app).');
      return;
    }
    setSavingRegistry(true);
    setRegistryError(undefined);
    void bridge
      .host('host.release.recipe', {
        action: 'releaseRegistry',
        registry,
        image,
        ...(dockerfile ? { dockerfile } : {}),
      })
      .then((answer) => {
        if (!answer.ok) {
          setRegistryError('How it is released could not be saved.');
          return;
        }
        if (answer.value.problem) {
          setRegistryError(answer.value.problem);
          return;
        }
        setEditingRegistry(false);
        setRegistryError(undefined);
        setLeavingSaid((now) => ({ ...now, recipe: answer.value.said ?? undefined }));
        readLeaving();
      })
      .finally(() => setSavingRegistry(false));
  };
  // What the tables are made from: read when its tab is opened, and again as things change
  const data = useView<{ answers: RuntimeResult<'answers.list'> }>(bridge, 'settingsTables');
  return (
    <div className="k-stack rl-narrowcol ps-tab">
      {/* (each setting one row, as in General: the help says what the switch means) */}
      {leaving ? (
        <FieldRows>
          <FieldRow name="Release by itself" help={leaving.byItself ? 'A milestone is released as soon as its last slice is merged. Relay tells you afterwards, in the project’s chat.' : 'A finished milestone is ready to release, and waits for your go under Needs you.'}>
            <Switch label="Release by itself" on={leaving.byItself} onChange={(on) => setLeave({ byItself: on })} />
          </FieldRow>
          <FieldRow name="Open pull requests instead of merging" help={leavingSaid.pullRequests ?? (leaving.pullRequests ? 'A slice that passed its tests and its check is put up as a pull request. The project’s own checks decide the merge; Relay watches it.' : 'A slice that passed its tests and its check is merged by Relay.')}>
            <Switch label="Open pull requests instead of merging" on={leaving.pullRequests} onChange={(on) => setLeave({ pullRequests: on })} />
          </FieldRow>
          <FieldRow name="How this project is released" help={leavingSaid.recipe ?? (leaving.recipe ? `Now: ${leaving.recipe}.${leaving.proved ? ` ${leaving.proved}` : ''}` : 'Not said yet. Relay asks in the project’s chat when a milestone is finished.')}>
            <Select
              label="How this project is released"
              value=""
              onChange={(value) => {
                if (!value) {
                  return;
                }
                if (value === 'releaseRegistry') {
                  openRegistryEditor();
                  return;
                }
                setRecipe(value as 'releaseFound' | 'releaseTag' | 'releaseOther' | 'releaseNone');
              }}
              options={[
                { value: '', label: leaving.recipe ?? 'Not said yet' },
                ...(suggestedRecipe?.kind === 'registry' && savedRecipe?.kind !== 'registry'
                  ? [{ value: 'releaseFound', label: `Use detected ${suggestedRecipe.registry}/${suggestedRecipe.image}` }]
                  : []),
                { value: 'releaseRegistry', label: savedRecipe?.kind === 'registry' ? 'Edit local Docker registry…' : 'Local Docker registry…' },
                { value: 'releaseOther', label: 'A command…' },
                { value: 'releaseTag', label: 'Tag the version and push' },
                { value: 'releaseNone', label: 'This project is not released' },
              ]}
            />
          </FieldRow>
          {savedRegistry && !editingRegistry ? (
            <FieldRow
              name="Local Docker registry"
              help={`Builds ${savedRegistry.dockerfile || 'Dockerfile'} and pushes ${savedRegistry.registry}/${savedRegistry.image} (+ :latest) with a git tag backup.`}
            >
              <div className="k-line">
                <Code>{`${savedRegistry.registry}/${savedRegistry.image}`}</Code>
                <Button size="sm" onClick={openRegistryEditor}>
                  Edit
                </Button>
              </div>
            </FieldRow>
          ) : null}
          {editingRegistry ? (
            <FieldRow
              name="Local Docker registry"
              help={registryError ?? 'Builds the Dockerfile, tags and pushes git backup, and pushes :<version> and :latest to the local registry.'}
            >
              <div className="k-stack">
                <div className="k-line">
                  <TextInput label="Registry" placeholder="10.99.0.1:5000" value={regHost} onChange={setRegHost} />
                  <TextInput label="Image" placeholder="shepless/my-app" value={regImage} onChange={setRegImage} />
                  <TextInput label="Dockerfile" placeholder="Dockerfile" value={regDockerfile} onChange={setRegDockerfile} />
                </div>
                <div className="k-line">
                  <Button variant="primary" size="sm" disabled={savingRegistry} onClick={saveRegistry}>
                    {savingRegistry ? 'Saving…' : 'Save'}
                  </Button>
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={savingRegistry}
                    onClick={() => {
                      setEditingRegistry(false);
                      setRegistryError(undefined);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            </FieldRow>
          ) : null}
        </FieldRows>
      ) : null}
      {/* (rarely looked at: what the owner has allowed, behind a disclosure; each can be removed) */}
      <FieldRows>
        <FieldRow name="Things you have allowed" help="Allowed once for this workspace, so Relay does not ask each time">
          <div className="ps-ctl">
            {data === undefined ? (
              <Empty>Reading…</Empty>
            ) : !data.answers.length ? (
              <span className="rl-muted">Nothing yet.</span>
            ) : (
              <Disclosure label={`Show ${data.answers.length}`} openLabel="Hide">
                <p className="ps-more rl-muted">Remove one and Relay asks again next time.</p>
                <div className="ps-list">
                  {data.answers.map((answer) => (
                    <div key={answer.key} className="ps-item">
                      <span className="k-grow">{answer.label}</span>
                      <span className="k-chip k-chip-quiet">{answer.value === 'allow' ? 'Allowed' : answer.value}</span>
                      <Button variant="link" onClick={() => void bridge.request('answers.remove', { key: answer.key })}>
                        Remove
                      </Button>
                    </div>
                  ))}
                </div>
              </Disclosure>
            )}
          </div>
        </FieldRow>
      </FieldRows>
    </div>
  );
}

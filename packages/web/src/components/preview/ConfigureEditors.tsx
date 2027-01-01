import type { Dispatch } from 'react';
import { Button, IconButton } from '../relay/Button';
import { Field, Input, Select, Textarea } from '../relay/Form';
import { BLANK_SERVICE, portProblems, type Draft, type ServiceDraft } from './config-form';

type Patch = Dispatch<Partial<Draft>>;

interface EditorProps {
  readonly draft: Draft;
  readonly onPatch: Patch;
}

/** The most services a preview runs (the contract's own limit). */
const SERVICES_MAX = 8;

function ServiceCard({ service, index, problem, only, onChange, onEntry, onRemove }: {
  readonly service: ServiceDraft;
  readonly index: number;
  readonly problem: string | null;
  readonly only: boolean;
  readonly onChange: (patch: Partial<ServiceDraft>) => void;
  readonly onEntry: () => void;
  readonly onRemove: () => void;
}) {
  const label = service.name === '' ? `service ${index + 1}` : service.name;
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-background p-3">
      <legend className="sr-only">{label}</legend>
      <div className="flex items-center gap-2">
        <Input code size="sm" className="w-32" aria-label="Service name" value={service.name} onChange={(event) => onChange({ name: event.target.value })} />
        <span className="flex-1" />
        <label className="small inline-flex items-center gap-1.5 text-muted-foreground">
          <input type="radio" name="entry" checked={service.entry} onChange={onEntry} />
          HTTP entry
        </label>
        <IconButton icon="trash-2" label={`Remove ${label}`} size="sm" disabled={only} onClick={onRemove} />
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Field label="Command"><Input code value={service.command} onChange={(event) => onChange({ command: event.target.value })} /></Field>
        <Field label="Port" hint="auto hands the service $PORT" {...(problem === null ? {} : { validation: problem })}>
          <Input code invalid={problem !== null} aria-label={`Port of ${label}`} value={service.port} onChange={(event) => onChange({ port: event.target.value })} />
        </Field>
        <Field label="Working dir"><Input code value={service.cwd} onChange={(event) => onChange({ cwd: event.target.value })} /></Field>
        <Field label="Env" hint="KEY=value, one per line"><Textarea code rows={2} value={service.env} onChange={(event) => onChange({ env: event.target.value })} /></Field>
      </div>
    </fieldset>
  );
}

/** The `web-process` editor: its services, each with a live port check against the ones before it. */
export function ProcessEditor({ draft, onPatch }: EditorProps) {
  const problems = portProblems(draft.services);
  const setService = (index: number, patch: Partial<ServiceDraft>) => onPatch({ services: draft.services.map((each, at) => (at === index ? { ...each, ...patch } : each)) });
  return (
    <section aria-label="Services" className="flex flex-col gap-3">
      <div className="flex items-center">
        <span className="relay-overline text-muted-foreground">Services</span>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" icon="plus" disabled={draft.services.length >= SERVICES_MAX} onClick={() => onPatch({ services: [...draft.services, BLANK_SERVICE] })}>Add service</Button>
      </div>
      {draft.services.map((service, index) => (
        <ServiceCard
          key={index}
          service={service}
          index={index}
          problem={problems[index] ?? null}
          only={draft.services.length === 1}
          onChange={(patch) => setService(index, patch)}
          onEntry={() => onPatch({ services: draft.services.map((each, at) => ({ ...each, entry: at === index })) })}
          onRemove={() => onPatch({ services: draft.services.filter((_, at) => at !== index) })}
        />
      ))}
    </section>
  );
}

export function ComposeEditor({ draft, onPatch }: EditorProps) {
  return (
    <div className="flex flex-col gap-3">
      <Field label="Compose file" hint="Relative to the checkout"><Input code value={draft.composeFile} onChange={(event) => onPatch({ composeFile: event.target.value })} /></Field>
      <Field label="Primary service" hint="The service the page is shown from (default: the first)"><Input code value={draft.primaryService} onChange={(event) => onPatch({ primaryService: event.target.value })} /></Field>
    </div>
  );
}

export function ConsoleEditor({ draft, onPatch }: EditorProps) {
  return (
    <div className="flex flex-col gap-3">
      <Field label="Name"><Input value={draft.consoleName} onChange={(event) => onPatch({ consoleName: event.target.value })} /></Field>
      <Field label="Command"><Input code value={draft.consoleCommand} onChange={(event) => onPatch({ consoleCommand: event.target.value })} /></Field>
      <Field label="Arguments" hint="Separated by spaces"><Input code value={draft.consoleArgs} onChange={(event) => onPatch({ consoleArgs: event.target.value })} /></Field>
      <Field label="Working dir"><Input code value={draft.consoleCwd} onChange={(event) => onPatch({ consoleCwd: event.target.value })} /></Field>
      <Field label="Env" hint="KEY=value, one per line"><Textarea code rows={3} value={draft.consoleEnv} onChange={(event) => onPatch({ consoleEnv: event.target.value })} /></Field>
    </div>
  );
}

export function ExternalEditor({ draft, onPatch }: EditorProps) {
  return (
    <div className="flex flex-col gap-3">
      <Field label="Integration"><Input code value={draft.integrationKey} onChange={(event) => onPatch({ integrationKey: event.target.value })} /></Field>
      <Field label="URL" hint="http:// or https://"><Input code value={draft.url} onChange={(event) => onPatch({ url: event.target.value })} /></Field>
      <Field label="Embed mode">
        <Select aria-label="Embed mode" value={draft.embedMode} onValueChange={(value) => onPatch({ embedMode: value === 'handoff' ? 'handoff' : 'iframe' })} options={[{ value: 'iframe', label: 'Show in a frame' }, { value: 'handoff', label: 'Open in a new tab' }]} />
      </Field>
    </div>
  );
}

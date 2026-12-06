import { Button } from '../Button';
import { Disclosure, SegControl, Select, Switch } from '../kit';
import { fullnessTone } from '../../../src/shared/limits';
import type { RunnerOptionView } from './Composer';

/**
 * Unified "Model, effort and memory" panel: agent + tool context, model radio rows, full-width Effort segmented control,
 * Thinking toggle (when supported), other runner options, memory bar, and Start fresh disclosure + action.
 */
export function OptionsPanel({
  agent,
  tool,
  options,
  onOption,
  tools,
  onTool,
  moving,
  memory,
  onFresh,
  busy,
  freshing,
}: {
  agent: string;
  tool?: string;
  options: RunnerOptionView[];
  onOption(optionId: string, value: string): void;
  tools?: ToolChoices;
  onTool?(runner: string, model: string | undefined): void;
  moving?: boolean;
  memory?: number;
  onFresh?(): void;
  busy?: boolean;
  freshing?: boolean;
}) {
  const onOff = (option: RunnerOptionView) => option.values.length === 2 && option.values.every((choice) => /^(on|off|true|false)$/i.test(choice.id));
  const isThinkingOption = (option: RunnerOptionView) => option.category === 'thought_level' || /thinking/i.test(option.label);
  const modelOption = options.find((option) => option.category === 'model');
  const effortOption = options.find((option) => option.category === 'effort' || (option.category === 'thought_level' && !onOff(option)));
  const restOptions = options.filter((option) => option !== modelOption && option !== effortOption);
  const memTone = memory !== undefined ? fullnessTone(memory) : '';
  return (
    <div className="k-mp">
      <div className="k-opts-head">
        <span className="k-av" aria-hidden="true">
          {agent.charAt(0).toUpperCase()}
        </span>
        <b>{agent}</b>
        {moving ? <span>switching…</span> : tool ? <span>on {tool}</span> : null}
      </div>
      {/* (another AI tool: the same chat carries on there, from Relay's notes of it; its models are then in Model) */}
      {tools && tools.choices.length > 1 && onTool ? (
        <div className="k-opt">
          <span className="k-opt-name">AI tool</span>
          <Select
            label="AI tool"
            value={tools.current}
            disabled={moving}
            onChange={(runner) => (runner === tools.current ? undefined : onTool(runner, tools.choices.find((choice) => choice.runner === runner)?.model))}
            options={tools.choices.map((choice) => ({ value: choice.runner, label: choice.label }))}
          />
        </div>
      ) : null}
      {modelOption ? (
        <>
          <div className="k-mp-lbl">Model</div>
          <div className="k-mp-list" role="radiogroup" aria-label="Model">
            {modelOption.values.map((choice) => {
              const selected = choice.id === modelOption.current;
              return (
                <button
                  key={choice.id}
                  type="button"
                  className="k-mrow"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => (selected ? undefined : onOption(modelOption.id, choice.id))}
                >
                  <span className="k-rad" aria-hidden="true" />
                  <span className="k-mrow-t">
                    <b>{choice.label}</b>
                  </span>
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      {effortOption ? (
        <>
          <div className="k-mp-lbl">Effort</div>
          <SegControl
            label={effortOption.label || 'Effort'}
            full
            value={effortOption.current ?? ''}
            options={effortOption.values.map((choice) => ({ value: choice.id, label: choice.label }))}
            onChange={(value) => (value === effortOption.current ? undefined : onOption(effortOption.id, value))}
          />
        </>
      ) : null}
      {restOptions.map((option) => {
        const thinking = isThinkingOption(option);
        const label = thinking ? 'Thinking' : option.label;
        if (onOff(option)) {
          const on = /^(on|true)$/i.test(option.current ?? '');
          const to = option.values.find((choice) => /^(on|true)$/i.test(choice.id) !== on)?.id ?? (on ? 'off' : 'on');
          return (
            <div key={option.id} className="k-mp-trow">
              <span className="k-mp-tt">
                <b>{label}</b>
                {thinking ? <span>{agent} thinks before it answers</span> : null}
              </span>
              <Switch on={on} label={label} onChange={() => onOption(option.id, to)} />
            </div>
          );
        }
        return (
          <div key={option.id} className="k-opt">
            <span className="k-opt-name">{label}</span>
            <Select label={label} value={option.current ?? ''} onChange={(value) => onOption(option.id, value)} options={option.values.map((choice) => ({ value: choice.id, label: choice.label }))} />
          </div>
        );
      })}
      {memory !== undefined ? (
        <>
          <div className="k-mp-lbl">Memory</div>
          <div className="k-mp-mem">
            <span className={`k-bar${memTone ? ` k-bar-${memTone}` : ''}`} role="img" aria-label={`${agent}’s memory: ${memory}% used`}>
              <i style={{ width: `${memory}%` }} />
            </span>
            <span className="k-mp-pct">{memory}%</span>
          </div>
          <Disclosure label="What happens when it fills">
            <p className="k-mp-explain">{agent} writes a hand-over note and carries on in a fresh conversation. Nothing you said is lost: it stays under Earlier chats.</p>
          </Disclosure>
          {onFresh ? (
            <div className="k-mp-actions">
              <Button size="sm" disabled={busy || freshing} title={`${agent} starts again with a summary of this conversation and the project as it stands. Nothing is lost from the thread.`} onClick={() => onFresh()}>
                {freshing ? 'Starting fresh…' : 'Start fresh'}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The AI tools a chat can move to in its picker, and the one it is on. */
export interface ToolChoices {
  current: string;
  choices: { runner: string; model?: string; label: string }[];
}

/**
 * What a chat's picker offers to move it to: the AI tool it is on, then every other AI tool set up (on Subscriptions),
 * in their order. Only tools are offered: which model a moved chat starts on is its agent's tier's to say (the runtime).
 * Until the chat says what it is on, or for an agent no longer on the team, there is nothing to offer.
 */
export function toolChoices(team: { runners: string[]; agents: { name: string }[] } | undefined, agentName: string, current: string | undefined): ToolChoices | undefined {
  if (!team || !current || !team.agents.some((candidate) => candidate.name === agentName)) {
    return undefined;
  }
  const runners = [current, ...team.runners.filter((runner) => runner !== current)];
  return { current, choices: runners.filter((runner, index) => runners.indexOf(runner) === index).map((runner) => ({ runner, label: runner })) };
}

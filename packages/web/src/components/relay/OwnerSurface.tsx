import {
  renderSurface,
  type RenderedSurface,
  type SurfaceAction,
  type SurfaceActionKind,
  type SurfaceRef,
  type SurfaceTone,
} from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { navigate, openSettings, projectHref, type ProjectScreen } from '../../layouts/nav';
import { describeSurface } from '../../transport/error';
import { cn } from '../../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { useAgentScope } from '../agent-scope';
import { Button, IconButton } from './Button';
import { Icon, type IconName } from './Icon';
import { CopyButton } from './CopyButton';

interface ToneStyle {
  readonly icon: IconName;
  readonly text: string;
  readonly border: string;
  readonly head: string;
  readonly wash: string;
  readonly role: 'status' | 'alert';
}

const TONE_STYLE: Readonly<Record<SurfaceTone, ToneStyle>> = {
  info: {
    icon: 'circle-alert',
    text: 'text-info',
    border: 'border-info/30',
    head: 'border-info/25 bg-info/10',
    wash: 'bg-info/10',
    role: 'status',
  },
  warning: {
    icon: 'triangle-alert',
    text: 'text-warning',
    border: 'border-warning/35',
    head: 'border-warning/25 bg-warning/10',
    wash: 'bg-warning/10',
    role: 'status',
  },
  destructive: {
    icon: 'octagon-x',
    text: 'text-destructive',
    border: 'border-destructive/35',
    head: 'border-destructive/25 bg-destructive/10',
    wash: 'bg-destructive/10',
    role: 'alert',
  },
};

type SurfaceVariant = 'card' | 'banner' | 'inline' | 'toast';

interface SurfaceActionHandlers {
  readonly sliceId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly playbookId?: string | undefined;
  readonly chatId?: string | undefined;
  readonly previewTarget?: string | undefined;
  readonly leadDraft?: string | undefined;
  readonly onOpenLogs?: (() => void) | undefined;
  readonly onRetry?: (() => unknown) | undefined;
  readonly onResume?: (() => unknown) | undefined;
  readonly onRunAgain?: (() => unknown) | undefined;
  readonly onApprove?: (() => unknown) | undefined;
  readonly onRequestChanges?: (() => unknown) | undefined;
  readonly onDismiss?: (() => void) | undefined;
}

interface UseSurfaceActionOptions extends SurfaceActionHandlers {
  readonly projectId?: string | undefined;
  readonly surface?: Pick<RenderedSurface, 'title' | 'body' | 'highlights'> | undefined;
}

const isRenderedSurface = (value: SurfaceRef | RenderedSurface): value is RenderedSurface =>
  'title' in value && 'actions' in value;

const resolveSurface = (
  source: { readonly surface: SurfaceRef | RenderedSurface; readonly failure?: never } | { readonly failure: unknown; readonly surface?: never },
): RenderedSurface => {
  if ('failure' in source && source.surface === undefined) return describeSurface(source.failure);
  return isRenderedSurface(source.surface) ? source.surface : renderSurface(source.surface);
};

function defaultLeadDraft(surface?: Pick<RenderedSurface, 'title' | 'body' | 'highlights'>): string {
  if (!surface) return 'Please help fix this issue.';
  return [
    `Please help with: ${surface.title}`,
    surface.body,
    ...(surface.highlights.length > 0 ? ['', ...surface.highlights] : []),
  ].join('\n');
}

const alwaysReady = () => true;
const hasProject = (_action: SurfaceAction, options: UseSurfaceActionOptions) => options.projectId !== undefined;

function logHandler(options: UseSurfaceActionOptions, scope: ReturnType<typeof useAgentScope>) {
  if (options.onOpenLogs) return options.onOpenLogs;
  if (scope.kind === 'project' && options.projectId !== undefined) {
    return () => navigateProject(options, 'preview', { sheet: 'logs' });
  }
  return undefined;
}

const ACTION_READY: Readonly<Record<SurfaceActionKind, (action: SurfaceAction, options: UseSurfaceActionOptions, scope: ReturnType<typeof useAgentScope>) => boolean>> = {
  open_subscriptions: alwaysReady,
  edit_workflow: alwaysReady,
  change_audit_model: alwaysReady,
  open_project_settings: (action, options) => action.target === 'connections' || options.projectId !== undefined,
  ask_lead: (_action, _options, scope) => scope.projectId !== undefined,
  open_slice: hasProject,
  open_release: hasProject,
  open_playbook: hasProject,
  open_checks: hasProject,
  open_preview: hasProject,
  open_logs: (_action, options, scope) => logHandler(options, scope) !== undefined,
  open_chat: hasProject,
  configure_preview: hasProject,
  retry: (_action, options) => options.onRetry !== undefined,
  resume: (_action, options) => options.onResume !== undefined,
  run_again: (_action, options) => options.onRunAgain !== undefined,
  approve: (_action, options) => options.onApprove !== undefined,
  request_changes: (_action, options) => options.onRequestChanges !== undefined,
  dismiss: (_action, options) => options.onDismiss !== undefined,
};

interface DispatchContext {
  readonly scope: ReturnType<typeof useAgentScope>;
  readonly options: UseSurfaceActionOptions;
  readonly runAsync: (result: unknown) => void;
}

const navigateProject = (
  options: UseSurfaceActionOptions,
  screen: ProjectScreen,
  params?: Readonly<Record<string, string | undefined>>,
) => {
  if (options.projectId !== undefined) navigate(projectHref(options.projectId, screen, params));
};

const ACTION_DISPATCH: Readonly<Record<SurfaceActionKind, (action: SurfaceAction, ctx: DispatchContext) => void>> = {
  ask_lead: (_action, { options, scope }) => scope.draftToAgent(options.leadDraft ?? defaultLeadDraft(options.surface)),
  open_slice: (_action, { options }) => navigateProject(options, 'work', { slice: options.sliceId }),
  open_release: (_action, { options }) => navigateProject(options, 'releases', { release: options.releaseId }),
  open_playbook: (_action, { options }) => navigateProject(options, 'lead', { run: options.playbookId }),
  open_checks: (_action, { options }) => navigateProject(options, 'work', { panel: 'checks' }),
  open_preview: (_action, { options }) => navigateProject(options, 'preview', { target: options.previewTarget }),
  open_logs: (_action, { options, scope }) => logHandler(options, scope)?.(),
  open_chat: (_action, { options }) => navigateProject(options, 'lead', { chat: options.chatId }),
  open_subscriptions: () => openSettings('subscriptions'),
  edit_workflow: () => openSettings('workflows'),
  change_audit_model: () => openSettings('general', 'lead'),
  open_project_settings: (action, { options }) => {
    if (action.target === 'connections') openSettings('subscriptions', 'registries');
    else navigateProject(options, 'settings', { tab: action.target });
  },
  configure_preview: (_action, { options, scope }) => {
    if (scope.kind === 'workspace') scope.draftToAgent('Please help configure Preview for this prototype.');
    else navigateProject(options, 'preview', { sheet: 'configure' });
  },
  retry: (_action, { options, runAsync }) => runAsync(options.onRetry?.()),
  resume: (_action, { options, runAsync }) => runAsync(options.onResume?.()),
  run_again: (_action, { options, runAsync }) => runAsync(options.onRunAgain?.()),
  approve: (_action, { options, runAsync }) => runAsync(options.onApprove?.()),
  request_changes: (_action, { options, runAsync }) => runAsync(options.onRequestChanges?.()),
  dismiss: (_action, { options }) => options.onDismiss?.(),
};

/** Shared dispatcher mapping every closed `SurfaceActionKind` to navigation, Lead handoff, or caller callbacks. */
export function useSurfaceAction(options: UseSurfaceActionOptions = {}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const mountedRef = useRef(true);
  const scope = useAgentScope(options.projectId);
  const latestRef = useRef({ options, scope });

  useEffect(() => {
    latestRef.current = { options, scope };
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runAsync = useCallback((result: unknown) => {
    if (!(result instanceof Promise)) return;
    setPending(true);
    setError(null);
    result.then(
      () => {
        if (mountedRef.current) setPending(false);
      },
      (failure: unknown) => {
        if (!mountedRef.current) return;
        setPending(false);
        setError(describeSurface(failure));
      },
    );
  }, []);

  /** `rejected` is the follow-up failure whose own action was clicked; the caller's Lead draft only describes the original surface. */
  const dispatch = useCallback((action: SurfaceAction, rejected?: RenderedSurface) => {
    setError(null);
    const { options: current, scope } = latestRef.current;
    const scoped = rejected ? { ...current, surface: rejected, leadDraft: undefined } : current;
    ACTION_DISPATCH[action.kind](action, { options: scoped, runAsync, scope });
  }, [runAsync]);

  const canRun = (action: SurfaceAction) => ACTION_READY[action.kind](action, options, scope);

  return { dispatch, canRun, pending, error };
}

export function TechnicalDetails({ details }: { readonly details: string }) {
  return (
    <Collapsible data-slot="surface-details" className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <CollapsibleTrigger className="group inline-flex min-h-7 items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground">
          <Icon name="chevron-right" size={14} className="transition-transform group-data-[state=open]:rotate-90" />
          Technical details
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent className="mt-1.5 flex min-w-0 flex-col gap-1.5 rounded-md border border-hairline bg-secondary/60 p-2">
        <div className="flex items-center justify-end">
          <CopyButton text={details} label="Copy technical details" />
        </div>
        <pre className="code m-0 max-h-64 overflow-auto text-muted-foreground whitespace-pre-wrap wrap-anywhere">
          {details}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

function SurfaceHighlights({ highlights }: { readonly highlights: readonly string[] }) {
  if (highlights.length === 0) return null;
  return (
    <pre
      data-slot="surface-highlights"
      className="code m-0 max-h-48 overflow-auto rounded-md border border-hairline bg-secondary/60 px-2.5 py-2 text-foreground whitespace-pre-wrap wrap-anywhere"
    >
      {highlights.join('\n')}
    </pre>
  );
}

export function SurfaceDetails({ highlights, details }: Pick<RenderedSurface, 'highlights' | 'details'>) {
  return <>
    <SurfaceHighlights highlights={highlights} />
    {details && <TechnicalDetails details={details} />}
  </>;
}

function SurfaceBadge({ badge, tone }: { readonly badge: string; readonly tone: SurfaceTone }) {
  const style = TONE_STYLE[tone];
  return (
    <span className={cn('inline-flex h-5 shrink-0 items-center rounded-sm border px-1.5 text-xs font-medium whitespace-nowrap', style.head, style.text)}>
      {badge}
    </span>
  );
}

function SurfaceActions({
  actions,
  dispatch,
  pending,
}: {
  readonly actions: readonly SurfaceAction[];
  readonly dispatch: (action: SurfaceAction) => void;
  readonly pending: boolean;
}) {
  const scope = useAgentScope();
  if (actions.length === 0) return null;
  return (
    <div data-slot="surface-actions" className="flex min-w-0 flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch max-md:[&>button]:w-full">
      {actions.map((action) => (
        <Button
          key={`${action.kind}:${action.target ?? ''}:${action.label}`}
          size="sm"
          variant={action.primary ? 'primary' : action.kind === 'dismiss' ? 'ghost' : 'outline'}
          disabled={pending}
          onClick={() => dispatch(action)}
        >
          {action.kind === 'ask_lead' ? action.label.replace('Lead', scope.recipient) : action.label}
        </Button>
      ))}
    </div>
  );
}

function SurfaceBody({
  resolved,
  dispatcher,
}: {
  readonly resolved: RenderedSurface;
  readonly dispatcher: ReturnType<typeof useSurfaceAction>;
}) {
  const scope = useAgentScope();
  const nextStep = scope.kind === 'workspace' ? resolved.nextStep?.replace(/(ask) Lead/gi, '$1 the agent') : resolved.nextStep;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="small m-0 text-foreground wrap-anywhere">{resolved.body}</p>
      {nextStep !== undefined && (
        <p className="small m-0 text-muted-foreground wrap-anywhere">{nextStep}</p>
      )}
      <SurfaceDetails highlights={resolved.highlights} details={resolved.details} />
      <SurfaceActions
        actions={resolved.actions.filter(dispatcher.canRun)}
        dispatch={dispatcher.dispatch}
        pending={dispatcher.pending}
      />
    </div>
  );
}

interface VariantFrameProps {
  readonly resolved: RenderedSurface;
  readonly style: ToneStyle;
  readonly body: ReactNode;
  readonly onDismiss?: (() => void) | undefined;
  readonly className?: string | undefined;
}

const variantAttrs = (variant: SurfaceVariant, resolved: RenderedSurface, style: ToneStyle) => ({
  role: style.role,
  'data-slot': 'owner-surface',
  'data-variant': variant,
  'data-tone': resolved.tone,
  'data-code': resolved.code,
});

function TitleHeading({ resolved, toast = false }: { readonly resolved: RenderedSurface; readonly toast?: boolean }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <strong className={cn(toast ? 'text-[13px] leading-[18px]' : 'text-[13px]', 'min-w-0 font-semibold text-foreground wrap-anywhere')}>
        {resolved.title}
      </strong>
      <SurfaceBadge badge={resolved.badge} tone={resolved.tone} />
    </div>
  );
}

function CardFrame({ resolved, style, body, className }: VariantFrameProps) {
  return (
    <section {...variantAttrs('card', resolved, style)} className={cn('min-w-0 shrink-0 overflow-hidden rounded-xl border bg-card tabular-nums', style.border, className)}>
      <div data-slot="card-head" data-tone={resolved.tone} className={cn('flex min-w-0 flex-wrap items-center gap-2 border-b px-3 py-2', style.head)}>
        <Icon name={style.icon} size={16} className={cn('shrink-0', style.text)} />
        <TitleHeading resolved={resolved} />
      </div>
      <div className="px-3 py-2.5">{body}</div>
    </section>
  );
}

function BannerFrame({ resolved, style, body, className }: VariantFrameProps) {
  return (
    <div {...variantAttrs('banner', resolved, style)} className={cn('flex min-h-11 shrink-0 items-start gap-2.5 border-b px-4 py-2.5 text-[13px]', style.head, className)}>
      <Icon name={style.icon} size={16} className={cn('mt-0.5 shrink-0', style.text)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <TitleHeading resolved={resolved} />
        {body}
      </div>
    </div>
  );
}

function InlineFrame({ resolved, style, body, className }: VariantFrameProps) {
  return (
    <div {...variantAttrs('inline', resolved, style)} className={cn('flex min-w-0 items-start gap-2.5 rounded-md border px-3 py-2.5 text-[13px]', style.border, style.wash, className)}>
      <Icon name={style.icon} size={16} className={cn('mt-0.5 shrink-0', style.text)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <TitleHeading resolved={resolved} />
        {body}
      </div>
    </div>
  );
}

function ToastFrame({ resolved, style, body, onDismiss, className }: VariantFrameProps) {
  const showDismissIcon = onDismiss !== undefined && !resolved.actions.some((action) => action.kind === 'dismiss');
  return (
    <div {...variantAttrs('toast', resolved, style)} className={cn('pointer-events-auto flex w-full min-w-0 items-start gap-2.5 rounded-md border border-raised-edge bg-composer p-3 shadow-window', className)}>
      <Icon name={style.icon} size={16} className={cn('mt-0.5 shrink-0', style.text)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <TitleHeading resolved={resolved} toast />
        {body}
      </div>
      {showDismissIcon && (
        <IconButton
          icon="x"
          size="sm"
          label="Dismiss notification"
          onClick={onDismiss}
          className="-mt-1 -mr-1 shrink-0 text-muted-foreground hover:text-foreground"
        />
      )}
    </div>
  );
}

const VARIANT_FRAMES: Readonly<Record<SurfaceVariant, (props: VariantFrameProps) => ReactNode>> = {
  card: CardFrame,
  banner: BannerFrame,
  inline: InlineFrame,
  toast: ToastFrame,
};

type OwnerSurfaceProps = (
  | { readonly surface: SurfaceRef | RenderedSurface; readonly failure?: never }
  | { readonly failure: unknown; readonly surface?: never }
) & SurfaceActionHandlers & {
  readonly variant?: SurfaceVariant;
  readonly actionsDisabled?: boolean;
  readonly prefix?: string;
  readonly projectId?: string;
  readonly className?: string;
};

/** Single canonical renderer for every owner-facing card, banner, inline notice, and toast. */
export function OwnerSurface(props: OwnerSurfaceProps) {
  const {
    variant = 'card',
    projectId,
    className,
    sliceId,
    releaseId,
    playbookId,
    chatId,
    previewTarget,
    leadDraft,
    onOpenLogs,
    onRetry,
    onResume,
    onRunAgain,
    onApprove,
    onRequestChanges,
    onDismiss,
  } = props;
  const surface = resolveSurface(props);
  const resolved = props.prefix ? {
    ...surface,
    title: surface.code === 'problem.something_went_wrong' ? props.prefix : `${props.prefix}: ${surface.title}`,
  } : surface;
  const style = TONE_STYLE[resolved.tone];
  const dispatcher = useSurfaceAction({
    surface: resolved,
    projectId,
    sliceId,
    releaseId,
    playbookId,
    chatId,
    previewTarget,
    leadDraft,
    onOpenLogs,
    onRetry,
    onResume,
    onRunAgain,
    onApprove,
    onRequestChanges,
    onDismiss,
  });
  const rejected = dispatcher.error;
  const Frame = VARIANT_FRAMES[variant];
  return (
    <Frame
      resolved={resolved}
      style={style}
      body={<>
        <SurfaceBody resolved={resolved} dispatcher={{ ...dispatcher, pending: dispatcher.pending || !!props.actionsDisabled }} />
        {rejected && (
          <InlineFrame
            resolved={rejected}
            style={TONE_STYLE[rejected.tone]}
            className="mt-2"
            body={(
              <SurfaceBody
                resolved={rejected}
                dispatcher={{ ...dispatcher, dispatch: (action) => dispatcher.dispatch(action, rejected) }}
              />
            )}
          />
        )}
      </>}
      onDismiss={onDismiss}
      className={className}
    />
  );
}

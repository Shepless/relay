// Direct Docker Compose previews for installs with no `relay-docker` sidecar. It wraps the sidecar's own `Previews`, so
// worktree vetting and `relay.preview*` label enforcement have one implementation on both paths; only the way Docker is
// reached differs, and every refusal is re-thrown as the `PreviewError` the preview adapters answer with.
import { commandRunner, type RunCommand } from '../updater/commands';
import { Previews, type PreviewDeps, type StartRequest } from '../updater/previews';
import { Refusal } from '../updater/workspace';
import { PreviewError } from './errors';

/** The only variables Docker and Compose see: Relay's own secrets (`RELAY_*`) never reach a recipe or Dockerfile. */
const DOCKER_ENV_KEYS = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR'] as const;

/** The environment Docker and Compose see: `env` less everything but {@link DOCKER_ENV_KEYS}. */
export function dockerEnvOf(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const minimal: NodeJS.ProcessEnv = {};
  for (const key of DOCKER_ENV_KEYS) if (env[key] !== undefined) minimal[key] = env[key];
  return minimal;
}

/** A `RunCommand` whose commands see only the minimal Docker environment drawn from `env`. */
export function dockerRunner(env: NodeJS.ProcessEnv = process.env): RunCommand {
  return commandRunner(dockerEnvOf(env));
}

export interface LocalComposeOptions extends Omit<PreviewDeps, 'run' | 'host'> {
  /** Whether Docker and Compose are usable on this host; checked before every start. */
  readonly isReady: () => boolean | Promise<boolean>;
  readonly run?: RunCommand;
  readonly host?: string;
}

type Preview = Awaited<ReturnType<Previews['status']>>;

const CODES = { 400: 'invalid', 403: 'invalid', 404: 'notFound', 409: 'conflict' } as const;

export class LocalComposeBackend {
  private readonly previews: Previews;

  constructor(private readonly options: LocalComposeOptions) {
    this.previews = new Previews({
      run: options.run ?? dockerRunner(),
      projectPath: options.projectPath,
      worktreesRoot: options.worktreesRoot,
      host: options.host ?? '127.0.0.1',
    });
  }

  async start(projectId: string, request: StartRequest): Promise<Preview> {
    if (!(await this.options.isReady())) {
      throw new PreviewError('failed', 'Docker with Compose is not available on this host. Install Docker, start it, and make sure `docker compose` works, then start the preview again.');
    }
    return this.guard(() => this.previews.start(projectId, request));
  }

  stop(projectId: string): Promise<Preview> {
    return this.guard(() => this.previews.stop(projectId));
  }

  refresh(projectId: string): Promise<Preview> {
    return this.guard(() => this.previews.refresh(projectId));
  }

  restartService(projectId: string, service: string): Promise<Preview> {
    return this.guard(() => this.previews.restartService(projectId, service));
  }

  status(projectId: string): Promise<Preview> {
    return this.guard(() => this.previews.status(projectId));
  }

  logs(projectId: string, service: string | null, lines: number): Promise<{ lines: string[] }> {
    return this.guard(() => this.previews.logs(projectId, service, lines));
  }

  exec(projectId: string, containerId: string, command: string): Promise<{ exitCode: number; output: string }> {
    return this.guard(() => this.previews.exec(projectId, containerId, command));
  }

  /** Refusals keep their meaning; any other failure (Docker missing or erroring) is a `failed` preview call. */
  private async guard<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof PreviewError) throw error;
      if (error instanceof Refusal) throw new PreviewError(CODES[error.status], error.message);
      throw new PreviewError('failed', `Docker could not run the preview: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

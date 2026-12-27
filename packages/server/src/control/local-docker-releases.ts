// Release image build/push jobs for installs with no `relay-docker` sidecar. It wraps the sidecar's own `ReleaseJobs`,
// so project vetting, idempotent attach and credential scrubbing have one implementation on both paths; only the way
// Docker is reached differs: with the minimal Docker environment, never Relay's own `RELAY_*` secrets.
import type { ReleaseJobOutput } from '@relay-v3/contract';
import { commandRunner, commandSpawner } from '../updater/commands';
import { sweepDockerConfigs } from '../updater/registry';
import { ReleaseJobs, sweepReleaseSources, type JobCommands, type ReleaseJobDeps } from '../updater/release-jobs';
import { Refusal } from '../updater/workspace';
import { CodedError } from '../ws/project-served';
import { dockerEnvOf } from '../previews/local-compose';
import { dockerEndpointOf, type DockerEndpointSource } from './docker-endpoint';
import { releaseJobOf, type UpdaterClient } from './server-ops';

const CODES = { 400: 'invalid', 403: 'invalid', 404: 'notFound', 409: 'conflict' } as const;

type ReleaseJobsApi = Pick<UpdaterClient, 'startReleaseJob' | 'pollReleaseJob' | 'cancelReleaseJob'>;
export type LocalDockerReleasesOptions = Omit<ReleaseJobDeps, 'run' | 'spawn'> & {
  readonly env?: NodeJS.ProcessEnv;
  /** The daemon to use, asked for once at each job's start; the active one of `env` by default. */
  readonly endpoint?: DockerEndpointSource;
};

const commandsOf = (env: NodeJS.ProcessEnv): JobCommands => {
  const docker = dockerEnvOf(env);
  return { run: commandRunner(docker), spawn: commandSpawner(docker) };
};

export class LocalDockerReleases implements ReleaseJobsApi {
  private constructor(
    private readonly jobs: ReleaseJobs,
    private readonly endpoint: DockerEndpointSource,
  ) {}

  /** Credentials and source folders a hard-killed server left behind are removed before any job can write new ones. */
  static async boot({ env = process.env, endpoint = dockerEndpointOf(env), ...deps }: LocalDockerReleasesOptions): Promise<LocalDockerReleases> {
    await Promise.all([sweepDockerConfigs(), sweepReleaseSources()]);
    return new LocalDockerReleases(new ReleaseJobs({ ...deps, ...commandsOf(env) }), endpoint);
  }

  async startReleaseJob(projectId: string, request: Parameters<ReleaseJobsApi['startReleaseJob']>[1]): Promise<ReleaseJobOutput> {
    const { auth, ...body } = request;
    return this.guard(async () => {
      const { env, remote } = await this.endpoint();
      // the private `DOCKER_CONFIG` holds no contexts, so Docker would silently use the default daemon instead
      if (auth !== undefined && remote !== null) {
        throw new CodedError('conflict', `Authenticated release jobs need a local Docker daemon, but the active Docker context points at ${remote}. Switch to a local context and try again, or restart Relay with DOCKER_HOST set.`);
      }
      return releaseJobOf({ job: (await this.jobs.start(projectId, body, auth, commandsOf(env))).job });
    });
  }

  pollReleaseJob(projectId: string, jobId: string): Promise<ReleaseJobOutput> {
    return this.guard(async () => releaseJobOf({ job: this.jobs.get(projectId, jobId) }));
  }

  cancelReleaseJob(projectId: string, jobId: string): Promise<ReleaseJobOutput> {
    return this.guard(async () => releaseJobOf({ job: this.jobs.cancel(projectId, jobId) }));
  }

  /** Cancels the running jobs so no Docker command outlives the server, and waits for their folders to be removed. */
  shutdown(): Promise<void> {
    return this.jobs.shutdown();
  }

  /** Refusals keep their meaning; any other failure (Docker missing or erroring) is a `failed` call. */
  private async guard<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof CodedError) throw error;
      if (error instanceof Refusal) throw new CodedError(CODES[error.status], error.message);
      throw new CodedError('failed', `Docker could not run the release job: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

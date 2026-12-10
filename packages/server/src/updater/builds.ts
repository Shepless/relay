// Docker image builds delegated by the Relay server, which has no Docker socket: a project's Dockerfile, built from
// its own checkout into an image named for that project. Only `node:*` modules may be imported here.
import { must, type RunCommand } from './commands';
import { checkoutOf, insideCheckout, Refusal, type ProjectPath } from './workspace';

const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const BUILD_MS = 30 * 60_000;

/** Builds `<checkout>/<dockerfile>` as `relay-build/<project>:<tag>` and answers with the image name and build log. */
export async function buildImage(
  run: RunCommand,
  projectPath: ProjectPath,
  projectId: string,
  request: { dockerfile?: unknown; tag?: unknown },
): Promise<{ image: string; output: string }> {
  const checkout = checkoutOf(projectPath, projectId);
  const dockerfile = insideCheckout(checkout, typeof request.dockerfile === 'string' ? request.dockerfile : 'Dockerfile');
  if (typeof request.tag !== 'string' || !TAG.test(request.tag)) throw new Refusal(400, 'A valid image tag is required');
  const image = `relay-build/${projectId.toLowerCase()}:${request.tag}`;
  const output = await must(run, 'docker', ['build', '-f', dockerfile, '-t', image, checkout], BUILD_MS);
  return { image, output };
}

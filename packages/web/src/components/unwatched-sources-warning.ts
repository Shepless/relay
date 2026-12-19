const PATH_LIMIT = 3;

export function unwatchedSourcesWarning(label: string, paths: readonly string[]): string {
  const extra = paths.length - PATH_LIMIT;
  const list = paths.slice(0, PATH_LIMIT).join(', ') + (extra > 0 ? ` and ${extra} more` : '');
  const [verb, target] = paths.length === 1 ? ["isn't", 'it'] : ["aren't", 'any of them'];
  return `${label} copies ${list}, which ${verb} in its rebuild paths, so a change to ${target} won't rebuild this image.`;
}

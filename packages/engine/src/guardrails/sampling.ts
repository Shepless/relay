export const DEFAULT_MAX_FILES = 25_000;

type Folder = { depth: number; files: string[]; children: Map<string, Folder> };

function folder(depth: number): Folder {
  return { depth, files: [], children: new Map() };
}

function buildFolders(paths: readonly string[]) {
  const root = folder(0);
  const folders = [root];
  for (const path of paths) {
    const parts = path.split('/');
    let parent = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i]!;
      let child = parent.children.get(name);
      if (!child) {
        child = folder(i + 1);
        parent.children.set(name, child);
        folders.push(child);
      }
      parent = child;
    }
    parent.files.push(path);
  }
  return { root, folders };
}

/** Keep input order within each folder. Take one own file then one from each
 * sorted child per round, applying the same order at every depth. */
export function spreadAcrossFolders(paths: readonly string[], onInspect?: (depth: number) => void): string[] {
  const { root, folders } = buildFolders(paths);
  // Parents were created first. Drain children bottom up and release their queues.
  while (folders.length) {
    const node = folders.pop()!;
    if (!node.children.size) continue;
    const active = node.files.length ? [node.files] : [];
    for (const name of [...node.children.keys()].sort()) active.push(node.children.get(name)!.files);
    node.children.clear();
    if (active.length === 1) {
      node.files = active[0]!;
      continue;
    }
    node.files = [];
    // Compact the next round in place. Each queue visit emits exactly one file.
    for (let index = 0; active.length; index++) {
      let kept = 0;
      for (const queue of active) {
        onInspect?.(node.depth);
        node.files.push(queue[index]!);
        if (queue.length > index + 1) active[kept++] = queue;
      }
      active.length = kept;
    }
  }
  return root.files;
}

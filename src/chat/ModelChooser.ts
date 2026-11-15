import * as vscode from 'vscode';

import { buildCatalog, ModelOption } from './ModelCatalog';

export type { ModelOption } from './ModelCatalog';

type Step<T> = vscode.QuickPickItem & { value: T };

/** One step of the chooser: resolves to the picked value, 'back', or undefined (cancelled). */
function step<T>(title: string, placeholder: string, items: Step<T>[], canGoBack: boolean): Promise<T | 'back' | undefined> {
  return new Promise(resolve => {
    const qp = vscode.window.createQuickPick<Step<T>>();
    qp.title = title;
    qp.placeholder = placeholder;
    qp.items = items;
    qp.buttons = canGoBack ? [vscode.QuickInputButtons.Back] : [];
    let done = false;
    const finish = (v: T | 'back' | undefined) => { if (!done) { done = true; resolve(v); qp.dispose(); } };
    qp.onDidTriggerButton(() => finish('back'));
    qp.onDidAccept(() => finish(qp.selectedItems[0]?.value));
    qp.onDidHide(() => finish(undefined));
    qp.show();
  });
}

/**
 * Provider → model → version chooser over an agent's models. Steps with a
 * single choice are skipped. Resolves to the chosen model id.
 */
export async function chooseModel(agentName: string, options: ModelOption[], current?: string): Promise<string | undefined> {
  const catalog = buildCatalog(options);
  const mark = (on: boolean) => (on ? '$(check) ' : '');
  const cur = catalog.find(e => e.id === current);
  const uniq = (xs: string[]) => [...new Set(xs)];
  const heading = `Model for ${agentName}`;

  let level = 0;
  let provider: string | undefined;
  let family: string | undefined;
  for (;;) {
    if (level === 0) {
      const providers = uniq(catalog.map(e => e.provider));
      if (providers.length === 1) { provider = providers[0]; level = 1; continue; }
      const r = await step(heading, 'Provider', providers.map(p => ({
        label: mark(cur?.provider === p) + p, description: `${catalog.filter(e => e.provider === p).length} models`, value: p,
      })), false);
      if (r === undefined || r === 'back') { return undefined; }
      provider = r; level = 1;
    } else if (level === 1) {
      const families = uniq(catalog.filter(e => e.provider === provider).map(e => e.family));
      const canBack = uniq(catalog.map(e => e.provider)).length > 1;
      if (families.length === 1) { family = families[0]; level = 2; continue; }
      const r = await step(`${heading} · ${provider}`, 'Model', families.map(f => ({
        label: mark(cur?.provider === provider && cur?.family === f) + f, value: f,
      })), canBack);
      if (r === undefined) { return undefined; }
      if (r === 'back') { level = 0; continue; }
      family = r; level = 2;
    } else {
      const versions = catalog.filter(e => e.provider === provider && e.family === family);
      if (versions.length === 1) { return versions[0].id; }
      const r = await step(`${heading} · ${provider} · ${family}`, 'Version', versions.map(e => ({
        label: mark(e.id === current) + e.version, description: e.name !== e.version ? e.name : undefined, detail: e.description, value: e.id,
      })), true);
      if (r === undefined) { return undefined; }
      if (r === 'back') {
        const families = uniq(catalog.filter(e => e.provider === provider).map(e => e.family));
        level = families.length > 1 ? 1 : 0;
        if (level === 0 && uniq(catalog.map(e => e.provider)).length === 1) { return undefined; }
        continue;
      }
      return r;
    }
  }
}

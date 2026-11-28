import type * as vscode from 'vscode';
import { createPlan } from '../plan/PlanService';
import type { Runtime } from '../runtime/Runtime';
import { vscodeHostEnv } from './hostEnv';

/** The plan, in the VS Code extension: src/plan/PlanService.ts with VS Code's folder, state and dialogs (src/host/hostEnv.ts). */
export function planHost(context: vscode.ExtensionContext, runtime: Runtime, changed: () => void, openChat: (sessionId: string) => void) {
  return createPlan(vscodeHostEnv(context, openChat), runtime, changed);
}

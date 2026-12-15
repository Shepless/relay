// The runtime schemas of a subscription and what browsing for one answers, each checked against its type in
// `../subscriptions` so the two can never drift.
import {
  ACP_OPTION_CATEGORIES,
  QUOTA_UNITS,
  SUBSCRIPTION_AUTH_PHASES,
  SUBSCRIPTION_STATUSES,
  TOOL_BRIDGES,
  UPDATE_KINDS,
  type LaunchConfig,
  type RegistryAgent,
  type Subscription,
  type SubscriptionAuthFlow,
  type SubscriptionAuthInteraction,
  type SubscriptionPreset,
} from '../subscriptions';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, record, string, type Schema } from '../schema';
import { name, runner, timestamp } from './common';

const text = nullable(string());

export const launchConfigSchema: Schema<LaunchConfig> = object({ command: name, args: array(string()), env: record(string()) });

const optionValue = object({ id: name, label: string() });
const updateKind = oneOf(UPDATE_KINDS);
export const toolBridgeSchema = oneOf(TOOL_BRIDGES);

const quotaWindow = object({
  id: name,
  label: string(),
  scope: text,
  usedPercent: number({ min: 0 }),
  resetsAt: nullable(timestamp),
  status: text,
  polledAt: timestamp,
  usedValue: optional(nullable(number({ min: 0 }))),
  limitValue: optional(nullable(number({ min: 0 }))),
  unit: optional(oneOf(QUOTA_UNITS)),
  unlimited: optional(boolean()),
  note: optional(text),
});

const subscriptionSecretHint = object({
  envKey: name,
  hint: name,
  updatedAt: timestamp,
});

const subscriptionAuthInteraction: Schema<SubscriptionAuthInteraction> = discriminated(
  'kind',
  object({ kind: literal('browser_code'), url: name, prompt: string(), inputLabel: name, secretInput: boolean() }),
  object({ kind: literal('device_code'), url: name, code: name, prompt: string(), expiresAt: nullable(timestamp) }),
  object({ kind: literal('command'), command: name, prompt: string() }),
);

export const subscriptionAuthFlowSchema: Schema<SubscriptionAuthFlow> = object({
  phase: oneOf(SUBSCRIPTION_AUTH_PHASES),
  methodId: name,
  interaction: nullable(subscriptionAuthInteraction),
  message: text,
  startedAt: timestamp,
  expiresAt: timestamp,
});

// `id` stays any name until migration `004` gives migrated `<runner>:<label>` rows a slug id
export const subscriptionSchema: Schema<Subscription> = object({
  id: name,
  label: string(),
  providerKey: runner,
  launch: launchConfigSchema,
  status: oneOf(SUBSCRIPTION_STATUSES),
  lastError: text,
  lastProbedAt: nullable(timestamp),
  auth: object({
    signedIn: boolean(),
    account: nullable(object({ label: text, email: text, plan: text })),
    signInCommand: text,
    authMethods: array(object({ id: name, name: string(), description: text })),
    secretHints: optional(array(subscriptionSecretHint)),
    authFlow: optional(nullable(subscriptionAuthFlowSchema)),
  }),
  capabilities: object({
    loadSession: boolean(),
    resumeSession: boolean(),
    closeSession: boolean(),
    images: boolean(),
    steer: boolean(),
    additionalDirectories: boolean(),
  }),
  options: array(object({ id: name, category: oneOf(ACP_OPTION_CATEGORIES), label: string(), current: text, values: array(optionValue) })),
  models: array(optionValue),
  version: object({
    current: text,
    available: text,
    packageName: text,
    updateKind,
    trying: text,
    note: nullable(object({ text: string(), bad: boolean(), undo: text })),
  }),
  quotaWindows: array(quotaWindow),
  toolBridge: optional(toolBridgeSchema),
});

export const subscriptionPresetSchema: Schema<SubscriptionPreset> = object({
  id: runner,
  label: string(),
  providerKey: runner,
  description: string(),
  launch: launchConfigSchema,
  signInCommand: text,
  installed: boolean(),
});

export const registryAgentSchema: Schema<RegistryAgent> = object({
  id: name,
  name: string(),
  description: string(),
  website: text,
  launch: nullable(launchConfigSchema),
  version: text,
  packageName: text,
  updateKind,
});

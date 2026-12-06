import { z } from 'zod';
import { knowledgeMapSchema, topicEditSchema, topicLinkSchema } from '../knowledge';
import { subscriptionSchema } from '../subscriptions';
import { EDIT_SCOPES, agentEditSchema, agentSaveSchema, teamSchema } from '../team';

/** The last of the host's requests (spread back in order into `hostRequests`): tests, knowledge, the AI tools and the team. */
export const libraryRequests = {
  /** Settings › Tests: the project's full test run against its budget (its last timed run). */
  'host.tests.get': {
    params: z.object({}),
    result: z.object({
      last: z.object({ id: z.string(), project: z.string(), command: z.string(), startedAt: z.number(), endedAt: z.number().nullable(), passed: z.number().nullable(), failed: z.number().nullable(), slowest: z.array(z.object({ name: z.string(), ms: z.number() })) }).nullable(),
      budgetMinutes: z.number(),
      command: z.string().nullable(),
      over: z.boolean(),
    }),
  },
  /** Changes the project's budget for its full test run (minutes) or its test command. */
  'host.tests.set': { params: z.object({ fullRunBudget: z.number().int().min(1).max(60).optional(), command: z.string().max(500).optional() }), result: z.object({}) },
  /** The owner's answer to the one-time "Set up tests for this project": a Side Request that sets them up, or never asked again. */
  'host.plan.setUpTests': { params: z.object({ answer: z.enum(['add', 'not_now']) }), result: z.object({ problem: z.string().nullable() }) },
  // The new core's baseline, from the note that says nothing builds (the plan's `core.need`): run it again, or have it put right by a slice
  'host.plan.baseline': { params: z.object({ do: z.enum(['run', 'fix']) }), result: z.object({ problem: z.string().nullable() }) },
  /** "Let Lead re-plan the slice": its check and its builder could not settle it after two rounds; Lead rewrites its plan, and it is built again from it. */
  'host.plan.replanWithLead': { params: z.object({ specPath: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** The owner settles a failure that was theirs to settle (switch back to the branch, allow the tests); then it is tried again. */
  'host.plan.settleFailure': { params: z.object({ milestoneId: z.string().optional(), specPath: z.string().optional(), action: z.enum(['switch', 'allow']) }), result: z.object({ problem: z.string().nullable() }) },
  'host.plan.commitFirst': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Asks the user for the command that runs the project's tests, and saves it in the project's .relay/rules.md. */
  'host.plan.setCheck': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Ticks a slice off as done in its milestone's list, or back on. */
  'host.plan.tick': { params: z.object({ specPath: z.string().min(1), checked: z.boolean() }), result: z.object({ problem: z.string().nullable() }) },
  /** Has a milestone broken into slices by the agent in charge. */
  'host.plan.milestone': { params: z.object({ id: z.string().min(1), title: z.string() }), result: z.object({ problem: z.string().nullable() }) },
  /** Starts a roadmap for a project that has none. */
  'host.plan.roadmap': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  'host.team.map': { params: z.object({ name: z.string().optional() }), result: z.object({}) },
  /** Opens a roadmap file, a spec or a job report from the project's .relay folder. */
  'host.plan.open': { params: z.object({ path: z.string().min(1) }), result: z.object({}) },
  /** A slice's spec, as text, to be read where it is agreed. */
  'host.plan.spec': { params: z.object({ path: z.string().min(1) }), result: z.object({ text: z.string().nullable() }) },
  /** The project's knowledge topics, with their health and how much use each gets. */
  'host.knowledge.get': { params: z.object({}), result: knowledgeMapSchema },
  /** Checks every topic's health again now. No model is used. */
  'host.knowledge.check': { params: z.object({}), result: z.object({}) },
  /** Starts a quick check or deep research of a topic now, whatever the limits on doing so automatically. */
  'host.knowledge.refresh': { params: z.object({ name: z.string().min(1), kind: z.enum(['quick', 'deep']) }), result: z.object({ problem: z.string().nullable() }) },
  /** Opens the settings for how knowledge is kept up to date. */
  'host.knowledge.settings': { params: z.object({}), result: z.object({}) },
  /** Opens a topic's page: what it is, when agents get it, how it is kept up, and its files. */
  'host.openTopic': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** A topic's settings and files, for its page. */
  'host.knowledge.read': { params: z.object({ name: z.string().min(1) }), result: z.object({ problem: z.string().nullable(), topic: topicEditSchema.optional() }) },
  'host.knowledge.save': { params: z.object({ name: z.string().min(1), settings: topicEditSchema.shape.settings }), result: z.object({ problem: z.string().nullable() }) },
  /** Where the links in one of a topic's files go: the web, another file of the topic, a file of the project, or nowhere (it is missing). */
  'host.knowledge.links': { params: z.object({ name: z.string().min(1), rel: z.string().min(1), hrefs: z.array(z.string()).max(500) }), result: z.object({ links: z.array(topicLinkSchema) }) },
  /** Opens one of a topic's files in the editor, to be written like any other file. */
  'host.knowledge.openFile': { params: z.object({ name: z.string().min(1), rel: z.string().min(1) }), result: z.object({}) },
  /** Adds a file to a topic, after asking what it is about, and opens it. */
  'host.knowledge.addFile': { params: z.object({ name: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Deletes a topic, after asking. Its folder goes to the system's bin, so it can be got back. */
  'host.knowledge.remove': { params: z.object({ name: z.string().min(1) }), result: z.object({ removed: z.boolean() }) },
  /** Makes a new topic in this project, after asking its name. */
  /** Asks for a new topic's name and what it covers, and makes it. `name`: the topic made, or null when it was not. */
  'host.knowledge.create': { params: z.object({}), result: z.object({ name: z.string().nullable() }) },
  /** Gives a topic's essentials to every agent, or stops doing so. */
  'host.knowledge.everyone': { params: z.object({ name: z.string().min(1), on: z.boolean() }), result: z.object({}) },
  /** Opens a topic's front page in the editor. */
  'host.knowledge.open': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** The AI tools that are set up, with their usage, models and who runs on them. */
  'host.subs.get': { params: z.object({}), result: z.array(subscriptionSchema) },
  /** Asks every AI tool again what models it offers. Costs none of their allowance. */
  'host.subs.readModels': { params: z.object({ name: z.string().optional() }), result: z.object({}) },
  /** Moves an AI tool to another version (the listed one when none is given; "latest" for always the newest). The version is tried first; the setting changes only if it starts. */
  'host.subs.update': { params: z.object({ name: z.string().min(1), version: z.string().optional() }), result: z.object({}) },
  /** Adds an AI tool: asks which (from the public list of tools, or a command of the user's own) in VS Code's own pickers. */
  'host.subs.add': { params: z.object({}), result: z.object({ problem: z.string().nullable() }) },
  /** Removes an AI tool, after asking. */
  'host.subs.remove': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** Opens the setting that holds the AI tools' commands. */
  'host.subs.edit': { params: z.object({}), result: z.object({}) },
  /** Opens a terminal on the tool's own sign-in. */
  'host.subs.signIn': { params: z.object({ name: z.string().min(1) }), result: z.object({}) },
  /** The team: every agent, what it runs on, who it may give work to, where it comes from. */
  'host.team.get': { params: z.object({}), result: teamSchema },
  /** One global agent's file, for the editor. `problem` says why it cannot be edited. */
  'host.team.read': { params: z.object({ name: z.string().min(1), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({ problem: z.string().nullable(), edit: agentEditSchema.optional() }) },
  'host.team.save': { params: agentSaveSchema, result: z.object({ problem: z.string().nullable() }) },
  /** Removes a global agent that is not built in. */
  'host.team.remove': { params: z.object({ name: z.string().min(1), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({ problem: z.string().nullable() }) },
  /** Puts a built-in agent back to the file Relay ships. */
  'host.team.reset': { params: z.object({ name: z.string().min(1) }), result: z.object({ problem: z.string().nullable() }) },
  /** Opens the agent editor in a tab: an existing global agent, or a new one. */
  'host.openAgent': { params: z.object({ name: z.string().optional(), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({}) },
  /** Opens an agent's file itself in the editor. */
  'host.team.openFile': { params: z.object({ name: z.string().min(1), scope: z.enum(EDIT_SCOPES).optional() }), result: z.object({}) },
} as const;

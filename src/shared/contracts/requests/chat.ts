import { z } from 'zod';
import { questionAnswerSchema, uploadedFileRefSchema } from '../items';
import { itemSchema, sessionSchema, turnSchema } from '../journal';
import { sessionId, sessionOnly, agentInfoSchema } from './shared';

export const chatRequests = {
  'agents.list': {
    params: z.object({}),
    result: z.array(agentInfoSchema),
  },
  'sessions.list': {
    params: z.object({}),
    result: z.array(sessionSchema),
  },
  /**
   * The project's own chat with the agent in charge: the one permanent conversation of the project in `cwd`, made
   * now when there is none yet (its agent starts with the owner's first message). `agentName`: the agent in charge
   * as the asker knows it; left out, the team's.
   */
  'project.chat': { params: z.object({ cwd: z.string().min(1), agentName: z.string().min(1).optional() }), result: sessionSchema },
  /**
   * "Chat with it": a chat with one agent alone, in `cwd`, opened at once with its agent not started (the owner's
   * first message starts it). One made this way that was never written in is given again, not a second empty one.
   */
  'agent.chat': { params: z.object({ agentName: z.string().min(1), cwd: z.string().min(1) }), result: sessionSchema },
  /**
   * A chat: its session, its turns and its items. With `afterUpdatedAt` (the newest `updatedAt` among the items the
   * asker already has), only the items written at or since then: an open chat catches up without the rest. `total`
   * is how many items the chat has and the sum of their revisions, always of the whole chat: an asker whose own copy
   * does not add up to it has missed something, and asks again without `afterUpdatedAt`. `slim`: steps as the app's
   * chat draws them, without what each tool was given and gave back (`slimItem`).
   */
  'session.transcript': {
    params: z.object({ sessionId, afterOrdinal: z.number().int().optional(), afterUpdatedAt: z.number().optional(), slim: z.boolean().optional() }),
    result: z.object({ session: sessionSchema, turns: z.array(turnSchema), items: z.array(itemSchema), draft: z.string(), total: z.object({ items: z.number(), revisions: z.number() }) }),
  },
  /** One item of a chat, by its id (a question's id is its item's): for reading one thing without the whole chat. */
  'session.item': { params: z.object({ sessionId, itemId: z.string().min(1) }), result: itemSchema },
  /** Starts a chat with an agent in a folder. */
  'session.open': {
    /** `model` and `effort` are for a plain chat with an AI tool: an agent's chat takes them from its file. */
    params: z.object({ agentName: z.string().min(1), cwd: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }),
    result: sessionSchema,
  },
  /**
   * Starts a chat with the owner's first message in it. Answers as soon as the chat and the message are written
   * (the session is `starting`, the turn `queued`); its agent is started behind that, and the message is sent the
   * moment it is live. A start that fails is said on that turn, and the message is kept.
   */
  'session.start': {
    params: z.object({
      agentName: z.string().min(1),
      cwd: z.string().min(1),
      model: z.string().optional(),
      effort: z.string().optional(),
      text: z.string(),
      images: z.array(z.object({ mimeType: z.string(), data: z.string() })).optional(),
      files: z.array(uploadedFileRefSchema).max(20).optional(),
    }),
    result: sessionSchema,
  },
  /**
   * The user's message. Runs at once, or is queued behind the running turn. To a chat whose agent was closed, or is
   * still being started, it is written at once and sent when the agent is live.
   */
  'session.send': {
    params: z.object({
      sessionId,
      text: z.string(),
      images: z.array(z.object({ mimeType: z.string(), data: z.string() })).optional(),
      /** Files attached to the message, by where they are on disk: the agent is given each as a link to read. */
      files: z.array(uploadedFileRefSchema).max(20).optional(),
    }),
    result: turnSchema,
  },
  /** Interrupts a working agent with a message: it stops where it is, reads the message next, and carries on with its task. */
  'session.interrupt': { params: z.object({ sessionId, text: z.string(), images: z.array(z.object({ mimeType: z.string(), data: z.string() })).optional(), files: z.array(uploadedFileRefSchema).max(20).optional() }), result: turnSchema },
  'session.stop': { params: sessionOnly, result: z.object({ stopped: z.boolean() }) },
  /**
   * Takes back a message of the owner's that is still waiting to be sent ("Edit", "Cancel" on it): it leaves the chat
   * and its text is given back. Refused once it has been sent.
   */
  'session.takeBack': { params: z.object({ sessionId, turnId: z.string().min(1) }), result: z.object({ text: z.string() }) },
  /** Lets turns that a stop or a restart left queued run. */
  'session.continue': { params: sessionOnly, result: z.object({ waiting: z.number() }) },
  'session.answer': {
    params: z.object({ sessionId, questionId: z.string().min(1), answer: questionAnswerSchema }),
    result: itemSchema,
  },
  /**
   * The owner's answers to several questions of an agent's own, given together: each is answered (an option, or
   * their words) or skipped, and the agent is told all of them in one message.
   */
  /**
   * The owner dismisses a card in "Needs you" (`DISMISS` in src/shared/needs.ts): a question (or a decision) is
   * cancelled and its agent told "The owner dismissed this question."; a chat that has a problem or was cut off is
   * left as it is.
   */
  'needs.dismiss': {
    params: z.object({ sessionId, questionId: z.string().min(1).optional(), gateId: z.string().min(1).optional() }),
    result: z.object({ dismissed: z.literal(true) }),
  },
  'session.answers': {
    params: z.object({ sessionId, answers: z.array(z.object({ questionId: z.string().min(1), answer: z.union([questionAnswerSchema, z.object({ skip: z.literal(true) })]) })).min(1) }),
    result: z.object({ answered: z.number(), skipped: z.number() }),
  },
  /**
   * "Start fresh": the chat's agent starts again with a summary of the conversation and the project as it stands (a
   * hand-over note from the agent, then a new session with its AI tool for the same chat). The chat and everything in
   * it stay. Refused mid-reply and while a question of the agent's is open; when the agent cannot write the note,
   * Relay writes it from its records and starts fresh all the same. Answers once it is done.
   */
  'session.fresh': { params: sessionOnly, result: sessionSchema },
  /** The owner's pick in a chat's picker: applied to the running chat at once, and kept on the chat for every start after. */
  'session.setOption': {
    params: z.object({ sessionId, optionId: z.string().min(1), value: z.string() }),
    result: sessionSchema,
  },
  /**
   * The owner moves a chat to another AI tool (and model) in its picker: the same chat carries on there, started from a
   * note Relay writes from its records (`SessionManager.moveChat`). On the same tool it is a model pick.
   */
  'session.move': {
    params: z.object({ sessionId, runner: z.string().min(1), model: z.string().min(1).optional() }),
    result: sessionSchema,
  },
  /** Deletes a chat for good, with the chats of the agents that helped in it and the records of its jobs. Refused while any of them is working. */
  'session.delete': { params: sessionOnly, result: z.object({ sessions: z.array(z.string()) }) },
} as const;

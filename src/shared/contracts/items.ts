import { z } from 'zod';

/**
 * What each kind of journal item carries. All loose: a runner may send more than Relay knows, and
 * what it sends is kept. The chat draws these; adapters write them.
 */

export const userMessagePayloadSchema = z.looseObject({
  text: z.string(),
  /** What started the turn this message opens. Absent means the user typed it. */
  source: z.enum(['user', 'mail', 'dispatch', 'system']).optional(),
  /** Who sent it, when it was not the user (an agent name). */
  from: z.string().optional(),
});
export type UserMessagePayload = z.infer<typeof userMessagePayloadSchema>;

export const textPayloadSchema = z.looseObject({ text: z.string() });
export type TextPayload = z.infer<typeof textPayloadSchema>;

export const TOOL_CALL_STATES = ['pending', 'running', 'completed', 'failed'] as const;
export const toolCallPayloadSchema = z.looseObject({
  callId: z.string(),
  title: z.string().optional(),
  /** The protocol's kind of tool: read, edit, execute, ... */
  toolKind: z.string().optional(),
  /** The runner's own name for the tool, where its dialect gives one. */
  runnerTool: z.string().optional(),
  state: z.enum(TOOL_CALL_STATES).optional(),
  locations: z.array(z.looseObject({ path: z.string(), line: z.number().nullish() })).optional(),
  content: z.array(z.unknown()).optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
});
export type ToolCallPayload = z.infer<typeof toolCallPayloadSchema>;

export const uploadedFileRefSchema = z.object({
  uploadId: z.string().min(1).optional(),
  path: z.string().min(1),
  name: z.string().min(1),
  size: z.number().int().nonnegative().optional(),
  sha256: z.string().min(1).optional(),
});
export type UploadedFileRef = z.infer<typeof uploadedFileRefSchema>;

export const questionUploadSchema = z.object({
  label: z.string().optional(),
  accept: z.string().optional(),
  multiple: z.boolean().optional(),
  hint: z.string().optional(),
});
export type QuestionUpload = z.infer<typeof questionUploadSchema>;

export const QUESTION_STATES = ['open', 'answered', 'cancelled'] as const;
export const questionPayloadSchema = z.looseObject({
  questionId: z.string(),
  questionKind: z.enum(['permission', 'choice', 'text']),
  title: z.string(),
  options: z.array(z.looseObject({ id: z.string(), label: z.string(), kind: z.string().optional() })),
  state: z.enum(QUESTION_STATES),
  /** Optional file-upload prompt metadata from `ask_user`. */
  upload: questionUploadSchema.optional(),
  /** The chosen option's id, or the typed text. */
  answer: z.string().optional(),
  /** Files attached to the answer, when the owner uploaded files. */
  files: z.array(uploadedFileRefSchema).optional(),
  /** The tool call a permission request is about. */
  callId: z.string().optional(),
});
export type QuestionPayload = z.infer<typeof questionPayloadSchema>;

export const noticePayloadSchema = z.looseObject({
  /** For example: turn_failed, runner_exited, plan, context_not_restored. */
  noticeKind: z.string(),
  text: z.string().optional(),
});
export type NoticePayload = z.infer<typeof noticePayloadSchema>;

/** The answer to a question: an option, typed text (optionally with uploaded files), or a refusal to answer. */
export const questionAnswerSchema = z.union([
  z.object({ optionId: z.string().min(1), files: z.array(uploadedFileRefSchema).max(20).optional() }),
  z.object({ text: z.string(), files: z.array(uploadedFileRefSchema).max(20).optional() }),
  z.object({ cancel: z.literal(true) }),
]);
export type QuestionAnswer = z.infer<typeof questionAnswerSchema>;

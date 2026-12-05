import { z } from 'zod';
import { FINDING_KINDS } from '../../shared/findingKinds';
import { id, relay, tool, type Tool } from './toolBase';

/** The tools of an agent's own work: showing files, reports, designs, verdicts, reports of done, questions and knowledge. */
export const AGENT_OWN_TOOLS: readonly Tool[] = [
  tool({
    name: 'show_file',
    audience: 'chat',
    description: 'Show the user a file in Relay, to look at: a mock-up or any web page (shown live), a picture, a PDF, a document, code. It appears as a line in your reply that opens it, and as a notice if they are elsewhere; it does not open by itself, so say "I\'ve shown you …", not that it is open in front of them. Use it whenever you have something for them to see. Never tell them to run a command to open a file, and never give them a path to find.',
    input: z.object({ path: z.string().min(1).describe('The file, as a full path, or a path from your folder or the project\'s top folder.') }),
    run: (context, caller, args) => relay(context, caller, (actions, who) => actions.show(who, args)),
  }),
  tool({
    name: 'write_report',
    audience: 'any',
    description: 'Save a report (markdown) in Relay\'s own records for this project (not in the project), where the user and later runs can find it. Returns its path.',
    input: z.object({ title: z.string().min(1), content: z.string().min(1) }),
    run: (context, caller, args) => context.procedures.writeReport(caller, args),
  }),
  tool({
    name: 'save_design',
    audience: 'any',
    description: 'Save a design to look at before it is built (a mock-up page and its short spec) in Relay\'s own records for this project, not in the project: nothing in the project changes. Returns each file\'s full path; give those paths in your report. Saving the same feature again replaces its files.',
    input: z.object({
      feature: z.string().min(1).max(60).describe('The feature, in a few words ("settings page"): its folder.'),
      files: z
        .array(z.object({ name: z.string().regex(/^[\w.-]+\.(html|md|css|js|svg|png|json)$/i).describe('A file name, such as mockup.html or spec.md.'), text: z.string().min(1).describe('The whole file.') }))
        .min(1)
        .max(8),
    }),
    run: (context, caller, args) => context.procedures.saveDesign(caller, args),
  }),
  tool({
    name: 'verdict',
    audience: 'worker',
    description: 'For a check you were asked to make: give your verdict, once, then end your turn. This is the one thing Relay reads from a check. "approve": it can be added as it is. "approve_with_fixes": only small fixes are left, which the builder makes without another check. "changes_needed": something must change before it is added.',
    input: z.object({
      verdict: z.enum(['approve', 'approve_with_fixes', 'changes_needed']),
      findings: z
        .array(z.object({ text: z.string().min(1).max(2000).describe('What is wrong and what to do about it.'), severity: z.enum(['must', 'small']).describe('"must": it has to change before the work is added. "small": a small fix, made without another check.'), file: z.string().optional(), line: z.number().int().optional(), kind: z.enum(FINDING_KINDS).optional().describe('Always give one. bug: it does the wrong thing or breaks something. missing_test: a behaviour or check has no test proving it. missed_file: a caller, consumer or file that had to change was left out. unmet_check: one of the plan\'s checks is not met. style: naming, wording, layout or tidiness; nothing behaves wrongly.') })).optional()
        .describe('Each point you raise, one per entry. None for a plain approval.'),
      plain: z
        .string()
        .max(300)
        .optional()
        .describe('When you do not simply approve: ONE plain sentence for the project\'s owner, who does not read code, saying what is still wrong as they would meet it in the product ("A second account\'s pause is ignored, so its reads go on while it should rest."). No file, function, variable or line names, no code, no jargon. Your findings stay as they are for the builder.'),
    }),
    run: (context, caller, args) => context.orchestrator.giveVerdict(caller, args),
  }),
  tool({
    name: 'report_done',
    audience: 'worker',
    description: 'Report the end of your task, exactly once, even when you could not do it. Then end your turn. If you changed files, give each one\'s reason in changes: one short line per file, saying what you changed in it and why. The owner reads these beside your changes.',
    input: z.object({
      taskId: id('Your task id.'),
      dispatchId: id('Your dispatch id.'),
      outcome: z.enum(['succeeded', 'failed']),
      summary: z.string().min(1).describe('What you did, or what stopped you. A few lines.'),
      files: z.array(z.string()).optional().describe('The files you changed.'),
      changes: z
        .array(z.object({ file: z.string().min(1).describe('The file, as a path from the project\'s top folder.'), why: z.string().min(1).max(300).describe('One short line: what you changed in it and why.') }))
        .optional()
        .describe('Each file you changed, with its reason in one short line.'),
      verdict: z
        .enum(['approved', 'approved_with_fixes', 'changes_needed'])
        .optional()
        .describe('For a review task only: your verdict. "approved_with_fixes" when only small fixes are left, which the builder makes without another check; "changes_needed" when anything must change.'),
      findings: z
        .array(z.object({ text: z.string().min(1).max(2000).describe('What is wrong and what to do about it.'), severity: z.enum(['must', 'small']).optional().describe('"must" (the default): it has to change before the work is added. "small": a small fix, made without another check.'), file: z.string().optional(), line: z.number().int().optional() }))
        .optional()
        .describe('For a review task only: each point you raise, one per entry.'),
      rulings: z
        .array(z.object({ finding: z.number().int().describe('The number of one of your own earlier points.'), state: z.enum(['fixed', 'dropped', 'open']).describe('"fixed", "dropped" (the builder\'s dispute is right) or "open" (it still has to change).'), why: z.string().max(1000).optional() }))
        .optional()
        .describe('Only when your task asks for it: how each of your own earlier points now stands, with why when you drop or keep one.'),
      covers: z
        .array(z.object({ item: z.number().int().describe('The check\'s number.'), test: z.string().min(1).describe('The test that proves it: its file, and its name when the file holds others.'), reused: z.boolean().describe('True when the test already existed (as it was, or extended); false when you wrote it new.') }))
        .optional()
        .describe('Only when your task asks for it: the test that proves each of the plan\'s checks marked "proof: tests". A slice Relay builds itself is proven by the tests Relay runs and its check; it needs none.'),
      answers: z
        .array(z.object({ finding: z.number().int().describe('The point\'s number, as you were given it.'), answer: z.enum(['fixed', 'disputed']), why: z.string().max(1000).optional().describe('For a disputed point: why it should not change.') }))
        .optional()
        .describe('For a fix task only: your answer to each point you were given.'),
      doesNow: z
        .string()
        .max(300)
        .optional()
        .describe('For a slice\'s build task, required when it succeeded: what the project does now, in one plain sentence for the owner ("Each note has a Delete button, and Undo brings it back for 8 seconds"). Not what you did; what it does.'),
    }),
    run: (context, caller, args) => context.orchestrator.reportDone(caller, args),
  }),
  tool({
    name: 'consult',
    audience: 'any',
    description: 'Ask another agent a quick question. It looks and answers; it does no work and changes no file. Returns at once: carry on or end your turn, and the answer arrives as a new message. For work to be done, give a task instead.',
    input: z.object({ agent: z.string().min(1).describe('The agent to ask.'), question: z.string().min(1).describe('The question, with what they need to know to answer it.') }),
    run: (context, caller, args) => context.procedures.consult(caller, args),
  }),
  tool({
    name: 'ask',
    audience: 'worker',
    description: 'Ask your coordinator a question. Returns at once: end your turn, and the answer arrives as a new message.',
    input: z.object({ question: z.string().min(1) }),
    run: (context, caller, args) => context.orchestrator.ask(caller, args),
  }),
  tool({
    name: 'status',
    audience: 'worker',
    description: 'Leave your coordinator a short progress note. It does not interrupt them.',
    input: z.object({ text: z.string().min(1) }),
    run: (context, caller, args) => context.orchestrator.status(caller, args),
  }),
  tool({
    name: 'task_done',
    audience: 'worker',
    description: 'Tick one task of your slice\'s plan as done, by its number in the list you were given. Call it as you finish each task, not all at the end: it is how the user sees how far the slice is.',
    input: z.object({ task: z.number().int().min(1).describe('The task\'s number in the plan\'s list.') }),
    run: (context, caller, args) => context.procedures.taskDone(caller, args),
  }),
  tool({
    name: 'ask_user',
    audience: 'any',
    description: 'Ask the user a question, shown as a card in the chat. Returns at once: end your turn, and their answer arrives as a new message. Never wait in a loop. Several questions asked before you end your turn are answered together: you get one message with every answer (one the user skipped is said as skipped). A question about a slice that the agent building it has already asked is not asked twice: you are told so (alreadyAsked), its card is shown in your chat, and the answer goes to that agent.',
    input: z.object({
      question: z.string().min(1),
      slice: z.string().optional().describe('When the question is about a slice: its plan\'s path. If the agent working on that slice has a question open, it is that question.'),
      options: z.array(z.string().min(1)).optional().describe('Choices to offer. Leave out for a free-text answer.'),
      details: z.array(z.string()).optional().describe('One short line for each choice, in the same order, on what choosing it means. Leave out when the choices speak for themselves.'),
      upload: z
        .object({
          label: z.string().max(80).optional().describe('Upload button label (default "Upload files…").'),
          accept: z.string().max(200).optional().describe('Optional file filter hint, e.g. ".apk,.so,.env".'),
          multiple: z.boolean().optional().describe('Allow uploading multiple files (default true).'),
          hint: z.string().max(200).optional().describe('Short plain-English hint describing which files are needed.'),
        })
        .optional()
        .describe('Show a file-upload dropzone directly on the question card when you need private files, secrets, artifacts, or binaries from the user.'),
    }),
    run: (context, caller, args) => context.orchestrator.askUser(caller, args),
  }),
  tool({
    name: 'chat_history',
    audience: 'any',
    description: 'Read back earlier messages of your own chat: what the user wrote, what you answered, your questions and their answers, and Relay\'s notes to the user. For when you no longer hold them (you were started fresh) and need what was said: "like I said an hour ago". Give words to search for, or none for the latest messages before your fresh start. It only reads.',
    input: z.object({
      search: z.string().optional().describe('Words to look for: a message must hold every one of them. Left out: the latest messages.'),
      last: z.number().int().min(1).max(40).optional().describe('How many messages to give back at most (20 unless said).'),
    }),
    run: (context, caller, args) => context.history?.(caller, args) ?? { ok: false, reason: 'conflict', detail: 'this chat\'s earlier messages cannot be read here' },
  }),
  tool({
    name: 'propose_note',
    audience: 'any',
    description: 'Suggest a note for one of this project\'s knowledge packs: something lasting you learned that the next agent should know (a rule, a pitfall, a decision and its reason). It is added at once; the user removes what they do not want. There is nothing for you or the user to accept. Returns at once.',
    input: z.object({ pack: z.string().min(1).describe('The pack the note belongs to, by name.'), note: z.string().min(10).max(1200).describe('The note, in one or two plain sentences that stand on their own.'), why: z.string().max(400).optional().describe('Why it is worth keeping.') }),
    run: (context, caller, args) => {
      const session = context.session(caller);
      const names = session ? context.knowledge(session).map((candidate) => candidate.name) : [];
      if (!names.includes(args.pack)) {
        return { ok: false, reason: 'not_found', detail: `there is no pack named ${args.pack}. Packs: ${names.join(', ') || 'none'}. To suggest a new one, use propose_knowledge.` };
      }
      return context.propose(caller, { kind: 'note', topic: args.pack, text: args.note, why: args.why });
    },
  }),
  tool({
    name: 'propose_knowledge',
    audience: 'any',
    description: 'Suggest a new knowledge pack for this project, for a subject that keeps coming up and that no pack covers. It is created at once; the user removes it if they do not want it. There is nothing for you or the user to accept. Returns at once.',
    input: z.object({ title: z.string().min(2).max(80).describe('What to call it.'), covers: z.string().min(10).max(400).describe('One line on what it would cover, so agents know when it applies.'), why: z.string().max(400).optional().describe('Why it is needed.') }),
    run: (context, caller, args) => context.propose(caller, { kind: 'topic', title: args.title, text: args.covers, why: args.why }),
  }),
  tool({
    name: 'knowledge_get',
    audience: 'any',
    description: 'Read one of this project\'s knowledge packs in full. Your first message listed the packs that concern you.',
    input: z.object({ pack: z.string().min(1).describe('The pack\'s name.'), again: z.boolean().optional().describe('True if you were given this pack before and no longer have it.') }),
    run: (context, caller, args) => {
      const session = context.session(caller);
      const pack = session && context.knowledge(session).find((candidate) => candidate.name === args.pack);
      if (!session || !pack) {
        const names = session ? context.knowledge(session).map((candidate) => candidate.name) : [];
        return { ok: false, reason: 'not_found', detail: `there is no pack named ${args.pack}. Packs: ${names.join(', ') || 'none'}` };
      }
      // Sent once per content: a pack this session already has is not sent again unless it says it lost it
      const fresh = context.recordDelivery(caller, pack);
      if (!fresh && !args.again) {
        return { ok: true, value: { pack: pack.name, hash: pack.hash, unchanged: true, next: 'You were already given this pack and it has not changed. Call again with again: true only if you no longer have it.' } };
      }
      return { ok: true, value: { pack: pack.name, hash: pack.hash, text: pack.text } };
    },
  }),
];

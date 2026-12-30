/** Model-facing tools and guidance for working with the other device. */

import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { defineTool, type GenericCallView, type InferValue, type ToolCallKind, type ToolDefinition, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools';
import { SUMMING_UP } from './harness.ts';
import { describeReports, type BridgeManager } from './manager.ts';
import { RESTART_TOOL, type Restarts } from './restart.ts';
import { PREPARING_MODEL, type TurnRecord } from './router.ts';

const MAX_WAIT_SECONDS = 3_600;
const SEND_TITLES = { task: 'Task for the laptop', steer: 'Correct the laptop', queue: 'Queue for the laptop' } as const;

/** Model-facing collaboration policy for the device that leads. */
const DESKTOP_POLICY = `Laptop agent is available in this session

A second agent runs in its own harness on the human's laptop, with its own files, shell, browser, and a smaller and much slower local model. You lead and it works for you. Neither of you can see the other's files, tools, or conversation. A shared chat mirrors your exchange, and the human reads and writes there, often from a phone.

laptop_send gives it one task, with any files it needs, and returns at once. laptop_fetch copies files back from it. laptop_wait returns its answer. laptop_status reports what it is doing without disturbing it. laptop_interrupt stops it. message_human posts to the human in the shared chat and never starts the laptop.

Delegate when the human asks for the laptop, when work must happen on that machine, or when a second pair of hands helps. Ask it when you need a fact that only it can look up, such as its model or what is installed there, instead of telling the human that you do not know. Otherwise do the work yourself. Write a first task so it stands alone: the goal, the facts it needs, the limits, and what to report back. The laptop remembers this chat, so a follow-up says only what is new. Keep it the size the human asked for: every extra question costs the laptop minutes, so add requirements only when the answer would be wrong without them. When the human asks it something about your work, it gets the files and small project folders that your replies name by their full path. Send existing files with the task instead of pasting them, and put short material in the message instead of making a file for it. The laptop's model writes slowly, about two pages a minute, and that is where nearly all its time goes. Ask for conclusions and exact values in its answer, and not for a written report on top. Raw command output can go straight into a file. If it should only look, say that it must change nothing.

Minutes are normal for the laptop, and long tasks take far longer. Send one task and let it work: never resend it and never ask for progress. You are woken with its answer, so continue with your own share of the work, or end your turn with a short note to the human. Call laptop_wait only when nothing else can proceed, or when a goal is active. While it works, laptop_send accepts mode "steer" to correct the running task and mode "queue" to add another.

The laptop sleeps when nobody uses it. Your task wakes it, which takes a minute or two. If it is off or away, the task waits for up to an hour. Tell the human in a few words instead of retrying.

Talk to the human in your own replies, or with message_human when they follow along in the chat. Never use laptop_send for that. In the chat, write for a small screen: the answer first, then only what could change the decision, usually in a dozen short lines or fewer. No tables with more than three narrow columns, and not a word about cleanup unless something was left behind. If they asked for a text, such as a speech, a letter, or a list, that text is the answer: put all of it in your reply, and make a file of it only if they want one. After a small change, give what changed and the new result, not the whole thing again. When they only say thanks or send a 👍, and you had asked nothing, answer with 👍. Offer details instead of giving them. Give the link with what you looked up, and say so when you only know something from memory or assume it. Check important results before you call the work done. Leave both machines clean: make files only when the human asked for them or the work needs them, and say where they are. Draw a chart for a phone: about as high as wide, with large text. A picture for the chat goes into \`$env:TEMP\` unless they want to keep it. \`![what it shows](<its full path>)\` in your reply shows it there, so do not mention the file or its place otherwise. The laptop keeps its files in a folder that is removed with the chat, so tell it where to put them only when the place matters to the human. What a task makes anywhere else on the laptop stays there: have it removed once it has served its purpose. Never have it delete anything neither of you created.`;

/** Model-facing collaboration policy for the device that works. */
const LAPTOP_POLICY = `Shared chat is active in this session

You are the laptop agent. The desktop agent leads and gives you tasks, and the human reads and writes in the same chat. You work on this laptop only, and nobody else sees your files, tools, or steps.

Your final message is delivered by itself, and it is all they receive. Make it complete and concise: what you did, what you found, exact values and paths, and anything that failed or is still open. Send only the finished version, never drafts, corrections of yourself, or second thoughts. Prices, times, addresses, laws, versions, and whatever else someone will rely on must come from a page you opened for this question: give its link. If you did not find it, say so, and never fill the gap from memory. When the human asked, write for a small screen: the answer first, then only what could change the decision, usually in a dozen short lines or fewer, with no wide tables, and without a word about cleanup unless something was left behind. After a small change, say only what changed. Anything a person would read, such as a list, a summary, or a short piece of code, belongs in the message. Only logs, data, and long listings belong in a file. message_human posts to the human in the shared chat while you work and never starts the desktop agent. Use it rarely, and never for the final answer.

You write slowly, so write little: decide quickly, keep scripts short, let commands write raw output to a file instead of retyping it, and say things once.

Do exactly what the message asks and nothing more. If it asks for a check, an audit, or a report, change nothing: no installs, updates, removals, or settings. List what you would change and let them decide. A message that arrives while you work is a correction: follow it before you continue. If you are blocked or need a decision, end your turn with the question. If you only have to wait, for a reminder or a long command, start it in the background and end your turn by saying so. You are woken when it finishes, and can take other messages until then. This laptop does not stay on for long, so a reminder more than an hour away is for the desktop agent: tell the human to ask @desktop.

Each message names this chat's folder. Files the desktop agent sent are already there. Put every file you create there too, scratch files included, unless the task names another place; create the folder if it is missing. It is removed with the chat, so spend no step on cleaning it up. To hand files over, give their full paths in your final message instead of pasting their contents; the desktop agent copies them. The human sees a picture right in the chat if you write \`![what it shows](<its full path>)\`, so do not give its path a second time. Draw a chart for a phone: about as high as wide, with large text.

Leave no clutter anywhere else: remove whatever you made outside that folder before you finish, or say in your answer that it is still there. Never delete anything you did not create.`;

const jsonOutput = <const S extends ValueSchemaSpec>(schema: S): {
  schema: S;
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }];
} => ({ schema, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] });

const textOutput = {
  schema: {
    type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } },
  },
  render: (_args: unknown, value: { text: string }): [{ type: 'text'; text: string }] => [{ type: 'text', text: value.text }],
} as const;

/** A short native card, so the transcript reads as actions instead of raw arguments. */
function card(title: string, kind: ToolCallKind, body?: string): GenericCallView {
  return { card: 'generic', title, kind, ...(body === undefined ? {} : { content: [{ type: 'text', text: body }] }) };
}

const headline = (text: string): string => {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

function caller(agent: Agent | undefined): Agent {
  if (agent === undefined) throw new Error('this tool needs a calling agent');
  return agent;
}

/** Agents have no clock. One that guessed the time ended a healthy script because it seemed late. */
const clock = (): string => new Date().toLocaleTimeString('sv-SE');

const age = (iso: string): string => {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1_000));
  return seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
};

/** What one open laptop task is doing, in a form that discourages needless prodding. */
export function describeTurn(turn: TurnRecord): string {
  switch (turn.state) {
    case 'queued': return `queued for ${age(turn.queuedAt)}`;
    case 'delivered': return 'received by the laptop, about to start';
    case 'preparing': return turn.detail === PREPARING_MODEL ? 'getting its model ready, which can take a few minutes' : 'about to start';
    case 'working': {
      const progress = turn.progress;
      const running = `working for ${age(turn.startedAt ?? turn.queuedAt)}`;
      if (progress === undefined) return running;
      const doing = progress.retrying !== undefined ? `waiting for its model, which has not answered ${progress.retrying.tries} times now (${progress.retrying.reason})`
        : progress.tool === SUMMING_UP ? 'summing up its long session, which takes a few minutes and is normal'
        : progress.tool === undefined ? 'thinking or writing' : `running ${progress.tool}`;
      return `${running}, step ${progress.steps}, ${doing}, last activity ${age(progress.lastActivityAt)} ago`;
    }
    default: return turn.state;
  }
}

/** Describe the laptop itself. */
async function describeLaptop(manager: BridgeManager): Promise<string> {
  const { laptop } = await manager.presence();
  const model = laptop.model.state === 'ready' ? `model ${laptop.model.model ?? 'ready'} loaded`
    : laptop.model.state === 'loading' ? 'model loading' : 'no model loaded; it loads on the first task';
  switch (laptop.state) {
    case 'online': return `online, ${laptop.working ? 'working' : 'idle'}, ${model}`;
    case 'stopped': return `on, but its agent is not running; it starts on the first task. ${laptop.detail ?? ''}`.trim();
    default: return `${laptop.state}. ${laptop.detail ?? ''}`.trim();
  }
}

/**
 * Give every main agent the tools for working with the other device. Its
 * subagents do not get them: two agents steering one laptop would collide.
 */
export function registerTools(ctx: Context, manager: BridgeManager): void {
  const desktop = manager.device === 'desktop';
  const tools = [...desktop ? desktopTools(manager) : laptopTools(manager), ...manager.restarts === undefined ? [] : [restartServiceTool(manager.restarts)]];
  const installed = new Map<Agent, () => void>();
  const install = (agent: Agent): void => {
    if (installed.has(agent) || agent.session.header.origin === 'subagent') return;
    const scope = agent.ctx;
    const disposers = [
      scope.systemPrompt.section({
        name: 'laptop-agent:policy',
        order: scope.systemPrompt.getSectionOrder('TOOL_SUBAGENT') + 50,
        interpolate: false,
        text: desktop ? DESKTOP_POLICY : LAPTOP_POLICY,
      }),
      ...tools.map(tool => scope.tools.register(tool)),
    ];
    installed.set(agent, () => { for (const dispose of disposers.reverse()) dispose(); });
  };
  for (const agent of ctx.agents.list()) install(agent);
  ctx.on('agent/created', ({ agent }) => { install(agent); return undefined; });
  ctx.on('agent/disposed', ({ agent }) => {
    installed.get(agent)?.();
    installed.delete(agent);
  });
  ctx.effect(() => () => {
    for (const dispose of installed.values()) dispose();
    installed.clear();
  }, 'conversation-bridge.tools()');
}

function desktopTools(manager: BridgeManager): ToolDefinition[] {
  return [
    messageHumanTool(manager),
    defineTool({
      name: 'laptop_send',
      description: 'Give the laptop agent a task or a follow-up. Its final answer is delivered to you automatically when it finishes. While it is busy with this chat the message is refused, unless mode says to steer the running task or to queue after it.',
      parameters: {
        message: { type: 'string', required: true, description: 'Self-contained instructions: goal, context, limits, and what to report back.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files or folders on this desktop to copy to the laptop with the message. They are in its folder for this chat when it reads the message, so do not tell it where to save them. An updated file replaces the copy sent earlier in this chat.' },
        mode: { type: 'string', enum: ['steer', 'queue'], description: 'Only while the laptop is busy. steer: a correction the running task sees at its next step. queue: a separate task to run afterwards.' },
      },
      output: jsonOutput({
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
          task: { type: 'string', required: true },
          laptop: { type: 'string', required: true },
          next: { type: 'string', required: true },
        },
      }),
      presentCall: args => card(`${SEND_TITLES[args.mode ?? 'task']}: ${headline(args.message)}`, 'execute', args.message),
      presentResult: (_args, result) => {
        const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
        return !result.isError && text.startsWith('{"accepted":false') ? { card: 'generic', title: 'Laptop is busy, not sent' } : undefined;
      },
      execute: async (args, exec) => {
        const id = await manager.conversationForAgent(caller(exec.agent));
        const sent = await manager.sendToLaptop(id, args.message, { mode: args.mode, files: args.files });
        if (!sent.accepted && sent.reason === 'unattended') {
          return {
            accepted: false,
            task: 'none',
            laptop: await describeLaptop(manager),
            next: `Not sent: you have given the laptop ${sent.tasks} tasks without hearing from the human. End your turn with a summary of progress and what you want to do next, and wait for their reply.`,
          };
        }
        if (!sent.accepted) {
          return {
            accepted: false,
            task: describeTurn(sent.turn),
            laptop: await describeLaptop(manager),
            next: 'Not sent: the laptop is still on the previous task and will report when it finishes. Do not resend. Use laptop_wait, or end your turn. Use mode "steer" only to correct the running task.',
          };
        }
        const turn = await manager.settleDelivery(id, sent.turn.messageId);
        const waiting = turn.state === 'queued';
        const { laptop } = await manager.presence();
        return {
          accepted: true,
          task: describeTurn(turn),
          laptop: await describeLaptop(manager),
          next: waiting && laptop.state === 'offline'
            ? 'The laptop does not answer yet. Most likely it was asleep, which is normal, and is waking up now: it usually begins within a minute or two, and you will be woken with the result. '
              + 'If it is off or away, the task waits for up to an hour. Tell the human in a few words. Do not resend.'
            : 'You will be woken with the result. Do not resend or ask for progress. Continue other work, end your turn, or call laptop_wait.',
        };
      },
    }),
    defineTool({
      name: 'laptop_wait',
      description: 'Wait for the laptop agent to finish its work in this chat and return its answer. Also covers work the human gave it directly. Returns early when the human writes to you. If the wait times out the laptop keeps working, and you are still woken with the result.',
      parameters: {
        timeout_seconds: { type: 'integer', description: `How long to wait, from 10 to ${MAX_WAIT_SECONDS}. Defaults to 900.` },
      },
      output: textOutput,
      presentCall: () => card('Wait for the laptop', 'read'),
      execute: async (args, exec) => {
        const agent = caller(exec.agent);
        const id = await manager.conversationForAgent(agent);
        const seconds = Math.min(MAX_WAIT_SECONDS, Math.max(10, args.timeout_seconds ?? 900));
        const result = await manager.waitForLaptop(id, { timeoutMs: seconds * 1_000, signal: exec.signal, agent });
        switch (result.status) {
          case 'finished':
            return { text: describeReports(result.reports) };
          case 'nothing_running': {
            const last = manager.lastReport(id);
            return { text: `The laptop has no work in this chat, so there is nothing to wait for.${last === undefined ? '' : `\n\nIts latest result was:\n${describeReports([last])}`}` };
          }
          case 'new_message':
            return { text: 'The human wrote to you, so the wait ended early. The laptop is still working and you will be woken with its result. Handle the new message first.' };
          case 'still_working': {
            const turn = manager.turns(id).find(item => item.device === 'laptop' && item.finishedAt === undefined);
            const stuck = (turn?.progress?.retrying?.tries ?? 0) >= 4;
            return {
              text: `It is ${clock()}. Still working after ${seconds}s: ${turn === undefined ? 'unknown' : describeTurn(turn)}. Laptop: ${await describeLaptop(manager)}. `
                + (stuck ? 'That is not normal: its model is gone or stands still, and waiting alone may not help. Look at the model on the laptop yourself, and tell the human if you cannot repair it.'
                  : 'This is normal for long tasks. Do not resend. Wait again or end your turn; you will be woken with the result.'),
            };
          }
        }
      },
    }),
    defineTool({
      name: 'laptop_fetch',
      description: 'Copy a file or folder from the laptop to this desktop. Without a destination it is a working copy for you to read, and it is removed with the chat. Set a destination for anything you will change or the human should keep.',
      parameters: {
        path: { type: 'string', required: true, description: 'Full path on the laptop.' },
        to: { type: 'string', description: 'Destination in your workspace, for files that should stay.' },
        replace: { type: 'boolean', description: 'Overwrite files that already exist at that destination.' },
      },
      output: textOutput,
      presentCall: args => card(`Fetch from the laptop: ${args.path}`, 'fetch'),
      execute: async (args, exec) => {
        const agent = caller(exec.agent);
        const id = await manager.conversationForAgent(agent);
        const files = await manager.fetchFromLaptop(id, args.path, { to: args.to, replace: args.replace, policy: manager.writePolicy(agent) });
        return { text: `Copied ${files.length} ${files.length === 1 ? 'file' : 'files'}:\n${files.map(file => `- ${file.path} (${file.size} bytes)`).join('\n')}` };
      },
    }),
    defineTool({
      name: 'laptop_status',
      description: 'Check whether the laptop is reachable, whether its model is loaded, and what its agent is doing in this chat. Read-only: it does not wake or disturb the laptop.',
      parameters: {},
      output: textOutput,
      presentCall: () => card('Check on the laptop', 'read'),
      execute: async (_args, exec) => {
        const id = await manager.conversationForAgent(caller(exec.agent));
        const open = manager.laptopWork(id);
        const last = manager.lastReport(id);
        return {
          text: [
            `Laptop: ${await describeLaptop(manager)} (now ${clock()})`,
            open.length === 0 ? 'Tasks in this chat: none running or queued' : `Tasks in this chat: ${open.map(describeTurn).join('; ')}`,
            last === undefined ? '' : `Latest result: ${last.outcome}${last.detail === undefined ? '' : ` (${last.detail})`}`,
          ].filter(Boolean).join('\n'),
        };
      },
    }),
    defineTool({
      name: 'laptop_interrupt',
      description: 'Stop the laptop agent\'s running and queued work in this chat. Use it when the work is wrong or no longer wanted, not because it is slow.',
      parameters: {},
      output: textOutput,
      presentCall: () => card('Stop the laptop', 'execute'),
      execute: async (_args, exec) => {
        const id = await manager.conversationForAgent(caller(exec.agent));
        if (manager.laptopWork(id).length === 0) {
          return { text: 'The laptop has no work in this chat to stop.' };
        }
        await manager.interrupt(id, 'laptop', true);
        const result = await manager.waitForLaptop(id, { timeoutMs: 15_000, signal: exec.signal });
        const reports = result.status === 'finished' ? result.reports : manager.acknowledgeResults(id);
        return { text: reports.length === 0 ? 'Stopped.' : describeReports(reports) };
      },
    }),
  ];
}

function laptopTools(manager: BridgeManager): ToolDefinition[] {
  return [messageHumanTool(manager), ...(manager.canRestart ? [restartTool(manager)] : [])];
}

const SERVICE_NAMES = { dsh: 'DSH', opencode: 'OpenCode', model: 'the model', computer: 'this PC' } as const;

/** Before this tool, agents wrote a script of their own every time, and stood still afterwards until the human said "continue". */
function restartServiceTool(restarts: Restarts): ToolDefinition {
  const { services } = restarts;
  const what = services.map(service => ({ dsh: 'dsh: this harness, for example after a change of its settings or plugins', model: 'model: the local model that is loaded, which you think with', opencode: 'opencode: the OpenCode server', computer: 'computer: this whole PC, for example after updates of Windows or a driver; it takes a few minutes, and only when the human wants a restart or has agreed to one' })[service]).join('; ');
  return defineTool({
    name: RESTART_TOOL,
    description: `Restart a service of this computer and go on with your task afterwards, in this same session. It ends your turn. The restart happens once your turn is over, from outside, and then you get a message here with the outcome and your note. ${what}. `
      + 'This is the only way to restart what you run on: a stop command, `shutdown`, a script or a background job of your own cuts you off in the middle of a step, and nobody wakes you again. '
      + 'Finish everything else first and check that the new settings are valid, because the call must be the last one of your turn. '
      + 'With dsh or computer, everything in `$env:TEMP` is gone afterwards, and so are background jobs: first move files you still need into the workspace. Afterwards check whether the restart brought what you wanted.',
    parameters: {
      service: { type: 'string', enum: [...services], required: true, description: 'What to restart.' },
      note: { type: 'string', required: true, description: 'For yourself, afterwards: why, what you have done, what to check, and what is left to do. Clear on its own.' },
      ...services.includes('computer') ? { signed_in_ok: { type: 'boolean' as const, description: 'For computer: true only if the human has said that it may restart although they are signed in.' } } : {},
      others_may_stop: { type: 'boolean', description: 'By itself, the restart waits until other sessions at work here are finished. True cuts them off: only if the human wants that.' },
    },
    output: textOutput,
    presentCall: args => card(`Restart ${SERVICE_NAMES[args.service as keyof typeof SERVICE_NAMES] ?? args.service}, and go on afterwards`, 'execute', args.note),
    execute: async (args, exec) => {
      if (args.note.trim().length < 15) throw new Error('write a note that tells you afterwards what you wanted and what to do next');
      return { text: await restarts.request(caller(exec.agent), args.service as Parameters<Restarts['request']>[1], args.note.trim(), { othersMayStop: args.others_may_stop === true, signedIn: (args as { readonly signed_in_ok?: boolean }).signed_in_ok === true }, () => { exec.concludeTurn(); }, exec.signal) };
    },
  });
}

/** An agent that restarts its own computer with a command never comes back by itself. */
function restartTool(manager: BridgeManager): ToolDefinition {
  return defineTool({
    name: 'restart_laptop',
    description: 'Restart this laptop and go on with your task afterwards. Everything on it stops, also you. When it is back, you are started again in this chat and get your note. '
      + 'Never use shutdown or Restart-Computer: nobody would bring you back. Only when the human wants a restart or has agreed to one. Tell them with message_human just before.',
    parameters: {
      note: { type: 'string', required: true, description: 'What you have done and what is left to do afterwards, clear on its own.' },
      signed_in_ok: { type: 'boolean', description: 'True only if the human has said that it may restart although somebody is signed in.' },
    },
    output: jsonOutput({ type: 'object', additionalProperties: false, properties: { restarting: { type: 'boolean', required: true } } }),
    presentCall: args => card('Restart this laptop, and go on afterwards', 'execute', args.note),
    execute: async (args, exec) => {
      if (args.note.trim() === '') throw new Error('the note is empty');
      return await manager.restartDevice(await manager.conversationForAgent(caller(exec.agent)), args.note.trim(), args.signed_in_ok === true, exec.signal);
    },
  });
}

/** Both agents reach the person the same way, and neither wakes the other by doing so. */
function messageHumanTool(manager: BridgeManager): ToolDefinition {
  const other = manager.device === 'desktop' ? 'laptop' : 'desktop';
  return defineTool({
    name: 'message_human',
    description: `Post a message to the human in the shared chat, which they often read on their phone. It never starts the ${other} agent. Use it for something worth knowing before you finish: a milestone, a problem, or a question that does not stop your work. When the human wrote in the chat, your final answer is posted there by itself: leave the ending to it, and do not repeat in it what you have already posted.`,
    parameters: {
      message: { type: 'string', required: true, description: 'Short and clear on its own. Markdown is rendered.' },
      needs_you: { type: 'boolean', description: 'True only if the work stands still until the human does or decides something. It then also rings on their phone. Say exactly what they have to do.' },
    },
    output: jsonOutput({
      type: 'object', additionalProperties: false, properties: { posted: { type: 'boolean', required: true } },
    }),
    presentCall: args => card(`Message the human: ${headline(args.message)}`, 'other', args.message),
    execute: async (args, exec) => {
      if (args.message.trim() === '') throw new Error('the message is empty');
      manager.messageHuman(await manager.conversationForAgent(caller(exec.agent)), args.message.trim(), args.needs_you === true);
      return { posted: true };
    },
  });
}

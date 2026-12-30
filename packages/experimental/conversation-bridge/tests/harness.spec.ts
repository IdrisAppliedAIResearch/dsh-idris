import type { Context } from '@deepseek-ai/cordis';
import AttachmentStore, { AttachmentId } from '@deepseek-ai/dsh-attachment';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createMessage, freezeMessage, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm';
import { brandString } from '@deepseek-ai/dsh-brand';
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { describe, expect, it } from 'vitest';
import { maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts';
import { SessionBinding, toUserMessage, type HarnessAgentRegistry, type SettledTurn } from '../src/harness.ts';
import type { BridgeMessage } from '../src/router.ts';
import { gateTool, inputs, makeContext, pause, until, type Responses } from './support.ts';

const message = (id: string, text = id, sender: BridgeMessage['sender'] = 'desktop'): BridgeMessage => ({
  id, sequence: 1, conversationId: 'chat', sender, kind: 'text', text, rawText: text, createdAt: '2026-01-01T00:00:00Z', audience: 'laptop',
});
const task = (id: string, steer = false) => ({ message: message(id), context: [], steer });

async function bind(responses: Responses, prepare?: (ctx: Context) => void) {
  const ctx = await makeContext(responses);
  prepare?.(ctx);
  const agent = await ctx.agentLoop.create(SessionId('session'), { provider: 'mock', model: 'mock' });
  const settled: SettledTurn[] = [];
  const binding = new SessionBinding(ctx.agents, {
    device: 'laptop', sessionId: SessionId('session'), cwd: 'C:\\Temp', goalGraceMs: 30,
    onSettled: turn => { settled.push(turn); },
  });
  ctx.on('session/event', (session, event) => { binding.observe(session, event); });
  return { ctx, agent, binding, settled };
}

describe('SessionBinding', () => {
  it('reports only the final text of a turn', async () => {
    const { ctx, agent, binding, settled } = await bind([toolCallResponse('call', 'work', {}, 'thinking aloud'), textResponse('final')]);
    gateTool(ctx).release();
    await binding.submit(task('one'));
    await agent.whenIdle();
    expect(settled).toEqual([{ messageIds: ['one'], turn: 1, outcome: 'completed', text: 'final' }]);
  });

  it('does not pass off earlier thinking as the answer when the final step is empty', async () => {
    const { ctx, agent, binding, settled } = await bind([toolCallResponse('call', 'work', {}, 'thinking aloud'), textResponse('')]);
    gateTool(ctx).release();
    await binding.submit(task('one'));
    await agent.whenIdle();
    expect(settled).toMatchObject([{ outcome: 'completed', text: '' }]);
  });

  it('reports model errors and answers cut off at the output limit', async () => {
    const { agent, binding, settled } = await bind([
      () => { throw new Error('connection refused'); }, ...Array.from({ length: 12 }, () => () => { throw new Error('connection refused'); }),
    ]);
    await binding.submit(task('one'));
    await agent.whenIdle();
    expect(settled).toMatchObject([{ messageIds: ['one'], outcome: 'failed' }]);
    expect(settled[0]?.detail).toContain('connection refused');

    const cut = await bind([maxTokensResponse('half an ans')]);
    await cut.binding.submit(task('one'));
    await cut.agent.whenIdle();
    expect(cut.settled).toMatchObject([{ outcome: 'completed', text: 'half an ans', detail: 'The answer was cut off at the output limit.' }]);
  });

  it('gives the real reason when a turn fails before its message is logged', async () => {
    const { agent, binding, settled } = await bind([textResponse('unused')], ctx => {
      ctx.on('agent/request', () => Promise.reject(new Error('no such model')));
    });
    await binding.submit(task('one'));
    await agent.whenIdle();
    expect(settled).toMatchObject([{ messageIds: ['one'], outcome: 'failed' }]);
    expect(settled[0]?.detail).toContain('no such model');
  });

  /** A session as harness releases without a model selector have it. */
  const onOlderHarness = (agent: Agent) => {
    let intercept!: (payload: unknown, next: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>;
    const injected: UserMessage[] = [];
    const older = {
      id: agent.id, status: 'idle', options: {}, inbox: { nextTurn: [] as unknown[], nextStep: [] }, session: agent.session,
      ctx: { on: (_name: string, listener: typeof intercept) => { intercept = listener; return () => undefined; } },
      inject: (note: UserMessage) => { injected.push(note); }, followup: () => undefined, steer: () => undefined,
    };
    const binding = new SessionBinding({ get: () => older, create: () => Promise.reject(new Error()), resume: () => Promise.reject(new Error()) } as never, {
      device: 'desktop', sessionId: SessionId('session'), cwd: 'C:\\Temp', onSettled: () => undefined,
    });
    return { binding, older, injected, intercept: (request: Record<string, unknown>) => intercept({}, () => Promise.resolve(request)) };
  };

  it('tells the agent when another model goes on, where the harness does not', async () => {
    const { agent, binding: first } = await bind([textResponse('hi')]);
    await first.submit(task('zero'));
    await agent.whenIdle();
    const { binding, injected } = onOlderHarness(agent);
    await binding.submit({ ...task('one'), selection: { provider: 'mock', model: 'mock' } });
    expect(injected).toEqual([]);
    await binding.submit({ ...task('two'), selection: { provider: 'local', model: 'nano' } });
    expect(injected.map(note => note.content)).toEqual([[{ type: 'text', text: '[model changed: assistant turns above this point were generated by mock; the session continues with nano]' }]]);
  });

  it('redirects bridge turns to the loaded model on harness releases without a selector', async () => {
    const { agent } = await bind([]);
    const { binding, older, intercept } = onOlderHarness(agent);
    const remembered = { provider: 'local', model: 'glimmer', reasoningEffort: 'xhigh', maxTokens: 5 };
    const request = () => intercept(remembered);
    await binding.ensure();
    expect(await request()).toEqual(remembered);
    await binding.submit({ ...task('one'), selection: { provider: 'local', model: 'nano' } });
    expect(await request()).toEqual({ provider: 'local', model: 'nano', maxTokens: 5 });
    // A session that never named a model gets one, because the older system prompt requires it.
    expect(older.options).toEqual({ provider: 'local', model: 'nano' });
    // The same model keeps the effort chosen for it.
    await binding.submit({ ...task('two'), selection: { provider: 'local', model: 'glimmer' } });
    expect(await request()).toEqual(remembered);
  });

  it('counts streamed output as activity, at most every two seconds', async () => {
    const times: string[] = [];
    const ctx = await makeContext(['hang']);
    const agent = await ctx.agentLoop.create(SessionId('session'), { provider: 'mock', model: 'mock' });
    const binding = new SessionBinding(ctx.agents, {
      device: 'laptop', sessionId: SessionId('session'), cwd: 'C:\\Temp', onSettled: () => undefined,
      onProgress: (_ids, progress) => { times.push(progress.lastActivityAt); },
    });
    let frames = 0;
    ctx.on('session/event', (session, event) => { binding.observe(session, event); });
    ctx.on('agent/assistant-stream', () => { frames += 1; binding.observeStream(); });
    await binding.submit(task('one'));
    await until(() => frames > 1, 'streamed output');
    const reported = times.length;
    binding.observeStream();
    expect(times).toHaveLength(reported);
    binding.cancel();
    await agent.whenIdle();
  });

  it('says when the harness sums up a long session, and when its model does not answer', async () => {
    const seen: string[] = [];
    const ctx = await makeContext(['hang']);
    const agent = await ctx.agentLoop.create(SessionId('session'), { provider: 'mock', model: 'mock' });
    const binding = new SessionBinding(ctx.agents, {
      device: 'laptop', sessionId: SessionId('session'), cwd: 'C:\\Temp', onSettled: () => undefined,
      onProgress: (_ids, { tool, retrying }) => { seen.push(retrying === undefined ? tool ?? '-' : `${retrying.tries} ${retrying.reason}`); },
    });
    ctx.on('session/event', (session, event) => { binding.observe(session, event); });
    await binding.submit(task('one'));
    await until(() => agent.status === 'running' && seen.length > 0, 'the turn has begun');
    seen.length = 0;
    const happens = (type: string, data: object): void => { binding.observe({ id: 'session' } as unknown as Session, { type, data } as unknown as SessionEvent); };
    happens('compaction/start', {});
    happens('compaction/end', {});
    happens('llm/retry', { retry: 5, failure: { message: 'Connection error.' } });
    expect(seen).toEqual(['compaction', '-', '5 Connection error.']);
    binding.cancel();
    await agent.whenIdle();
  });

  it('keeps turns the person started in the harness private', async () => {
    const { agent, settled } = await bind([textResponse('private')]);
    agent.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }));
    await agent.whenIdle();
    expect(settled).toEqual([]);
  });

  it('notices prompts that a cancel removed before they ran', async () => {
    let gate!: ReturnType<typeof gateTool>;
    const { agent, binding, settled } = await bind([toolCallResponse('call', 'work', {})], ctx => { gate = gateTool(ctx); });
    await binding.submit(task('running'));
    await until(() => gate.started() === 1, 'tool call');
    await binding.submit(task('waiting'));
    expect(binding.sweepDropped()).toEqual([]);
    binding.cancel();
    await agent.whenIdle();
    expect(settled).toMatchObject([{ messageIds: ['running'], outcome: 'cancelled' }]);
    expect(binding.sweepDropped()).toEqual(['waiting']);
  });

  it('waits for an active goal to finish its rounds before reporting', async () => {
    const { agent, binding, settled } = await bind([textResponse('round one'), textResponse('round two')]);
    const goal = (phase: string): void => {
      binding.observe({ id: 'session' } as unknown as Session, { type: 'goal/change', data: { goal: { phase } } } as unknown as SessionEvent);
    };
    goal('active');
    await binding.submit(task('one'));
    await agent.whenIdle();
    expect(settled).toEqual([]);
    agent.followup(freezeMessage({
      id: brandString<MessageId>('goal-round'), role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: 'goal' } as never,
    }));
    await agent.whenIdle();
    goal('complete');
    await until(() => settled.length > 0, 'settlement');
    await pause(40);
    expect(settled).toMatchObject([{ messageIds: ['one'], text: 'round two' }]);
  });

  it('reports a later turn that a background job started, but not one the person started', async () => {
    const { agent, binding, settled } = await bind([textResponse('started the job'), textResponse('job is done'), textResponse('private'), textResponse('private too')]);
    const wake = async (kind: string): Promise<void> => {
      agent.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind } as never }));
      await agent.whenIdle();
    };
    await binding.submit(task('one'));
    await agent.whenIdle();
    await wake('tool-jobs');
    await wake('user');
    await wake('tool-jobs');
    expect(settled.map(turn => [turn.messageIds, turn.text])).toEqual([[['one'], 'started the job'], [[], 'job is done']]);
  });

  it('delivers a finished answer even when the person writes again before it ends', async () => {
    const first = 'the first answer, which takes a moment to write';
    const { agent, binding, settled } = await bind([
      () => { void binding.submit({ message: message('two', 'and this?', 'human'), context: [], steer: true }); return textResponse(first); }, textResponse('second answer'),
    ]);
    await binding.submit(task('one'));
    await agent.whenIdle();
    expect(settled).toMatchObject([{ messageIds: ['one'], turn: 1, part: 1, text: first }, { messageIds: ['two'], turn: 1, text: 'second answer' }]);
    expect(settled[1]).not.toHaveProperty('part');
  });

  it('does not let mere context prolong an answer, but shows it at the next tool call', async () => {
    const note = (id: string) => message(id, `${id} text`, 'laptop');
    const { ctx, agent, binding, settled } = await bind([
      () => { void binding.inject([note('early')]); return textResponse('an answer that takes a moment to write'); },
      () => { void binding.inject([note('late')]); return toolCallResponse('call', 'work', {}, 'let me look at something first'); }, textResponse('done'),
    ]);
    gateTool(ctx).release();
    await binding.submit(task('one'));
    await agent.whenIdle();
    expect(settled.map(turn => turn.text)).toEqual(['an answer that takes a moment to write']);
    await binding.submit(task('two'));
    await agent.whenIdle();
    expect(settled.map(turn => turn.text)).toEqual(['an answer that takes a moment to write', 'done']);
    const seen = inputs(agent).map(text => text.split('\n').at(-1));
    expect(seen).toEqual(['one', 'early text', 'two', 'late text']);
  });

  it('brings a reminder to where it was set, whatever was said in between', async () => {
    const reminder = (id: string) => createMessage({
      role: 'user', content: [{ type: 'text', text: `[SCHEDULE REMINDER]\nschedule_id_json: "${id}"` }], source: { kind: 'schedule', form: 'notice' } as never,
    });
    const [fromChat, fromHarness] = ['schedule-0a1b2c3d-0001', 'schedule-0a1b2c3d-0002'];
    const { ctx, agent, binding, settled } = await bind([
      toolCallResponse('a', 'remind', {}), textResponse('I will remind you'), toolCallResponse('b', 'remind', {}), textResponse('private'),
      textResponse('the oven!'), textResponse('private reminder'), textResponse('the oven again!'),
    ]);
    const ids = [fromChat, fromHarness];
    ctx.tools.register(defineTool({
      name: 'remind', description: 'remind', parameters: {},
      output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: `{"id":"${ids.shift()}"}` }] },
      execute: async () => ({}),
    }));
    await binding.submit(task('one'));
    await agent.whenIdle();
    agent.followup(createMessage({ role: 'user', content: [{ type: 'text', text: 'typed in the harness' }], source: { kind: 'user' } as never }));
    await agent.whenIdle();
    agent.followup(reminder(fromChat));
    await agent.whenIdle();
    agent.followup(reminder(fromHarness));
    await agent.whenIdle();
    expect(settled.map(turn => [turn.messageIds, turn.text])).toEqual([[['one'], 'I will remind you'], [[], 'the oven!']]);

    // The harness restarted: only its log knows about the reminder.
    const later: SettledTurn[] = [];
    const restarted = new SessionBinding(ctx.agents, { device: 'desktop', sessionId: SessionId('session'), cwd: 'C:\\Temp', onSettled: turn => { later.push(turn); } });
    ctx.on('session/event', (session, event) => { restarted.observe(session, event); });
    agent.followup(reminder(fromChat));
    await agent.whenIdle();
    expect(later.map(turn => turn.text)).toEqual(['the oven again!']);
  });

  it('drops prompts left over from a previous process, but keeps context', async () => {
    const ctx = await makeContext();
    const agent = await ctx.agentLoop.create(SessionId('session'), { provider: 'mock', model: 'mock' });
    agent.inbox.append('next-turn', await toUserMessage(message('old'), 'prompt'));
    agent.inbox.append('next-turn', await toUserMessage(message('note'), 'context'));
    agent.inbox.append('next-turn', await toUserMessage(message('new'), 'prompt'));
    const registry: HarnessAgentRegistry = {
      get: () => undefined, create: () => Promise.reject(new Error('unused')), resume: () => Promise.resolve({ agent, dispose: async () => undefined } as never),
    };
    const binding = new SessionBinding(registry, {
      device: 'laptop', sessionId: SessionId('session'), cwd: 'C:\\Temp', onSettled: () => undefined, isStale: id => id === 'old',
    });
    await binding.ensure();
    expect(agent.inbox.nextTurn.map(item => item.id)).toEqual(['note', 'new']);
  });

  it('announces a session it created, and only then', async () => {
    const ctx = await makeContext();
    const created: string[] = [];
    const bindTo = (id: string) => new SessionBinding(ctx.agents, {
      device: 'desktop', sessionId: SessionId(id), cwd: 'C:\\Temp', onSettled: () => undefined, onCreated: agent => { created.push(agent.id); },
    });
    await ctx.agentLoop.create(SessionId('existing'), { provider: 'mock', model: 'mock' });
    await bindTo('existing').ensure();
    await bindTo('new').ensure();
    await bindTo('new').ensure();
    expect(created).toEqual(['new']);
  });

  it('does not create a new session over one that failed to load', async () => {
    let created = false;
    const registry: HarnessAgentRegistry = {
      get: () => undefined,
      create: () => { created = true; return Promise.reject(new Error('unexpected')); },
      resume: () => Promise.reject(new Error('session log is corrupt')),
    };
    const binding = new SessionBinding(registry, { device: 'laptop', sessionId: SessionId('session'), cwd: 'C:\\Temp', onSettled: () => undefined });
    await expect(binding.ensure()).rejects.toThrow('corrupt');
    expect(created).toBe(false);
  });
});

class FakeAttachments extends AttachmentStore {
  readonly imageLimits = {
    maxImageBytes: 1024, maxImagesPerMessage: 4, maxMessageImageBytes: 4096, maxImagePixels: 1024, maxImageDimension: 1024,
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const,
  };

  async validateImage(): Promise<void> {}

  async saveImage(input: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' }) {
    return { attachmentId: AttachmentId(`sha256:${'1'.repeat(64)}`), mediaType: input.mediaType, bytes: input.data.byteLength, width: 1, height: 1 };
  }

  async readImage(ref: { attachmentId: string }) { return { ref, data: new Uint8Array() }; }

  async saveFile(input: { data: Uint8Array; name?: string }) {
    return { attachmentId: AttachmentId(`sha256:${'2'.repeat(64)}`), name: input.name ?? 'audio', bytes: input.data.byteLength };
  }
}

describe('toUserMessage', () => {
  it('names the speaker, except when the human is prompting directly', async () => {
    const text = async (sender: BridgeMessage['sender'], form: 'prompt' | 'context') =>
      (await toUserMessage(message('id', 'hello', sender), form)).content;
    expect(await text('human', 'prompt')).toEqual([{ type: 'text', text: 'hello' }]);
    const both = await toUserMessage({ ...message('id', 'hello', 'human'), audience: 'both' }, 'prompt');
    expect(both.content).toEqual([{ type: 'text', text: expect.stringMatching(/Answer for yourself now.*\nhello$/s) as string }]);
    expect(await text('desktop', 'prompt')).toEqual([{ type: 'text', text: '[From the desktop agent]\nhello' }]);
    expect(await text('human', 'context')).toEqual([{ type: 'text', text: '[Shared chat, for context only. From the human]\nhello' }]);
  });

  it('is shown by the harness as a readable one-line notice', async () => {
    const summary = async (text: string, role: 'prompt' | 'context', sender: BridgeMessage['sender'] = 'laptop') => {
      const { source } = await toUserMessage(message('id', text, sender), role);
      return source.kind === 'conversation-bridge' ? [source.form, source.summary] : source.kind;
    };
    expect(await summary('[Laptop task finished (84s, 2 steps)]\nAll good.', 'prompt')).toEqual(['notice', 'Laptop task finished (84s, 2 steps)']);
    expect(await summary('\nDisk is fine.\nMore.', 'context')).toEqual(['notice', 'Laptop agent in the shared chat: Disk is fine.']);
    expect(await summary('Check the disk.', 'prompt', 'desktop')).toEqual(['notice', 'Desktop agent: Check the disk.']);
    expect(await summary('hello', 'prompt', 'human')).toBe('user');
  });

  it('attaches media, and refuses media it cannot store', async () => {
    const store = new FakeAttachments(await makeContext());
    const image = { ...message('image', 'look', 'human'), kind: 'image' as const, mime: 'image/png', dataBase64: 'aGVsbG8=' };
    expect((await toUserMessage(image, 'prompt', store)).content.map(block => block.type)).toEqual(['text', 'image']);
    const audio = { ...image, kind: 'audio' as const, mime: 'audio/wav' };
    expect((await toUserMessage(audio, 'prompt', store)).content.map(block => block.type)).toEqual(['text', 'file']);
    await expect(toUserMessage(image, 'prompt')).rejects.toThrow(/attachment adapter/);
  });

  it('shows the agent its input once per message', async () => {
    const { agent, binding } = await bind([textResponse('ok')]);
    await binding.submit({ message: message('two'), context: [message('one', 'earlier', 'human')], steer: false });
    await agent.whenIdle();
    expect(inputs(agent).filter(text => /earlier|two/.test(text))).toHaveLength(2);
  });
});

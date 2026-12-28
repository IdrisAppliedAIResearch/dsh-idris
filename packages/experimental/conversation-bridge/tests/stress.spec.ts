import { describe, expect, it } from 'vitest';
import { play, type Options } from './stress.ts';

/** What happens at random besides messages from the person, tasks between the agents, and tools that take their time. */
const KINDS: Record<string, Options> = {
  'plain': { chats: 2 },
  'lost requests': { loss: 0.15, chats: 2 },
  'stops': { stops: true, chats: 2 },
  'restarts': { restarts: true, chats: 2 },
  'background jobs': { jobs: true, chats: 2 },
  'typing in the harness': { typed: true, jobs: true, chats: 1 },
  'stops, restarts and lost requests': { stops: true, restarts: true, loss: 0.1, chats: 2 },
};
/** Raise this for a longer run. A failure names its seed and can be repeated with it. */
const COUNT = Number(process.env['STRESS_COUNT'] ?? 2);
const FIRST = Number(process.env['STRESS_FROM'] ?? 1);

describe.each(Object.entries(KINDS))('a random hour with %s', (_name, options) => {
  it.each(Array.from({ length: COUNT }, (_value, index) => FIRST + index))('(seed %i)', { timeout: 60_000 }, async seed => {
    const { problems, log } = await play(seed, options);
    expect(problems, log.join('\n')).toEqual([]);
  });
});

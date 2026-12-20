import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { OpencodeApiError, opencodeClient } from '@/lib/opencode/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import {
  BTW_INSTRUCTION,
  BTW_PROMOTION_NOTICE,
  buildBtwHandoffText,
  buildBtwPrompt,
  buildBtwSyntheticTexts,
  cancelBtwExchange,
  closeBtwDialog,
  disposeBtwRequests,
  openBtwComposer,
  openBtwThread,
  runBtwQuestion,
} from './btw';
import { useBtwStore, type BtwThread } from '@/stores/useBtwStore';

type GenerateOptions = { directory?: string | null; signal?: AbortSignal };
type GenerateCall = { sessionId: string; prompt: string; options?: GenerateOptions };

let generateImpl: (sessionId: string, prompt: string, options?: GenerateOptions) => Promise<string>;
let generateSpy: ReturnType<typeof spyOn>;

const makeThread = (parentSessionId = 'parent-1', ownerKey = 'main:parent-1'): string => (
  openBtwComposer(parentSessionId, ownerKey)
);

const threadOf = (parentSessionId = 'parent-1'): BtwThread => {
  const thread = useBtwStore.getState().threadsBySession[parentSessionId]?.[0];
  if (!thread) throw new Error('thread missing');
  return thread;
};

beforeEach(() => {
  useBtwStore.setState({ threadsBySession: {}, dialogByParent: {} });
  generateImpl = () => Promise.resolve('side answer');
  generateSpy = spyOn(opencodeClient, 'generateSessionText').mockImplementation((sessionId, prompt, options) => (
    generateImpl(sessionId, prompt, options)
  ));
});

afterEach(() => {
  generateSpy.mockRestore();
  useBtwStore.setState({ threadsBySession: {}, dialogByParent: {} });
});

describe('buildBtwPrompt', () => {
  test('frames a first question with the native no-tools instruction', () => {
    expect(buildBtwPrompt('  why did step 2 fail?  '))
      .toBe(`${BTW_INSTRUCTION}\n\nwhy did step 2 fail?`);
  });

  test('carries earlier side-question context into follow-ups', () => {
    const prompt = buildBtwPrompt('and then?', [{ question: 'why did step 2 fail?', answer: 'The fixture was stale.' }]);
    expect(prompt).toContain('Earlier side-question context:');
    expect(prompt).toContain('Side question 1: why did step 2 fail?');
    expect(prompt).toContain('Answer 1: The fixture was stale.');
    expect(prompt.endsWith('and then?')).toBe(true);
  });
});

describe('buildBtwSyntheticTexts', () => {
  test('answers the old boundary instructions only in a promoted legacy session', () => {
    expect(buildBtwSyntheticTexts({ isPromotedBtwSession: true })).toEqual([BTW_PROMOTION_NOTICE]);
    expect(buildBtwSyntheticTexts({ isPromotedBtwSession: false })).toEqual([]);
  });
});

describe('runBtwQuestion', () => {
  test('calls only transient generation and stores the answer in the thread', async () => {
    const threadId = makeThread();
    const calls: GenerateCall[] = [];
    generateImpl = (sessionId, prompt, options) => {
      calls.push({ sessionId, prompt, options });
      return Promise.resolve('  the test used the stale fixture  ');
    };

    await runBtwQuestion({
      parentSessionId: 'parent-1',
      threadId,
      directory: '/repo',
      question: 'why did the test fail?',
    });

    expect(calls[0]?.sessionId).toBe('parent-1');
    expect(calls[0]?.prompt).toBe(buildBtwPrompt('why did the test fail?'));
    expect(calls[0]?.options?.directory).toBe('/repo');
    expect(calls[0]?.options?.signal).toBeInstanceOf(AbortSignal);
    expect(generateSpy).toHaveBeenCalledTimes(1);
    const exchange = threadOf().exchanges[0];
    expect(exchange?.status).toBe('answered');
    expect(exchange?.answer).toBe('the test used the stale fixture');
    expect(exchange?.question).toBe('why did the test fail?');
  });

  test('a follow-up keeps the earlier side-question exchange in the prompt', async () => {
    const threadId = makeThread();
    const prompts: string[] = [];
    let count = 0;
    generateImpl = (_sessionId, prompt) => {
      prompts.push(prompt);
      count += 1;
      return Promise.resolve(`answer ${count}`);
    };

    await runBtwQuestion({ parentSessionId: 'parent-1', threadId, directory: null, question: 'first?' });
    await runBtwQuestion({ parentSessionId: 'parent-1', threadId, directory: null, question: 'second?' });

    expect(prompts[0]).toBe(buildBtwPrompt('first?'));
    expect(prompts[1]).toBe(buildBtwPrompt('second?', [{ question: 'first?', answer: 'answer 1' }]));
    expect(threadOf().exchanges.map((exchange) => exchange.answer)).toEqual(['answer 1', 'answer 2']);
  });

  test('an empty reply is a retryable failure, not an answer', async () => {
    const threadId = makeThread();
    generateImpl = () => Promise.resolve('   ');

    await runBtwQuestion({ parentSessionId: 'parent-1', threadId, directory: null, question: 'anything' });

    const exchange = threadOf().exchanges[0];
    expect(exchange?.status).toBe('failed');
    expect(exchange?.failure?.reason).toBe('empty');
  });

  test('maps a missing session apart from an unsupported server', async () => {
    const threadId = makeThread();
    generateImpl = () => Promise.reject(new OpencodeApiError('session.generate', 'missing', {
      status: 404,
      tag: 'SessionNotFoundError',
    }));
    await runBtwQuestion({ parentSessionId: 'parent-1', threadId, directory: null, question: 'first' });
    expect(threadOf().exchanges[0]?.failure?.reason).toBe('session-missing');

    useBtwStore.setState({ threadsBySession: {}, dialogByParent: {} });
    const nextThreadId = makeThread();
    generateImpl = () => Promise.reject(new OpencodeApiError('session.generate', 'not found', { status: 404 }));
    await runBtwQuestion({ parentSessionId: 'parent-1', threadId: nextThreadId, directory: null, question: 'second' });
    expect(threadOf().exchanges[0]?.failure?.reason).toBe('unsupported');
  });

  test('a request that outlives the timeout is aborted and marked retryable', async () => {
    jest.useFakeTimers();
    try {
      const threadId = makeThread();
      generateImpl = (_sessionId, _prompt, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });

      const running = runBtwQuestion({ parentSessionId: 'parent-1', threadId, directory: null, question: 'slow' });
      jest.advanceTimersByTime(300_000);
      await running;

      expect(threadOf().exchanges[0]?.failure?.reason).toBe('timeout');
    } finally {
      jest.useRealTimers();
    }
  });

  test('stopping an exchange aborts its own request and ignores the late answer', async () => {
    const threadId = makeThread();
    let resolveAnswer: (answer: string) => void = () => {};
    let signal: AbortSignal | undefined;
    generateImpl = (_sessionId, _prompt, options) => {
      signal = options?.signal;
      return new Promise((resolve) => { resolveAnswer = resolve; });
    };

    const running = runBtwQuestion({ parentSessionId: 'parent-1', threadId, directory: null, question: 'slow' });
    const exchangeId = threadOf().exchanges[0]?.id;
    if (!exchangeId) throw new Error('exchange missing');
    expect(threadOf().exchanges[0]?.status).toBe('running');
    expect(signal?.aborted).toBe(false);

    cancelBtwExchange('parent-1', threadId, exchangeId);
    expect(signal?.aborted).toBe(true);
    expect(threadOf().exchanges[0]?.failure?.reason).toBe('cancelled');

    resolveAnswer('late answer');
    await running;
    expect(threadOf().exchanges[0]?.status).toBe('failed');
  });

  test('a runtime switch interrupts in-flight requests but keeps the thread history', async () => {
    const threadId = makeThread();
    generateImpl = (_sessionId, _prompt, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });

    const running = runBtwQuestion({ parentSessionId: 'parent-1', threadId, directory: null, question: 'slow' });
    disposeBtwRequests();
    await running;

    expect(threadOf().id).toBe(threadId);
    expect(threadOf().exchanges[0]?.status).toBe('failed');
    expect(threadOf().exchanges[0]?.failure?.reason).toBe('interrupted');
  });

  test('a stale runtime key cannot publish an answer', async () => {
    const threadId = makeThread();
    generateImpl = () => Promise.resolve('answer from the old runtime');

    await runBtwQuestion({
      parentSessionId: 'parent-1',
      threadId,
      directory: null,
      question: 'old runtime',
      runtimeKey: 'runtime-from-before-the-switch',
    });

    expect(getRuntimeKey()).not.toBe('runtime-from-before-the-switch');
    expect(threadOf().exchanges).toEqual([]);
  });

  test('closing the dialog keeps the thread selectable and reopening restores it', () => {
    const firstId = makeThread();
    useBtwStore.getState().beginExchange('parent-1', firstId, 'first');
    useBtwStore.getState().setThreadDraft('parent-1', firstId, '');
    const exchangeId = threadOf().exchanges[0]?.id;
    if (!exchangeId) throw new Error('exchange missing');
    useBtwStore.getState().succeedExchange('parent-1', firstId, exchangeId, 'first answer', 1);
    closeBtwDialog('parent-1', 'main:parent-1');
    expect(useBtwStore.getState().dialogByParent['parent-1']).toBeUndefined();

    const secondId = makeThread();
    expect(secondId).not.toBe(firstId);
    expect(useBtwStore.getState().threadsBySession['parent-1']?.map((thread) => thread.id)).toEqual([secondId, firstId]);
    expect(openBtwThread('parent-1', 'main:parent-1', firstId)).toBe(true);
    expect(useBtwStore.getState().dialogByParent['parent-1']?.threadId).toBe(firstId);
  });

  test('handoff text carries only answered exchanges', () => {
    makeThread();
    const thread = {
      ...threadOf(),
      exchanges: [
        { id: 'one', question: 'why?', answer: 'because', status: 'answered' as const, createdAt: 1, completedAt: 2 },
        { id: 'two', question: 'and?', status: 'failed' as const, failure: { reason: 'empty' as const }, createdAt: 3 },
      ],
    };
    const text = buildBtwHandoffText(thread, 'Continued from a /btw side conversation:');
    expect(text).toContain('Side question 1: why?');
    expect(text).toContain('Answer 1: because');
    expect(text).not.toContain('and?');
  });
});

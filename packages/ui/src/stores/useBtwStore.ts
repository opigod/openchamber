import type { PermissionMode } from './utils/permissionAutoAccept';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { z } from 'zod';
import { findCatalogModel, type Agent } from '@/lib/opencode/model';
import { isAutoModel } from '@/lib/routing/autoModel';
import { createDeferredSafeJSONStorage } from './utils/safeStorage';

type BtwModelSelection = { providerId: string; modelId: string };
export type BtwSelection = {
  agent: string | undefined;
  model: BtwModelSelection | null;
  variant: string | null | undefined;
};

export const btwModelAvailability = (
  providers: readonly { id: string; models: readonly { id: string; modelID: string }[] }[],
  autoReady: boolean,
): ((model: BtwModelSelection) => boolean) | undefined => {
  if (providers.length === 0) return undefined;
  return ({ providerId, modelId }) => {
    if (isAutoModel(providerId, modelId)) return autoReady;
    const provider = providers.find((candidate) => candidate.id === providerId);
    return Boolean(provider && findCatalogModel(provider.models, modelId));
  };
};

export const resolveBtwSelection = ({ agents, savedAgent, savedModel, savedVariant, composerModel, composerVariant, isModelAvailable }: {
  agents: readonly Pick<Agent, 'name' | 'hidden' | 'mode'>[];
  savedAgent: string | null;
  savedModel: BtwModelSelection | null;
  savedVariant?: string | null;
  composerModel: BtwModelSelection | null;
  composerVariant: string | null | undefined;
  isModelAvailable?: (model: BtwModelSelection) => boolean;
}): BtwSelection => {
  const selectable = agents.filter((agent) => !agent.hidden && (agent.mode === 'primary' || agent.mode === 'all'));
  const agent = selectable.find((candidate) => candidate.name === savedAgent)
    ?? selectable.find((candidate) => candidate.name === 'plan')
    ?? selectable[0];
  const savedUsable = savedModel !== null && (isModelAvailable === undefined || isModelAvailable(savedModel));
  return {
    agent: agent?.name,
    model: savedUsable ? savedModel : composerModel,
    variant: savedUsable ? savedVariant : composerVariant,
  };
};

export type BtwFailureReason = 'empty' | 'timeout' | 'unsupported' | 'session-missing' | 'interrupted' | 'cancelled' | 'error';

export type BtwExchangeStatus = 'running' | 'answered' | 'failed';

export type BtwExchange = {
  id: string;
  question: string;
  answer?: string;
  status: BtwExchangeStatus;
  failure?: {
    reason: BtwFailureReason;
    message?: string;
  };
  createdAt: number;
  completedAt?: number;
};

export type BtwThread = {
  id: string;
  parentSessionId: string;
  createdAt: number;
  updatedAt: number;
  draft: string;
  exchanges: BtwExchange[];
};

type BtwDialogState = {
  ownerKey: string;
  threadId: string;
};

type BtwPanelUIState = {
  collapsed?: boolean;
  creating?: boolean;
  destroying?: boolean;
  pending?: boolean;
  pendingPermissionMode?: PermissionMode;
  pendingSend?: symbol;
};

type PersistedBtwThreads = {
  threadsBySession: Record<string, BtwThread[]>;
};

const failureReasonSchema = z.enum(['empty', 'timeout', 'unsupported', 'session-missing', 'interrupted', 'cancelled', 'error']);

const btwFailureSchema = z.object({
  reason: failureReasonSchema,
  message: z.string().optional(),
});

const btwExchangeSchema = z.object({
  id: z.string(),
  question: z.string(),
  answer: z.string().optional(),
  status: z.enum(['running', 'answered', 'failed']),
  failure: btwFailureSchema.optional(),
  createdAt: z.number(),
  completedAt: z.number().optional(),
});

const btwThreadSchema = z.object({
  id: z.string(),
  parentSessionId: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  draft: z.string(),
  exchanges: z.array(btwExchangeSchema),
});

const persistedBtwThreadsSchema = z.object({
  threadsBySession: z.record(z.string(), z.array(btwThreadSchema)),
});

const normalizePersistedExchange = (exchange: z.infer<typeof btwExchangeSchema>): BtwExchange => {
  if (exchange.status !== 'running') return exchange;
  return {
    ...exchange,
    status: 'failed',
    failure: { reason: 'interrupted' },
    completedAt: Date.now(),
  };
};

const normalizePersistedThread = (thread: z.infer<typeof btwThreadSchema>): BtwThread => ({
  ...thread,
  exchanges: thread.exchanges.map(normalizePersistedExchange),
});

type BtwStore = {
  byParent: Record<string, BtwPanelUIState>;
  setPanelState: (parentSessionId: string, patch: BtwPanelUIState) => void;
  clearPanelState: (parentSessionId: string) => void;
  threadsBySession: Record<string, BtwThread[]>;
  dialogByParent: Record<string, BtwDialogState | undefined>;
  createThread: (parentSessionId: string, ownerKey: string) => string;
  openThread: (parentSessionId: string, ownerKey: string, threadId: string) => boolean;
  closeDialog: (parentSessionId: string, ownerKey: string) => void;
  setThreadDraft: (parentSessionId: string, threadId: string, draft: string) => void;
  beginExchange: (parentSessionId: string, threadId: string, question: string) => string | null;
  retryExchange: (parentSessionId: string, threadId: string, exchangeId: string) => string | null;
  succeedExchange: (parentSessionId: string, threadId: string, exchangeId: string, answer: string, completedAt: number) => void;
  failExchange: (
    parentSessionId: string,
    threadId: string,
    exchangeId: string,
    reason: BtwFailureReason,
    message?: string,
    completedAt?: number,
  ) => void;
};

const newId = (prefix: string): string =>
  `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;

const updateThread = (
  state: BtwStore,
  parentSessionId: string,
  threadId: string,
  update: (thread: BtwThread) => BtwThread,
): Partial<BtwStore> | null => {
  const threads = state.threadsBySession[parentSessionId];
  if (!threads) return null;
  let changed = false;
  const next = threads.map((thread) => {
    if (thread.id !== threadId) return thread;
    const updated = update(thread);
    if (updated === thread) return thread;
    changed = true;
    return updated;
  });
  if (!changed) return null;
  return { threadsBySession: { ...state.threadsBySession, [parentSessionId]: next } };
};

export const useBtwStore = create<BtwStore>()(
  persist(
    (set, get) => ({
      byParent: {},
      setPanelState: (parentSessionId, patch) =>
        set((state) => ({
          byParent: {
            ...state.byParent,
            [parentSessionId]: { ...state.byParent[parentSessionId], ...patch },
          },
        })),
      clearPanelState: (parentSessionId) =>
        set((state) => {
          if (!(parentSessionId in state.byParent)) return state;
          const byParent = { ...state.byParent };
          delete byParent[parentSessionId];
          return { byParent };
        }),

      threadsBySession: {},
      dialogByParent: {},

      createThread: (parentSessionId, ownerKey) => {
        const threadId = newId('btw-thread');
        const now = Date.now();
        const thread: BtwThread = {
          id: threadId,
          parentSessionId,
          createdAt: now,
          updatedAt: now,
          draft: '',
          exchanges: [],
        };
        set((state) => {
          const existing = state.threadsBySession[parentSessionId] ?? [];
          const kept = existing.filter((entry) => entry.exchanges.length > 0 || entry.draft.trim().length > 0);
          return {
            threadsBySession: { ...state.threadsBySession, [parentSessionId]: [thread, ...kept] },
            dialogByParent: { ...state.dialogByParent, [parentSessionId]: { ownerKey, threadId } },
          };
        });
        return threadId;
      },

      openThread: (parentSessionId, ownerKey, threadId) => {
        const exists = (get().threadsBySession[parentSessionId] ?? []).some((thread) => thread.id === threadId);
        if (!exists) return false;
        set((state) => ({
          dialogByParent: { ...state.dialogByParent, [parentSessionId]: { ownerKey, threadId } },
        }));
        return true;
      },

      closeDialog: (parentSessionId, ownerKey) =>
        set((state) => {
          const dialog = state.dialogByParent[parentSessionId];
          if (!dialog || dialog.ownerKey !== ownerKey) return state;
          const dialogByParent = { ...state.dialogByParent };
          delete dialogByParent[parentSessionId];
          const threads = state.threadsBySession[parentSessionId];
          if (!threads) return { dialogByParent };
          const kept = threads.filter((thread) => thread.exchanges.length > 0 || thread.draft.trim().length > 0);
          if (kept.length === threads.length) return { dialogByParent };
          const threadsBySession = { ...state.threadsBySession };
          if (kept.length > 0) threadsBySession[parentSessionId] = kept;
          else delete threadsBySession[parentSessionId];
          return { dialogByParent, threadsBySession };
        }),

      setThreadDraft: (parentSessionId, threadId, draft) =>
        set((state) => updateThread(state, parentSessionId, threadId, (thread) => (
          thread.draft === draft ? thread : { ...thread, draft }
        )) ?? state),

      beginExchange: (parentSessionId, threadId, question) => {
        const trimmed = question.trim();
        if (!trimmed) return null;
        const thread = (get().threadsBySession[parentSessionId] ?? []).find((entry) => entry.id === threadId);
        if (!thread || thread.exchanges.some((exchange) => exchange.status === 'running')) return null;
        const exchangeId = newId('btw-exchange');
        const now = Date.now();
        const exchange: BtwExchange = {
          id: exchangeId,
          question: trimmed,
          status: 'running',
          createdAt: now,
        };
        set((state) => updateThread(state, parentSessionId, threadId, (entry) => ({
          ...entry,
          updatedAt: now,
          draft: '',
          exchanges: [...entry.exchanges, exchange],
        })) ?? state);
        return exchangeId;
      },

      retryExchange: (parentSessionId, threadId, exchangeId) => {
        const thread = (get().threadsBySession[parentSessionId] ?? []).find((entry) => entry.id === threadId);
        if (!thread) return null;
        const target = thread.exchanges.find((exchange) => exchange.id === exchangeId);
        if (!target || target.status !== 'failed') return null;
        if (thread.exchanges.some((exchange) => exchange.status === 'running')) return null;
        const now = Date.now();
        set((state) => updateThread(state, parentSessionId, threadId, (entry) => ({
          ...entry,
          updatedAt: now,
          exchanges: entry.exchanges.map((exchange) => (
            exchange.id === exchangeId
              ? { id: exchange.id, question: exchange.question, status: 'running', createdAt: exchange.createdAt }
              : exchange
          )),
        })) ?? state);
        return exchangeId;
      },

      succeedExchange: (parentSessionId, threadId, exchangeId, answer, completedAt) =>
        set((state) => updateThread(state, parentSessionId, threadId, (entry) => {
          const target = entry.exchanges.find((exchange) => exchange.id === exchangeId);
          if (!target || target.status !== 'running') return entry;
          return {
            ...entry,
            updatedAt: completedAt,
            exchanges: entry.exchanges.map((exchange) => (
              exchange.id === exchangeId
                ? { id: exchange.id, question: exchange.question, status: 'answered', answer, createdAt: exchange.createdAt, completedAt }
                : exchange
            )),
          };
        }) ?? state),

      failExchange: (parentSessionId, threadId, exchangeId, reason, message, completedAt) =>
        set((state) => updateThread(state, parentSessionId, threadId, (entry) => {
          const target = entry.exchanges.find((exchange) => exchange.id === exchangeId);
          if (!target || target.status !== 'running') return entry;
          const failedAt = completedAt ?? Date.now();
          const failure = message ? { reason, message } : { reason };
          return {
            ...entry,
            updatedAt: failedAt,
            exchanges: entry.exchanges.map((exchange) => (
              exchange.id === exchangeId
                ? {
                    id: exchange.id,
                    question: exchange.question,
                    status: 'failed',
                    failure,
                    createdAt: exchange.createdAt,
                    completedAt: failedAt,
                  }
                : exchange
            )),
          };
        }) ?? state),
    }),
    {
      name: 'openchamber.btwThreads.v1',
      storage: createDeferredSafeJSONStorage<PersistedBtwThreads>(),
      version: 1,
      partialize: (state): PersistedBtwThreads => ({ threadsBySession: state.threadsBySession }),
      merge: (persisted, current) => {
        const parsed = persistedBtwThreadsSchema.safeParse(persisted);
        if (!parsed.success) return current;
        const threadsBySession: Record<string, BtwThread[]> = {};
        for (const [sessionId, threads] of Object.entries(parsed.data.threadsBySession)) {
          threadsBySession[sessionId] = threads.map(normalizePersistedThread);
        }
        return { ...current, threadsBySession };
      },
    },
  ),
);

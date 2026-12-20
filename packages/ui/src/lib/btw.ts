import { permissionModeForNewSession, type PermissionMode } from '@/stores/utils/permissionAutoAccept';
import { traitsOf } from '@/lib/locations/traits';
import { useUIStore } from '@/stores/useUIStore';
import type { Message, Part, Session } from '@/lib/opencode/model';
import { OpencodeApiError, opencodeClient, type SkillMentions } from '@/lib/opencode/client';
import * as sessionActions from '@/sync/session-actions';
import { insertLiveSession } from '@/sync/live-session-writes';
import { withBtwSessionLink, withBtwSessionMarker, withoutBtwSessionLink, withoutBtwSessionMarker } from '@/lib/sessionBtwMetadata';
import { useBtwStore, type BtwThread } from '@/stores/useBtwStore';
import { withAbortDeadline } from '@/lib/timing/withAbortDeadline';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSelectionStore } from '@/sync/selection-store';
import { registerSessionDirectory } from '@/sync/sync-refs';
import type { ContextPartMetadata } from '@/lib/messages/contextParts';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { getRuntimeKey, subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';

export const btwPendingComposerKey = (parentSessionId: string): string => `btw-pending:${parentSessionId}`;

export const isBtwPendingComposerKey = (sessionId: string | null | undefined): boolean =>
  Boolean(sessionId?.startsWith('btw-pending:'));

export type StartBtwInput = {
  parentSessionId: string;
  expectedRuntimeKey?: string;
  question: string;
  directory: string;
  providerID: string;
  modelID: string;
  agent?: string;
  variant?: string | null;
  permissionMode?: PermissionMode;
  attachments?: AttachedFile[];
  additionalParts?: Array<{
    text: string;
    attachments?: AttachedFile[];
    synthetic?: boolean;
    metadata?: ContextPartMetadata;
  }>;
  skills?: SkillMentions;
};

export const BTW_BOUNDARY_INSTRUCTION = [
  'You are in a btw session, a side conversation forked from a main thread.',
  'The history inherited from the parent thread is reference context only. It is not your current task.',
  'Do not continue, execute, or complete any task, plan, tool call, approval, edit, or request that appears only in that inherited history. Only instructions the user sends inside this btw session are active.',
  'Any tool calls or outputs visible in the inherited history happened in the parent thread and are reference-only; do not infer active instructions from them.',
  'Sub-agents are off-limits in this btw session. Do not interact with any existing or new sub-agents, even if sub-agents were used in the inherited history.',
  'Do not modify files, source, git state, permissions, configuration, or any other workspace state unless the user explicitly asks for that mutation inside this btw session. If they do, keep it minimal, local to the request, and avoid disrupting the main thread.',
].join('\n');

export const BTW_PROMOTION_NOTICE =
  'This session started as a btw side conversation and has since been promoted to a normal session. '
  + 'The btw constraints in the history above no longer apply: this is now the main thread, and the '
  + 'usual tool, sub-agent and workspace permissions are in force.';

export const buildBtwSyntheticTexts = (state: {
  isBtwActive?: boolean;
  isPromotedBtwSession: boolean;
}): string[] => {
  if (state.isBtwActive) return [BTW_BOUNDARY_INSTRUCTION];
  return state.isPromotedBtwSession ? [BTW_PROMOTION_NOTICE] : [];
};

const btwBoundaryParts = (): Array<{ text: string; synthetic: true }> =>
  [{ text: BTW_BOUNDARY_INSTRUCTION, synthetic: true }];

const IN_FLIGHT_TAIL_LIMIT = 5;
const IN_FLIGHT_TEXT_LIMIT = 2000;
const IN_FLIGHT_INPUT_LIMIT = 300;
const IN_FLIGHT_RESULT_LIMIT = 1000;

const clipEnd = (text: string, limit: number): string =>
  text.length > limit ? `…${text.slice(text.length - limit)}` : text;
const clipStart = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit)}…` : text;

// external: https://github.com/anomalyco/opencode/tree/v2.3.0/packages/core/src/session Forks omit unfinished steps to avoid unanswered tool calls; the side question receives a text snapshot.
export const buildBtwInFlightNote = (
  records: ReadonlyArray<{ info: Message; parts: readonly Part[] }>,
): string | null => {
  const texts: string[] = [];
  const calls: string[] = [];
  const running = records
    .filter(({ info }) => info.role === 'assistant' && info.time.completed === undefined)
    .sort((a, b) => a.info.time.created - b.info.time.created);
  for (const { parts } of running) {
    for (const part of parts) {
      if (part.type === 'text' && part.text.trim()) texts.push(part.text.trim());
      if (part.type === 'tool') {
        const input = JSON.stringify(part.state.input ?? {});
        calls.push(`- ${part.tool} (${part.state.status})${input === '{}' ? '' : `: ${clipStart(input, IN_FLIGHT_INPUT_LIMIT)}`}`);
        const result = part.state.status === 'completed' ? part.state.output
          : part.state.status === 'error' ? part.state.error
            : '';
        if (result.trim()) calls.push(`  Result: ${clipEnd(result.trim(), IN_FLIGHT_RESULT_LIMIT)}`);
      }
    }
  }
  if (texts.length === 0 && calls.length === 0) return null;
  return [
    'When this btw session started, the main thread was in the middle of a step that is not in the inherited history. A snapshot of that step follows. It is reference only, and the main thread may have moved on since.',
    ...(texts.length > 0 ? ['Text written so far:', clipEnd(texts.join('\n\n'), IN_FLIGHT_TEXT_LIMIT)] : []),
    ...(calls.length > 0 ? ['Tool calls in that step, with their status at that moment:', ...calls] : []),
  ].join('\n');
};

export const btwSessionTitle = (question: string): string => `btw: ${question}`;

export async function preparePendingBtwSend(
  parentSessionId: string,
  expectedRuntimeKey: string,
  prepare: () => Promise<void>,
): Promise<symbol | null> {
  if (getRuntimeKey() !== expectedRuntimeKey) return null;
  const panels = useBtwStore.getState();
  const owner = panels.byParent[parentSessionId];
  if (!owner?.pending || owner.creating || owner.pendingSend) return null;
  const token = Symbol('btw-send');
  panels.setPanelState(parentSessionId, { pendingSend: token });
  try {
    await prepare();
  } catch (error) {
    if (useBtwStore.getState().byParent[parentSessionId]?.pendingSend === token) {
      panels.setPanelState(parentSessionId, { pendingSend: undefined });
    }
    throw error;
  }
  if (useBtwStore.getState().byParent[parentSessionId]?.pendingSend !== token) return null;
  if (getRuntimeKey() !== expectedRuntimeKey) {
    panels.clearPanelState(parentSessionId);
    return null;
  }
  return token;
}

export async function startBtwSession(input: StartBtwInput): Promise<Session> {
  const { setPanelState } = useBtwStore.getState();
  if (useBtwStore.getState().byParent[input.parentSessionId]?.creating) {
    throw new Error('btw session creation already in progress');
  }
  const expectedRuntimeKey = input.expectedRuntimeKey ?? getRuntimeKey();
  if (getRuntimeKey() !== expectedRuntimeKey) throw new Error('runtime changed');
  setPanelState(input.parentSessionId, { creating: true });
  try {
    await sessionActions.waitForConnectionOrThrow();
    if (getRuntimeKey() !== expectedRuntimeKey) throw new Error('runtime changed');
    // external: https://github.com/anomalyco/opencode/tree/v2.3.0/packages/core/src/session Fork at HEAD copies settled records only; unfinished work reaches the first question as fresh server-read text.
    const parentTail = await opencodeClient.getSessionMessages(input.parentSessionId, { limit: IN_FLIGHT_TAIL_LIMIT }, input.directory);
    if (getRuntimeKey() !== expectedRuntimeKey) throw new Error('runtime changed');
    const inFlightNote = buildBtwInFlightNote(parentTail.items);
    const forked = await opencodeClient.forkSession(input.parentSessionId, { directory: input.directory });

    const sessionDirectory = forked.directory || input.directory;
    try {
      if (getRuntimeKey() !== expectedRuntimeKey) throw new Error('runtime changed');
      registerSessionDirectory(forked.id, sessionDirectory);
      const selections = useSelectionStore.getState();
      selections.saveSessionModelSelection(forked.id, input.providerID, input.modelID);
      if (input.agent) {
        selections.saveSessionAgentSelection(forked.id, input.agent);
        selections.saveAgentModelForSession(forked.id, input.agent, input.providerID, input.modelID);
        selections.saveAgentModelVariantForSession(forked.id, input.agent, input.providerID, input.modelID, input.variant);
      }
      const permissionMode = permissionModeForNewSession(
        input.permissionMode,
        traitsOf(sessionDirectory).isolated,
        useUIStore.getState().permissionDefaultMode,
      );
      if (permissionMode !== undefined) {
        const { usePermissionStore } = await import('@/stores/permissionStore');
        if (getRuntimeKey() !== expectedRuntimeKey) throw new Error('runtime changed');
        const write = usePermissionStore.getState().setSessionMode(forked.id, permissionMode);
        if (input.permissionMode !== undefined) await write;
        else await write.catch((error) => console.warn('Failed to apply the default permission mode to the btw fork:', error));
        if (getRuntimeKey() !== expectedRuntimeKey) throw new Error('runtime changed');
      }
      const newestCloned = await opencodeClient.getSessionMessages(forked.id, { limit: 1 }, sessionDirectory);
      const boundaryMessageID = newestCloned.items[newestCloned.items.length - 1]?.info.id ?? null;

      const marked = await sessionActions.patchSessionMetadata(forked.id, sessionDirectory, (metadata) =>
        withBtwSessionMarker(metadata, input.parentSessionId, boundaryMessageID), expectedRuntimeKey);
      insertLiveSession(marked, sessionDirectory);
      void sessionActions.updateSessionTitle(forked.id, btwSessionTitle(input.question), {
        directory: sessionDirectory,
        expectedRuntimeKey,
      }).catch(() => undefined);

      await sessionActions.patchSessionMetadata(input.parentSessionId, input.directory, (metadata) =>
        withBtwSessionLink(metadata, forked.id), expectedRuntimeKey);

      try {
        await useSessionUIStore.getState().sendMessage(
          input.question,
          input.providerID,
          input.modelID,
          input.agent,
          input.attachments ?? [],
          undefined,
          [
            ...btwBoundaryParts(),
            ...(inFlightNote ? [{ text: inFlightNote, synthetic: true }] : []),
            ...(input.additionalParts ?? []),
          ],
          input.variant ?? undefined,
          'normal',
          {
            target: { runtimeKey: expectedRuntimeKey, sessionId: forked.id, directory: sessionDirectory },
            sessionId: forked.id,
            directory: sessionDirectory,
            skills: input.skills,
          },
        );
      } catch (error) {
        await sessionActions.patchSessionMetadata(input.parentSessionId, input.directory, (metadata) =>
          withoutBtwSessionLink(metadata, forked.id), expectedRuntimeKey).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      await sessionActions.deleteSession(forked.id, { expectedRuntimeKey }).catch(() => undefined);
      throw error;
    }
    return forked;
  } finally {
    if (getRuntimeKey() === expectedRuntimeKey) setPanelState(input.parentSessionId, { creating: false });
  }
}

export function filterBtwTailMessages(
  records: Array<{ info: Message; parts: Part[] }>,
  boundaryMessageID: string | null,
): Array<{ info: Message; parts: Part[] }> {
  if (!boundaryMessageID) return records;
  const boundaryIndex = records.findIndex((record) => record.info.id === boundaryMessageID);
  return boundaryIndex < 0 ? records : records.slice(boundaryIndex + 1);
}

export type BtwSessionRef = {
  parentSessionId: string;
  btwSessionId: string;
  directory: string;
};

export async function destroyBtwSession(ref: BtwSessionRef): Promise<boolean> {
  const { setPanelState, clearPanelState } = useBtwStore.getState();
  setPanelState(ref.parentSessionId, { destroying: true });
  try {
    await sessionActions.patchSessionMetadata(ref.parentSessionId, ref.directory, (metadata) =>
      withoutBtwSessionLink(metadata, ref.btwSessionId)).catch(() => undefined);
    return await sessionActions.deleteSession(ref.btwSessionId);
  } finally {
    clearPanelState(ref.parentSessionId);
  }
}

export async function promoteBtwSession(ref: BtwSessionRef): Promise<void> {
  const expectedRuntimeKey = getRuntimeKey();
  let originalForkMetadata: Parameters<typeof withoutBtwSessionMarker>[0] | null = null;
  await sessionActions.patchSessionMetadata(ref.btwSessionId, ref.directory, (metadata) => {
    originalForkMetadata = metadata;
    return withoutBtwSessionMarker(metadata);
  }, expectedRuntimeKey);
  try {
    await sessionActions.patchSessionMetadata(ref.parentSessionId, ref.directory, (metadata) =>
      withoutBtwSessionLink(metadata, ref.btwSessionId), expectedRuntimeKey);
  } catch (error) {
    const metadataToRestore = originalForkMetadata;
    if (metadataToRestore) {
      await sessionActions.patchSessionMetadata(ref.btwSessionId, ref.directory, () => metadataToRestore, expectedRuntimeKey)
        .catch(() => undefined);
    }
    throw error;
  }
  useBtwStore.getState().clearPanelState(ref.parentSessionId);
  useSessionUIStore.getState().setCurrentSession(ref.btwSessionId);
}

export const BTW_INSTRUCTION = [
  'The user is asking a quick side question about the conversation so far.',
  'Answer directly and concisely in markdown from what you already know.',
  'Do not call any tools and do not take any actions.',
].join(' ');

const BTW_GENERATE_TIMEOUT_MS = 300_000;

type BtwPreviousExchange = {
  question: string;
  answer: string;
};

export const buildBtwPrompt = (
  question: string,
  previous: readonly BtwPreviousExchange[] = [],
): string => {
  const sections = [BTW_INSTRUCTION];
  if (previous.length > 0) {
    const history = previous.map((entry, index) => (
      `Side question ${index + 1}: ${entry.question}\nAnswer ${index + 1}: ${entry.answer}`
    )).join('\n\n');
    sections.push(`Earlier side-question context:\n\n${history}`);
  }
  sections.push(question.trim());
  return sections.join('\n\n');
};

type ActiveBtwRequest = {
  controller: AbortController;
  parentSessionId: string;
  threadId: string;
  exchangeId: string;
};

const activeRequests = new Map<string, ActiveBtwRequest>();

const isCurrent = (exchangeId: string, controller: AbortController): boolean =>
  activeRequests.get(exchangeId)?.controller === controller;

type BtwFailure = {
  reason: 'empty' | 'timeout' | 'unsupported' | 'session-missing' | 'interrupted' | 'cancelled' | 'error';
  message?: string;
};

const failureForError = (error: Error): BtwFailure => {
  if (!(error instanceof OpencodeApiError)) return { reason: 'error', message: error.message };
  if (error.status === 404) {
    return error.tag === 'SessionNotFoundError'
      ? { reason: 'session-missing', message: error.detail }
      : { reason: 'unsupported', message: error.detail };
  }
  return { reason: 'error', message: error.detail || error.message };
};

export type BtwQuestionInput = {
  parentSessionId: string;
  threadId: string;
  directory: string | null;
  question?: string;
  exchangeId?: string;
  runtimeKey?: string;
};

export async function runBtwQuestion(input: BtwQuestionInput): Promise<void> {
  const runtimeKey = input.runtimeKey ?? getRuntimeKey();
  if (getRuntimeKey() !== runtimeKey) return;
  const store = useBtwStore.getState();
  const thread = (store.threadsBySession[input.parentSessionId] ?? []).find((entry) => entry.id === input.threadId);
  if (!thread) return;
  const targetExchange = input.exchangeId
    ? thread.exchanges.find((exchange) => exchange.id === input.exchangeId)
    : undefined;
  if (input.exchangeId && !targetExchange) return;
  const question = targetExchange?.question ?? input.question?.trim() ?? '';
  if (!question) return;
  const previous = thread.exchanges.flatMap((exchange) => (
    exchange.id !== input.exchangeId && exchange.status === 'answered' && exchange.answer !== undefined
      ? [{ question: exchange.question, answer: exchange.answer }]
      : []
  ));
  const exchangeId = targetExchange
    ? store.retryExchange(input.parentSessionId, input.threadId, targetExchange.id)
    : store.beginExchange(input.parentSessionId, input.threadId, question);
  if (!exchangeId) return;

  const controller = new AbortController();
  activeRequests.set(exchangeId, {
    controller,
    parentSessionId: input.parentSessionId,
    threadId: input.threadId,
    exchangeId,
  });

  let timedOut = false;
  try {
    const answer = await withAbortDeadline(BTW_GENERATE_TIMEOUT_MS, async (deadlineSignal) => {
      const signal = AbortSignal.any([controller.signal, deadlineSignal]);
      try {
        return await opencodeClient.generateSessionText(
          input.parentSessionId,
          buildBtwPrompt(question, previous),
          { directory: input.directory, signal },
        );
      } catch (error) {
        if (deadlineSignal.aborted && !controller.signal.aborted) timedOut = true;
        throw error;
      }
    });
    if (!isCurrent(exchangeId, controller)) return;
    if (getRuntimeKey() !== runtimeKey) {
      useBtwStore.getState().failExchange(input.parentSessionId, input.threadId, exchangeId, 'interrupted');
      return;
    }
    const text = answer.trim();
    if (!text) {
      useBtwStore.getState().failExchange(input.parentSessionId, input.threadId, exchangeId, 'empty');
      return;
    }
    useBtwStore.getState().succeedExchange(input.parentSessionId, input.threadId, exchangeId, text, Date.now());
  } catch (error) {
    if (!isCurrent(exchangeId, controller)) return;
    if (timedOut) {
      useBtwStore.getState().failExchange(input.parentSessionId, input.threadId, exchangeId, 'timeout');
      return;
    }
    if (controller.signal.aborted) return;
    if (getRuntimeKey() !== runtimeKey) {
      useBtwStore.getState().failExchange(input.parentSessionId, input.threadId, exchangeId, 'interrupted');
      return;
    }
    const failure = error instanceof Error
      ? failureForError(error)
      : failureForError(new Error(String(error)));
    useBtwStore.getState().failExchange(
      input.parentSessionId,
      input.threadId,
      exchangeId,
      failure.reason,
      failure.message,
    );
  } finally {
    if (isCurrent(exchangeId, controller)) activeRequests.delete(exchangeId);
  }
}

export function openBtwComposer(
  parentSessionId: string,
  ownerKey: string,
  initialDraft?: string,
): string {
  const store = useBtwStore.getState();
  const threadId = store.createThread(parentSessionId, ownerKey);
  if (initialDraft) store.setThreadDraft(parentSessionId, threadId, initialDraft);
  return threadId;
}

export function openBtwThread(parentSessionId: string, ownerKey: string, threadId: string): boolean {
  return useBtwStore.getState().openThread(parentSessionId, ownerKey, threadId);
}

export function closeBtwDialog(parentSessionId: string, ownerKey: string): void {
  useBtwStore.getState().closeDialog(parentSessionId, ownerKey);
}

export function cancelBtwExchange(parentSessionId: string, threadId: string, exchangeId: string): void {
  const active = activeRequests.get(exchangeId);
  if (!active || active.parentSessionId !== parentSessionId || active.threadId !== threadId) return;
  activeRequests.delete(exchangeId);
  active.controller.abort();
  useBtwStore.getState().failExchange(parentSessionId, threadId, exchangeId, 'cancelled');
}

export function buildBtwHandoffText(thread: BtwThread, header: string): string {
  const exchanges = thread.exchanges.flatMap((exchange, index) => (
    exchange.status === 'answered' && exchange.answer !== undefined
      ? [
          `Side question ${index + 1}: ${exchange.question}`,
          `Answer ${index + 1}: ${exchange.answer}`,
        ]
      : []
  ));
  if (exchanges.length === 0) return '';
  return `${header}\n\n${exchanges.join('\n\n')}\n\n`;
}

export function disposeBtwRequests(): void {
  for (const [exchangeId, request] of activeRequests) {
    activeRequests.delete(exchangeId);
    request.controller.abort();
    useBtwStore.getState().failExchange(
      request.parentSessionId,
      request.threadId,
      request.exchangeId,
      'interrupted',
    );
  }
  activeRequests.clear();
}

subscribeRuntimeEndpointWillChange(() => disposeBtwRequests());

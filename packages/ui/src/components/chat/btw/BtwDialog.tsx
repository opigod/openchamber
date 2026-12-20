import React from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/icon/Icon';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';
import { SimpleMarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { isIMECompositionEvent } from '@/lib/ime';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';
import {
  cancelBtwExchange,
  closeBtwDialog,
  openBtwComposer,
  openBtwThread,
  runBtwQuestion,
} from '@/lib/btw';
import { useBtwStore, type BtwExchange, type BtwThread } from '@/stores/useBtwStore';
import { useScopedBlockingForms, useScopedBlockingPermissions } from '@/sync/sync-context';

type BtwDialogProps = {
  parentSessionId: string;
  ownerKey: string;
  directory: string | null;
  onContinueInChat: (thread: BtwThread) => void;
};

const EMPTY_THREADS: BtwThread[] = [];

const failureText = (
  failure: NonNullable<BtwExchange['failure']>,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined => {
  if (failure.reason === 'empty') return t('chat.btw.error.empty');
  if (failure.reason === 'timeout') return t('chat.btw.error.timeout');
  if (failure.reason === 'unsupported') return t('chat.btw.error.unsupported');
  if (failure.reason === 'session-missing') return t('chat.btw.error.sessionMissing');
  if (failure.reason === 'interrupted') return t('chat.btw.error.interrupted');
  if (failure.reason === 'cancelled') return t('chat.btw.error.cancelled');
  return failure.message || t('chat.btw.error.generic');
};

const threadTitle = (thread: BtwThread, t: ReturnType<typeof useI18n>['t']): string => {
  const firstQuestion = thread.exchanges[0]?.question.trim();
  if (firstQuestion) return firstQuestion;
  const draft = thread.draft.trim();
  if (draft) return draft;
  return t('chat.btw.untitled');
};

const BtwThreadSidebar: React.FC<{
  parentSessionId: string;
  ownerKey: string;
  threads: readonly BtwThread[];
  activeThreadId: string;
}> = ({ parentSessionId, ownerKey, threads, activeThreadId }) => {
  const { t } = useI18n();
  const orderedThreads = threads
    .filter((thread) => thread.exchanges.length > 0 || thread.draft.trim().length > 0)
    .slice()
    .sort((left, right) => right.updatedAt - left.updatedAt);

  return (
    <aside className="flex w-full shrink-0 flex-col border-b border-edge/60 bg-[color:color-mix(in_srgb,var(--surface-background)_30%,transparent)] sm:w-56 sm:border-b-0 sm:border-e">
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5">
        <span className="typography-ui-label text-muted-foreground">{t('chat.btw.history')}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2"
          onClick={() => { openBtwComposer(parentSessionId, ownerKey); }}
          aria-label={t('chat.btw.newThread')}
        >
          <Icon name="add" className="size-3.5" />
          <span>{t('chat.btw.newThread')}</span>
        </Button>
      </div>
      <div className="flex max-h-24 flex-row gap-0.5 overflow-x-auto px-2 pb-2 sm:max-h-none sm:flex-1 sm:flex-col sm:overflow-x-hidden sm:overflow-y-auto sm:px-1.5">
        {orderedThreads.length === 0 ? (
          <p className="px-2 py-1 typography-micro text-muted-foreground">{t('chat.btw.historyEmpty')}</p>
        ) : orderedThreads.map((thread) => {
          const active = thread.id === activeThreadId;
          const running = thread.exchanges.some((exchange) => exchange.status === 'running');
          return (
            <button
              key={thread.id}
              type="button"
              data-btw-thread={thread.id}
              onClick={() => { openBtwThread(parentSessionId, ownerKey, thread.id); }}
              aria-current={active ? 'true' : undefined}
              className={cn(
                'flex w-44 min-w-0 shrink-0 items-start gap-1.5 rounded-lg px-2 py-1.5 text-start transition-colors sm:w-full',
                active
                  ? 'bg-[var(--interactive-selection)] text-foreground'
                  : 'text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground',
              )}
            >
              {running ? <span className="mt-1 size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" /> : null}
              <span className="line-clamp-2 min-w-0 break-words typography-ui-label">
                {threadTitle(thread, t)}
              </span>
            </button>
          );
        })}
      </div>
    </aside>
  );
};

const BtwExchangeItem: React.FC<{
  parentSessionId: string;
  threadId: string;
  directory: string | null;
  exchange: BtwExchange;
  copied: boolean;
  onCopy: (exchange: BtwExchange) => void;
}> = ({ parentSessionId, threadId, directory, exchange, copied, onCopy }) => {
  const { t } = useI18n();
  const failure = exchange.failure ? failureText(exchange.failure, t) : undefined;

  return (
    <div className="flex flex-col gap-2" data-btw-exchange={exchange.id} data-btw-exchange-status={exchange.status}>
      <div className="rounded-xl border border-edge/60 bg-[color:color-mix(in_srgb,var(--surface-background)_55%,transparent)] px-3 py-2 typography-ui-label text-foreground whitespace-pre-wrap break-words">
        {exchange.question}
      </div>

      {exchange.status === 'running' ? (
        <div className="flex items-center gap-2 px-1 py-0.5 typography-meta text-muted-foreground" role="status" aria-live="polite">
          <Spinner className="size-4" />
          <span>{t('chat.btw.working')}</span>
        </div>
      ) : null}

      {exchange.status === 'answered' ? (
        <div className="flex flex-col gap-1.5">
          <div className="break-words">
            <SimpleMarkdownRenderer
              content={exchange.answer ?? ''}
              directory={directory}
              variant="assistant"
              className="typography-ui-label"
              fallbackContent={<div className="whitespace-pre-wrap">{exchange.answer}</div>}
            />
          </div>
          <div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1.5 px-2"
              onClick={() => { onCopy(exchange); }}
              aria-label={copied ? t('chat.btw.copied') : t('chat.btw.copy')}
            >
              <Icon name={copied ? 'check' : 'file-copy'} className="size-3.5" />
              {copied ? t('chat.btw.copied') : t('chat.btw.copy')}
            </Button>
          </div>
        </div>
      ) : null}

      {exchange.status === 'failed' ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 py-0.5" role="alert">
          <span className="typography-meta text-[var(--status-error)] break-words">
            {failure || t('chat.btw.error.generic')}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2"
            onClick={() => {
              void runBtwQuestion({
                parentSessionId,
                threadId,
                directory,
                exchangeId: exchange.id,
                runtimeKey: getRuntimeKey(),
              });
            }}
          >
            {t('chat.btw.retry')}
          </Button>
        </div>
      ) : null}
    </div>
  );
};

const BtwDialogContent: React.FC<BtwDialogProps & {
  thread: BtwThread;
  threads: readonly BtwThread[];
}> = ({
  parentSessionId,
  ownerKey,
  directory,
  onContinueInChat,
  thread,
  threads,
}) => {
  const { t } = useI18n();
  const setThreadDraft = useBtwStore((state) => state.setThreadDraft);
  const [copiedExchangeId, setCopiedExchangeId] = React.useState<string | null>(null);

  const permissions = useScopedBlockingPermissions(parentSessionId, directory ?? undefined);
  const forms = useScopedBlockingForms(parentSessionId, directory ?? undefined);
  const mainWaiting = permissions.length > 0 || forms.length > 0;
  const runningExchange = thread.exchanges.find((exchange) => exchange.status === 'running');
  const hasAnsweredExchange = thread.exchanges.some((exchange) => exchange.status === 'answered');

  const close = () => { closeBtwDialog(parentSessionId, ownerKey); };

  const submit = () => {
    const question = thread.draft.trim();
    if (!question || runningExchange) return;
    setThreadDraft(parentSessionId, thread.id, '');
    void runBtwQuestion({
      parentSessionId,
      threadId: thread.id,
      directory,
      question,
      runtimeKey: getRuntimeKey(),
    });
  };

  const copyAnswer = (exchange: BtwExchange) => {
    if (!exchange.answer) return;
    void copyTextToClipboard(exchange.answer).then((result) => {
      if (result.ok) setCopiedExchangeId(exchange.id);
      else toast.error(t('terminalView.toast.copyFailed'));
    });
  };

  const continueInChat = () => {
    if (!hasAnsweredExchange) return;
    onContinueInChat(thread);
    close();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent
        data-btw-dialog="true"
        showCloseButton
        className="h-[min(76dvh,600px)] max-w-[min(820px,calc(100vw-2rem))] gap-0 overflow-hidden p-0 bg-[color:color-mix(in_srgb,var(--surface-elevated)_var(--oc-glass-popover-opacity),transparent)] backdrop-blur-[var(--oc-glass-blur)] backdrop-saturate-[var(--oc-glass-saturation)]"
      >
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <BtwThreadSidebar
            parentSessionId={parentSessionId}
            ownerKey={ownerKey}
            threads={threads}
            activeThreadId={thread.id}
          />

          <section className="flex min-h-0 min-w-0 flex-1 flex-col">
            <DialogHeader className="shrink-0 gap-1 border-b border-edge/50 px-4 py-3 pe-10 text-start">
              <DialogTitle className="flex items-center gap-2">
                <Icon name="chat-ai-3" className="size-4 text-muted-foreground" />
                /btw
              </DialogTitle>
              <DialogDescription>{t('chat.btw.description')}</DialogDescription>
            </DialogHeader>

            {mainWaiting ? (
              <div className="mx-4 mt-3 shrink-0 rounded-lg border border-[var(--status-warning)]/30 bg-[color:color-mix(in_srgb,var(--status-warning)_10%,transparent)] px-3 py-2 typography-meta text-foreground backdrop-blur-sm">
                {t('chat.btw.mainWaiting')}
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 overlay-scrollbar-target" data-btw-thread-scroll="true">
              {thread.exchanges.length === 0 ? (
                <div className="flex h-full min-h-24 items-center justify-center px-4 text-center typography-meta text-muted-foreground">
                  {t('chat.btw.emptyThread')}
                </div>
              ) : (
                <div className="flex flex-col gap-4">
                  {thread.exchanges.map((exchange) => (
                    <BtwExchangeItem
                      key={exchange.id}
                      parentSessionId={parentSessionId}
                      threadId={thread.id}
                      directory={directory}
                      exchange={exchange}
                      copied={copiedExchangeId === exchange.id}
                      onCopy={copyAnswer}
                    />
                  ))}
                </div>
              )}
            </div>

            <div className="shrink-0 border-t border-edge/50 bg-[color:color-mix(in_srgb,var(--surface-background)_25%,transparent)] px-4 py-3">
              <textarea
                key={thread.id}
                autoFocus={thread.exchanges.length === 0}
                value={thread.draft}
                onChange={(event) => setThreadDraft(parentSessionId, thread.id, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.shiftKey || isIMECompositionEvent(event)) return;
                  event.preventDefault();
                  submit();
                }}
                rows={2}
                disabled={Boolean(runningExchange)}
                placeholder={thread.exchanges.length > 0 ? t('chat.btw.followUpHint') : t('chat.btw.draftHint')}
                aria-label={thread.exchanges.length > 0 ? t('chat.btw.followUpHint') : t('chat.btw.draftHint')}
                className="min-h-[64px] w-full resize-y rounded-xl border border-edge/70 bg-[color:color-mix(in_srgb,var(--surface-background)_55%,transparent)] px-3 py-2 typography-ui-label text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-[var(--interactive-border)] disabled:opacity-60"
              />
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {hasAnsweredExchange ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1.5 px-2"
                      onClick={continueInChat}
                    >
                      <Icon name="chat-forward" className="size-3.5" />
                      {t('chat.btw.continueInChat')}
                    </Button>
                  ) : null}
                  <span className="hidden typography-micro text-muted-foreground md:inline">{t('chat.btw.textOnly')}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {runningExchange ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 gap-1.5 px-2"
                      onClick={() => {
                        cancelBtwExchange(parentSessionId, thread.id, runningExchange.id);
                      }}
                    >
                      <Icon name="stop" className="size-3.5" />
                      {t('chat.btw.stop')}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 px-3"
                    onClick={submit}
                    disabled={!thread.draft.trim() || Boolean(runningExchange)}
                  >
                    {t('chat.btw.ask')}
                  </Button>
                </div>
              </div>
            </div>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
};

const BtwDialogView: React.FC<BtwDialogProps> = ({
  parentSessionId,
  ownerKey,
  directory,
  onContinueInChat,
}) => {
  const dialog = useBtwStore((state) => state.dialogByParent[parentSessionId]);
  const threads = useBtwStore((state) => state.threadsBySession[parentSessionId] ?? EMPTY_THREADS);
  if (!dialog || dialog.ownerKey !== ownerKey) return null;
  const thread = threads.find((entry) => entry.id === dialog.threadId);
  if (!thread) return null;
  return (
    <BtwDialogContent
      parentSessionId={parentSessionId}
      ownerKey={ownerKey}
      directory={directory}
      onContinueInChat={onContinueInChat}
      thread={thread}
      threads={threads}
    />
  );
};

export const BtwDialog = React.memo(BtwDialogView);

# BTW

## Ownership

The module owns both `/btw` surfaces: the transient `BtwDialog` used by the current stateless side question, and the legacy fork-backed `BtwPanel` kept for old `/btw` sessions. Side questions run through `runBtwQuestion` in `@/lib/btw`, which calls OpenCode `session.generate` on the parent session and never creates, forks, or writes session history. Side-question threads and exchanges live in `useBtwStore.threadsBySession` and persist per parent session through `createDeferredSafeJSONStorage`; the active dialog owner lives in `useBtwStore.dialogByParent` and is checked against the owning composer column so two panels cannot stack dialogs. The legacy panel's fork lifecycle belongs to `@/lib/btw`; its UI-only state lives in `useBtwStore.byParent`. The transcript body is the shared `MessageList`; this module owns only the fork tail, the footer cards and the body height.

## Stateless side-question invariants

- `/btw` is planned as a local action even in a new-session draft, so it can explain that a session is needed without creating one. The draft text stays in the composer and nothing is sent.
- `/btw` always opens a new thread; older threads stay in the dialog sidebar for this parent session. Selecting an old thread reopens its transcript and draft for follow-ups, and the New action starts another thread without deleting the old ones.
- Each thread can hold multiple exchanges. A follow-up prompt carries the thread's earlier answered exchanges into `session.generate`, so the side conversation keeps its own context even though the main session never stores it.
- Threads survive closing the dialog and app reloads. A running exchange left in persisted state becomes a retryable interrupted failure on rehydrate; closing the dialog does not abort a running exchange, and Stop aborts only that exchange.
- The dialog uses the parent session's model and context through `session.generate`; attachments stay in the composer. Each request owns its `AbortController` and a five-minute timeout; stopping it never affects the main turn.
- Request state is memory-only for in-flight controllers. A stale runtime key or exchange id cannot publish an answer into another request; a runtime switch interrupts in-flight exchanges while keeping persisted history.
- The dialog is keyed by parent session and composer owner (`ChatColumnIdentity` + session id). Continue in chat copies every answered exchange into the main composer and focuses that column's composer, so the main agent receives the side context when the next message is sent.
- Legacy fork sessions remain hidden and promoted fork sessions keep receiving the synthetic notice that lifts the old boundary instructions. New side questions do not write btw metadata or link metadata.

## Decisions

### Why persisted threads and not one transient request

Closing the dialog must not lose a side conversation, and follow-ups need earlier side-question context that the parent session does not hold. Each parent session stores a list of threads with exchanges and draft; only the list is persisted, while controllers and dialog ownership stay in memory. Persisted running exchanges normalize to interrupted on load because their controller cannot survive a restart.

### Why the main composer receives the handoff text

The main agent only sees messages in the parent session. Continue in chat builds a readable transcript of the answered side exchanges and restores it into that column's composer instead of silently sending a turn, so the user can add their instruction before the main agent sees and records the btw context.

### Why glass dialog styling

The 2.11 shell uses translucent glass surfaces (`--oc-glass-popover-opacity`, `--oc-glass-blur`, `--oc-glass-saturation`). The dialog uses the same tokens over the dialog backdrop and a two-pane layout that becomes a horizontal history strip on narrow screens, keeping the sidebar reachable on Android.

## Invariants

- The main composer is also the BTW input. The panel docks above it on desktop and mobile and leaves it uncovered.
- Panel identity comes from the parent's authoritative metadata and requires the linked fork to exist in the live stores. Deletion from another client or the sidebar removes the panel without separate deletion tracking. The fork's directory can be server-canonicalized.
- Live data uses the fork's identity, and the transcript shows only messages after its inherited-history boundary. That tail is rendered through the shared `MessageList`, so the turn projection, activity fold, row window and live tail are the main chat's, not a panel copy.
- Collapse returns the composer to the parent while the fork continues running. Promotion makes the fork a normal session and navigates to it. Destruction leaves the parent conversation untouched.
- A collapsed panel yields the dock to a parent permission or question so the parent cannot wait on an invisible request.
- Composer and popup Escape handlers have priority. The panel owner decides whether exiting cancels or collapses.
- The working indicator keeps its row reserved to prevent a line-height layout shift. Its clock pauses while the row is invisible because the mounted clock otherwise continues stepping.
- The session error notice remains available when a turn fails before producing an assistant reply, so a lone question still has a visible failure explanation.

## Decisions

### Why primitive subscriptions and memoization and not whole-session updates

Live session readers return primitives, and the panel-state object keeps its identity until a field changes. Status and timestamp updates arrive throughout a turn without changing the BTW link; the memoized panel also avoids rerendering for composer keystrokes because it does not depend on draft text.

### Why the last conversation message and not the last record

Plumbing roles can trail an assistant message. Working-state completion follows the last conversation message so those records cannot hide an incomplete assistant turn.

### Why the shared MessageList and not a per-panel transcript

Rendering each tail message through `ChatMessage` skipped the main chat's turn projection: no phase group lines, no fold header, no row window, and the Activity setting never applied here. A per-panel copy would drift from every later change to the turn projection and activity view.

The shared `MessageList` already owns the turn projection, the row window, the fold and the live tail. The panel supplies the tail records, the footer cards and the body height.

### Who follows the answer

The panel owns following (`hooks/useBtwTranscriptFollow.ts`); the transcript engine only reports content growth and keeps a released reader's position. Following hooks the engine's total-size listeners, not row changes alone: streamed text grows the live tail without adding a row, and footer cards grow below the rows. Growth never releases following. Only the reader does: scrolling up, or opening a folded row while the panel overflows. Returning to the end resumes it.

### Why one scroller with the overlay scrollbar

The transcript's own scroller is the only scroller in the panel; a wrapper scroller would fight the engine's window and anchoring. The panel keeps the overlay scrollbar and edge fades the panel had before it moved to `MessageList`, attached to that scroller, so crossing the overflow threshold does not shift the text. The body is a flex column whose scroller shrinks, so the frame's measured maximum reaches the scroller and the last row and footer cards stay reachable inside the frame. The body carries `data-selection-menu-boundary` so the text selection menu still clamps and hides within the panel.

### Why measured mobile room and not a viewport-height cap

The on-screen keyboard raises the composer anchor, so a viewport-height cap can push the panel under the app header. The frame's max height is the measured room above the anchor, bounded by the lead digest row when it is on screen and by the app header otherwise; it only tightens the scroll body's `min(55vh, 520px)` cap. The scroll body has no minimum height: when room runs short it shrinks first, and when even the header has no room the frame clips from the bottom, so the close button's top stays below the digest instead of sliding under it (the digest stacks above the composer slot). Resize observers on the transcript and the composer slot keep that bound current: the panel is memoized, so a digest that appears after mount or a draft that grows the floating composer does not re-render it.

The frame's bottom stays anchored as the cap changes. The height clamp subtracts the distance to the body bottom measured while the body still had height. The spacer below the body keeps its height while the transcript shrinks. At zero height the body's own bottom moves with the cap; reading that edge directly can recalculate the cap indefinitely and crash the chat.

### Why separate keyed panels and not one changing frame

Separate keyed stages and collapsed/expanded panels allow cross-fades. Exit propagation lets the whole sheet's exit reach whichever panel is visible.

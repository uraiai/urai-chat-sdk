/**
 * The conversation store: one state machine, no DOM.
 *
 * `createChatStore` is **pure** — it opens no connection, reads no
 * storage, starts no timer. Every side effect sits behind `start()`.
 * That is what makes it safe to construct in a React `useState`
 * initializer under StrictMode, and trivially seedable in tests.
 *
 * Two structural properties the views depend on:
 *
 *  - `getState()` returns a cached reference that changes only on a real
 *    transition. Building a snapshot per call is the classic
 *    `useSyncExternalStore` infinite-loop trap.
 *  - The in-flight turn lives in `state.stream`, separate from
 *    `state.messages`. During streaming, `messages` keeps its identity,
 *    so a memoized message row cannot re-render per token.
 */
import type { ResolvedConfig } from "../config";
import type {
  ServerMessage,
  ThreadArchive,
  ThreadSummary,
  WidgetAttachment,
} from "../transport";
import type { ThreadChangeReason, WidgetEvent } from "../events";
import { createReasoning } from "./reasoning";
import { createToolActivity } from "./tool-activity";
import { hydrateHistory, commitStream } from "./messages";
import { freshFiles, shownFileVersions, withoutFiles } from "./files";
import { parseDisplayComponent } from "./components";
import { createDelegateList } from "./delegates";
import {
  createClientToolRunner,
  parseClientToolCall,
  type ClientToolApproval,
  type ClientToolsSource,
} from "./client-tools";
import { createNullSessionStore, type SessionStore } from "./persistence";
import type { ChatTransport } from "./transport-port";
import type {
  ChatAttachment,
  ChatMessage,
  ChatState,
  PendingAttachment,
  WidgetVars,
} from "./types";

export interface ChatStoreDeps {
  transport: ChatTransport | null;
  config: ResolvedConfig;
  userId: string;
  vars?: WidgetVars | null;
  collections?: string[] | null;
  /** Open this thread on `start()` instead of auto-restoring. */
  threadId?: string | null;
  /** See `ChatState.readOnly`. */
  readOnly?: boolean;
  session?: SessionStore;
  emit?: (event: WidgetEvent) => void;
  /**
   * "raf" coalesces every transition landing in one frame into a single
   * notification — without it a fast stream notifies per token. "sync"
   * notifies immediately, which is what tests want so none of them need
   * fake timers. Defaults to "raf" in a browser, "sync" otherwise.
   */
  batch?: "raf" | "sync";
  /**
   * How often, in ms, a streaming turn checks history for a reply the
   * stream never delivered — see `watchTurn`. `0` turns the check off.
   * Defaults to 5000.
   */
  turnPollMs?: number;
  /**
   * Tools the host declares and runs itself (see `client-tools.ts`). Sent
   * with every message; calls arrive on the turn's stream.
   */
  clientTools?: ClientToolsSource;
}

export interface ChatActions {
  /** Runs the mount-time effects: auto-restore. Idempotent. */
  start(): Promise<void>;
  /** Cancels in-flight work and re-arms; `start()` may be called again. */
  stop(): void;

  setDraft(text: string): void;
  send(text?: string): Promise<void>;

  /**
   * Stop the running reply on the server. Open approval cards are declined
   * and running client tools aborted first, so the turn ends promptly. A
   * no-op when nothing is running or `state.canStop` is false. The stream
   * then ends the usual way, with whatever the reply had so far.
   */
  stopTurn(): Promise<void>;

  /** Answer an inline approval card (`state.approvals`): run the call. */
  approveToolCall(id: string): void;
  /** Answer an inline approval card: refuse the call, optionally saying why. */
  declineToolCall(id: string, note?: string): void;

  addFiles(files: File[] | FileList): void;
  removeAttachment(localId: number): void;

  loadThreads(): Promise<void>;
  setThreadQuery(query: string): void;
  selectThread(threadId: string): Promise<void>;
  /**
   * Show a thread the host chose — one it saved from a `thread-change`
   * event. Clears the transcript, loads the history and the thread's
   * metadata, and emits `thread-change` with reason `opened`. A thread that
   * is not this visitor's comes back as `threadLoad: "not-found"` plus an
   * `error` event. `null` clears the conversation.
   */
  openThread(threadId: string | null): Promise<void>;
  /**
   * A thread's title and timestamps, for a host listing saved threads.
   * `null` when it is not this visitor's, or on failure.
   */
  fetchThreadSummary(threadId: string): Promise<ThreadSummary | null>;
  newConversation(opts?: NewConversationArg): void;

  /**
   * Fetch a remote attachment's bytes. Views go through this rather
   * than the transport so they never need the visitor header — and so
   * an `<img src>` can never be used, which would leak one visitor's
   * files to another through the shared widget token.
   */
  fetchAttachmentBlob(attachment: ChatAttachment): Promise<Blob | null>;
  /**
   * Fetch a workspace file from the current thread. Same reason as
   * attachments for going through the store. `null` on failure or with
   * no thread.
   *
   * Show an image through an object URL in an `<img>`, and offer anything
   * else as a download — never open the object URL of an SVG or HTML
   * file in a tab (see `isScriptableFile`).
   */
  fetchFileBlob(path: string): Promise<Blob | null>;
  /**
   * Fetch the current thread's whole workspace as a zip, for the view to
   * save (`saveBlob` from the core entry). `null` when there is no thread,
   * a download is already running, or it failed — a failure also leaves an
   * error row, since nothing else would tell the visitor.
   */
  downloadArchive(): Promise<ThreadArchive | null>;
  setUser(id: string, vars?: WidgetVars | null): void;
  setVars(vars: WidgetVars | null): void;
  /**
   * Scope this conversation's knowledge search to these collection ids, on
   * top of the assistant's own. Same buffering rule as `setVars`: with a live
   * thread it patches the server, with none yet it is held for the next lazy
   * create.
   */
  setCollections(collections: string[] | null): void;
  applyConfig(config: ResolvedConfig): void;
}

/**
 * Argument to `newConversation`. Historically a bare vars object, and hosts
 * still call it that way, so the options form is detected by the presence of
 * a `vars` or `collections` key — see [`asNewConversationOptions`].
 */
export type NewConversationArg =
  | WidgetVars
  | null
  | { vars?: WidgetVars | null; collections?: string[] | null };

/** Normalise [`NewConversationArg`] into its object form. */
export function asNewConversationOptions(arg?: NewConversationArg): {
  vars?: WidgetVars | null;
  collections?: string[] | null;
} {
  if (arg === undefined) return {};
  if (arg === null) return { vars: null };
  if ("vars" in arg || "collections" in arg) {
    return arg as { vars?: WidgetVars | null; collections?: string[] | null };
  }
  return { vars: arg as WidgetVars };
}

export interface ChatStore {
  getState(): ChatState;
  subscribe(listener: () => void): () => void;
  actions: ChatActions;
  /** Flush a pending batched notification now. Tests and teardown. */
  flush(): void;
}

function initialState(deps: ChatStoreDeps): ChatState {
  return {
    config: deps.config,
    userId: deps.userId,
    vars: deps.vars ?? null,
    collections: deps.collections ?? null,
    threadId: null,
    readOnly: !!deps.readOnly,
    thread: null,
    threadLoad: "idle",
    forceNewOnNextCreate: false,
    messages: [],
    stream: null,
    draft: "",
    attachments: [],
    status: "idle",
    threads: { items: null, query: "", loading: false },
    archive: "idle",
    approvals: [],
    canStop: !!deps.transport?.stopTurn,
    error: null,
  };
}

/**
 * The HTTP status a transport error carries (`WidgetHttpError`), read
 * structurally: `instanceof` fails when two bundles each hold a copy of the
 * class, as a host's bundler can arrange.
 */
function httpStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

/**
 * Whether history already holds the finished reply `messageId`.
 *
 * The server writes the assistant row empty at send time with a null
 * `reasoning`, and fills in both only when the turn is finalized —
 * `reasoning` becomes a string then, even an empty one. So a non-null
 * `reasoning` marks a finished turn. A later message in the thread
 * settles it too.
 */
export function isTurnFinished(
  messages: ServerMessage[],
  messageId: string,
): boolean {
  const reply = messages.find((m) => m.id === messageId);
  if (!reply) return false;
  if (reply.reasoning !== null && reply.reasoning !== undefined) return true;
  return messages.some((m) => m.message_idx > reply.message_idx);
}

export function createChatStore(deps: ChatStoreDeps): ChatStore {
  // Read-only never touches the visitor's saved thread: viewing an old
  // conversation must not move the one their live chat resumes.
  const session =
    (!deps.readOnly && deps.session) || createNullSessionStore();
  const emit = deps.emit ?? (() => {});
  const batch =
    deps.batch ??
    (typeof requestAnimationFrame === "function" ? "raf" : "sync");

  let state = initialState(deps);
  const listeners = new Set<() => void>();
  // One runner (and one instance id) for the store's whole life, so a call
  // this instance claimed is still recognised after a stream reconnect.
  // Inline approvals: the card in the reply resolves these.
  const approvalResolvers = new Map<string, (a: ClientToolApproval) => void>();
  const settleApproval = (id: string, answer: ClientToolApproval) => {
    const resolve = approvalResolvers.get(id);
    if (!resolve) return;
    approvalResolvers.delete(id);
    set({ approvals: state.approvals.filter((a) => a.id !== id) });
    resolve(answer);
  };
  const clientTools = createClientToolRunner(
    deps.clientTools,
    deps.transport,
    (error) => emit({ type: "error", error }),
    (pending) =>
      new Promise<ClientToolApproval>((resolve) => {
        approvalResolvers.set(pending.id, resolve);
        set({ approvals: [...state.approvals, pending] });
      }),
  );

  /**
   * Re-armable generation counter, not a one-way `destroyed` latch. A
   * latch cannot survive StrictMode's mount → unmount → mount, which
   * would leave the second mount permanently inert.
   */
  let gen = 0;
  let started = false;
  let scheduled = false;
  let closeStream: (() => void) | null = null;
  let stopWatch: (() => void) | null = null;
  const turnPollMs = deps.turnPollMs ?? 5000;
  let localIdSeq = 0;
  const inflightUploads = new Set<Promise<void>>();
  let localMessageSeq = 0;
  /** Bumped per `openThread`, so a slower earlier open cannot land last. */
  let openSeq = 0;
  /**
   * A host-requested thread not yet opened. `start()` opens it instead of
   * auto-restoring, and a StrictMode stop → start re-issues it.
   */
  let pendingOpen: string | null = deps.threadId || null;
  /** The host's latest `openThread` argument; a read-only view reopens it for a new visitor. */
  let hostThreadId: string | null = deps.threadId || null;
  const readOnlyWarned = new Set<string>();

  function notify() {
    for (const l of [...listeners]) l();
  }

  function schedule(coalesce: boolean) {
    // Coalescing is for the streaming hot path only. Deferring a
    // composer keystroke by a frame would make a controlled input drop
    // characters, so every user-initiated transition notifies at once.
    if (!coalesce || batch === "sync") {
      if (scheduled) scheduled = false;
      notify();
      return;
    }
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      if (!scheduled) return;
      scheduled = false;
      notify();
    });
  }

  function set(patch: Partial<ChatState>, opts?: { coalesce?: boolean }) {
    state = { ...state, ...patch };
    schedule(!!opts?.coalesce);
  }

  function flush() {
    if (scheduled) {
      scheduled = false;
      notify();
    }
  }

  const nextLocalId = () => `local:${++localMessageSeq}`;

  /**
   * The only place `threadId` changes. Emitting here rather than at each
   * call site is what keeps `thread-change` from missing a path.
   */
  function setThread(
    threadId: string | null,
    reason: ThreadChangeReason,
    patch: Partial<ChatState> = {},
  ) {
    const previousThreadId = state.threadId;
    set({ ...patch, threadId });
    if (previousThreadId !== threadId) {
      emit({ type: "thread-change", threadId, previousThreadId, reason });
    }
  }

  /** True (and a one-time warning) when a write is refused in read-only mode. */
  function refuseReadOnly(action: string): boolean {
    if (!state.readOnly) return false;
    if (!readOnlyWarned.has(action)) {
      readOnlyWarned.add(action);
      console.warn(`[UraiChat] ${action}() ignored: the chat is read-only`);
    }
    return true;
  }

  function pushMessage(message: ChatMessage) {
    set({ messages: [...state.messages, message] });
  }

  function pushError(message: string) {
    pushMessage({
      id: nextLocalId(),
      role: "error",
      content: message,
      reasoning: null,
      attachments: [],
    });
  }

  function stopStream() {
    if (closeStream) {
      closeStream();
      closeStream = null;
    }
    if (stopWatch) {
      stopWatch();
      stopWatch = null;
    }
  }

  /**
   * Fallback for a stream that never ends. Older chat-service builds
   * hold a stream opened after its turn finished open forever, never
   * sending `complete` or `done`, so the turn would spin. So while a
   * turn streams, history is checked every `turnPollMs`. Once it holds
   * the finished reply, the stream closes, the transcript is reloaded
   * from history and the turn ends as if `done` had arrived.
   *
   * Current servers send `complete` (or an error, for a turn that died)
   * to a stream opened with its `stream_url` at any point, so this is
   * a safety net for older servers and dropped connections.
   */
  function watchTurn(g: number, threadId: string, messageId: string) {
    const transport = deps.transport;
    if (!transport || !(turnPollMs > 0)) return;
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const msgs = await transport.listMessages(threadId);
        if (g !== gen || state.stream?.messageId !== messageId) return;
        runPendingCalls(msgs, messageId, threadId);
        if (!isTurnFinished(msgs, messageId)) return;
        const content = msgs.find((m) => m.id === messageId)?.content ?? "";
        stopStream();
        set({ messages: hydrateHistory(msgs), stream: null, status: "idle" });
        emit({ type: "assistant-reply", content });
      } catch {
        // Transient: the next tick tries again.
      } finally {
        checking = false;
      }
    }, turnPollMs);
    stopWatch = () => clearInterval(timer);
  }

  // ---------------------------------------------------------------
  // Threads
  // ---------------------------------------------------------------

  /**
   * Resolve the thread to send into, creating one if needed.
   *
   * The create path always sends `force_new: true`. The two ways in are
   * (a) the visitor never had a cached thread and (b) the cached one was
   * invalid — in both cases the visitor's expectation is "I'm starting
   * something new." Without it the server quietly resumes their most
   * recent thread, which makes the widget feel like it drops people into
   * a conversation they don't remember. Resuming a past thread is the
   * switcher's job, and that path goes through `selectThread`.
   *
   * Note `forceNewOnNextCreate` does NOT gate this — it only gates
   * auto-restore.
   */
  async function ensureThread(g: number): Promise<string> {
    if (!deps.transport) throw new Error("transport unavailable");
    if (state.threadId) return state.threadId;

    // A pending reset skips the cache outright. Clearing storage above
    // already covers the normal path; this stops any future caller that
    // nulls `threadId` without clearing storage from silently resuming.
    const cached = state.forceNewOnNextCreate ? null : session.load();
    if (cached) {
      // Validated before it becomes the thread, so a stale id never
      // surfaces as a `thread-change` for a thread that is not there.
      try {
        const msgs = await deps.transport.listMessages(cached);
        if (g !== gen) return cached;
        setThread(
          cached,
          "restored",
          msgs.length > 0 ? { messages: hydrateHistory(msgs) } : {},
        );
        return cached;
      } catch {
        // Stale cache (e.g. the server rotated tokens) — drop and
        // start fresh rather than stranding the visitor.
        session.clear();
      }
    }

    const body: {
      force_new: boolean;
      vars?: WidgetVars;
      collections?: string[];
    } = { force_new: true };
    if (state.vars) body.vars = state.vars;
    if (state.collections) body.collections = state.collections;
    const result = await deps.transport.createOrResumeThread(body);
    setThread(result.thread_id, "created", { forceNewOnNextCreate: false });
    session.save(result.thread_id);
    return result.thread_id;
  }

  /**
   * Restore the visitor's last conversation. Skipped when a reset is
   * pending, so "New conversation" is not undone by a remount.
   */
  async function autoRestore(g: number): Promise<void> {
    if (!deps.transport) return;
    if (state.threadId || state.forceNewOnNextCreate) return;
    const cached = session.load();
    if (!cached) return;
    try {
      const msgs = await deps.transport.listMessages(cached);
      if (g !== gen) return;
      setThread(cached, "restored", { messages: hydrateHistory(msgs) });
      resumeRunning(g, cached, msgs);
    } catch {
      session.clear();
    }
  }

  async function openThread(threadId: string | null): Promise<void> {
    hostThreadId = threadId;
    pendingOpen = threadId;
    const seq = ++openSeq;
    const g = gen;

    if (!threadId) {
      pendingOpen = null;
      stopStream();
      // Like "New conversation": forget the saved thread so the next send
      // creates rather than resumes one the host just moved away from.
      if (!state.readOnly) session.clear();
      setThread(null, "opened", {
        messages: [],
        stream: null,
        status: "idle",
        attachments: [],
        error: null,
        thread: null,
        threadLoad: "idle",
        forceNewOnNextCreate: !state.readOnly,
      });
      return;
    }
    if (!deps.transport) return;
    if (threadId === state.threadId && state.threadLoad === "idle") {
      pendingOpen = null;
      return;
    }

    stopStream();
    set({
      messages: [],
      stream: null,
      status: "idle",
      thread: null,
      threadLoad: "loading",
      error: null,
    });

    const [history, summary] = await Promise.all([
      deps.transport.listMessages(threadId).then(
        (msgs) => ({ ok: true as const, msgs }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      // Metadata only dresses the view. A failure — or a server older
      // than the route — must not stop the transcript from showing.
      deps.transport.getThread(threadId).catch(() => null),
    ]);
    if (seq !== openSeq || g !== gen) return;
    pendingOpen = null;

    if (!history.ok) {
      const notFound = httpStatus(history.error) === 404;
      if (!state.readOnly) session.clear();
      setThread(null, "opened", {
        threadLoad: notFound ? "not-found" : "failed",
        // The host asked for a specific thread; a send now must start a
        // new one, not resume whatever the visitor had saved before.
        forceNewOnNextCreate: !state.readOnly,
      });
      const msg =
        history.error instanceof Error ? history.error.message : String(history.error);
      emit({
        type: "error",
        error: notFound ? `thread ${threadId} not found` : msg,
      });
      return;
    }

    setThread(threadId, "opened", {
      messages: hydrateHistory(history.msgs),
      thread: summary,
      threadLoad: "idle",
      forceNewOnNextCreate: false,
    });
    session.save(threadId);
    resumeRunning(g, threadId, history.msgs);
  }

  // ---------------------------------------------------------------
  // Streaming
  // ---------------------------------------------------------------

  /**
   * Pick up a turn that was still running when history loaded — a
   * reload, the widget reopened, a thread switched to mid-turn. The
   * server marks its row `streaming` with a `stream_url` that replays
   * the turn so far and then streams the rest, so it renders exactly as
   * if the visitor had watched it from the start. `hydrateHistory`
   * leaves that row out; the stream rebuilds it.
   */
  function resumeRunning(g: number, threadId: string, msgs: ServerMessage[]) {
    if (g !== gen || state.status !== "idle" || state.threadId !== threadId) return;
    const running = msgs.find(
      (m) => m.role === "assistant" && m.streaming && m.stream_url,
    );
    if (running?.stream_url) {
      consumeStream(g, threadId, running.id, running.stream_url);
      runPendingCalls(msgs, running.id, threadId);
    }
  }

  /**
   * Client tool calls the server lists on the running row. The same calls
   * also arrive on the stream; whichever comes first runs, since the runner
   * skips a call it has seen and the server lets only one claim win. This is
   * what keeps client tools working behind a proxy that buffers the stream.
   */
  function runPendingCalls(msgs: ServerMessage[], messageId: string, threadId: string) {
    const row = msgs.find((m) => m.id === messageId);
    for (const raw of row?.client_calls ?? []) {
      const call = parseClientToolCall(raw);
      if (call) void clientTools.handle(call, threadId);
    }
  }

  function consumeStream(
    g: number,
    threadId: string,
    assistantMessageId: string,
    streamUrl?: string,
  ) {
    if (!deps.transport) return;
    const tools = createToolActivity();
    const reasoning = createReasoning();
    const delegates = createDelegateList();

    set({
      status: "streaming",
      stream: {
        messageId: assistantMessageId,
        content: "",
        reasoning: null,
        tool: null,
        files: [],
        components: [],
        delegates: [],
        attached: false,
      },
    });

    /** Patch the stream slice, ignoring events from a superseded turn. */
    const patchStream = (
      patch: Partial<NonNullable<ChatState["stream"]>>,
    ): boolean => {
      if (g !== gen || !state.stream) return false;
      set({ stream: { ...state.stream, ...patch } }, { coalesce: true });
      return true;
    };

    /**
     * The bubble stays hidden behind a "thinking" affordance until the
     * first real output — content, reasoning, a tool call, complete, or
     * done. A reasoning-only turn still has to become visible.
     */
    const attach = () => {
      if (state.stream && !state.stream.attached) patchStream({ attached: true });
    };

    const syncModels = () =>
      patchStream({
        reasoning: reasoning.started ? reasoning.snapshot() : null,
        tool: tools.snapshot(),
      });

    closeStream = deps.transport.streamMessage(assistantMessageId, {
      onChunk(chunk) {
        if (g !== gen) return;
        attach();
        // Seal reasoning at the first answer token, not on every one.
        if (!state.stream?.content) {
          reasoning.seal();
        }
        patchStream({ content: (state.stream?.content ?? "") + chunk });
        syncModels();
      },
      onReasoning(chunk) {
        if (g !== gen) return;
        attach();
        reasoning.append(chunk);
        syncModels();
      },
      onCommand(command) {
        // Every command still reaches the host, a displayComponent one
        // included, so a host can log or mirror it.
        emit({ type: "command", command });
        const component = parseDisplayComponent(command);
        if (!component || g !== gen || !state.stream) return;
        attach();
        patchStream({ components: [...state.stream.components, component] });
      },
      onCommandReplay(command) {
        // Sent before this stream opened and already acted on by whoever
        // was watching then: rebuild its component, but never hand it to
        // the host again — a reload must not re-fire a `navigate`.
        const component = parseDisplayComponent(command);
        if (!component || g !== gen || !state.stream) return;
        attach();
        patchStream({ components: [...state.stream.components, component] });
      },
      onClientToolCall(raw) {
        // Run even if a newer turn superseded this one in the UI: the agent
        // is waiting on it either way, and the claim keeps it to one run.
        const call = parseClientToolCall(raw);
        if (call) void clientTools.handle(call, threadId);
      },
      onToolCallStarted(call) {
        if (g !== gen) return;
        attach();
        tools.start(call.id, call.fn_name);
        syncModels();
        if (delegates.start(call)) patchStream({ delegates: delegates.snapshot() });
      },
      onToolCallCompleted(call) {
        const { id, files } = call;
        if (g !== gen) return;
        tools.complete(id);
        syncModels();
        if (delegates.complete(call)) patchStream({ delegates: delegates.snapshot() });
        // Each listing is the whole workspace, so it replaces what the
        // turn showed before rather than adding to it.
        if (files) {
          attach();
          patchStream({ files: freshFiles(files, shownFileVersions(state.messages)) });
        }
      },
      onToolCallSummary({ id, summary }) {
        if (g !== gen) return;
        tools.setSummary(id, summary);
        syncModels();
      },
      onComplete(msg) {
        if (g !== gen) return;
        attach();
        if (msg?.content) {
          reasoning.seal();
          // Replaces the buffer — it does not append to it.
          patchStream({ content: msg.content });
          syncModels();
        }
      },
      onDone() {
        // Cleared before the generation check, so a stale turn still
        // releases its handle.
        closeStream = null;
        if (g !== gen) return;
        stopStream();
        attach();
        tools.clear();
        const finished = state.stream;
        const content = finished?.content ?? "";
        set({
          messages: finished
            ? [...withoutFiles(state.messages, finished.files), commitStream(finished)]
            : state.messages,
          stream: null,
          status: "idle",
        });
        emit({ type: "assistant-reply", content });
      },
      onError(err) {
        closeStream = null;
        if (g !== gen) return;
        stopStream();
        tools.clear();
        set({ stream: null, status: "idle" });
        pushError(err);
        emit({ type: "error", error: err });
      },
    }, streamUrl);
    watchTurn(g, threadId, assistantMessageId);
  }

  // ---------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------

  /**
   * Wait for in-flight uploads. `ui.ts` polls every 50ms for this;
   * tracking the promises removes both the latency floor and the need
   * for timers in tests. The upload endpoint enforces the body cap and
   * fails fast, so there is no parallel timeout.
   */
  async function waitForUploads(): Promise<void> {
    while (inflightUploads.size > 0) {
      await Promise.allSettled([...inflightUploads]);
    }
  }

  async function send(explicitText?: string): Promise<void> {
    const g = gen;
    if (refuseReadOnly("send")) return;
    // A host-requested thread is still loading: a send now would land in
    // whichever thread was open before it.
    if (state.status !== "idle" || state.threadLoad === "loading") return;
    const text = (explicitText ?? state.draft).trim();
    const hasPending = state.attachments.length > 0;
    if (!text && !hasPending) return;

    if (hasPending) {
      // Deliberate divergence from `ui.ts`, which flips sending back to
      // false between the wait and the real send: staying disabled
      // through the transition stops a second submit slipping in.
      set({ status: "sending" });
      await waitForUploads();
      if (g !== gen) return;
    }

    const ready = state.attachments.filter(
      (p): p is PendingAttachment & { uploaded: WidgetAttachment } =>
        p.status === "ready" && !!p.uploaded,
    );
    if (!text && ready.length === 0) {
      set({ status: "idle" });
      if (state.attachments.some((p) => p.status === "error")) {
        pushError("Attachment upload failed");
      }
      return;
    }

    const userMessage: ChatMessage = {
      id: nextLocalId(),
      role: "user",
      content: text,
      reasoning: null,
      attachments: ready.map((p) => ({
        kind: "local" as const,
        file: p.file,
        mimeType: p.mimeType,
        fileName: p.fileName,
      })),
    };

    set({
      draft: "",
      attachments: [],
      messages: [...state.messages, userMessage],
      status: "sending",
    });
    emit({ type: "user-message", content: text });

    if (!deps.transport) {
      set({ status: "idle" });
      return;
    }

    try {
      const threadId = await ensureThread(g);
      // Current vars ride along on every send, so a refreshed session token
      // reaches this turn even when the `setVars` PATCH has not landed yet, or
      // the thread was restored from storage and never PATCHed at all.
      const sent = await deps.transport.sendMessage(
        threadId,
        text,
        ready.map((p) => p.uploaded),
        state.vars,
        await clientTools.helloWithContext(),
      );
      if (g !== gen) return;
      consumeStream(g, threadId, sent.assistant_message_id, sent.stream_url);
    } catch (e: unknown) {
      if (g !== gen) return;
      const msg = e instanceof Error ? e.message : String(e);
      set({ status: "idle" });
      pushError(msg);
      emit({ type: "error", error: msg });
    }
  }

  // ---------------------------------------------------------------
  // Uploads
  // ---------------------------------------------------------------

  async function upload(g: number, file: File) {
    if (!deps.transport) return;
    const pending: PendingAttachment = {
      localId: ++localIdSeq,
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      file,
      status: "uploading",
    };
    set({ attachments: [...state.attachments, pending] });

    const patch = (next: Partial<PendingAttachment>) => {
      set({
        attachments: state.attachments.map((p) =>
          p.localId === pending.localId ? { ...p, ...next } : p,
        ),
      });
    };

    try {
      const uploaded = await deps.transport.uploadAttachment(file);
      if (g !== gen) return;
      patch({ status: "ready", uploaded, mimeType: uploaded.mime_type });
    } catch (e: unknown) {
      if (g !== gen) return;
      patch({
        status: "error",
        errorMessage: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // ---------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------

  const actions: ChatActions = {
    async start() {
      if (started) return;
      started = true;
      if (pendingOpen) await openThread(pendingOpen);
      else await autoRestore(gen);
    },

    stop() {
      // Bumping the generation is what makes every in-flight
      // continuation bail, and lets a later start() work again.
      gen += 1;
      clientTools.abortAll();
      // A card nobody can answer any more: decline it, so the agent stops waiting.
      for (const id of [...approvalResolvers.keys()]) {
        settleApproval(id, { ok: false, note: "The chat was closed before the user answered." });
      }
      started = false;
      stopStream();
      scheduled = false;
      // Drop the in-flight turn. Without this the slice survives, and a
      // StrictMode remount re-renders a stream that will never finish
      // (its handlers now bail on the generation check).
      if (state.stream || state.status !== "idle") {
        set({ stream: null, status: "idle" });
      }
      // Same for a zip fetch: its continuation now bails, so nothing else
      // would clear the busy state.
      if (state.archive !== "idle") set({ archive: "idle" });
      // And an open in flight — `pendingOpen` still holds it, so the next
      // `start()` issues it again.
      if (state.threadLoad === "loading") set({ threadLoad: "idle" });
    },

    async stopTurn() {
      const transport = deps.transport;
      const threadId = state.threadId;
      if (!transport?.stopTurn || !threadId || state.status === "idle") return;
      clientTools.abortAll();
      for (const id of [...approvalResolvers.keys()]) {
        settleApproval(id, { ok: false, note: "The user stopped the reply." });
      }
      try {
        await transport.stopTurn(threadId);
      } catch (e) {
        emit({ type: "error", error: `stop failed: ${e instanceof Error ? e.message : String(e)}` });
      }
    },

    approveToolCall(id) {
      settleApproval(id, { ok: true });
    },

    declineToolCall(id, note) {
      settleApproval(id, { ok: false, note: note?.trim() || undefined });
    },

    setDraft(text) {
      set({ draft: text });
    },

    send,

    addFiles(files) {
      if (refuseReadOnly("addFiles")) return;
      const g = gen;
      for (const file of Array.from(files)) {
        const p = upload(g, file).finally(() => inflightUploads.delete(p));
        inflightUploads.add(p);
      }
    },

    async fetchAttachmentBlob(attachment) {
      if (attachment.kind === "local") return attachment.file;
      if (!deps.transport) return null;
      try {
        return await deps.transport.fetchAttachment(
          attachment.messageId,
          attachment.attachment.id,
        );
      } catch (e) {
        console.warn("[UraiChat] attachment fetch failed:", e);
        return null;
      }
    },

    async fetchFileBlob(path) {
      const threadId = state.threadId;
      if (!deps.transport || !threadId) return null;
      try {
        return await deps.transport.fetchThreadFile(threadId, path);
      } catch (e) {
        console.warn("[UraiChat] file fetch failed:", e);
        return null;
      }
    },

    async downloadArchive() {
      const threadId = state.threadId;
      if (!deps.transport || !threadId || state.archive === "downloading") {
        return null;
      }
      const g = gen;
      set({ archive: "downloading" });
      try {
        const archive = await deps.transport.fetchThreadArchive(threadId);
        if (g !== gen) return null;
        set({ archive: "idle" });
        return archive;
      } catch (e) {
        if (g !== gen) return null;
        console.warn("[UraiChat] archive download failed:", e);
        set({ archive: "idle" });
        pushError("Could not download the files");
        return null;
      }
    },

    removeAttachment(localId) {
      set({
        attachments: state.attachments.filter((p) => p.localId !== localId),
      });
    },

    async loadThreads() {
      if (!deps.transport) return;
      const g = gen;
      set({ threads: { ...state.threads, loading: true } });
      try {
        const items = await deps.transport.listThreads();
        if (g !== gen) return;
        set({ threads: { ...state.threads, items, loading: false } });
      } catch (e) {
        if (g !== gen) return;
        // Silent: an empty switcher reads better than an error banner
        // over the conversation.
        console.warn("[UraiChat] thread list failed:", e);
        set({ threads: { ...state.threads, items: [], loading: false } });
      }
    },

    setThreadQuery(query) {
      set({ threads: { ...state.threads, query } });
    },

    async selectThread(threadId) {
      if (!deps.transport || state.threadId === threadId) return;
      const g = gen;
      stopStream();
      pendingOpen = null;
      setThread(threadId, "selected", {
        messages: [],
        stream: null,
        status: "idle",
        thread: null,
        threadLoad: "idle",
      });
      session.save(threadId);
      try {
        const msgs = await deps.transport.listMessages(threadId);
        if (g !== gen || state.threadId !== threadId) return;
        set({ messages: hydrateHistory(msgs) });
        resumeRunning(g, threadId, msgs);
      } catch (e) {
        if (g !== gen) return;
        pushError(e instanceof Error ? e.message : String(e));
      }
    },

    openThread,

    async fetchThreadSummary(threadId) {
      if (!deps.transport) return null;
      try {
        return await deps.transport.getThread(threadId);
      } catch (e) {
        console.warn("[UraiChat] thread fetch failed:", e);
        return null;
      }
    },

    newConversation(arg) {
      if (refuseReadOnly("newConversation")) return;
      const opts = asNewConversationOptions(arg);
      stopStream();
      pendingOpen = null;
      // Forget the persisted thread. Without this the id outlives the
      // reset and the next send resumes the conversation the visitor
      // just asked to leave — `ensureThread` consults storage before it
      // considers creating anything.
      session.clear();
      if (opts.vars !== undefined) set({ vars: opts.vars });
      if (opts.collections !== undefined) set({ collections: opts.collections });
      setThread(null, "reset", {
        // Tell the next create to actually create. Also stops
        // auto-restore from snapping back to the old conversation.
        forceNewOnNextCreate: true,
        thread: null,
        threadLoad: "idle",
        status: "idle",
        // The new thread has no server row until a message is sent, so
        // invalidate the list rather than showing a stale one.
        threads: { ...state.threads, items: null },
        messages: [],
        stream: null,
        attachments: [],
        error: null,
      });
    },

    setUser(id, vars) {
      const userChanged = id !== state.userId;
      if (userChanged) {
        stopStream();
        deps.transport?.setWidgetUserId(id);
        pendingOpen = null;
        setThread(null, "user-changed", {
          userId: id,
          thread: null,
          threadLoad: "idle",
          // A new visitor is a fresh slate, so clear any pending
          // "new conversation" intent and let their threads restore.
          forceNewOnNextCreate: false,
          status: "idle",
          threads: { ...state.threads, items: null },
          messages: [],
          stream: null,
          attachments: [],
          error: null,
        });
      }
      // A read-only view shows one thread of one visitor; the host changing
      // the visitor keeps showing the thread it asked for, now under them.
      if (userChanged && state.readOnly && hostThreadId) {
        void openThread(hostThreadId);
      }
      // `undefined` means leave alone; explicit `null` clears.
      if (vars !== undefined) {
        set({ vars });
        if (!userChanged && !state.readOnly && deps.transport && state.threadId) {
          void deps.transport
            .updateThreadVars(state.threadId, vars)
            .catch((e) => console.warn("[UraiChat] setUser vars patch:", e));
        }
      }
    },

    setVars(vars) {
      set({ vars });
      // Read-only never writes to the thread it is showing.
      if (!state.readOnly && deps.transport && state.threadId) {
        void deps.transport
          .updateThreadVars(state.threadId, vars)
          .catch((e) => console.warn("[UraiChat] setVars patch:", e));
      }
    },

    setCollections(collections) {
      set({ collections });
      if (!state.readOnly && deps.transport && state.threadId) {
        void deps.transport
          .updateThreadCollections(state.threadId, collections)
          .catch((e) => console.warn("[UraiChat] setCollections patch:", e));
      }
    },

    applyConfig(config) {
      set({ config });
    },
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    actions,
    flush,
  };
}

// AI chat sidebar for the drawing editor. Owns the chat state (conversations, messages, composer);
// the editor owns the canvas, so sending goes through `onSend`, which calls the API and applies
// the changes. Conversations are stored on the server and private to the current user.
//
// Desktop: a sidebar docked to the right of the canvas (the canvas shrinks, nothing is hidden).
// Phone: a full-screen sheet while prompting; the editor closes it once changes are applied.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { progressLabel, reduceProgress, startProgress, thinkingTail, usageSummary } from "./ai-progress.js";
import { attachmentProblem, IMAGE_TYPES, MAX_ATTACHMENTS } from "./ai-attachments.js";
import { hubApi } from "./api.js";
import { relativeTime } from "./format.js";

const PROMPT_MAX = 4000;
const COMPOSER_MAX_HEIGHT = 160;
// The server stores a stopped turn once the CLI has exited (it gets up to 3 s to stop).
const STOP_RESYNC_MS = 4000;
const CHOICE_KEY = "html-hub:ai-choice";

/** The last model/effort picked in this browser, if still offered; else the server's defaults. */
function initialChoice(choices) {
  if (!choices) return { model: undefined, effort: undefined };
  let saved = {};
  try {
    saved = JSON.parse(window.localStorage.getItem(CHOICE_KEY)) || {};
  } catch {}
  return {
    model: choices.models.includes(saved.model) ? saved.model : choices.defaultModel,
    effort: choices.efforts.includes(saved.effort) ? saved.effort : choices.defaultEffort,
  };
}

function rememberChoice(choice) {
  try {
    window.localStorage.setItem(CHOICE_KEY, JSON.stringify(choice));
  } catch {}
}

function choiceLabel(value) {
  return value === "auto" ? "Auto" : value.charAt(0).toUpperCase() + value.slice(1);
}
const EXAMPLES = [
  "Vẽ kiến trúc gồm API Gateway, các service và database",
  "Nối các box liên quan bằng mũi tên",
  "Sơ đồ này còn thiếu thành phần nào?",
];

function changeSummary({ added, updated, deleted }) {
  const parts = [];
  if (added) parts.push(`+${added} added`);
  if (updated) parts.push(`${updated} updated`);
  if (deleted) parts.push(`${deleted} deleted`);
  return parts.length ? parts.join(" · ") : "No changes";
}

/**
 * One chat message. The assistant may end with a question (followUp); its options become chips,
 * clickable only on the latest message, and choosing one sends it as the next message.
 */
function Message({ message, latest, busy, onPick, decision = null, previewing = false, onApply, onDiscard }) {
  const followUp = message.role === "assistant" && message.status === "ok" ? message.followUp : null;
  const asking = Boolean(followUp?.question) && !message.changes;
  const refine = message.refine;
  return (
    <div className={`hh-msg ${message.role}${message.stopped ? " stopped" : message.status === "error" ? " error" : ""}`}>
      {asking && <span className="hh-msg-tag">Needs your input</span>}
      {message.web && <span className="hh-msg-tag" title="Web research was on for this message">🌐 Web</span>}
      <div className="hh-msg-bubble">
        {message.content}
        {followUp?.question && followUp.question !== message.content && <span className="hh-msg-question">{followUp.question}</span>}
      </div>
      {message.images?.length > 0 && (
        <div className="hh-msg-images">
          {message.images.map((image) => <span key={image.id} className="hh-attach-chip" title={`${image.width} × ${image.height}`}>🖼 {image.name}</span>)}
        </div>
      )}
      {message.research?.sources?.length > 0 && (
        <div className="hh-msg-sources">
          Researched:{" "}
          {message.research.sources.map((url, index) => {
            let label = url;
            try { label = new URL(url).hostname; } catch {}
            return <span key={url}>{index > 0 && ", "}<a href={url} target="_blank" rel="noopener noreferrer nofollow">{label}</a></span>;
          })}
        </div>
      )}
      {message.role === "assistant" && message.thinking && (
        <details className="hh-msg-thinking">
          <summary>Thinking{message.model ? ` · ${message.model}` : ""}</summary>
          <p>{message.thinking}</p>
        </details>
      )}
      {message.role === "assistant" && (message.changes || refine?.rounds > 0) && (
        <div className="hh-msg-meta">
          {[message.changes && changeSummary(message.changes), refine?.rounds > 0 && `refined ${refine.rounds}×`].filter(Boolean).join(" · ")}
        </div>
      )}
      {message.role === "assistant" && message.changes && (previewing ? (
        <div className="hh-msg-decide">
          <span className="hh-muted hh-small">Previewing on the canvas</span>
          <button type="button" className="hh-btn" onClick={onDiscard}>Discard</button>
          <button type="button" className="hh-btn hh-btn-primary" onClick={onApply}>Apply</button>
        </div>
      ) : decision !== null && (
        <span className={`hh-msg-decision ${decision ? "applied" : "discarded"}`}>{decision ? "Applied" : "Discarded"}</span>
      ))}
      {refine?.remainingIssues > 0 && (
        <div className="hh-msg-warn">⚠ {refine.remainingIssues} layout {refine.remainingIssues === 1 ? "issue" : "issues"} may remain (overlaps, long labels or crossing arrows).</div>
      )}
      {latest && followUp?.options?.length > 0 && (
        <div className="hh-msg-options" role="group" aria-label="Suggested replies">
          {followUp.options.map((option) => (
            <button type="button" key={option} className="hh-msg-option" disabled={busy} onClick={() => onPick(option)}>{option}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * What the AI is doing right now, kept compact: one status line (phase, round, elapsed time), the
 * rounds so far, and the tail of the current thinking (click it to see all of it).
 */
function Progress({ progress, now }) {
  const [expanded, setExpanded] = useState(false);
  const seconds = Math.max(0, Math.round((now - progress.startedAt) / 1000));
  const thinking = progress.thinking[progress.round] || "";
  const showRounds = progress.rounds.length > 1 || progress.rounds.some((item) => item.found);
  return (
    <div className="hh-msg assistant">
      <div className="hh-msg-bubble hh-progress" aria-live="polite">
        <div className="hh-progress-head">
          <span className="hh-spinner" aria-hidden="true" />
          <span className="hh-progress-label">{progressLabel(progress)}</span>
          <span className="hh-muted hh-small">{seconds}s</span>
        </div>
        {showRounds && (
          <ol className="hh-progress-rounds">
            {progress.rounds.map((item) => (
              <li key={item.round} className={item.found === null ? "running" : item.found ? "issues" : "clean"}>
                {item.kind === "draft" ? "Draft" : `Fix ${item.round}`}
                {item.found === null ? "…" : item.found ? ` · ${item.found} ${item.found === 1 ? "issue" : "issues"}` : " · ok"}
              </li>
            ))}
          </ol>
        )}
        {thinking && (
          <button type="button" className={`hh-progress-thinking${expanded ? " expanded" : ""}`} onClick={() => setExpanded((value) => !value)} title={expanded ? "Show less" : "Show all thinking"}>
            {expanded ? thinking : thinkingTail(thinking)}
          </button>
        )}
        {progress.notes.length > 0 && <div className="hh-muted hh-small">{progress.notes.at(-1)}</div>}
      </div>
    </div>
  );
}

/** Shared subscription usage: a small bar and "5h limit 42%"; yellow from 80 %, red when limited. */
function UsageMeter({ usage }) {
  const summary = usageSummary(usage);
  if (!summary) return null;
  return (
    <span className={`hh-usage ${summary.level}`} title={`Claude subscription usage (shared by everyone using AI here)\n${summary.title}`}>
      <span className="hh-usage-bar" aria-hidden="true"><span style={{ width: `${Math.max(3, summary.percent)}%` }} /></span>
      {summary.text}
    </span>
  );
}

function HistoryList({ conversations, activeId, onOpen, onDelete, noun = "drawing" }) {
  if (conversations === null) return <p className="hh-muted hh-chat-empty">Loading…</p>;
  if (conversations.length === 0) return <p className="hh-muted hh-chat-empty">No chats yet for this {noun}.</p>;
  return (
    <ul className="hh-chat-history">
      {conversations.map((conversation) => (
        <li key={conversation.id} className={conversation.id === activeId ? "active" : ""}>
          <button type="button" className="hh-chat-history-item" onClick={() => onOpen(conversation.id)}>
            <span className="hh-chat-history-title">{conversation.title}</span>
            <span className="hh-muted hh-small">{relativeTime(conversation.updatedAt)} · {conversation.messageCount} messages</span>
          </button>
          <button type="button" className="hh-link hh-chat-delete" onClick={() => onDelete(conversation)} aria-label={`Delete chat “${conversation.title}”`} title="Delete chat">🗑</button>
        </li>
      ))}
    </ul>
  );
}

export function AiChat({ slideId, aiModel, aiUsage, aiChoices, preview, onApplyPreview, onDiscardPreview, decisions = {}, previewFirst, onPreviewFirstChange, open, busy, onSend, onUndoShortcut, onClose, notify, onPendingQuestionChange, noun, onAttachImage, webResearch = false }) {
  // "🌐 Web" toggle (design page only): research the web before answering this message.
  const [web, setWeb] = useState(false);
  const [conversations, setConversations] = useState(null); // null until first loaded
  const [activeId, setActiveId] = useState(null); // null = a new chat, created by its first message
  const [messages, setMessages] = useState([]);
  const [pending, setPending] = useState(null); // the prompt being answered
  const [progress, setProgress] = useState(null); // live status of the pending answer
  const [now, setNow] = useState(Date.now());
  const [model, setModel] = useState(aiModel || null); // shown at the bottom of the chat
  const [usage, setUsage] = useState(aiUsage || null); // shared subscription usage
  // Model/effort for the next message: the open chat's choice, else the last one picked here.
  const [choice, setChoice] = useState(() => initialChoice(aiChoices));
  const [view, setView] = useState("chat");
  const [input, setInput] = useState("");
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const loadedRef = useRef(false);
  const sendingRef = useRef(false);
  const abortRef = useRef(null); // stops the pending answer
  // Pictures attached to the next message (designs): { key, name, url, status: "uploading" | "ready", id }.
  const [attachments, setAttachments] = useState([]);
  const attachmentsRef = useRef([]);
  attachmentsRef.current = attachments;
  const fileInputRef = useRef(null);
  const uploading = attachments.some((item) => item.status === "uploading");

  const addFiles = (files) => {
    for (const file of files) {
      const problem = attachmentProblem(file, attachmentsRef.current.length);
      if (problem) {
        notify?.(problem, "error");
        continue;
      }
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const item = { key, name: file.name || "image", url: URL.createObjectURL(file), status: "uploading", id: null };
      attachmentsRef.current = [...attachmentsRef.current, item];
      setAttachments(attachmentsRef.current);
      onAttachImage(file).then((result) => {
        setAttachments((current) => {
          if (!current.some((entry) => entry.key === key)) return current;
          if (result?.ok) return current.map((entry) => (entry.key === key ? { ...entry, status: "ready", id: result.data.id } : entry));
          notify?.(result?.data?.error || "The image could not be attached.", "error");
          URL.revokeObjectURL(item.url);
          return current.filter((entry) => entry.key !== key);
        });
      });
    }
  };
  const removeAttachment = (key) => setAttachments((current) => {
    const gone = current.find((entry) => entry.key === key);
    if (gone) URL.revokeObjectURL(gone.url);
    return current.filter((entry) => entry.key !== key);
  });
  const onComposerPaste = (event) => {
    if (!onAttachImage) return;
    const files = [...(event.clipboardData?.files || [])].filter((file) => file.type.startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  };
  const activeIdRef = useRef(null);

  const refreshList = useCallback(async () => {
    const response = await hubApi.aiConversations(slideId);
    if (!response.ok) {
      notify(response.data.error || "Could not load AI chats", "error");
      setConversations([]);
      return [];
    }
    setConversations(response.data.conversations);
    return response.data.conversations;
  }, [slideId, notify]);

  const openConversation = useCallback(async (id) => {
    setView("chat");
    setActiveId(id);
    setMessages([]);
    if (!id) {
      setChoice(initialChoice(aiChoices));
      return;
    }
    const response = await hubApi.aiConversation(slideId, id);
    if (response.ok) {
      setMessages(response.data.messages);
      const { model: chatModel, effort } = response.data.conversation;
      if (chatModel && effort) setChoice({ model: chatModel, effort });
    } else {
      notify(response.data.error || "Could not open the chat", "error");
    }
  }, [slideId, notify, aiChoices]);

  // Lazy: nothing is fetched until the sidebar is opened once; then resume the latest chat.
  useEffect(() => {
    if (!open || loadedRef.current) return;
    loadedRef.current = true;
    refreshList().then((list) => { if (list.length) openConversation(list[0].id); });
  }, [open, refreshList, openConversation]);

  // Elapsed-time tick while an answer is pending.
  useEffect(() => {
    if (!progress) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [progress !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  // The model of the latest answer in this chat, if any, else the one the server reported.
  useEffect(() => {
    const latest = [...messages].reverse().find((message) => message.role === "assistant" && message.model);
    if (latest) setModel(latest.model);
  }, [messages]);

  // Focus the composer on open and again once an answer arrives (it is disabled while waiting).
  useEffect(() => {
    if (open && view === "chat" && !busy) inputRef.current?.focus();
  }, [open, view, busy]);

  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages, pending, open, view]);

  // Grow the composer with its content, up to a few lines.
  useLayoutEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
    // No scrollbar until the text really outgrows the box (a wrapped placeholder used to show one).
    element.style.overflowY = element.scrollHeight > COMPOSER_MAX_HEIGHT ? "auto" : "hidden";
  }, [input, view, open]);

  /** Sends the composer text, or `text` when a suggested reply was chosen. */
  const send = async (text) => {
    const prompt = (typeof text === "string" ? text : input).trim();
    // The ref, not just `busy`: two key events can arrive before React re-renders the disabled state.
    if (!prompt || busy || sendingRef.current || uploading) return;
    sendingRef.current = true;
    const images = attachments.filter((item) => item.status === "ready").map((item) => item.id);
    if (images.length) {
      for (const item of attachments) URL.revokeObjectURL(item.url);
      setAttachments([]);
    }
    if (typeof text !== "string") setInput("");
    setPending(prompt);
    setProgress(startProgress());
    setNow(Date.now());
    const controller = new AbortController();
    abortRef.current = controller;
    let turnConversation = null;
    const onProgress = (event) => {
      if (event.type === "model" || (event.type === "start" && event.model)) setModel(event.model);
      if (event.type === "usage") setUsage(event.usage);
      if (event.type === "conversation" && event.conversation) {
        // The server has created (or picked) the chat: remember it even if the turn is stopped.
        turnConversation = event.conversation;
        setActiveId(event.conversation.id);
        setConversations((previous) => [event.conversation, ...(previous || []).filter((item) => item.id !== event.conversation.id)]);
      }
      setProgress((state) => (state ? reduceProgress(state, event) : state));
    };
    const response = await onSend(prompt, activeId, onProgress, controller.signal, choice, images, { web: webResearch && web }).finally(() => {
      sendingRef.current = false;
      abortRef.current = null;
    });
    setPending(null);
    setProgress(null);
    const { conversation, messages: turn } = response?.data || {};
    if (response?.aborted) {
      // Shown at once; the server stores the stopped turn when the CLI has exited, so reload then.
      setMessages((previous) => [...previous,
        { id: `local-user-${Date.now()}`, role: "user", content: prompt, status: "error" },
        { id: `local-stop-${Date.now()}`, role: "assistant", content: "Stopped.", status: "error", stopped: true }]);
      if (turnConversation) {
        const id = turnConversation.id;
        setTimeout(async () => {
          const reloaded = await hubApi.aiConversation(slideId, id);
          if (reloaded.ok) setMessages((current) => (activeIdRef.current === id ? reloaded.data.messages : current));
        }, STOP_RESYNC_MS);
      }
    } else if (Array.isArray(turn)) {
      // Stored turn (answer or error): show it as saved by the server.
      setMessages((previous) => [...previous, ...turn]);
      if (conversation) {
        setActiveId(conversation.id);
        setConversations((previous) => [conversation, ...(previous || []).filter((item) => item.id !== conversation.id)]);
      }
    } else if (typeof text !== "string") {
      // Not stored (busy, invalid, offline): give the text back so it is not lost.
      setInput(prompt);
    }
  };

  const deleteConversation = async (conversation) => {
    if (!window.confirm(`Delete the chat “${conversation.title}”? This cannot be undone.`)) return;
    const response = await hubApi.aiDeleteConversation(slideId, conversation.id);
    if (!response.ok) {
      notify(response.data.error || "Could not delete the chat", "error");
      return;
    }
    setConversations((previous) => (previous || []).filter((item) => item.id !== conversation.id));
    if (conversation.id === activeId) {
      setActiveId(null);
      setMessages([]);
    }
  };

  const onComposerKeyDown = (event) => {
    // Enter sends, Shift+Enter is a new line. Never send while an IME (e.g. Telex) is composing.
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      send();
      return;
    }
    // With an empty composer, undo/redo belong to the canvas: one Ctrl/Cmd+Z reverts an AI edit.
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && (key === "z" || key === "y") && !input) {
      event.preventDefault();
      onUndoShortcut(event);
    }
  };

  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);
  const pickChoice = (next) => {
    setChoice(next);
    rememberChoice(next);
  };
  const active = conversations?.find((item) => item.id === activeId);
  const last = messages[messages.length - 1];
  const pendingQuestion = !pending && last?.role === "assistant" && last.status === "ok" && Boolean(last.followUp);

  // Lets the editor badge the AI button when a question waits while the chat is closed.
  useEffect(() => { onPendingQuestionChange?.(pendingQuestion); }, [pendingQuestion, onPendingQuestionChange]);

  return (
    <aside
      className="hh-chat"
      hidden={!open}
      aria-label="AI chat"
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
    >
      <header className="hh-chat-head">
        <button type="button" className={`hh-btn${view === "history" ? " active" : ""}`} onClick={() => setView((current) => (current === "history" ? "chat" : "history"))} disabled={busy} title={`Your chats on this ${noun || "drawing"}`}>
          Chats
        </button>
        <strong className="hh-chat-title" title={active?.title}>{view === "history" ? "Your chats" : active?.title || "New chat"}</strong>
        <button type="button" className="hh-btn" onClick={() => openConversation(null)} disabled={busy || (!activeId && view === "chat")} title="Start a new chat">New</button>
        <button type="button" className="hh-link hh-chat-close" onClick={onClose} aria-label="Close AI chat">✕</button>
      </header>

      {view === "history" ? (
        <HistoryList conversations={conversations} activeId={activeId} onOpen={openConversation} onDelete={deleteConversation} noun={noun || "drawing"} />
      ) : (
        <>
          <div className="hh-chat-messages" ref={listRef} aria-live="polite">
            {messages.length === 0 && !pending && (
              <div className="hh-chat-empty">
                <p>Ask AI to {noun ? "design" : "draw"}, change or explain this {noun || "diagram"}.</p>
                <div className="hh-chat-examples">
                  {EXAMPLES.map((example) => (
                    <button type="button" key={example} className="hh-chat-example" onClick={() => { setInput(example); inputRef.current?.focus(); }}>{example}</button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((message) => (
              <Message
                key={message.id}
                message={message}
                latest={pendingQuestion && message === last}
                busy={busy}
                onPick={send}
                decision={decisions[message.id] ?? message.applied ?? null}
                previewing={preview?.messageId === message.id}
                onApply={onApplyPreview}
                onDiscard={onDiscardPreview}
              />
            ))}
            {pending && (
              <>
                <Message message={{ role: "user", content: pending, status: "ok" }} />
                {progress && <Progress progress={progress} now={now} />}
              </>
            )}
          </div>
          {attachments.length > 0 && (
            <div className="hh-attach-row" aria-label="Attached images">
              {attachments.map((item) => (
                <span key={item.key} className={`hh-attach-chip${item.status === "uploading" ? " uploading" : ""}`} title={item.name}>
                  <img src={item.url} alt="" />
                  <span className="hh-attach-name">{item.status === "uploading" ? "Uploading…" : item.name}</span>
                  <button type="button" className="hh-link" onClick={() => removeAttachment(item.key)} aria-label={`Remove ${item.name}`}>✕</button>
                </span>
              ))}
            </div>
          )}
          <form className="hh-chat-composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
            <div className="hh-composer-card">
              <textarea
                ref={inputRef}
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={onComposerKeyDown}
                onPaste={onComposerPaste}
                maxLength={PROMPT_MAX}
                rows={1}
                placeholder={busy ? "Waiting for the answer…" : pendingQuestion ? "Reply, or pick a suggestion…" : "Message AI…"}
                disabled={busy}
                aria-label="Message AI"
                title="Enter to send, Shift+Enter for a new line"
              />
              <div className="hh-composer-tools">
                {onAttachImage && (
                  <>
                    <button
                      type="button"
                      className="hh-tool-btn hh-attach-btn"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={busy || attachments.length >= MAX_ATTACHMENTS}
                      title="Attach images (logo, photo) for the AI to place; you can also paste them"
                      aria-label="Attach images"
                    >+</button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={IMAGE_TYPES.join(",")}
                      multiple
                      hidden
                      onChange={(event) => { addFiles([...event.target.files]); event.target.value = ""; }}
                    />
                  </>
                )}
                {webResearch && (
                  <button
                    type="button"
                    className={`hh-tool-btn hh-web-btn${web ? " active" : ""}`}
                    onClick={() => setWeb((value) => !value)}
                    disabled={busy}
                    aria-pressed={web}
                    title="Search the web first (brand colors, logo) — slower; uses a quick Haiku research step"
                  >🌐 Web</button>
                )}
                {aiChoices && (
                  <>
                    {/* No model picker: every chat runs claude-sonnet-5-5 (the caption shows what answered). */}
                    <select
                      className="hh-tool-select"
                      aria-label="Effort"
                      value={choice.effort}
                      disabled={busy}
                      onChange={(event) => pickChoice({ ...choice, effort: event.target.value })}
                      title="Effort: how much the model thinks before answering"
                    >
                      {aiChoices.efforts.map((option) => <option key={option} value={option}>{`${choiceLabel(option)} effort`}</option>)}
                    </select>
                  </>
                )}
                <span className="hh-composer-spacer" />
                {busy && abortRef.current ? (
                  <button type="button" className="hh-send hh-send-stop" onClick={() => abortRef.current?.abort()} title="Stop the AI" aria-label="Stop">■</button>
                ) : (
                  <button type="submit" className="hh-send" disabled={busy || uploading || !input.trim()} title="Send (Enter)" aria-label="Send">↑</button>
                )}
              </div>
            </div>
          </form>
        </>
      )}
      <div className="hh-chat-caption">
        {onPreviewFirstChange && (
          <label className="hh-chat-choice" title="Show AI changes on the canvas first; keep them with Apply">
            <input type="checkbox" checked={Boolean(previewFirst)} onChange={(event) => onPreviewFirstChange(event.target.checked)} />
            Preview first
          </label>
        )}
        <span className="hh-chat-model" title="The model that answered last (via Claude Code)">
          <code>{model || "not used yet"}</code>
        </span>
        <UsageMeter usage={usage} />
        <span className="hh-chat-note">
          Shapes and text of this {noun || "diagram"} are sent to Anthropic (Claude). Applied changes are shared with everyone editing live; Ctrl/Cmd+Z undoes each AI edit.
        </span>
      </div>
    </aside>
  );
}

// A chat about a highlighted passage. The same view is used in a floating card and
// in a note of the sidebar; both draw from one shared list of messages, so a chat
// moved to the sidebar mid-answer simply carries on there.

import { h, aiName } from "./util.js";
import { streamChat } from "./api.js";
import { renderRich } from "./math.js";

const watchers = new WeakMap(); // a chat's messages -> the functions to call when it changes
const running = new WeakMap(); // a chat's messages -> the request in flight

function notify(messages, done = false) {
  for (const fn of [...(watchers.get(messages) || [])]) fn(done);
}

/** Call `fn(done)` whenever this chat changes; `done` is true when a reply has finished. */
export function watchChat(chat, fn) {
  let set = watchers.get(chat.messages);
  if (!set) watchers.set(chat.messages, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}

/** Is a reply being written right now? */
export const chatBusy = (chat) => running.has(chat.messages);

/** Stop the reply being written, if any. */
export function stopChat(chat) {
  running.get(chat.messages)?.abort();
}

const STARTERS = ["Explain this in plain terms", "Why does this matter for the paper?", "What should I know before reading this?"];

/** A link that starts a chat on the AI's own website with the passage filled in. */
function outsideUrl(chat) {
  const base = aiName() === "ChatGPT" ? "https://chatgpt.com/?q=" : "https://claude.ai/new?q=";
  const title = chat.paperTitle || chat.paper?.title;
  const asked = [...chat.messages].reverse().find((m) => m.role === "user")?.text;
  const prompt = `${title ? `I'm reading the paper "${title}". ` : ""}Here is a passage from it:\n\n"""\n${String(chat.quote || "").slice(0, 4000)}\n"""\n\n${asked || "Help me understand this passage."}`;
  return base + encodeURIComponent(prompt);
}

/**
 * The chat itself: the passage, the messages so far, and a box to ask the next question.
 * @param {{quote: string, context?: string, paperTitle?: string, paper?: {title?: string}, messages: {role: "user" | "assistant", text: string, pending?: boolean, error?: string}[]}} chat
 * @param {{renderText: (text: string, streaming: boolean) => string, onResize?: () => void}} opts
 */
export function chatView(chat, { renderText, onResize = () => {} }) {
  chat.messages ||= [];
  const log = h("div", { class: "chat-log" });
  const box = h("textarea", { class: "chat-input", rows: "1", placeholder: `Ask ${aiName()} about this passage…`, "aria-label": `Ask ${aiName()} about this passage` });
  const sendBtn = h("button", { type: "submit", class: "btn primary" }, "Send");
  const stopBtn = h("button", { type: "button", class: "btn", hidden: true, onclick: () => stopChat(chat) }, "Stop");
  const form = h("form", { class: "chat-form" }, box, sendBtn, stopBtn);
  const starters = h("div", { class: "chat-starters" }, STARTERS.map((q) => h("button", { type: "button", class: "chat-starter", onclick: () => ask(q) }, q)));
  const outside = h("a", { class: "chat-outside", target: "_blank", rel: "noopener", title: `Start a chat on ${aiName()}'s own site with this passage and your last question filled in (opens in your browser)` }, `Continue in ${aiName()} ↗`);
  const el = h("div", { class: "chat" },
    chat.quote ? h("div", { class: "summary-quote", html: renderRich(chat.quote.length > 320 ? `${chat.quote.slice(0, 320)}…` : chat.quote) }) : null,
    log, starters, form, outside);

  function paint() {
    const busy = chatBusy(chat);
    log.replaceChildren(...chat.messages.map((m) => (m.role === "user"
      ? h("div", { class: "chat-msg chat-user" }, m.text)
      : h("div", { class: "chat-msg chat-ai" },
          m.text ? h("div", { class: "summary-text note-text", html: renderText(m.text, Boolean(m.pending)) }) : m.pending ? h("div", { class: "skeleton" }, h("i"), h("i")) : null,
          m.error ? h("p", { class: "summary-error" }, m.error) : null))));
    starters.hidden = chat.messages.length > 0;
    sendBtn.hidden = busy;
    stopBtn.hidden = !busy;
    outside.href = outsideUrl(chat);
    onResize();
  }

  async function ask(question) {
    question = String(question || "").trim();
    if (!question || chatBusy(chat)) return;
    const reply = { role: "assistant", text: "", pending: true };
    // Everything said so far, plus the new question. Failed replies are left out.
    const history = [...chat.messages, { role: "user", text: question }].filter((m) => m.text && !m.error).map(({ role, text }) => ({ role, text }));
    chat.messages.push({ role: "user", text: question }, reply);
    const abort = new AbortController();
    running.set(chat.messages, abort);
    box.value = "";
    notify(chat.messages);
    try {
      reply.text = await streamChat({ passage: chat.quote, context: chat.context || "", paperTitle: chat.paperTitle || chat.paper?.title || "", messages: history }, (soFar) => {
        reply.text = soFar.replace(/\n\n\[error\][\s\S]*$/, "");
        notify(chat.messages);
      }, abort.signal);
    } catch (err) {
      reply.text = err.partial || reply.text;
      reply.error = abort.signal.aborted ? "Stopped." : err.message;
    }
    delete reply.pending;
    running.delete(chat.messages);
    notify(chat.messages, true);
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    ask(box.value);
  });
  box.addEventListener("keydown", (e) => {
    // Enter sends; Shift+Enter starts a new line.
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      ask(box.value);
    }
    e.stopPropagation();
  });
  box.addEventListener("input", () => {
    box.style.height = "auto";
    box.style.height = `${Math.min(box.scrollHeight, 140)}px`;
  });

  // Redraw when the chat changes, at most a few times a second while text streams in.
  let seen = false;
  let last = 0;
  let timer = 0;
  const stop = watchChat(chat, (done) => {
    seen ||= el.isConnected;
    // This view was replaced or closed: another one (or none) shows the chat now.
    if (seen && !el.isConnected) return stop();
    clearTimeout(timer);
    if (done || Date.now() - last > 150) {
      last = Date.now();
      paint();
    } else {
      timer = setTimeout(paint, 160);
    }
  });
  paint();
  return { el, focus: () => box.focus() };
}

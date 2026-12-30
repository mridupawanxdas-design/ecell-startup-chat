import MarkdownIt from "markdown-it";

type Role = "user" | "assistant";
type Theme = "light" | "dark";
type ChatMessage = { role: Role; content: string };
type ChatEvent =
  | { type: "delta"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

const key = "ecell-startup-chat-v1";
const scrollArea = document.querySelector<HTMLElement>("#chat-scroll")!;
const messagesEl = document.querySelector<HTMLElement>("#messages")!;
const welcome = document.querySelector<HTMLElement>("#welcome")!;
const topics = document.querySelector<HTMLElement>("#followup-topics")!;
const composer = document.querySelector<HTMLFormElement>("#composer")!;
const question = document.querySelector<HTMLTextAreaElement>("#question")!;
const send = document.querySelector<HTMLButtonElement>("#send")!;
const sendLabel = document.querySelector<HTMLElement>("#send-label")!;
const sendIcon = document.querySelector<HTMLElement>("#send-icon")!;
const notice = document.querySelector<HTMLElement>("#notice")!;
const retry = document.querySelector<HTMLButtonElement>("#retry")!;
const themeToggle = document.querySelector<HTMLButtonElement>("#theme-toggle")!;
const themeIcon = document.querySelector<HTMLElement>("#theme-icon")!;
const themeLabel = document.querySelector<HTMLElement>("#theme-label")!;
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const markdown = new MarkdownIt({ html: false, breaks: true });
markdown.disable(["image", "link", "autolink"]);

let messages: ChatMessage[] = [];
let active: AbortController | undefined;
let lastAttempt: { text: string; row: HTMLElement } | undefined;
let chosenTheme: Theme | undefined;


function appendMessage(message: ChatMessage) {
  const row = document.createElement("article");
  row.className = "message message-" + message.role;
  row.setAttribute("aria-label", message.role === "user" ? "You" : "E-Cell");
  const body = document.createElement("div");
  body.className = "message-body";
  body.dir = "auto";
  if (message.role === "assistant") {
    const author = document.createElement("div");
    author.className = "assistant-author";
    const mark = document.createElement("span");
    mark.className = "ecell-mark assistant-mark";
    mark.setAttribute("aria-hidden", "true");
    author.append(mark, "E-Cell");
    author.setAttribute("aria-hidden", "true");
    row.append(author);
    body.innerHTML = markdown.render(message.content);
  } else {
    body.textContent = message.content;
  }
  row.append(body);
  messagesEl.append(row);
  return { row, body };
}

function applyTheme() {
  const theme = chosenTheme ?? (systemDark.matches ? "dark" : "light");
  const next = theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#111925" : "#f4f6f9");
  themeLabel.textContent = next === "dark" ? "Dark" : "Light";
  themeIcon.textContent = next === "dark" ? "☾" : "☼";
  themeToggle.setAttribute("aria-label", "Switch to " + next + " theme");
}

function persist() {
  try {
    sessionStorage.setItem(key, JSON.stringify({ messages: messages.slice(-40) }));
  } catch {
    // The active tab can still chat if browser storage is unavailable.
  }
}

function restore() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!Array.isArray(saved?.messages) || saved.messages.length % 2 !== 0) return;
    const restored: ChatMessage[] = [];
    for (const [index, turn] of saved.messages.slice(-40).entries()) {
      const role = index % 2 === 0 ? "user" : "assistant";
      if (turn?.role !== role || typeof turn.content !== "string" || !turn.content.trim()) return;
      const content = role === "assistant"
        ? turn.content.replace(/\s*\[\s*\d{1,2}(?:\s*,\s*\d{1,2})*\s*\]/g, "")
        : turn.content;
      if (!content.trim()) return;
      restored.push({ role, content });
    }
    messages = restored;
    for (const message of messages) appendMessage(message);
    welcome.hidden = messages.length > 0;
    topics.hidden = messages.length === 0;
    scrollArea.scrollTop = scrollArea.scrollHeight;
  } catch {
    // A stale or unavailable browser storage entry can be ignored.
  }
}

function resizeInput() {
  question.style.height = "auto";
  question.style.height = Math.min(128, question.scrollHeight) + "px";
  send.disabled = !active && !question.value.trim();
}

function updateComposer() {
  sendLabel.textContent = active ? "Stop" : "Send";
  sendIcon.textContent = active ? "■" : "↑";
  resizeInput();
}

function shouldFollow() {
  return scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight < 84;
}

async function* readEvents(response: Response) {
  if (!response.body) throw new Error("The reply couldn’t be read. Try again.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line) as ChatEvent;
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function reply(attempt: NonNullable<typeof lastAttempt>) {
  const controller = new AbortController();
  active = controller;
  updateComposer();
  retry.hidden = true;
  topics.hidden = true;
  notice.classList.remove("visually-hidden");
  notice.textContent = "";
  const pending = appendMessage({ role: "assistant", content: "" });
  pending.row.dataset.live = "true";
  const indicator = document.createElement("span");
  indicator.className = "typing-dots";
  indicator.setAttribute("role", "status");
  indicator.setAttribute("aria-label", "Thinking");
  for (let dot = 0; dot < 3; dot++) {
    const span = document.createElement("span");
    span.setAttribute("aria-hidden", "true");
    indicator.append(span);
  }
  pending.body.append(indicator);
  scrollArea.scrollTop = scrollArea.scrollHeight;
  let text = "";
  let paintTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  function paint() {
    paintTimer = undefined;
    if (active !== controller) return;
    const follow = shouldFollow();
    pending.body.innerHTML = markdown.render(text);
    if (follow) scrollArea.scrollTop = scrollArea.scrollHeight;
  }
  try {
    const history = messages.slice(-10).map((message) => ({ role: message.role, content: message.content.slice(0, 9000) }));
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: attempt.text, history }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => null);
      throw new Error(typeof failure?.message === "string" ? failure.message : "I couldn’t start a reply. Try again.");
    }
    for await (const event of readEvents(response)) {
      if (active !== controller) return;
      if (event.type === "error") throw new Error(event.message);
      if (event.type === "done") {
        finished = true;
        break;
      }
      if (event.type !== "delta") continue;
      const first = !text;
      text += event.text;
      if (first) paint();
      else paintTimer ??= setTimeout(paint, 45);
    }
    if (active !== controller) return;
    controller.signal.throwIfAborted();
    if (!finished || !text.trim()) throw new Error("The reply was interrupted. Try again.");
    const follow = shouldFollow();
    pending.body.innerHTML = markdown.render(text);
    topics.hidden = false;
    if (follow) scrollArea.scrollTop = scrollArea.scrollHeight;
    messages.push({ role: "user", content: attempt.text }, { role: "assistant", content: text });
    if (messages.length > 40) messages = messages.slice(-40);
    lastAttempt = undefined;
    notice.classList.add("visually-hidden");
    notice.textContent = "Reply ready.";
    persist();
  } catch (error) {
    if (active !== controller) return;
    if (!text.trim()) pending.row.remove();
    else {
      pending.body.innerHTML = markdown.render(text);
      pending.row.dataset.incomplete = "true";
    }
    notice.textContent = controller.signal.aborted ? "Reply stopped." :
      (error instanceof TypeError ? "Connection dropped. Try again." :
        error instanceof Error ? error.message : "I couldn’t finish that reply.");
    retry.hidden = false;
  } finally {
    if (paintTimer !== undefined) clearTimeout(paintTimer);
    if (active === controller) {
      active = undefined;
      updateComposer();
    }
  }
}

function discardIncomplete() {
  const incomplete = lastAttempt?.row.nextElementSibling;
  if (incomplete?.matches("[data-incomplete]")) incomplete.remove();
}

composer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (active) {
    active.abort();
    return;
  }
  const text = question.value.trim();
  if (!text || text.length > 2000) return;
  discardIncomplete();
  lastAttempt?.row.remove();
  welcome.hidden = true;
  const { row } = appendMessage({ role: "user", content: text });
  lastAttempt = { row, text };
  question.value = "";
  void reply(lastAttempt);
});
question.addEventListener("input", resizeInput);
question.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!active && question.value.trim()) composer.requestSubmit();
  }
});
retry.addEventListener("click", () => {
  if (!lastAttempt || active) return;
  discardIncomplete();
  void reply(lastAttempt);
});
document.querySelector("#new-chat")!.addEventListener("click", () => {
  const current = active;
  active = undefined;
  current?.abort();
  lastAttempt = undefined;
  messages = [];
  messagesEl.replaceChildren();
  welcome.hidden = false;
  topics.hidden = true;
  question.value = "";
  notice.classList.remove("visually-hidden");
  notice.textContent = "";
  retry.hidden = true;
  persist();
  updateComposer();
  question.focus();
});
document.addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>("[data-question]");
  if (!button) return;
  if (button.dataset.question) {
    question.value = button.dataset.question;
    resizeInput();
    question.focus();
  }
});
try {
  const stored = localStorage.getItem("ecell-theme");
  if (stored === "light" || stored === "dark") chosenTheme = stored;
} catch {}
themeToggle.addEventListener("click", () => {
  chosenTheme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.setItem("ecell-theme", chosenTheme); } catch {}
  applyTheme();
});
systemDark.addEventListener("change", applyTheme);
applyTheme();
restore();
updateComposer();

// Reuse the full chatbot in a compact floating iframe. The existing
// composer, chat history, theme switch and New chat action remain intact.
if (window.parent !== window) {
  document.documentElement.dataset.embedded = "true";
  const topbar = document.querySelector(".topbar");
  const newChat = document.querySelector("#new-chat");
  if (topbar && newChat) {
    topbar.prepend(newChat);
    const previewLabel = document.querySelector("#preview-label");
    if (previewLabel) topbar.insertBefore(previewLabel, themeToggle);
  }

  // These non-sensitive signals are sent only to the actual referrer origin.
  // If the browser suppresses referrers, the standalone UI still works.
  try {
    const parentOrigin = new URL(document.referrer).origin;
    if (parentOrigin !== "null") {
      window.parent.postMessage("ecell:chat-ready", parentOrigin);
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          window.parent.postMessage("ecell:chat-close", parentOrigin);
        }
      });
    }
  } catch {
    // Cross-origin referrer information is not always available.
  }
}

void fetch("/api/health").then((response) => response.json()).then((health) => {
  if (health.preview === true) document.querySelector<HTMLElement>("#preview-label")!.hidden = false;
}).catch(() => {});

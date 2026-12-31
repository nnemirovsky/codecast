// Settings › Agents › "Sessions run in": one row for each agent that can run without a terminal, built from the
// contract. A person who chose "No terminal" for Claude before there was a row for each agent still sees it, an
// untouched OpenCode row reads Terminal, and a press writes that agent's own value.
// Run: bun test --isolate --timeout 120000 app/settings/agents/page.sessionBackend.mount.test.tsx
import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../../test-helpers/globals";

async function mount(user: Record<string, unknown>) {
  const { JSDOM } = await import("jsdom");
  const d = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/", pretendToBeVisual: true });
  const w = d.window as any;
  const restore = replaceGlobals({
    window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true,
    HTMLElement: w.HTMLElement, HTMLButtonElement: w.HTMLButtonElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
    DocumentFragment: w.DocumentFragment, KeyboardEvent: w.KeyboardEvent, Event: w.Event, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter,
    localStorage: w.localStorage, requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useInboxStore } = await import("../../../store/inboxStore");
  const { noTerminalRows } = await import("@codecast/shared/contracts");
  const { SessionBackendSection } = await import("./page");
  const calls: Array<[string, string]> = [];
  useInboxStore.setState({ setAgentBackend: (agent: string, backend: string) => void calls.push([agent, backend]) } as any);
  const root = createRoot(w.document.getElementById("root"));
  await React.act(async () => root.render(<SessionBackendSection rows={noTerminalRows(user)} />));
  const pressed = (agent: string) => [...w.document.querySelectorAll(`[data-backend-setting="${agent}"] button`)].find((b: any) => b.getAttribute("aria-pressed") === "true")?.textContent ?? null;
  const press = (agent: string, text: string) => React.act(async () => ([...w.document.querySelectorAll(`[data-backend-setting="${agent}"] button`)].find((b: any) => b.textContent.startsWith(text)) as HTMLElement).click());
  const text = (agent: string) => w.document.querySelector(`[data-backend-setting="${agent}"]`)?.textContent ?? "";
  const section = () => w.document.body.textContent ?? "";
  const rows = () => [...w.document.querySelectorAll("[data-backend-setting]")].map((el: any) => el.getAttribute("data-backend-setting"));
  const done = async () => { await React.act(async () => root.unmount()); restore(); };
  return { pressed, press, rows, text, section, calls, done };
}

test("keeps what a person already set for Claude, and shows OpenCode as a terminal until they choose", async () => {
  const m = await mount({ claude_backend: "sdk" });
  try {
    assert.deepEqual(m.rows(), ["claude", "opencode"]);
    assert.match(m.pressed("claude") ?? "", /^No terminal/);
    assert.match(m.pressed("opencode") ?? "", /^Terminal/);
  } finally { await m.done(); }
});

test("each agent keeps its own value", async () => {
  const m = await mount({ claude_backend: "tmux", agent_backends: { opencode: "sdk" } });
  try {
    assert.match(m.pressed("claude") ?? "", /^Terminal/);
    assert.match(m.pressed("opencode") ?? "", /^No terminal/);
  } finally { await m.done(); }
});

test("a press writes that agent's value and nobody else's", async () => {
  const m = await mount({});
  try {
    await m.press("opencode", "No terminal");
    assert.deepEqual(m.calls, [["opencode", "sdk"]]);
  } finally { await m.done(); }
});

test("only Claude's row says a running session switches from its menu: OpenCode's cannot yet", async () => {
  const m = await mount({});
  try {
    assert.match(m.text("claude"), /A running session switches from its ⋮ menu/);
    assert.doesNotMatch(m.text("opencode"), /switches/);
    assert.doesNotMatch(m.section().replace(m.text("claude"), ""), /switches from its/);
  } finally { await m.done(); }
});

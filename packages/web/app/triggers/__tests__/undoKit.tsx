// The real form, the real store, the real undo engine, the real dispatch binding and the real server functions (convex-test)
// together, so a test can compare the row the person sees with the row the server stores, before and after the server's echo.
import { setSystemTime } from "bun:test";
import { getUndoHistory, performRedo, performUndo, redoTo, undoTo, _resetUndoStacks } from "@platform/engine";
import { installModernDom } from "../../../test-helpers/modernDom";
installModernDom("https://app.test/triggers");
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../../store/inboxStore");
const { TriggerForm } = await import("../page");
const { makeDispatchBinding, applyDispatchFailure } = await import("../../../lib/dispatchBinding");
const { setUndoNotifier } = await import("@platform/engine");
const { pinWorld, taskOf } = await import("../../../../convex/convex/pinWorld.testkit");
const { api } = await import("../../../../convex/convex/_generated/api");
export { act, useInboxStore, pinWorld, taskOf, api, getUndoHistory, performRedo, performUndo, redoTo, undoTo, setSystemTime };
export const H = 3_600_000, D = 24 * H, M = 60_000;
export const notes: string[] = [];
setUndoNotifier({ notify: (m: string) => { notes.push(m); }, notifyWithUndo: (l: string) => { notes.push("rec:" + l); }, onHistoryStep: (k: string, n: number, e: any) => { notes.push(`${k}:${n}:${e.label}`); } } as any);
export const st = () => useInboxStore.getState() as any;
let seq = 0;
export async function world(task: Record<string, unknown>) {
  _resetUndoStacks(); notes.length = 0;
  const w = await pinWorld([]);
  const sid = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, task)));
  const id = "j57" + String(++seq).padStart(29, "a"); // a client-side id in Convex's real shape (convex-test ids are not)
  const real = (v: any): any => JSON.parse(JSON.stringify(v).split(id).join(String(sid)));
  const seen = (r: any) => JSON.parse(JSON.stringify(r).split(String(sid)).join(id));
  let offline: null | Array<() => void> = null;
  const errs: string[] = [];
  const calls: any[] = [];
  st()._setDispatch(makeDispatchBinding(async (a: any) => {
    if (offline) await new Promise<void>((r) => offline!.push(r));
    calls.push(a);
    try { return await w.as.mutation(api.dispatch.dispatch, real(a)); } catch (e: any) { errs.push(String(e.message).split("\n")[0]); throw new Error(`[CONVEX M(dispatch:dispatch)] [Request ID: abc] Server Error Uncaught Error: ${String(e.message).split("\n")[0]} at handler (../convex/agentTasks.ts:1:1) Called by client`); }
  }));
  st()._setDispatchError(applyDispatchFailure);
  const server = () => w.row(sid) as Promise<any>;
  const echo = async () => { const r = await server(); st().syncTable("agentTasks", [seen(r)], { isDelta: true }); };
  useInboxStore.setState({ currentUser: { _id: w.ids.user }, agentTasks: { [id]: seen(await server()) }, foreignTriggers: {}, pending: {} } as any);
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  // The schedule a row shows: its kind, interval, status and the seconds to its run time.
  const pick = (r: any) => ({ kind: r.schedule_type, every: r.interval_ms, status: r.status, in_s: r.run_at === undefined ? null : Math.round((r.run_at - Date.now()) / 1000) });
  const both = async () => ({ local: pick(st().agentTasks[id]), server: pick(await server()), notes: notes.splice(0), errs: errs.splice(0) });
  return { w, id, sid, server, echo, settle, both, calls, goOffline: () => { offline = []; }, goOnline: async () => { const q = offline!; offline = null; for (const r of q) { r(); await settle(); } } };
}
const convex = offlineConvexClient();
export async function form(id: string, extra: any = {}) {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); const closed: number[] = [];
  const row = () => ({ ...st().agentTasks[id], ...extra });
  await act(async () => root.render(<ConvexProvider client={convex}><MemoryRouter><TriggerForm onClose={() => closed.push(1)} editTask={row()} /></MemoryRouter></ConvexProvider>));
  const btn = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name) as HTMLButtonElement;
  const type = (el: any, value: string) => act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return {
    host, closed, btn, type,
    seg: (n: string) => act(async () => btn(n).click()),
    dur: (v: string) => type(host.querySelector('input[class*="font-mono"]'), v),
    title: (v: string) => type(host.querySelector('input[placeholder^="Optional"]'), v),
    save: () => act(async () => { btn("Save changes").click(); }),
    done: async () => { await act(async () => root.unmount()); host.remove(); },
  };
}
export const edit = async (id: string, kind: string, dur?: string, title?: string) => { const f = await form(id); await f.seg(kind); if (dur) await f.dur(dur); if (title) await f.title(title); await f.save(); await f.done(); };
export const undo = () => act(async () => { performUndo(); });
export const redo = () => act(async () => { performRedo(); });
export const undoOld = () => act(async () => { const u = getUndoHistory().undoOrder[0]; if (u) undoTo(u); else notes.push("nothing to undo"); });
export const redoOld = () => act(async () => { const u = getUndoHistory().redoOrder[0]; if (u) redoTo(u); else notes.push("nothing to redo"); });

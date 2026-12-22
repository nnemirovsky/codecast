// The conversation screen's Read aloud runtime: a screen under a pushed one
// stays mounted, so losing focus counts as leaving (the voice stops, no new
// reply is read, no pill), and screens that stack share the client.
import { beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from 'bun:test';
import React from 'react';

// The reply tests wait out a quiet period, longer than the default five seconds.
setDefaultTimeout(30_000);

import { _resetDictationForTests, createDictation, dictationRunning } from '@codecast/shared/contracts/dictation';

const host = (name: string) => name;
let focus = true;
const focusListeners = new Set<() => void>();
const setFocus = (v: boolean) => {
  focus = v;
  focusListeners.forEach((l) => l());
};
const calls: string[] = [];
let state = { messageId: null as string | null, phase: 'idle', voice: null, queued: 0, error: null as string | null };
const stateListeners = new Set<() => void>();
const setState = (next: Partial<typeof state>) => {
  state = { ...state, ...next };
  stateListeners.forEach((l) => l());
};
const alerts: string[] = [];
let appState = 'active';
const appListeners = new Set<(s: string) => void>();
const enqueued: string[] = [];

mock.module('react-native', () => ({
  AppState: {
    get currentState() {
      return appState;
    },
    addEventListener: (_: string, l: (s: string) => void) => (appListeners.add(l), { remove: () => appListeners.delete(l) }),
  },
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
}));
mock.module('@react-navigation/native', () => ({
  useIsFocused: () => React.useSyncExternalStore((l) => (focusListeners.add(l), () => focusListeners.delete(l)), () => focus),
}));
const realConvexReact = { ...(await import('convex/react')) };
mock.module('convex/react', () => ({ ...realConvexReact, useConvex: () => ({ id: 'client' }) }));
mock.module('@expo/vector-icons', () => ({ Feather: host('Feather') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/constants/Theme', () => ({ Theme: { textMuted: '#999', text: '#000', bgAlt: '#eee', border: '#ccc' } }));
mock.module('@/lib/popups', () => ({ appAlert: (t: string) => void alerts.push(t) }));
mock.module('@/lib/calls/callManager', () => ({ subscribeCall: () => () => {} }));
mock.module('@/lib/recorder', () => ({ subscribeRecorder: () => () => {} }));
mock.module('@/lib/readAloud/player', () => ({
  bindReadAloudConvex: () => {
    calls.push('bind');
    return () => calls.push('release');
  },
  enqueueReadAloud: (req: { messageId: string }) => void (calls.push('enqueue'), enqueued.push(req.messageId)),
  readAloudBusy: () => (dictationRunning() ? 'Not while dictating' : null),
  readAloudState: () => state,
  stopReadAloud: () => void calls.push('stop'),
  stopReadAloudFor: (id: string) => void calls.push(`stop for ${id}`),
  subscribeReadAloud: (l: () => void) => (stateListeners.add(l), () => stateListeners.delete(l)),
}));

let TestRenderer: typeof import('react-test-renderer');
let useInboxStore: typeof import('@codecast/web/store/inboxStore').useInboxStore;
let ReadAloudRuntime: typeof import('./ReadAloudRuntime').ReadAloudRuntime;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ useInboxStore } = await import('@codecast/web/store/inboxStore'));
  ({ ReadAloudRuntime } = await import('./ReadAloudRuntime'));
});
beforeEach(() => {
  focus = true;
  appState = 'active';
  appListeners.clear();
  enqueued.length = 0;
  calls.length = 0;
  alerts.length = 0;
  state = { messageId: null, phase: 'idle', voice: null, queued: 0, error: null };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<ReadAloudRuntime conversationId="c1" />); });
  return r;
}
const pill = (r: import('react-test-renderer').ReactTestRenderer) => r.root.findAll((n) => n.props.accessibilityLabel === 'Stop reading');

test('another screen coming over this one stops its voice and hides its pill, and coming back brings the pill back', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setState({ messageId: 'm', phase: 'playing' }));
  expect(pill(r).length).toBeGreaterThan(0);
  calls.length = 0;
  await TestRenderer.act(async () => setFocus(false));
  expect(calls).toContain('stop for c1');
  expect(pill(r)).toHaveLength(0);
  await TestRenderer.act(async () => setFocus(true));
  expect(pill(r).length).toBeGreaterThan(0);
  r.unmount();
});

test('a screen takes the client when it mounts and gives it back when it goes', async () => {
  const r = await mount();
  expect(calls).toContain('bind');
  await TestRenderer.act(async () => r.unmount());
  expect(calls).toContain('release');
  expect(calls).toContain('stop for c1');
});

test('an error is shown on the screen in front only', async () => {
  const r = await mount();
  await TestRenderer.act(async () => setFocus(false));
  await TestRenderer.act(async () => setState({ error: 'Not while recording' }));
  expect(alerts).toEqual([]);
  await TestRenderer.act(async () => setFocus(true));
  expect(alerts).toEqual(['Not while recording']);
  r.unmount();
});

const until = async (cond: () => boolean, label: string, ms = 12000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${label}`);
    await TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  }
};
// A wait longer than the longest quiet period (REPLY_QUIET_MS, 4 s) plus the settle time.
// In short steps: updates made inside one long act are held until it ends, so the watcher's timers would not run.
const pastQuiet = async () => {
  for (let i = 0; i < 120; i++) await TestRenderer.act(async () => { await new Promise((res) => setTimeout(res, 50)); });
};

type Msg = { _id: string; role: string; timestamp: number; content: string };
// A Convex id is 32 characters of [a-z0-9]: the runtime reads only rows with a real one.
const id32 = (name: string) => `jx7${name}`.padEnd(32, '0');
const reply = (id: string, content: string, at = Date.now()): Msg => ({ _id: id32(id), role: 'assistant', timestamp: at, content });
const HOUR = 3_600_000;
/** The real store holds the row the real hook reads: the phone's runtime decides from it, nothing here stands in for the decision. */
const seed = (messages: Msg[], agent: 'working' | 'idle' | 'permission_blocked' = 'idle', extra: Record<string, unknown> = {}) => {
  const now = Date.now();
  const quiet = agent === 'idle' ? now - 10 * 60_000 : now;
  useInboxStore.setState({
    currentUser: { read_aloud: 'auto' },
    sessions: { c1: { _id: 'c1', agent_type: 'claude_code', status: 'active', message_count: messages.length + 1, updated_at: quiet, last_heartbeat: now, agent_status: agent, agent_status_updated_at: quiet, ...extra } },
    messages: { c1: messages },
  } as never);
};
const put = (messages: Msg[]) => useInboxStore.setState({ messages: { c1: messages } } as never);

test('nothing is read while the agent works, and the last reply is read once its turn is over', async () => {
  seed([], 'working');
  const r = await mount();
  await pastQuiet();
  await TestRenderer.act(async () => put([reply('m1', 'I will start with the tests.')]));
  await pastQuiet();
  expect(enqueued).toEqual([]);
  await TestRenderer.act(async () => seed([reply('m1', 'All done, the tests pass.')], 'idle'));
  await until(() => enqueued.length > 0, 'the reply is read once the turn is over');
  expect(enqueued).toEqual([id32('m1')]);
  r.unmount();
});

test('a turn that waits on a permission reads nothing', async () => {
  seed([], 'permission_blocked');
  const r = await mount();
  await TestRenderer.act(async () => put([reply('m1', 'I need to run a command. May I?')]));
  await pastQuiet();
  expect(enqueued).toEqual([]);
  r.unmount();
});

test('a decision that blocks nothing, left open, does not silence the reply', async () => {
  seed([], 'idle');
  useInboxStore.setState({ sessionDecisions: { d1: { _id: 'd1', conversation_id: 'c1', status: 'pending', blocking: false, created_at: Date.now(), options: [] } } } as never);
  const r = await mount();
  await TestRenderer.act(async () => put([reply('m1', 'Done. A card is open if you want it.')]));
  await until(() => enqueued.length > 0, 'the reply is read');
  expect(enqueued).toEqual([id32('m1')]);
  r.unmount();
});

test('opening a conversation after hours away reads neither yesterday\'s answer nor the one the tail syncs from hours ago', async () => {
  seed([reply('old', 'Yesterday\'s answer.', Date.now() - 24 * HOUR)], 'idle');
  const r = await mount();
  await TestRenderer.act(async () => put([reply('old', 'Yesterday\'s answer.', Date.now() - 24 * HOUR), reply('tail', 'Three hours old.', Date.now() - 3 * HOUR)]));
  await pastQuiet();
  expect(enqueued).toEqual([]);
  r.unmount();
});

test('coming back from suspend reads a reply written a minute ago and not one written hours ago', async () => {
  seed([], 'idle');
  const r = await mount();
  await TestRenderer.act(async () => { await new Promise((res) => setTimeout(res, 50)); });
  appState = 'background';
  await TestRenderer.act(async () => put([reply('late', 'Written while suspended.', Date.now() - 3 * HOUR)]));
  await pastQuiet();
  appState = 'active';
  await TestRenderer.act(async () => appListeners.forEach((l) => l('active')));
  await pastQuiet();
  expect(enqueued).toEqual([]);
  await TestRenderer.act(async () => put([reply('late', 'Written while suspended.', Date.now() - 3 * HOUR), reply('fresh', 'Just now.', Date.now() - 60_000)]));
  await until(() => enqueued.length > 0, 'the fresh reply is read');
  expect(enqueued).toEqual([id32('fresh')]);
  r.unmount();
});

test('a reply that arrived while the app was in the background is read when the app is back', async () => {
  seed([], 'idle');
  const r = await mount();
  await TestRenderer.act(async () => { await new Promise((res) => setTimeout(res, 50)); });
  appState = 'background';
  await TestRenderer.act(async () => put([reply('m1', 'Done while you were away.')]));
  await pastQuiet();
  expect(enqueued).toEqual([]);
  appState = 'active';
  await TestRenderer.act(async () => appListeners.forEach((l) => l('active')));
  await until(() => enqueued.length > 0, 'the waiting reply is read');
  expect(enqueued).toEqual([id32('m1')]);
  r.unmount();
});

test('a reply that lands while dictation is open waits, and is read when dictation ends', async () => {
  _resetDictationForTests();
  seed([], 'idle');
  const r = await mount();
  const field = { getValue: () => '', getSelection: (): [number, number] => [0, 0], setValue: () => {} };
  const pipe = { open: async () => ({ finish: async () => {}, close: () => {} }) } as never;
  const dictation = createDictation(field as never, pipe, () => {});
  await TestRenderer.act(async () => { dictation.start(); await new Promise((res) => setTimeout(res, 50)); });
  expect(dictationRunning()).toBe(true);
  await TestRenderer.act(async () => put([reply('m1', 'Done.')]));
  await pastQuiet();
  expect(enqueued).toEqual([]);
  await TestRenderer.act(async () => dictation.dispose());
  await until(() => enqueued.length > 0, 'the reply is read after dictation');
  expect(enqueued).toEqual([id32('m1')]);
  r.unmount();
});

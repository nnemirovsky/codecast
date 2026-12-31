// Settings › Agents on the phone: a row for each agent that can run without a terminal, with the value people
// already set kept, and a press that writes that agent's own value.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('@/components/settings/SettingsUI', () => ({ SettingsGroup: host('SettingsGroup'), SettingsScroll: host('SettingsScroll'), ToggleRow: host('ToggleRow') }));

let storeState: any = {};
const writes: Array<[string, string]> = [];
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: (selector: (s: any) => unknown) => selector(storeState) }));

let TestRenderer: typeof import('react-test-renderer');
let page: typeof import('./AgentsPage');
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  page = await import('./AgentsPage');
});
beforeEach(() => {
  writes.length = 0;
  storeState = { currentUser: { _id: 'u1' }, setAgentBackend: (agent: string, backend: string) => void writes.push([agent, backend]) };
});

async function mount() {
  let r!: import('react-test-renderer').ReactTestRenderer;
  await TestRenderer.act(async () => { r = TestRenderer.create(<page.AgentsPage />); });
  const groups = r.root.findAll((n) => n.type === ('SettingsGroup' as any));
  return groups.map((g) => ({ title: g.props.title as string, toggle: g.findByType('ToggleRow' as any).props }));
}

test('has a row for Claude and OpenCode, both off until chosen', async () => {
  const rows = await mount();
  expect(rows.map((r) => [r.title, r.toggle.value])).toEqual([['Claude', false], ['OpenCode', false]]);
});

test('keeps what was set for Claude before there was a row for each agent', async () => {
  storeState.currentUser = { _id: 'u1', claude_backend: 'sdk' };
  const rows = await mount();
  expect(rows.map((r) => r.toggle.value)).toEqual([true, false]);
});

test("a press writes that agent's own value", async () => {
  const rows = await mount();
  rows[1].toggle.onValueChange(true);
  rows[0].toggle.onValueChange(false);
  expect(writes).toEqual([['opencode', 'sdk'], ['claude', 'tmux']]);
});

test('the list line names the agents that run with no terminal', () => {
  expect(page.agentsDetail({ claude_backend: 'sdk', agent_backends: { opencode: 'sdk' } })).toBe('Claude, OpenCode with no terminal');
  expect(page.agentsDetail({})).toBeUndefined();
});

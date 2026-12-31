// Settings › Agents: where new sessions run, one row for each agent that can run without a terminal (built from the
// contract's executionTransports, so the phone and the web list the same agents). The value has one home per agent
// (users.claude_backend for Claude, users.agent_backends for the rest) and is written by setAgentBackend.
import { noTerminalRows } from '@codecast/shared/contracts';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SettingsGroup, SettingsScroll, ToggleRow } from './SettingsUI';

export function agentsDetail(user: any): string | undefined {
  const on = noTerminalRows(user ?? {}).filter((row) => row.value === 'sdk').map((row) => row.label);
  return on.length ? `${on.join(', ')} with no terminal` : undefined;
}

export function AgentsPage() {
  const user = useInboxStore((s) => s.currentUser) as any;
  const set = useInboxStore((s) => s.setAgentBackend);
  return (
    <SettingsScroll>
      {noTerminalRows(user ?? {}).map((row) => (
        <SettingsGroup key={row.agent} title={row.label}>
          <ToggleRow label="No terminal" value={row.value === 'sdk'} onValueChange={(on) => set(row.agent, on ? 'sdk' : 'tmux')} />
        </SettingsGroup>
      ))}
    </SettingsScroll>
  );
}

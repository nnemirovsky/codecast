// Settings → Agents "Sessions run in", as the heartbeat mirrors it into the daemon's config: what a start picks when it
// names no backend (claudeSdk/select.ts for Claude, opencodeServe/selectors.ts for OpenCode). The account is the one home, so
// the page and the daemon agree: null (unset) clears a local value and the shipped default applies. A server that
// predates a field sends nothing for it, and nothing changes.

import { asAgentBackends } from "@codecast/shared/contracts";
import type { Config } from "./config/types.js";

export interface BackendMirrorDeps {
  readConfig: () => Config | null | undefined;
  patchConfig: (patch: Partial<Config>) => void;
  /** The config the running daemon holds. */
  active: () => Config | null;
  log: (line: string) => void;
}

/** Applies the heartbeat's `claude_backend` and `agent_backends` to the stored config and to the running daemon's. */
export function mirrorBackendSettings(data: { claude_backend?: unknown; agent_backends?: unknown }, d: BackendMirrorDeps): void {
  const { claude_backend: claude, agent_backends: others } = data;
  if (claude === "sdk" || claude === "tmux" || claude === null) {
    const next = claude ?? undefined;
    // `cast config` writes the file before the server echoes it, so the file can already agree while the running daemon still holds the old value.
    if (d.readConfig()?.claude_backend !== next) d.patchConfig({ claude_backend: next });
    const active = d.active();
    if (active && active.claude_backend !== next) {
      d.log(`Claude backend updated from server: ${next ?? "default"}`);
      active.claude_backend = next;
    }
  }
  if (others === undefined || others === null) return;
  const next = asAgentBackends(others);
  if (JSON.stringify(d.readConfig()?.agent_backends ?? {}) !== JSON.stringify(next)) d.patchConfig({ agent_backends: next });
  const active = d.active();
  if (active && JSON.stringify(active.agent_backends ?? {}) !== JSON.stringify(next)) {
    d.log(`Agent backends updated from server: ${JSON.stringify(next)}`);
    active.agent_backends = next;
  }
}

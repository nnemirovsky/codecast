// What the daemon's backend asks of OpenCode sessions and of nothing else. Each function loads the OpenCode module it needs
// when it is called, so a daemon with no OpenCode session never loads `opencodeServe/`.

import type { CardLine, FormCards } from "../opencodeServe/formCard.js";
import type { ProcRow } from "../processTable.js";

/** The cards of OpenCode's forms, written into the conversation through `post`. */
export async function loadFormCards(post: (conversationId: string, lines: CardLine[]) => Promise<void>, log: (line: string) => void): Promise<FormCards> {
  const { FormCards: Cards } = await import("../opencodeServe/formCard.js");
  return new Cards(post, log);
}

/** The id a codecast message was sent to OpenCode under (its ledger), if it was. */
export async function sentUnder(sessionId: string, messageId: string): Promise<string | undefined> {
  return (await import("../opencodeServe/ledger.js")).sentAs(sessionId, messageId);
}

/** Does OpenCode's own store hold this message? null when it cannot be read. */
export async function storeHolds(profileId: string | undefined, sessionId: string, messageId: string): Promise<boolean | null> {
  return (await import("../opencodeServe/hostSession.js")).hasOpencodeMessage(profileId, sessionId, messageId);
}

/** The session is over for good: the ledger of its sent messages goes. */
export async function dropSentLedger(sessionId: string): Promise<void> {
  (await import("../opencodeServe/ledger.js")).dropLedger(sessionId);
}

/** The pids under a stuck host to kill with it: all but the servers other sessions share, and what runs under them. */
export async function killableUnder(rows: ProcRow[], hostPid: number): Promise<number[]> {
  const [{ hostKillList }, { serverPids }] = await Promise.all([import("../opencodeServe/killList.js"), import("../opencodeServe/serverProcess.js")]);
  return hostKillList(rows, hostPid, serverPids());
}

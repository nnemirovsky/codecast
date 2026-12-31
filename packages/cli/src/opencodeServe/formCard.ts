// The card a person sees for a form of OpenCode's. Claude's question card comes from the AskUserQuestion call in its
// transcript, and OpenCode's transcript has no such call, so the daemon writes the one message the transcript would
// have held, as it does for a menu it scrapes off a terminal (syntheticPromptLedger.ts): an assistant message with the
// AskUserQuestion call, keyed by the form's id, and, once the form is settled, a message with its result.
//
// Which cards stand open is kept on disk. A daemon that restarts finds the form again in its host's pending list and
// does not write a second card (the ledger already holds it), and a card whose form was settled while the daemon was
// away is closed once the host's list is read (`retire`). A closed one is never opened again.

import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "../atomicWrite.js";
import type { SdkPermissionRequest } from "../claudeSdk/protocol.js";
import { serveDir } from "./paths.js";

/** One message of the conversation, as the sync service takes it (ownMessages.ts). */
export interface CardLine {
  messageUuid: string;
  role: "assistant" | "human";
  content: string;
  timestamp: number;
  toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  toolResults?: Array<{ toolUseId: string; content: string }>;
}

interface Ledger { open: Record<string, string>; closed: string[] }

const KEEP_CLOSED = 300;

export const formCardUuid = (formId: string): string => `opencode-form-${formId}`;

export class FormCards {
  private ledger: Ledger = { open: {}, closed: [] };
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly post: (conversationId: string, lines: CardLine[]) => Promise<void>,
    private readonly log: (line: string) => void,
    private readonly file: string = path.join(serveDir(), "form-cards.json"),
  ) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<Ledger>;
      this.ledger = { open: typeof raw.open === "object" && raw.open ? raw.open : {}, closed: Array.isArray(raw.closed) ? raw.closed : [] };
    } catch {}
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      atomicWriteFile(this.file, JSON.stringify({ open: this.ledger.open, closed: this.ledger.closed.slice(-KEEP_CLOSED) }), { mode: 0o600 });
    } catch (err) {
      this.log(`[opencode-serve] could not write ${this.file}: ${(err as Error).message}`);
    }
  }

  /** One at a time, in the order asked: a card is never closed before it was opened. */
  private later(work: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(work, work);
    return this.chain;
  }

  /** The conversation shows a card for this form. Once: a form already carded, or already closed, is left alone. */
  open(conversationId: string, request: SdkPermissionRequest): Promise<void> {
    return this.later(async () => {
      const id = request.requestId;
      if (this.ledger.open[id] || this.ledger.closed.includes(id)) return;
      try {
        await this.post(conversationId, [{
          messageUuid: formCardUuid(id),
          role: "assistant",
          content: "",
          // The form's own time, so a card written again after a restart would be the same row at the same place.
          timestamp: request.createdAt,
          toolCalls: [{ id, name: "AskUserQuestion", input: request.input }],
        }]);
      } catch (err) {
        // Not written: the next look at the host's pending list tries again.
        this.log(`[opencode-serve] could not open the card for form ${id}: ${(err as Error).message}`);
        return;
      }
      this.ledger.open[id] = conversationId;
      this.save();
    });
  }

  /** The form is settled (answered, cancelled, gone): its card gets its result, and stays closed. */
  close(conversationId: string, formId: string, resolution: string): Promise<void> {
    return this.later(async () => {
      if (this.ledger.open[formId] !== conversationId) return;
      try {
        await this.post(conversationId, [{ messageUuid: `${formCardUuid(formId)}-closed`, role: "human", content: "", timestamp: Date.now(), toolResults: [{ toolUseId: formId, content: resolution }] }]);
      } catch (err) {
        // Still open on the server: it stays in the ledger, and a later `retire` closes it.
        this.log(`[opencode-serve] could not close the card for form ${formId}: ${(err as Error).message}`);
        return;
      }
      delete this.ledger.open[formId];
      this.ledger.closed.push(formId);
      this.save();
    });
  }

  /** Every card of the conversation that is not in `stillOpen` is closed: the host's list is the truth about what waits. */
  async retire(conversationId: string, stillOpen: ReadonlySet<string>, resolution: string): Promise<void> {
    for (const [id, conv] of Object.entries(this.ledger.open)) if (conv === conversationId && !stillOpen.has(id)) await this.close(conversationId, id, resolution);
  }
}

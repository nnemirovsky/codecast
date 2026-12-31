// The card a person sees for a form of OpenCode's. Claude's question card comes from the AskUserQuestion call in its
// transcript, and OpenCode's transcript has no such call, so the daemon writes the one message the transcript would
// have held, as it does for a menu it scrapes off a terminal (syntheticPromptLedger.ts): an assistant message with the
// AskUserQuestion call, keyed by the form's id, and, once the form is settled, a message with its result.
//
// Which cards stand open is kept on disk. A daemon that restarts finds the form again in its host's pending list and
// does not write a second card (the ledger already holds it), and a card whose form was settled while the daemon was
// away is closed once the host's list is read (`retire`). A closed one is never opened again.
//
// A host that dies leaves its cards open, as a Claude question in a transcript stays open when its host dies: the form
// is the server's, and the next host lists it again. Only a form the host's list no longer holds, or the end of the
// session, closes a card. A card that could not be written is tried again by itself while its form stands.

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

/** What a closed card says when nothing said better. Each is in the daemon's list of results that are no person's answer (convex lib/askAnswer.ts), and short enough for the card's label. */
export const CLOSED_NOBODY_WAITS = "The question is closed: nobody waits for it";
export const CLOSED_SESSION_ENDED = "The question is closed: the session ended";

export const formCardUuid = (formId: string): string => `opencode-form-${formId}`;

export class FormCards {
  private ledger: Ledger = { open: {}, closed: [] };
  private chain: Promise<void> = Promise.resolve();
  /** Forms whose card is wanted open and not yet written: the ones to try again. */
  private readonly wanted = new Map<string, { conversationId: string; attempt: number }>();

  constructor(
    private readonly post: (conversationId: string, lines: CardLine[]) => Promise<void>,
    private readonly log: (line: string) => void,
    private readonly file: string = path.join(serveDir(), "form-cards.json"),
    /** The pause before the first new try at a card that could not be written; it doubles to a minute. */
    private readonly retryMs: number = 2_000,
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
  open(conversationId: string, request: SdkPermissionRequest, attempt = 0): Promise<void> {
    return this.later(async () => {
      const id = request.requestId;
      if (this.ledger.open[id] || this.ledger.closed.includes(id)) return void this.wanted.delete(id);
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
        // Not written: tried again by itself, with a growing pause, for as long as the form stands.
        this.log(`[opencode-serve] could not open the card for form ${id}: ${(err as Error).message}`);
        this.wanted.set(id, { conversationId, attempt: attempt + 1 });
        const timer = setTimeout(() => { if (this.wanted.get(id)?.attempt === attempt + 1) void this.open(conversationId, request, attempt + 1); }, Math.min(this.retryMs * 2 ** attempt, 60_000));
        timer.unref?.();
        return;
      }
      this.wanted.delete(id);
      this.ledger.open[id] = conversationId;
      this.save();
    });
  }

  /** The form is settled (answered, cancelled, gone): its card gets its result, and stays closed. */
  close(conversationId: string, formId: string, resolution: string): Promise<void> {
    return this.later(async () => {
      this.wanted.delete(formId);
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

  /** The host says the form settled. `text` is what the host says it ended with (the picks, the words), else a default. */
  settled(conversationId: string, formId: string, by: "answer" | "abort", text?: string): Promise<void> {
    return this.close(conversationId, formId, text ?? (by === "answer" ? "Answered elsewhere" : CLOSED_NOBODY_WAITS));
  }

  /** Every card of the conversation that is not in `stillOpen` is closed: the host's list is the truth about what waits. `ended`: the session is over. */
  async retire(conversationId: string, stillOpen: ReadonlySet<string>, why: "gone" | "ended" = "gone"): Promise<void> {
    for (const [id, w] of [...this.wanted]) if (w.conversationId === conversationId && !stillOpen.has(id)) this.wanted.delete(id);
    for (const [id, conv] of Object.entries(this.ledger.open)) if (conv === conversationId && !stillOpen.has(id)) await this.close(conversationId, id, why === "ended" ? CLOSED_SESSION_ENDED : CLOSED_NOBODY_WAITS);
  }
}

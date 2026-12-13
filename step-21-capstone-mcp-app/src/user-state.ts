// The "Consistent per-user state" extra: one Cloudflare Durable Object per signed-in person in a company
// (book lesson 17.4: the Worker keeps nothing in memory, so state that must survive between tool calls needs
// a shared place).
//
// Its name is built by tenantObjectName() in src/tenant.ts from the VERIFIED company and user IDs,
// "org:<orgId>:user:<userId>", never from a tool argument. Every request for that name reaches the same
// object, wherever the Worker copy runs, so it always sees the latest data (strong consistency).
//
// It holds three small things, in its own private storage:
//   "draft"   the PURCHASE-ORDER DRAFT the person builds over several messages (add_to_po_draft,
//             view_po_draft, clear_po_draft, submit_po_draft). The real order is written to Neon only by
//             submit_po_draft; the draft itself is never business data.
//   "writes"  the times of the person's write-tool calls in the last minute: the write rate limit.
//   "reads"   the same for read tools, with a higher ceiling.
//
// Every method is SYNCHRONOUS (no "await" between reading and writing): one object runs one piece of code at
// a time, so two calls that arrive at the same moment are handled one after the other. That is what makes the
// rate limit exact and stops two submits of one draft from both going through.
//
// Accounting picture: the object is one clerk's own desk tray. Only that clerk's papers go in it, one paper
// is handled at a time, and nothing is lost when the office closes.
import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName } from "./tenant";

// ---------------------------------------------------------------------------
// The rules, in one place
// ---------------------------------------------------------------------------
export const WRITE_LIMIT = 20; // write-tool calls per person in any rolling 60 seconds
export const READ_LIMIT = 300; // read-tool calls per person in any rolling 60 seconds
export const WINDOW_MS = 60_000;
export const DRAFT_IDLE_MS = 7 * 24 * 60 * 60 * 1000; // a draft not changed for 7 days is cleared by the alarm
export const SUBMIT_LOCK_MS = 60_000; // how long a draft stays locked while submit_po_draft saves it
export const DRAFT_MAX_LINES = 25;
export const DRAFT_MAX_QUANTITY = 100_000;

export interface DraftLine {
  product: string; // the catalogue's exact name (checked against Neon when it was added)
  quantity: number;
}

export interface PoDraft {
  draftId: string; // random; stored with the order in Neon, so a retried submit never makes two orders
  supplier: string | null; // the supplier's exact name, or null until it is known
  notes: string;
  lines: DraftLine[];
  createdAt: number; // milliseconds since 1970
  updatedAt: number; // the last change; the alarm clears the draft DRAFT_IDLE_MS after this
  submittingSince: number | null; // set while submit_po_draft is saving it (a lock), else null
}

export type SlotCheck =
  | { allowed: true; used: number; remaining: number }
  | { allowed: false; used: number; retryAfterSeconds: number; retryAt: string };

export type DraftResult = { ok: true; draft: PoDraft } | { ok: false; message: string };

const DRAFT = "draft";
const WRITES = "writes";
const READS = "reads";

export class UserState extends DurableObject<Env> {
  // ---- the rate limits --------------------------------------------------------------
  takeWriteSlot(): SlotCheck {
    return this.takeSlot(WRITES, WRITE_LIMIT);
  }

  takeReadSlot(): SlotCheck {
    return this.takeSlot(READS, READ_LIMIT);
  }

  // ---- the purchase-order draft --------------------------------------------------------
  getDraft(): PoDraft | null {
    return this.ctx.storage.kv.get<PoDraft>(DRAFT) ?? null;
  }

  // Adds lines (a product already in it gets the quantities added together), and/or sets the supplier and
  // the note. Starts a new draft if there is none. Names were already checked against the company's
  // catalogue by the tool, so they arrive exactly as the catalogue spells them.
  addToDraft(change: { supplier: string | null; notes: string | null; lines: DraftLine[] }): DraftResult {
    const now = Date.now();
    const current = this.getDraft();
    if (current && this.isLocked(current, now)) return { ok: false, message: busyMessage(current) };
    const draft: PoDraft = current ?? { draftId: crypto.randomUUID(), supplier: null, notes: "", lines: [], createdAt: now, updatedAt: now, submittingSince: null };
    const lines = draft.lines.map((l) => ({ ...l }));
    for (const add of change.lines) {
      const same = lines.find((l) => l.product.toLowerCase() === add.product.toLowerCase());
      if (same) same.quantity += add.quantity;
      else lines.push({ product: add.product, quantity: add.quantity });
    }
    if (lines.length > DRAFT_MAX_LINES) {
      return { ok: false, message: `A draft can have at most ${DRAFT_MAX_LINES} different products; this would make ${lines.length}. Nothing was changed.` };
    }
    const tooMany = lines.find((l) => l.quantity > DRAFT_MAX_QUANTITY);
    if (tooMany) {
      return { ok: false, message: `${tooMany.product} would reach ${tooMany.quantity} units, more than the ${DRAFT_MAX_QUANTITY.toLocaleString("en-US")} allowed on one line. Nothing was changed.` };
    }
    const updated: PoDraft = {
      ...draft,
      supplier: change.supplier ?? draft.supplier,
      notes: change.notes ?? draft.notes,
      lines,
      updatedAt: now,
      submittingSince: null,
    };
    this.ctx.storage.kv.put(DRAFT, updated);
    this.scheduleCleanup();
    return { ok: true, draft: updated };
  }

  clearDraft(): { cleared: boolean; message?: string } {
    const current = this.getDraft();
    if (!current) return { cleared: false };
    if (this.isLocked(current, Date.now())) return { cleared: false, message: busyMessage(current) };
    this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
    return { cleared: true };
  }

  // submit_po_draft, part 1: check the draft is complete and LOCK it, so nothing changes it while the order
  // is written to Neon. The lock ends by itself after SUBMIT_LOCK_MS, in case the request never came back
  // (then a retry is safe, thanks to the draft ID stored with the order).
  beginSubmit(): DraftResult {
    const now = Date.now();
    const draft = this.getDraft();
    if (!draft || draft.lines.length === 0) {
      return { ok: false, message: "There is no purchase-order draft to submit. Add products with add_to_po_draft first." };
    }
    if (!draft.supplier) {
      return { ok: false, message: "The draft has no supplier yet. Ask the user which supplier it is for, set it with add_to_po_draft, then submit again." };
    }
    if (this.isLocked(draft, now)) return { ok: false, message: busyMessage(draft) };
    const locked: PoDraft = { ...draft, submittingSince: now };
    this.ctx.storage.kv.put(DRAFT, locked);
    return { ok: true, draft: locked };
  }

  // submit_po_draft, part 2: the order is saved, so the draft can go (only the one that was submitted).
  finishSubmit(draftId: string): void {
    if (this.getDraft()?.draftId === draftId) this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
  }

  // submit_po_draft failed: unlock the draft so it can be fixed.
  cancelSubmit(draftId: string): void {
    const draft = this.getDraft();
    if (draft?.draftId === draftId) this.ctx.storage.kv.put(DRAFT, { ...draft, submittingSince: null });
  }

  // ---- the alarm: clean-up ----------------------------------------------------------
  // Clears a draft left unchanged for DRAFT_IDLE_MS and forgets old call times. When nothing is left, the
  // object's storage is emptied, so an idle person costs nothing to keep.
  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = this.getDraft();
    if (draft && now - draft.updatedAt >= DRAFT_IDLE_MS) {
      this.ctx.storage.kv.delete(DRAFT);
      console.log(JSON.stringify({ event: "po_draft_expired" })); // no names or products in logs
    }
    this.recent(WRITES, now);
    this.recent(READS, now);
    if (!this.getDraft() && !this.ctx.storage.kv.get(WRITES) && !this.ctx.storage.kv.get(READS)) {
      await this.ctx.storage.deleteAll();
      return;
    }
    this.scheduleCleanup();
  }

  // ---- helpers ------------------------------------------------------------------------
  // A rolling window: the oldest call in the window decides when the next one is allowed.
  private takeSlot(key: string, limit: number): SlotCheck {
    const now = Date.now();
    const recent = this.recent(key, now);
    if (recent.length >= limit) {
      const freeAt = recent[0] + WINDOW_MS;
      return {
        allowed: false,
        used: recent.length,
        retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)),
        retryAt: new Date(freeAt).toISOString(),
      };
    }
    recent.push(now);
    this.ctx.storage.kv.put(key, recent);
    this.scheduleCleanup();
    return { allowed: true, used: recent.length, remaining: limit - recent.length };
  }

  // The call times still inside the window, oldest first. Saves the trimmed list (or removes it).
  private recent(key: string, now: number): number[] {
    const all = this.ctx.storage.kv.get<number[]>(key) ?? [];
    const recent = all.filter((t) => t > now - WINDOW_MS);
    if (recent.length !== all.length) {
      if (recent.length > 0) this.ctx.storage.kv.put(key, recent);
      else this.ctx.storage.kv.delete(key);
    }
    return recent;
  }

  private isLocked(draft: PoDraft, now: number): boolean {
    return draft.submittingSince !== null && now - draft.submittingSince < SUBMIT_LOCK_MS;
  }

  // One alarm per object, set for the earliest thing that needs tidying.
  private scheduleCleanup(): void {
    const draft = this.getDraft();
    const writes = this.ctx.storage.kv.get<number[]>(WRITES) ?? [];
    const reads = this.ctx.storage.kv.get<number[]>(READS) ?? [];
    const times = [
      draft ? draft.updatedAt + DRAFT_IDLE_MS : null,
      writes.length > 0 ? writes[writes.length - 1] + WINDOW_MS : null,
      reads.length > 0 ? reads[reads.length - 1] + WINDOW_MS : null,
    ].filter((t): t is number => t !== null);
    if (times.length === 0) void this.ctx.storage.deleteAlarm();
    else void this.ctx.storage.setAlarm(Math.min(...times));
  }
}

function busyMessage(draft: PoDraft): string {
  const free = new Date((draft.submittingSince ?? Date.now()) + SUBMIT_LOCK_MS).toISOString().slice(11, 19);
  return `The draft is being submitted right now, so it can't change. Wait a moment, then call view_po_draft to see whether the purchase order was created (the lock ends by ${free} UTC at the latest).`;
}

// The ONLY way the tools reach an object: from the tenant context (verified token + database).
export function userState(tenant: { orgId: string; userId: string }): DurableObjectStub<UserState> {
  const name = tenantObjectName(tenant); // org:<orgId>:user:<userId>
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}

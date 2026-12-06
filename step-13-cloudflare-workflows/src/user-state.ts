// Step 11: per-user state in a Cloudflare Durable Object (book lesson 17.4: the Worker keeps
// nothing in memory, so state that must survive between tool calls needs a shared place).
//
// ONE UserState object per signed-in person in a company. Its name is built by tenantObjectName()
// in src/tenant.ts from the VERIFIED company and user IDs, "org:<orgId>:user:<userId>", never from
// a tool argument. Every request for that name reaches the same object, wherever in the world the
// Worker copy runs, so the object always sees the latest data (strong consistency).
//
// It holds two small things, in its own private storage:
//   "draft"   the draft order the person is building over several messages (add_to_draft,
//             view_draft, clear_draft, submit_draft). The real order is written to Neon only by
//             submit_draft; the draft itself is never business data.
//   "writes"  the times of the person's write-tool calls in the last minute: the rate limit.
//
// Why every method below is SYNCHRONOUS (no "await" between reading and writing): one object runs
// one piece of code at a time, and a method that never pauses can't be interleaved with another
// call. So two calls that arrive at the same moment are handled one after the other, and the
// second one sees the first one's write. That is what makes the rate limit exact.
//
// Accounting analogy: the object is one person's own desk tray. Only that person's papers go in
// it, one clerk handles the tray, one paper at a time, and nothing is lost when the office closes.
//
// The /mcp handler stays stateless (createMcpHandler, one fresh server per request). This object
// is APPLICATION state behind the verified user, not an MCP session: the old McpAgent pattern kept
// one Durable Object per MCP connection, which the 2026-07-28 spec no longer has.
import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName } from "./tenant";

// ---------------------------------------------------------------------------
// The rules, in one place
// ---------------------------------------------------------------------------
export const WRITE_LIMIT = 20; // write-tool calls per person...
export const WRITE_WINDOW_MS = 60_000; // ...in any rolling 60 seconds
export const DRAFT_IDLE_MS = 24 * 60 * 60 * 1000; // a draft not changed for 24 hours is cleared by the alarm
export const SUBMIT_LOCK_MS = 60_000; // how long a draft stays locked while submit_draft posts it
export const DRAFT_MAX_LINES = 25; // the same limits as create_order
export const DRAFT_MAX_QUANTITY = 10_000;

// ---------------------------------------------------------------------------
// What is stored
// ---------------------------------------------------------------------------
export interface DraftLine {
  product: string; // the catalogue's exact name (checked against Neon when it was added)
  quantity: number;
}

export interface Draft {
  draftId: string; // random; stored with the order in Neon, so a retried submit never posts twice
  customer: string | null;
  lines: DraftLine[];
  createdAt: number; // milliseconds since 1970 (Date.now())
  updatedAt: number; // the last change; the alarm clears the draft DRAFT_IDLE_MS after this
  submittingSince: number | null; // set while submit_draft is posting it (a lock), else null
}

export type WriteCheck =
  | { allowed: true; used: number; remaining: number }
  | { allowed: false; used: number; retryAfterSeconds: number; retryAt: string };

export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };

const DRAFT = "draft";
const WRITES = "writes";

// ---------------------------------------------------------------------------
// The Durable Object class. Cloudflare creates an instance the first time a name is used, keeps
// it while requests arrive, and lets it sleep when they stop; its storage stays.
// ---------------------------------------------------------------------------
export class UserState extends DurableObject<Env> {
  // ---- the rate limit -------------------------------------------------------------
  // Called at the start of EVERY write tool. Counts this call if it is allowed; refuses it (and
  // counts nothing) if the person has already made WRITE_LIMIT write calls in the last minute.
  // A rolling window: the oldest call in the window decides when the next one is allowed.
  takeWriteSlot(): WriteCheck {
    const now = Date.now();
    const recent = this.recentWrites(now);
    if (recent.length >= WRITE_LIMIT) {
      const freeAt = recent[0] + WRITE_WINDOW_MS; // when the oldest call drops out of the window
      return {
        allowed: false,
        used: recent.length,
        retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)),
        retryAt: new Date(freeAt).toISOString(),
      };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITES, recent);
    this.scheduleCleanup();
    return { allowed: true, used: recent.length, remaining: WRITE_LIMIT - recent.length };
  }

  // ---- the draft order -------------------------------------------------------------
  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  // Adds lines to the draft (a product already in it gets the quantities added together) and/or
  // sets the customer. Starts a new draft if there is none. The names were already checked against
  // the company's catalogue by the tool, so they arrive exactly as the catalogue spells them.
  addToDraft(change: { customer: string | null; lines: DraftLine[] }): DraftResult {
    const now = Date.now();
    const current = this.getDraft();
    if (current && this.isLocked(current, now)) return { ok: false, message: busyMessage(current) };
    const draft: Draft = current ?? {
      draftId: crypto.randomUUID(),
      customer: null,
      lines: [],
      createdAt: now,
      updatedAt: now,
      submittingSince: null,
    };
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
      return {
        ok: false,
        message: `${tooMany.product} would reach ${tooMany.quantity} units, more than the ${DRAFT_MAX_QUANTITY.toLocaleString("en-US")} allowed on one line. Nothing was changed.`,
      };
    }
    const updated: Draft = { ...draft, customer: change.customer ?? draft.customer, lines, updatedAt: now, submittingSince: null };
    this.ctx.storage.kv.put(DRAFT, updated);
    this.scheduleCleanup();
    return { ok: true, draft: updated };
  }

  // Throws the draft away. Returns whether there was one.
  clearDraft(): { cleared: boolean; message?: string } {
    const current = this.getDraft();
    if (!current) return { cleared: false };
    if (this.isLocked(current, Date.now())) return { cleared: false, message: busyMessage(current) };
    this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
    return { cleared: true };
  }

  // submit_draft, part 1: check the draft is complete and LOCK it, so nothing changes it while the
  // order is being written to Neon. The lock ends by itself after SUBMIT_LOCK_MS, in case the
  // request that took it never came back (then a retry is safe, thanks to the draft ID).
  beginSubmit(): DraftResult {
    const now = Date.now();
    const draft = this.getDraft();
    if (!draft || draft.lines.length === 0) {
      return { ok: false, message: "There is no draft order to submit. Add products with add_to_draft first." };
    }
    if (!draft.customer) {
      return { ok: false, message: "The draft has no customer yet. Ask the user which customer it is for, set it with add_to_draft, then submit again." };
    }
    if (this.isLocked(draft, now)) return { ok: false, message: busyMessage(draft) };
    const locked: Draft = { ...draft, submittingSince: now };
    this.ctx.storage.kv.put(DRAFT, locked);
    return { ok: true, draft: locked };
  }

  // submit_draft, part 2: the order is saved in Neon, so the draft can go. Only the draft that was
  // submitted is removed (matched by its ID), never a newer one.
  finishSubmit(draftId: string): void {
    const draft = this.getDraft();
    if (draft?.draftId === draftId) this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
  }

  // submit_draft failed (a wrong name, the database down): unlock the draft so it can be fixed.
  cancelSubmit(draftId: string): void {
    const draft = this.getDraft();
    if (draft?.draftId === draftId) this.ctx.storage.kv.put(DRAFT, { ...draft, submittingSince: null });
  }

  // ---- the alarm: clean-up ----------------------------------------------------------
  // Cloudflare wakes the object at the time set with setAlarm(), even if nobody has called it for
  // a day. It clears a draft left unchanged for DRAFT_IDLE_MS and forgets old write times. When
  // nothing is left, the object's storage is emptied, so an idle person costs nothing to keep.
  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = this.getDraft();
    if (draft && now - draft.updatedAt >= DRAFT_IDLE_MS) {
      this.ctx.storage.kv.delete(DRAFT);
      console.log(JSON.stringify({ event: "draft_expired", object: this.ctx.id.toString() })); // no names or products in logs
    }
    this.recentWrites(now); // drops write times older than the window
    if (!this.getDraft() && !this.ctx.storage.kv.get(WRITES)) {
      await this.ctx.storage.deleteAll(); // nothing left: the object holds no data at all
      return;
    }
    this.scheduleCleanup();
  }

  // ---- helpers ------------------------------------------------------------------------
  // The write times still inside the window, oldest first. Saves the trimmed list (or removes it).
  private recentWrites(now: number): number[] {
    const all = this.ctx.storage.kv.get<number[]>(WRITES) ?? [];
    const recent = all.filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length !== all.length) {
      if (recent.length > 0) this.ctx.storage.kv.put(WRITES, recent);
      else this.ctx.storage.kv.delete(WRITES);
    }
    return recent;
  }

  private isLocked(draft: Draft, now: number): boolean {
    return draft.submittingSince !== null && now - draft.submittingSince < SUBMIT_LOCK_MS;
  }

  // One alarm per object, so it is set for the earliest thing that needs tidying: the draft's
  // expiry if there is a draft, otherwise the moment the last write time leaves the window.
  // setAlarm replaces any earlier alarm. (Its promise is not awaited: Cloudflare holds back the
  // reply until storage, alarm included, is safely written.)
  private scheduleCleanup(): void {
    const draft = this.getDraft();
    const writes = this.ctx.storage.kv.get<number[]>(WRITES) ?? [];
    const when = draft ? draft.updatedAt + DRAFT_IDLE_MS : writes.length > 0 ? writes[writes.length - 1] + WRITE_WINDOW_MS : null;
    if (when === null) void this.ctx.storage.deleteAlarm();
    else void this.ctx.storage.setAlarm(when);
  }
}

function busyMessage(draft: Draft): string {
  const free = new Date((draft.submittingSince ?? Date.now()) + SUBMIT_LOCK_MS).toISOString().slice(11, 19);
  return `The draft is being submitted right now, so it can't change. Wait a moment, then call view_draft to see whether the order was created (the lock ends by ${free} UTC at the latest).`;
}

// ---------------------------------------------------------------------------
// The ONLY way the tools reach an object: from the tenant context (verified token + database).
// ---------------------------------------------------------------------------
export function userState(tenant: { orgId: string; userId: string }): DurableObjectStub<UserState> {
  const name = tenantObjectName(tenant); // org:<orgId>:user:<userId>
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}

// Step 16: CONFIRMATIONS for dangerous tools (elicitation, with a two-call fallback).
//
// Accounting picture: a payment above a limit needs a second signature. The first person prepares it
// (the first call), the system prints a voucher saying exactly what will be paid (the confirmation
// question), and nothing moves until someone signs the voucher (types the confirmation word). The
// voucher is stamped and numbered: it only works for THIS payment, THIS company, THIS person, and only
// for a few minutes. A voucher altered afterwards, or taken from someone else's desk, is refused.
//
// Two ways to ask, because not every app supports the MCP "elicitation" feature yet:
//
//   A. The app supports elicitation (it said so in this very request):
//        call 1  we answer "input_required" with a small form: "Type <word> to confirm" and a sealed
//                requestState. The app shows the form to the PERSON.
//        call 2  the app retries the same call with the person's answers and our requestState. We check
//                the seal, check nothing changed, check the word, and only then run the tool.
//   B. The app does not support it (ChatGPT, for now): the same two calls, done by hand.
//        call 1  we answer with the summary and a sealed confirmation_token (an error-style answer, so
//                nothing is changed), and tell the model to ask the person.
//        call 2  the model calls again with the same arguments plus confirmation_token and confirm_text.
//
// The seal is the SDK's createRequestStateCodec: an HMAC (a tamper-proof stamp) made with the secret
// CONFIRM_SECRET, an expiry, and a binding to the company and the person. On top of that, the sealed
// payload names the TOOL and a fingerprint (SHA-256) of the ARGUMENTS, and we compare both again on
// call 2. So a confirmation for "remove anna@x.com" can't be reused to remove someone else, and one
// made for one tool can't be used for another. (The codec itself only binds what we hand it: the
// company and person, through bindFor() below. Tool and arguments are our own additions.)
//
// The seal is signed, not secret: it holds no private data (only names, IDs and a fingerprint).
import { env } from "cloudflare:workers";
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { TOOL_POLICY, type ConfirmationRule } from "./security";
import type { TenantContext } from "./tenant";

export const CONFIRMATION_TTL_SECONDS = 300; // a confirmation is good for five minutes

// What is sealed. All of it is checked again on the second call.
export interface ConfirmState {
  v: 1;
  tool: string;
  org: string;
  user: string;
  args: string; // SHA-256 fingerprint of the arguments the person was asked about
}

// The two optional fields every confirmed tool accepts, for apps without elicitation.
export const confirmationFields = {
  confirmation_token: z
    .string()
    .max(2000)
    .optional()
    .describe("Only for the second call. The confirmation_token the first call returned, after the user agreed. Never invent one."),
  confirm_text: z
    .string()
    .max(200)
    .optional()
    .describe("Only for the second call. The word the user typed to confirm, exactly as the first call asked."),
};

const CONFIRMATION_FIELD_NAMES = Object.keys(confirmationFields);

// The arguments without the confirmation fields: what the person is actually asked to approve.
export function withoutConfirmationFields(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => !CONFIRMATION_FIELD_NAMES.includes(key)));
}

// The same arguments always give the same text, whatever order the keys came in.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export async function fingerprint(args: Record<string, unknown>): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(args));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Did the app say, on THIS request, that it can show the person a form? (2026-07-28 sends the
// capabilities with every request.)
export function clientSupportsElicitation(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: unknown } | undefined;
  return capabilities?.elicitation !== undefined && capabilities.elicitation !== null;
}

// Step 20: URL mode (opening a page such as Stripe Checkout) is a separate capability: a client that can show a form
// may still not be able to open a link, and the spec says a server must not send a URL request to it.
export function clientSupportsUrlElicitation(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { url?: unknown } } | undefined;
  return capabilities?.elicitation?.url !== undefined && capabilities.elicitation.url !== null;
}

export type GateResult =
  | { proceed: true }
  // The answer to send back instead of running the tool. `outcome` is what the audit log records.
  | { proceed: false; outcome: "confirmation_requested" | "declined"; detail: string; answer: unknown };

const refusal = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

// Builds the sealing codec for ONE request: the secret from the Worker's secrets, the company and the
// person from the verified token. A missing or too-short secret stops the call (fails closed).
export function codecFor(tenant: Pick<TenantContext, "orgId" | "userId">): RequestStateCodec<ConfirmState> {
  const key: string | undefined = env.CONFIRM_SECRET; // a secret: set with wrangler secret put CONFIRM_SECRET
  if (!key || key.length < 32) {
    throw new Error("CONFIRM_SECRET is missing or shorter than 32 characters; dangerous tools are switched off until it is set.");
  }
  return createRequestStateCodec<ConfirmState>({
    key,
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    // The binding: a seal minted for one company and person is refused for anyone else. The SDK
    // stores only a keyed hash of this text, never the text itself.
    bind: () => `${tenant.orgId}\u0000${tenant.userId}`,
  });
}

// The gate every confirmed tool passes before it runs.
export async function confirmationGate(
  tenant: TenantContext,
  codec: RequestStateCodec<ConfirmState>,
  tool: string,
  rawArgs: Record<string, unknown>,
  ctx: ServerContext,
  // Step 20: a rule decided at run time (the cost of a heavy call depends on the company's plan). Without one, the
  // tool's own rule in TOOL_POLICY is used, as before.
  ruleOverride?: ConfirmationRule,
): Promise<GateResult> {
  const rule = ruleOverride ?? (Object.hasOwn(TOOL_POLICY, tool) ? TOOL_POLICY[tool].confirm : undefined);
  if (!rule) return { proceed: true };

  const args = withoutConfirmationFields(rawArgs);
  const expectedWord = rule.word(args);
  const wanted: ConfirmState = { v: 1, tool, org: tenant.orgId, user: tenant.userId, args: await fingerprint(args) };
  const state = ctx.mcpReq.requestState<ConfirmState>(); // already verified by the SDK hook (seal, expiry, company and person)
  const token = typeof rawArgs.confirmation_token === "string" ? rawArgs.confirmation_token : undefined;
  const typed = typeof rawArgs.confirm_text === "string" ? rawArgs.confirm_text : undefined;

  const sameAsAsked = (s: ConfirmState | undefined): boolean =>
    !!s && s.v === 1 && s.tool === wanted.tool && s.org === wanted.org && s.user === wanted.user && s.args === wanted.args;
  const matches = (text: string | undefined): boolean => !!text && text.trim().toLowerCase() === expectedWord.toLowerCase();

  // ---- B. the fallback, second call: a token and the typed word ----------------------------------------
  if (token !== undefined) {
    let sealed: ConfirmState;
    try {
      sealed = await codec.verify(token, ctx);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "malformed";
      const why =
        reason === "expired"
          ? "It has expired (confirmations last 5 minutes)."
          : reason === "bind"
            ? "It was made for a different person or company."
            : "It is not a valid confirmation.";
      return {
        proceed: false,
        outcome: "declined",
        detail: `confirmation_${reason}`,
        answer: refusal(`Refused: the confirmation_token is not accepted. ${why} Nothing was changed. Call ${tool} again WITHOUT a token to start over, and ask the user.`),
      };
    }
    if (!sameAsAsked(sealed)) {
      return {
        proceed: false,
        outcome: "declined",
        detail: "confirmation_changed",
        answer: refusal(`Refused: the arguments, or the tool, are not the ones the user was asked to confirm. Nothing was changed. Call ${tool} again WITHOUT a token to start over.`),
      };
    }
    if (!matches(typed)) {
      return {
        proceed: false,
        outcome: "declined",
        detail: "wrong_word",
        answer: refusal(`Not confirmed: confirm_text must be exactly what the user typed, which should be ${rule.wordLabel} ("${expectedWord}"). Nothing was changed. Ask the user, then try again with the same confirmation_token.`),
      };
    }
    return { proceed: true };
  }

  // ---- A. elicitation, second call: the person's answer and our sealed state --------------------------------
  if (state !== undefined) {
    if (!sameAsAsked(state)) {
      return {
        proceed: false,
        outcome: "declined",
        detail: "confirmation_changed",
        answer: refusal(`Refused: the arguments, or the tool, are not the ones the user was asked to confirm. Nothing was changed. Call ${tool} again to start over.`),
      };
    }
    const answer = acceptedContent<{ confirm_text?: string }>(ctx.mcpReq.inputResponses, "confirm");
    if (!answer) {
      return {
        proceed: false,
        outcome: "declined",
        detail: "declined_by_user",
        answer: refusal("The user declined, or closed the question. Nothing was changed. Don't ask again unless the user asks you to."),
      };
    }
    if (!matches(answer.confirm_text)) {
      return {
        proceed: false,
        outcome: "declined",
        detail: "wrong_word",
        answer: refusal(`Not confirmed: what the user typed was not ${rule.wordLabel} ("${expectedWord}"). Nothing was changed.`),
      };
    }
    return { proceed: true };
  }

  // ---- First call: ask. ------------------------------------------------------------------------------------
  const sealed = await codec.mint(wanted, ctx);
  if (clientSupportsElicitation(ctx)) {
    return {
      proceed: false,
      outcome: "confirmation_requested",
      detail: "elicitation",
      answer: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${rule.summary(args)}\n\nTo go ahead, type ${rule.wordLabel}: ${expectedWord}`,
            requestedSchema: z.object({
              confirm_text: z.string().min(1).max(200).describe(`Type ${rule.wordLabel} to confirm: ${expectedWord}`),
            }),
          }),
        },
        requestState: sealed,
      }),
    };
  }
  return {
    proceed: false,
    outcome: "confirmation_requested",
    detail: "two_call_fallback",
    answer: refusal(
      `CONFIRMATION NEEDED. Nothing has been changed yet.\n` +
        `${rule.summary(args)}\n\n` +
        `Ask the user whether to go ahead, and ask them to type ${rule.wordLabel}: ${expectedWord}\n` +
        `Only after they have typed it, call ${tool} again with the SAME arguments plus:\n` +
        `  confirm_text: "<exactly what the user typed>"\n` +
        `  confirmation_token: "${sealed}"\n` +
        `The token works only for these exact arguments, for this user and company, for ${CONFIRMATION_TTL_SECONDS / 60} minutes. ` +
        `Never fill in confirm_text yourself, and never reuse a token for a different request.`,
    ),
  };
}

// Step 20: the ONLY file that talks to Stripe or reads Stripe's secrets. Two jobs:
//   1. createCheckoutSession(): ask Stripe for a Checkout page for one plan (Stripe hosts the page and takes the
//      card; card details never touch this server, the chat or a widget).
//   2. verifyStripeSignature(): check that a webhook really came from Stripe, before anything in it is believed.
//
// Accounting picture: Stripe is the bank's cashier window. We send the customer there with a slip; the bank
// later posts us a notice. We only believe a notice that carries the bank's stamp (the signature).
//
// Test mode only (the bootcamp rule): a live key (sk_live_..., rk_live_...) is refused here, so a mistake in
// the secrets can never take real money.
import { env } from "cloudflare:workers";

const STRIPE_API = "https://api.stripe.com/v1";

export type CheckoutSession = { id: string; url: string };

function stripeKey(): string {
  const key: string | undefined = env.STRIPE_SECRET_KEY; // a secret: wrangler secret put STRIPE_SECRET_KEY
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) {
    throw new Error("STRIPE_SECRET_KEY is not a test-mode key. This bootcamp uses Stripe test mode only.");
  }
  return key;
}

// Makes one Checkout session for a subscription. `reference` is only a label on Stripe's side (it helps a human
// reading the dashboard); the webhook NEVER uses it to decide which company to upgrade.
export async function createCheckoutSession(input: { priceId: string; reference: string }): Promise<CheckoutSession> {
  const key = stripeKey();
  // The automated tests use a key that starts with sk_test_mock: no network, a fake session. A real key never
  // looks like that, so this can't be switched on by accident.
  if (key.startsWith("sk_test_mock")) {
    const id = `cs_test_mock_${crypto.randomUUID().replace(/-/g, "")}`;
    return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
  }
  const base = env.BETTER_AUTH_URL;
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": input.priceId,
    "line_items[0][quantity]": "1",
    success_url: `${base}/billing/success`,
    cancel_url: `${base}/billing/cancelled`,
    client_reference_id: input.reference,
  });
  const response = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await response.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
  if (!response.ok || !json.id || !json.url) {
    // Stripe's message is for us (the logs), not for the model or the person.
    console.warn(JSON.stringify({ event: "stripe_checkout_failed", status: response.status, message: json.error?.message?.slice(0, 200) }));
    throw new Error("Stripe could not create the Checkout page");
  }
  return { id: json.id, url: json.url };
}

// ---------------------------------------------------------------------------
// Webhook signatures (https://docs.stripe.com/webhooks#verify-manually)
// ---------------------------------------------------------------------------
// The header looks like "t=1700000000,v1=<hex>,v1=<hex>". The stamp is HMAC-SHA256 of "<t>.<raw body>" with the
// endpoint's signing secret. We also refuse a notice older than 5 minutes, so a captured one can't be replayed later.
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const hex = (bytes: ArrayBuffer): string => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

// Compares two strings in the same time wherever they differ (so timing can't leak the right stamp).
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header || !secret) return false;
  let timestamp = "";
  const stamps: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.trim().split("=");
    if (k === "t") timestamp = v ?? "";
    if (k === "v1" && v) stamps.push(v);
  }
  const t = Number(timestamp);
  if (!Number.isInteger(t) || stamps.length === 0) return false;
  if (Math.abs(nowSeconds - t) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacHex(secret, `${timestamp}.${rawBody}`);
  return stamps.some((s) => sameText(s, expected));
}

// The webhook secret, read here so no other file touches it.
export function webhookSecret(): string {
  const secret: string | undefined = env.STRIPE_WEBHOOK_SECRET; // a secret: wrangler secret put STRIPE_WEBHOOK_SECRET
  if (!secret) throw new Error("STRIPE_WEBHOOK_SECRET is not set");
  return secret;
}

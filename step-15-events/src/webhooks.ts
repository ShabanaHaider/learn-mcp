// Step 15: WEBHOOK delivery for the Events extension: checking a callback address, signing what we
// send, the verification handshake, and the POST itself.
//
// A webhook is the client saying "don't make me ask: when something happens, POST it to this
// address". That is useful, and also dangerous for the server: if we POSTed to any address a client
// gives us, a client could aim us at an address INSIDE a private network (a router's admin page, a
// cloud metadata service). That attack is called SSRF (server-side request forgery). So we check
// every address ourselves, at subscribe time AND again before every delivery, and never rely on the
// platform to block internal addresses:
//   1. https only, no user name or password in the address, port 443 only
//   2. the host is not a local name (localhost, *.local, *.internal...) and not a private IP literal
//   3. the host name is looked up (DNS over HTTPS), and EVERY address it points to must be public
//   4. redirects are never followed (redirect: "manual"): a 3xx answer counts as a failed delivery,
//      because a redirect could point somewhere we never checked
//
// Signing follows Standard Webhooks (https://www.standardwebhooks.com/), as the Events spec asks:
//   webhook-id         unique per message, the same on every retry of that message
//   webhook-timestamp  Unix seconds, new on every attempt
//   webhook-signature  "v1," + base64(HMAC-SHA256(secret, id + "." + timestamp + "." + body))
// The secret is the client's own ("whsec_" + base64 of 24 to 64 random bytes), given when it
// subscribed. The receiver recomputes the signature, so it knows the POST really came from us.
// Accounting analogy: the signature is the company seal on a letter, made with a stamp only the two
// of us hold.

// ---------------------------------------------------------------------------
// 1. Is this callback address safe to POST to?
// ---------------------------------------------------------------------------

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

// Looks a host name up and returns its IPv4 and IPv6 addresses. Swappable, so the tests can use a
// fixed answer instead of the internet.
export type Resolver = (host: string) => Promise<string[]>;

const LOCAL_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/i;

// The default resolver: Cloudflare's public DNS over HTTPS (JSON form). Types 1 (A) and 28 (AAAA).
export const dnsOverHttps: Resolver = async (host) => {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Answer?: { type: number; data: string }[] };
    for (const answer of body.Answer ?? []) {
      if (answer.type === 1 || answer.type === 28) addresses.push(answer.data);
    }
  }
  return addresses;
};

// The resolver in use. Only the tests change it (setResolverForTests).
let resolver: Resolver = dnsOverHttps;
export function setResolverForTests(r: Resolver | null): void {
  resolver = r ?? dnsOverHttps;
}

export async function checkCallbackUrl(raw: string): Promise<UrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid address" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "the address must start with https://" };
  if (url.username || url.password) return { ok: false, reason: "the address must not contain a user name or password" };
  if (url.port && url.port !== "443") return { ok: false, reason: "only the standard https port (443) is allowed" };
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(".") && !host.includes(":")) return { ok: false, reason: "the host must be a full public name" };
  if (LOCAL_NAMES.test(host)) return { ok: false, reason: "the host is a local or internal name" };
  if (isIpLiteral(host)) {
    return isPublicIp(host) ? { ok: true, url } : { ok: false, reason: "the address is a private, local or reserved IP" };
  }
  let addresses: string[];
  try {
    addresses = await resolver(host);
  } catch {
    return { ok: false, reason: "the host name could not be looked up" };
  }
  if (addresses.length === 0) return { ok: false, reason: "the host name has no address" };
  const bad = addresses.find((a) => !isPublicIp(a));
  if (bad) return { ok: false, reason: "the host name points to a private, local or reserved IP" };
  return { ok: true, url };
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

// True only for ordinary public addresses. Everything private, local, shared, reserved or special
// (multicast, documentation ranges...) is refused.
export function isPublicIp(address: string): boolean {
  const v4 = address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) return false;
    if (a === 0 || a === 10 || a === 127) return false; // "this network", private, loopback
    if (a === 100 && b >= 64 && b <= 127) return false; // shared address space (carrier NAT)
    if (a === 169 && b === 254) return false; // link-local, including cloud metadata (169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return false; // private
    if (a === 192 && b === 168) return false; // private
    if (a === 192 && b === 0) return false; // IETF protocol assignments and documentation
    if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
    if (a === 198 && b === 51) return false; // documentation
    if (a === 203 && b === 0) return false; // documentation
    if (a >= 224) return false; // multicast and reserved, including 255.255.255.255
    return true;
  }
  const v6 = address.toLowerCase();
  if (!v6.includes(":")) return false;
  if (v6 === "::" || v6 === "::1") return false; // unspecified, loopback
  const mapped = v6.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/); // an IPv4 address written as IPv6
  if (mapped) return isPublicIp(mapped[1]);
  if (v6.startsWith("::ffff:") || v6.startsWith("64:ff9b:")) return false; // other mapped/translated forms: refuse
  if (/^f[cd]/.test(v6)) return false; // unique local (fc00::/7)
  if (/^fe[89ab]/.test(v6)) return false; // link-local (fe80::/10)
  if (v6.startsWith("ff")) return false; // multicast
  if (v6.startsWith("2001:db8") || v6.startsWith("2001:0db8")) return false; // documentation
  return true;
}

// ---------------------------------------------------------------------------
// 2. The client's secret
// ---------------------------------------------------------------------------

// "whsec_" + base64 of 24 to 64 random bytes. Returns the raw bytes, or null if it isn't valid.
export function parseSecret(secret: string): Uint8Array | null {
  const match = secret.match(/^whsec_([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 3. Signing (Standard Webhooks)
// ---------------------------------------------------------------------------

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export async function sign(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const key = parseSecret(secret);
  if (!key) throw new Error("invalid webhook secret"); // checked at subscribe time, so this never happens
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${toBase64(mac)}`;
}

// A new random message ID: "msg_" + 24 random characters. Never made from the event ID (the spec).
export function newWebhookId(kind?: string): string {
  const random = toBase64(crypto.getRandomValues(new Uint8Array(18))).replace(/[+/=]/g, "");
  return kind ? `msg_${kind}_${random}` : `msg_${random}`;
}

// ---------------------------------------------------------------------------
// 4. Sending one POST
// ---------------------------------------------------------------------------

export const DELIVERY_TIMEOUT_MS = 5_000;

export type PostResult =
  | { ok: true; status: number; body: string }
  | { ok: false; reason: "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "unsafe_url" | "redirect"; detail: string };

// Checks the address AGAIN (DNS can change between subscribe and delivery), signs, and POSTs once.
// Never follows a redirect. Retries are the queue's job, not this function's.
export async function postSigned(
  urlText: string,
  secret: string,
  webhookId: string,
  body: string,
  subscriptionId: string,
): Promise<PostResult> {
  const checked = await checkCallbackUrl(urlText);
  if (!checked.ok) return { ok: false, reason: "unsafe_url", detail: checked.reason };
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetch(checked.url.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(secret, webhookId, timestamp, body),
        "X-MCP-Subscription-Id": subscriptionId,
      },
      body,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { ok: false, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused", detail: String(error).slice(0, 200) };
  }
  const text = await response.text().catch(() => "");
  if (response.status >= 300 && response.status < 400) return { ok: false, reason: "redirect", detail: `HTTP ${response.status} (redirects are not followed)` };
  if (response.status >= 500) return { ok: false, reason: "http_5xx", detail: `HTTP ${response.status}` };
  if (response.status >= 400) return { ok: false, reason: "http_4xx", detail: `HTTP ${response.status}` };
  return { ok: true, status: response.status, body: text.slice(0, 2_000) };
}

// ---------------------------------------------------------------------------
// 5. The verification handshake: before we deliver to a new address, it must prove it wants our POSTs
// by echoing a random challenge. Stops a client from pointing us at someone else's server.
// ---------------------------------------------------------------------------
export async function verifyEndpoint(urlText: string, secret: string, subscriptionId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const challenge = toBase64(crypto.getRandomValues(new Uint8Array(24))).replace(/[+/=]/g, "");
  const result = await postSigned(urlText, secret, newWebhookId("verification"), JSON.stringify({ type: "verification", challenge }), subscriptionId);
  if (!result.ok) return { ok: false, reason: result.reason === "unsafe_url" ? "unsafe_url" : result.reason === "redirect" ? "http_4xx" : result.reason };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(result.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  return typeof echoed === "string" && timingSafeEqual(echoed, challenge) ? { ok: true } : { ok: false, reason: "challenge_failed" };
}

// Compares two strings in the same time whatever they contain, so timing tells an attacker nothing.
function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

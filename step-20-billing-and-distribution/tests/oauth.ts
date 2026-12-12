// Test helpers that connect to the server exactly the way Claude or ChatGPT would:
// register as an app, sign a person up, approve access, and swap the code for a token.
// Everything goes through the real Worker (SELF), so these tests exercise the real sign-in.
import { SELF } from "cloudflare:test";
import { expect } from "vitest";

const ORIGIN = "http://localhost";
const REDIRECT_URI = "http://localhost/test-callback";
export const PROTOCOL_VERSION = "2026-07-28";

// Sends a request to the Worker. Host and Origin are what a real browser or client would send.
export function send(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Host", "localhost");
  if (init.method && init.method !== "GET") headers.set("Origin", ORIGIN);
  return SELF.fetch(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" });
}

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...array)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Registers a test app with Dynamic Client Registration (the fallback the spec still allows).
async function registerClient(): Promise<string> {
  const response = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  const body = (await response.json()) as { client_id: string };
  return body.client_id;
}

// Keeps a browser's cookies between requests: each Set-Cookie replaces the cookie of the same name.
function mergeCookies(jar: string, response: Response): string {
  const cookies = new Map(jar ? jar.split("; ").map((c) => [c.slice(0, c.indexOf("=")), c] as const) : []);
  for (const raw of response.headers.getSetCookie()) {
    const pair = raw.split(";")[0];
    cookies.set(pair.slice(0, pair.indexOf("=")), pair);
  }
  return [...cookies.values()].join("; ");
}

export const PASSWORD = "correct-horse-battery";

// Creates an account (which also creates the person's company, with them as admin) and
// returns the browser's session cookie.
export async function signUp(name: string, email: string): Promise<string> {
  const response = await send("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, email, password: PASSWORD }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return mergeCookies("", response);
}

// Signs an existing account in and returns the browser's session cookie.
export async function signIn(email: string): Promise<string> {
  const response = await send("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return mergeCookies("", response);
}

// A JSON request from the signed-in browser (cookie) to one of Better Auth's endpoints.
export async function browserPost(cookie: string, path: string, body: Record<string, unknown>): Promise<Response> {
  return send(path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
}

export interface Connected {
  token: string;
  userId: string;
  cookie: string;
}

// The whole connection, start to finish: register, sign up, authorize, consent, get a token.
export async function connectAs(name: string, email: string): Promise<Connected> {
  return connectWithCookie(await signUp(name, email));
}

// Connects an app for a person who is already signed in (their browser cookie). If they belong
// to several companies, the server first sends them to /select-company: `chooseOrgId` is the
// company they pick there (the test fails if no choice is asked for when one is given, or the
// other way round).
export async function connectWithCookie(cookie: string, chooseOrgId?: string): Promise<Connected> {
  const clientId = await registerClient();

  // PKCE: the client proves it is the same app that started the sign-in.
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));

  const authorizeQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  const authorize = await send(`/api/auth/oauth2/authorize?${authorizeQuery}`, { headers: { Cookie: cookie } });
  let next = authorize.headers.get("Location");
  expect(next, await authorize.clone().text()).toBeTruthy();

  if (chooseOrgId) {
    // Several companies: the company picker comes first.
    expect(next).toContain("/select-company");
    const choose = await browserPost(cookie, "/api/auth/organization/set-active", { organizationId: chooseOrgId });
    expect(choose.status, await choose.clone().text()).toBe(200);
    cookie = mergeCookies(cookie, choose);
    const carryOn = await browserPost(cookie, "/api/auth/oauth2/continue", {
      postLogin: true,
      oauth_query: new URL(next!, ORIGIN).search.slice(1),
    });
    expect(carryOn.status, await carryOn.clone().text()).toBe(200);
    next = ((await carryOn.json()) as { url: string }).url;
  }
  expect(next).toContain("/consent");
  // The consent page shows where the browser will be sent next, so the address must be in its query.
  expect(new URL(next!, ORIGIN).searchParams.get("redirect_uri")).toBe(REDIRECT_URI);

  // The person clicks "Allow" on the consent page, which posts the signed query back.
  const oauthQuery = new URL(next!, ORIGIN).search.slice(1);
  const consent = await browserPost(cookie, "/api/auth/oauth2/consent", { accept: true, oauth_query: oauthQuery });
  expect(consent.status, await consent.clone().text()).toBe(200);
  const { url } = (await consent.json()) as { url: string };
  const code = new URL(url).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenResponse = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }),
  });
  expect(tokenResponse.status, await tokenResponse.clone().text()).toBe(200);
  const { access_token } = (await tokenResponse.json()) as { access_token: string };
  const payload = JSON.parse(atob(access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { sub: string };
  return { token: access_token, userId: payload.sub, cookie };
}

export type RpcReply = {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    [key: string]: unknown;
  };
  error?: { code: number; message: string };
};

let nextId = 1;

// Sends one MCP request to /mcp with the given access token (or none) and returns the raw response.
export function mcpRequest(
  token: string | undefined,
  method: string,
  params: Record<string, unknown>,
  mcpName?: string,
): Promise<Response> {
  return send("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(mcpName ? { "Mcp-Name": mcpName } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        ...params,
      },
    }),
  });
}

// Sends any MCP request as a signed-in user and returns the JSON-RPC reply.
export async function callMethod(token: string, method: string, params: Record<string, unknown>, mcpName?: string): Promise<RpcReply> {
  const response = await mcpRequest(token, method, params, mcpName);
  return (await response.json()) as RpcReply;
}

// Calls one tool as a signed-in user, WITHOUT any help: a tool that needs a confirmation answers with
// "CONFIRMATION NEEDED" and nothing is changed. Step 16's own tests use this to look at that answer.
export async function callToolRaw(token: string, name: string, args: Record<string, unknown>): Promise<RpcReply> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args }, name);
  expect(response.status).toBe(200);
  return (await response.json()) as RpcReply;
}

// What a "CONFIRMATION NEEDED" answer holds: the word to type and the sealed token (src/confirm.ts, the two-call fallback).
export function confirmationFrom(reply: RpcReply): { word: string; token: string } | null {
  const text = reply.result?.content?.[0]?.text ?? "";
  if (!reply.result?.isError || !text.startsWith("CONFIRMATION NEEDED")) return null;
  const word = /to type [^:\n]*: (.+)\n/.exec(text)?.[1];
  const token = /confirmation_token: "([^"]+)"/.exec(text)?.[1];
  return word && token ? { word, token } : null;
}

// Calls one tool the way a careful user would: if the server asks for a confirmation (step 16), the
// "user" types the right word and the call is repeated with the token. All the earlier steps' tests use
// this, so they keep testing what each tool DOES. The tests that look at the confirmation itself
// (tests/security.test.ts) use callToolRaw instead.
export async function callTool(token: string, name: string, args: Record<string, unknown>): Promise<RpcReply> {
  const first = await callToolRaw(token, name, args);
  const confirmation = confirmationFrom(first);
  if (!confirmation) return first;
  return callToolRaw(token, name, { ...args, confirm_text: confirmation.word, confirmation_token: confirmation.token });
}

// ---- Step 16: a client that supports elicitation (it shows the person a form) ------------------------
// It says so in EVERY request's _meta, as the 2026-07-28 spec asks: clientCapabilities.elicitation.
const ELICITATION_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};

// The first call of a confirmed tool, from a client that can show a form. The answer is an input_required result.
// To answer the form, call again with inputResponses and the requestState the first answer carried.
export async function callToolWithElicitation(
  token: string,
  name: string,
  args: Record<string, unknown>,
  retry?: { inputResponses: Record<string, unknown>; requestState: string },
): Promise<Response> {
  return mcpRequest(token, "tools/call", { name, arguments: args, _meta: ELICITATION_META, ...(retry ?? {}) }, name);
}

// ---- Step 14: a client that supports the MCP Tasks extension ------------------------------------
// It says so in EVERY request's _meta (2026-07-28 sends capabilities per request), exactly as the
// Tasks spec shows: clientCapabilities.extensions["io.modelcontextprotocol/tasks"] = {}.
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const TASKS_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } },
};

// Calls a tool as a client that supports tasks. The answer may be an ordinary result or a task handle.
export async function callToolWithTasks(token: string, name: string, args: Record<string, unknown>): Promise<RpcReply> {
  const response = await mcpRequest(token, "tools/call", { name, arguments: args, _meta: TASKS_META }, name);
  expect(response.status).toBe(200);
  return (await response.json()) as RpcReply;
}

// tasks/get, tasks/update or tasks/cancel. The spec asks the client to put the task ID in the Mcp-Name
// header too, so a load balancer could route every request for one task to the same place.
export async function taskMethod(
  token: string,
  method: "tasks/get" | "tasks/update" | "tasks/cancel",
  params: { taskId: string; inputResponses?: Record<string, unknown> },
): Promise<RpcReply> {
  const response = await mcpRequest(token, method, { ...params, _meta: TASKS_META }, params.taskId);
  return (await response.json()) as RpcReply;
}

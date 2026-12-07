// Better Auth: the "reception desk" of the server.
// It keeps users, sessions, companies and the apps allowed to ask for tokens (Claude, ChatGPT)
// in the D1 database AUTH_DB, shows the sign-in and consent pages' API, and issues the access
// tokens that Claude and ChatGPT send with every request to /mcp.
import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { hashPassword, verifyPassword } from "./password";

// The public address of this Worker, e.g. https://learn-mcp-step-04.<you>.workers.dev.
// It comes from BETTER_AUTH_URL (wrangler.jsonc for the deployed Worker, .dev.vars locally),
// never from the request, so a forged Host header can't change who the tokens are for.
export const BASE_URL = env.BETTER_AUTH_URL.replace(/\/$/, "");

// The MCP server's own address. Every access token is issued *for* this address (its audience),
// so a token issued for some other app can't be replayed here.
export const MCP_RESOURCE = `${BASE_URL}/mcp`;

// The custom claim inside each access token that names the company the user connected with.
// A URL-shaped name, as the token docs recommend, so it can't clash with a standard claim.
export const ORG_CLAIM = "https://stockroom.example/org_id";

// Fetches a Client ID Metadata Document: the small JSON file an app like Claude publishes at
// the URL it uses as its client ID. Better Auth asks the app to supply this network step.
// Why plain fetch is acceptable here: a deployed Worker's fetch only reaches the public
// internet (it can't reach Cloudflare's or your private network), and we refuse redirects
// and anything that isn't https, so a malicious client ID can't point us somewhere internal.
// When running locally with `wrangler dev`, fetch runs on your own computer, so only connect
// clients you trust to a local server.
async function fetchClientMetadataResource(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (new URL(request.url).protocol !== "https:") throw new TypeError("Client metadata must be served over https");
  if (request.method !== "GET" && request.method !== "HEAD") throw new TypeError("Only GET and HEAD are allowed");
  return fetch(request, { redirect: "manual" });
}

// The companies a person belongs to, oldest membership first.
async function companiesOf(userId: string): Promise<string[]> {
  const { results } = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt")
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((r) => r.organizationId);
}

// The company a new connection is for: the company the person picked on the /select-company
// page (their session's active company) if they still belong to it, otherwise the first company
// they joined. (A brand-new account's session is created a moment before its company, so it has
// no active company yet.) A company they don't belong to is never chosen, whatever the session says.
async function companyForConnection(userId: string, selected: string | null | undefined): Promise<string | undefined> {
  const companies = await companiesOf(userId);
  return selected && companies.includes(selected) ? selected : companies[0];
}

// Step 07: someone who belongs to SEVERAL companies picks one each time they connect. The token
// then speaks for that one company for its whole life; to work in another, they reconnect.
// Returning true sends them to /select-company. When they come back (isContinuation), we check
// that the company they picked really is one of theirs before letting the sign-in carry on.
async function needsCompanyChoice(userId: string, active: string | null | undefined, isContinuation: boolean): Promise<boolean> {
  const companies = await companiesOf(userId);
  if (companies.length <= 1) return false;
  return !(isContinuation && active && companies.includes(active));
}

export const auth = betterAuth({
  baseURL: BASE_URL,
  // Signs cookies, the signed OAuth query and the token-signing keys stored in D1. A secret,
  // set with `npx wrangler secret put BETTER_AUTH_SECRET` (and in .dev.vars for local runs).
  secret: env.BETTER_AUTH_SECRET,
  // D1 is passed straight in: Better Auth recognises a D1 binding and talks SQLite to it.
  database: env.AUTH_DB,
  // People sign in with email and password. No email is sent in this step, so we don't
  // require email verification; a real client deployment would turn that on.
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 10,
    // Hash passwords with the Workers runtime's built-in Web Crypto (see password.ts),
    // so sign-up and sign-in fit inside the free plan's CPU limit.
    password: { hash: hashPassword, verify: verifyPassword },
  },
  // The JWT plugin signs access tokens (step 4 tokens are JWTs that /mcp can check locally).
  // It must not also hand out session JWTs, because they share the signing key: so its
  // /token route is switched off and so is the set-auth-jwt header.
  disabledPaths: ["/token"],
  databaseHooks: {
    user: {
      create: {
        // A first sign-up creates a personal company, with the new user as its admin. From step
        // 07 an admin can also invite people into their company (invite_member); an invited
        // person then belongs to two companies and picks one each time they connect.
        after: async (user) => {
          const suffix = crypto.randomUUID().slice(0, 8);
          await auth.api.createOrganization({
            body: { name: `${user.name}'s company`, slug: `company-${suffix}`, userId: user.id },
          });
        },
      },
    },
  },
  plugins: [
    // Companies (tenants), members, roles and invitations. The creator of a company is its admin,
    // and people can't create extra companies from the browser: they get one of their own at
    // sign-up and join others by invitation.
    organization({ creatorRole: "admin", allowUserToCreateOrganization: false }),
    jwt({ disableSettingJwtHeader: true }),
    // mcp() turns Better Auth into the OAuth server for our MCP resource: tokens are issued
    // for MCP_RESOURCE, and /.well-known/oauth-protected-resource tells clients where to sign in.
    mcp({
      resource: MCP_RESOURCE,
      loginPage: "/sign-in",
      consentPage: "/consent",
      // Dynamic Client Registration: the older way for an app to introduce itself (it POSTs its
      // details and gets a client ID). The 2026-07-28 spec prefers Client ID Metadata Documents
      // (cimd below) but still allows this fallback, and some clients still rely on it.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
      // Which company is this connection for? One company: that one, no questions. Several:
      // the person picks on /select-company first. The choice is recorded with their consent
      // (consent is stored per company) and written into the token below.
      postLogin: {
        page: "/select-company",
        shouldRedirect: ({ user, session, isContinuation }) =>
          needsCompanyChoice(user.id, (session as { activeOrganizationId?: string | null }).activeOrganizationId, isContinuation),
        consentReferenceId: ({ user, session }) =>
          companyForConnection(user.id, (session as { activeOrganizationId?: string | null }).activeOrganizationId),
      },
      // Put the selected company into every access token. If there is none, refuse to issue
      // a token at all: a user without a company has nothing to do on this server.
      customAccessTokenClaims: ({ referenceId }) => {
        if (!referenceId) throw new Error("This account does not belong to a company yet.");
        return { [ORG_CLAIM]: referenceId };
      },
    }),
    // Client ID Metadata Documents: the preferred way for Claude and ChatGPT to identify
    // themselves. Their client ID is an https URL pointing at a JSON file describing them.
    cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
  ],
});

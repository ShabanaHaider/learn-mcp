// The two small web pages a person sees while connecting Claude or ChatGPT:
//   /sign-in  : sign in, or create an account (which also creates their personal company)
//   /consent  : allow or deny the app access to their Stockroom sales data
// Better Auth sends the browser here with a signed query string (sig=...). The page passes that
// signed query back as `oauth_query`, so Better Auth can carry on with the same sign-in flow
// and then send the browser back to Claude or ChatGPT.
// The pages are plain HTML with a little inline JavaScript, so there is nothing to build.

// Keeps only the signed part of the query, the same way Better Auth's own browser client does.
const SIGNED_QUERY_SCRIPT = `
function signedOAuthQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has("sig")) return undefined;
  const signedNames = new Set(params.getAll("ba_param"));
  if (signedNames.size === 0) return undefined;
  const signed = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || signedNames.has(key)) signed.append(key, value);
  }
  return signed.toString();
}
async function postJson(path, body) {
  const oauthQuery = signedOAuthQuery();
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Please try again.");
  return data;
}
function showMessage(text) { document.getElementById("message").textContent = text; }
`;

const STYLE = `
  :root { color-scheme: light dark; --bg: #f6f7f9; --card: #ffffff; --text: #1d2433; --muted: #5b6475; --accent: #2a5bd7; --border: #d8dde6; }
  @media (prefers-color-scheme: dark) { :root { --bg: #11151c; --card: #1a2029; --text: #e7ebf2; --muted: #9aa4b5; --accent: #7aa2ff; --border: #2c3441; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; padding: 16px; }
  main { width: 100%; max-width: 400px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 28px; }
  h1 { font-size: 1.3rem; margin: 0 0 4px; } p { color: var(--muted); margin: 0 0 20px; }
  label { display: block; font-size: 0.9rem; margin: 12px 0 4px; }
  input { width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: inherit; font: inherit; }
  button { width: 100%; margin-top: 20px; padding: 11px; border: 0; border-radius: 8px; background: var(--accent); color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  button.secondary { background: transparent; color: var(--accent); border: 1px solid var(--border); margin-top: 10px; }
  #message { color: #d14343; min-height: 1.5em; margin: 12px 0 0; }
  .hidden { display: none; }
`;

function page(title: string, body: string, script: string): Response {
  // A fresh random value lets only our own inline script run (Content-Security-Policy nonce).
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>${body}<p id="message" role="alert"></p></main>
<script nonce="${nonce}">${SIGNED_QUERY_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Only our own script, styles and same-origin requests; and no other site may put these
      // pages inside a frame, so nobody can trick a person into clicking "Allow" (clickjacking).
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in to Stockroom",
    `<h1 id="title">Sign in to Stockroom</h1>
<p id="subtitle">Sign in to connect your Stockroom sales data.</p>
<form id="form">
  <div id="name-row" class="hidden"><label for="name">Your name</label><input id="name" autocomplete="name" maxlength="100"></div>
  <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
  <label for="password">Password (at least 10 characters)</label><input id="password" type="password" autocomplete="current-password" minlength="10" required>
  <button id="submit" type="submit">Sign in</button>
</form>
<button id="switch" class="secondary" type="button">New here? Create an account</button>`,
    `
let signingUp = false;
document.getElementById("switch").addEventListener("click", () => {
  signingUp = !signingUp;
  document.getElementById("name-row").classList.toggle("hidden", !signingUp);
  document.getElementById("name").required = signingUp;
  document.getElementById("title").textContent = signingUp ? "Create your Stockroom account" : "Sign in to Stockroom";
  document.getElementById("subtitle").textContent = signingUp ? "We also create your company, with you as its admin." : "Sign in to connect your Stockroom sales data.";
  document.getElementById("submit").textContent = signingUp ? "Create account" : "Sign in";
  document.getElementById("switch").textContent = signingUp ? "Already have an account? Sign in" : "New here? Create an account";
  document.getElementById("password").autocomplete = signingUp ? "new-password" : "current-password";
  showMessage("");
});
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  showMessage("");
  const email = document.getElementById("email").value.trim();
  const password = document.getElementById("password").value;
  try {
    const data = signingUp
      ? await postJson("/api/auth/sign-up/email", { name: document.getElementById("name").value.trim(), email, password })
      : await postJson("/api/auth/sign-in/email", { email, password });
    // During a connection, Better Auth answers with the next address (the consent page, or
    // straight back to Claude or ChatGPT). Otherwise the person is simply signed in.
    if (data.url) location.href = data.url;
    else showMessage("You are signed in. You can close this tab.");
  } catch (error) {
    showMessage(error.message);
  }
});
`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access to Stockroom",
    `<h1>Allow access?</h1>
<p><strong id="client">An app</strong> wants to use your Stockroom sales data and see who you are, as you, in your company.</p>
<p id="destination" class="hidden">If you allow it, you will be sent back to <strong id="destination-host"></strong>. Only continue if that is the app you are connecting.</p>
<button id="allow" type="button">Allow</button>
<button id="deny" class="secondary" type="button">Deny</button>`,
    `
const clientId = new URLSearchParams(location.search).get("client_id");
if (clientId) {
  fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((client) => { if (client && client.client_name) document.getElementById("client").textContent = client.client_name; })
    .catch(() => {});
}
// An app names itself, so its name alone can't be trusted: anyone can register an app called
// "Claude". Where the browser goes next can't be faked, so show that address too.
const redirectUri = new URLSearchParams(location.search).get("redirect_uri");
if (redirectUri) {
  try {
    document.getElementById("destination-host").textContent = new URL(redirectUri).host;
    document.getElementById("destination").classList.remove("hidden");
  } catch {}
}
async function answer(accept) {
  showMessage("");
  try {
    const data = await postJson("/api/auth/oauth2/consent", { accept });
    if (data.url) location.href = data.url;
  } catch (error) {
    showMessage(error.message);
  }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));
`,
  );
}

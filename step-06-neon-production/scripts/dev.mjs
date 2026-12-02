// npm run dev: starts the local Worker (wrangler dev) with Hyperdrive pointed at your dev branch,
// as the connector role (.secrets/app-dev.url). Locally there is no real Hyperdrive in between:
// Wrangler connects straight to Neon, so pooling only happens once deployed.
//
// Wrangler reads the local address from the environment variable below (its name ends with the
// binding's name, HYPERDRIVE). We set it for Wrangler only, so it never appears on screen.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appUrl } from "./database-url.mjs";

// Wrangler's own program file, run with this same Node.js (no shell, so Windows can't mangle the arguments).
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const child = spawn(process.execPath, [wrangler, "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: appUrl("dev") },
});
child.on("exit", (code) => process.exit(code ?? 0));

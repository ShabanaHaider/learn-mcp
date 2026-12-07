// npm run dev: starts the local Worker (wrangler dev) with every Hyperdrive binding pointed at
// your dev branch, as the connector role (.secrets/app-dev.url): HYPERDRIVE at the shared
// database and each HYPERDRIVE_DEDICATED_n at its dedicated database. Locally there is no real
// Hyperdrive in between: Wrangler connects straight to Neon, so pooling only happens once deployed.
//
// Wrangler reads each local address from an environment variable whose name ends with the
// binding's name. We set them for Wrangler only, so they never appear on screen.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appUrl, DEDICATED, withDatabase } from "./database-url.mjs";

const app = appUrl("dev");
const local = { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: app };
for (const d of DEDICATED) local[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${d.binding}`] = withDatabase(app, d.database);

// Wrangler's own program file, run with this same Node.js (no shell, so Windows can't mangle the arguments).
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const child = spawn(process.execPath, [wrangler, "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, ...local },
});
child.on("exit", (code) => process.exit(code ?? 0));

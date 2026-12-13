// npm run dev: starts the local Worker (wrangler dev) with the HYPERDRIVE binding pointed at your step-21-dev branch,
// as the connector role (.secrets/app-dev.url). Locally there is no real Hyperdrive in between: Wrangler connects
// straight to Neon. Wrangler reads the local address from an environment variable set here for Wrangler only, so it
// never appears on screen.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appUrl } from "./database-url.mjs";

const local = { CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: appUrl("dev") };
// Wrangler's own program file, run with this same Node.js (no shell, so Windows can't mangle the arguments).
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const child = spawn(process.execPath, [wrangler, "dev", ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, ...local } });
child.on("exit", (code) => process.exit(code ?? 0));

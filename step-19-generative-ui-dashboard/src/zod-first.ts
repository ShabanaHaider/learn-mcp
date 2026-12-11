// Sets zod up before anything else. Why: with Better Auth in the bundle, Wrangler's bundler
// (esbuild) can run the MCP SDK's schema code before zod has finished setting itself up, which
// crashes the Worker at start-up with "ZodLazy is not a constructor". index.ts imports this
// file first and uses the value below, so zod is ready before any other module needs it.
import { z } from "zod";

export const zodReady: boolean = typeof z.lazy === "function";

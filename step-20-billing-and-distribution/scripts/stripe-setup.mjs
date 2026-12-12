// Step 20: npm run stripe:setup. Makes the Stripe PRODUCTS and monthly PRICES for the Pro and Team plans, in your
// Stripe TEST mode, and saves each price ID in the plans table (column stripe_price_id) of your database.
//
//   npm run stripe:setup                      your dev branch (DATABASE_URL in .dev.vars)
//   $env:DATABASE_URL="..."; npm run stripe:setup     another branch, such as step-20 (the live server's), just this once
//
// It reads STRIPE_SECRET_KEY from .dev.vars (or the environment). It refuses anything but a test-mode key (sk_test_...),
// and it is safe to run twice: a price that is already saved is kept, and nothing is created again.
// The free plan has no Stripe product: it costs nothing.
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { databaseUrl, describeUrl } from "./database-url.mjs";

function devVar(name) {
  if (process.env[name]) return process.env[name];
  if (!existsSync(".dev.vars")) return undefined;
  const line = readFileSync(".dev.vars", "utf8").split(/\r?\n/).find((l) => l.trim().startsWith(`${name}=`));
  return line ? line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "") : undefined;
}

const key = devVar("STRIPE_SECRET_KEY");
if (!key || !key.startsWith("sk_test_")) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be your Stripe TEST-mode secret key (it starts with sk_test_). Nothing was changed.");
  process.exit(1);
}

async function stripe(path, params) {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`Stripe said: ${json.error?.message ?? response.status}`);
  return json;
}

const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}`);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const { rows } = await client.query("SELECT code, name, price_usd_cents, stripe_price_id FROM plans WHERE price_usd_cents > 0 ORDER BY price_usd_cents");
  for (const plan of rows) {
    if (plan.stripe_price_id) {
      console.log(`  keep   ${plan.code}: already has ${plan.stripe_price_id}`);
      continue;
    }
    const product = await stripe("/products", { name: `Stockroom ${plan.name}`, "metadata[plan]": plan.code });
    const price = await stripe("/prices", {
      product: product.id,
      currency: "usd",
      unit_amount: String(plan.price_usd_cents),
      "recurring[interval]": "month",
      "metadata[plan]": plan.code,
    });
    await client.query("UPDATE plans SET stripe_price_id = $2 WHERE code = $1", [plan.code, price.id]);
    console.log(`  made   ${plan.code}: product ${product.id}, price ${price.id} ($${plan.price_usd_cents / 100} a month)`);
  }
  console.log("Done. The plans table now holds the Stripe price IDs (they are not secrets).");
} finally {
  await client.end();
}

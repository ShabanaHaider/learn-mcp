// Step 17: npm run evals:snapshot. Rewrites evals/tools.snapshot.json from the tools the CODE offers now.
//
// It runs tests/contract.test.ts. If that test finds the code and the snapshot different, its failure
// message carries the new tool list between two marker lines, and this script saves it. Afterwards, look at
// the change in GitHub Desktop (it is exactly what you changed in your tools' names, descriptions and
// schemas), then run npm run evals to see how the model reacts. If nothing differs, nothing is written.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const snapshot = fileURLToPath(new URL("../evals/tools.snapshot.json", import.meta.url));
const out = join(mkdtempSync(join(tmpdir(), "snapshot-")), "result.json");

const run = spawnSync(process.execPath, [vitest, "run", "tests/contract.test.ts", "-t", "matches the committed snapshot", "--reporter=json", `--outputFile=${out}`], {
  stdio: ["ignore", "ignore", "inherit"],
});
let report;
try {
  report = JSON.parse(readFileSync(out, "utf8"));
} catch {
  console.error("The test run did not finish, so nothing was changed. Run npm test to see why (is your .dev.vars set up?).");
  process.exit(1);
}
const message = report.testResults.flatMap((f) => f.assertionResults).flatMap((a) => a.failureMessages).join("\n");
const found = /NEW_SNAPSHOT_START([\s\S]*?)NEW_SNAPSHOT_END/.exec(message);
if (found) {
  writeFileSync(snapshot, found[1]);
  console.log("evals/tools.snapshot.json updated. Review the change in GitHub Desktop, then run: npm run evals");
} else if (run.status === 0) {
  console.log("The snapshot already matches the code. Nothing to change.");
} else {
  console.error("The contract test failed for another reason, so nothing was changed:\n" + message.slice(0, 600));
  process.exit(1);
}

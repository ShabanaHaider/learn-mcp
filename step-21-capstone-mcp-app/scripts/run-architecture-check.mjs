// Step 17: runs scripts/check-architecture.sh (or its self-test) with a real bash, on Windows too.
//   npm run architecture:check      the check itself
//   npm run architecture:selftest   plants one violation per rule in a temporary copy and expects the check to fail
// Windows has no bash of its own; "Git for Windows" brings one (Git Bash). We look in its usual folders.
// If we find none we FAIL with instructions: a check that is skipped is a check that passes by accident.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = process.argv.includes("--selftest") ? "scripts/test-architecture.sh" : "scripts/check-architecture.sh";
const path = fileURLToPath(new URL(`../${script}`, import.meta.url));

const candidates =
  process.platform === "win32"
    ? [
        join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
        join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
        join(process.env.LOCALAPPDATA ?? "", "Programs", "Git", "bin", "bash.exe"),
      ].filter(existsSync)
    : ["bash"];

if (candidates.length === 0) {
  console.error(
    "The architecture check needs bash, and I could not find Git Bash on this computer.\n" +
      "Install Git for Windows (https://git-scm.com/download/win; keep the default options), open a NEW PowerShell window, and run this again.\n" +
      "I stop here instead of skipping the check, because a skipped check proves nothing.",
  );
  process.exit(1);
}
const run = spawnSync(candidates[0], [path], { stdio: "inherit" });
if (run.error) {
  console.error(`Could not start bash: ${run.error.message}`);
  process.exit(1);
}
process.exit(run.status ?? 1);

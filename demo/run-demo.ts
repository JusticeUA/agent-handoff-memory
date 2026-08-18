/**
 * Runs both demo agents back to back against a fresh database.
 * `npm run demo` - the one-command version of the two-terminal walkthrough.
 */
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const DB = process.env.MEMORY_DB ?? path.resolve(process.cwd(), "demo-memory.db");

function run(script: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(here, script)], {
      stdio: "inherit",
      env: { ...process.env, MEMORY_DB: DB },
    });
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${script} exited with ${code}`)),
    );
  });
}

for (const suffix of ["", "-wal", "-shm"]) {
  rmSync(`${DB}${suffix}`, { force: true });
}

process.stdout.write(`=== scout session ===\n`);
await run("scout.js");
process.stdout.write(`\n=== executor session (separate process, no shared context) ===\n`);
await run("executor.js");
process.stdout.write(`\ndatabase left at ${path.relative(process.cwd(), DB) || DB}\n`);

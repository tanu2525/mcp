// Launches Vitest with a normalized working directory.
//
// On Windows, a lowercase drive letter in the cwd (e.g. "d:\project", which some
// terminals and VS Code produce) makes Vitest load its runner twice, and every suite
// fails with "Cannot read properties of undefined (reading 'config')".
// Upper-casing the drive letter before Vitest starts avoids it. No-op elsewhere.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const cwd = process.cwd().replace(/^[a-z]:/, (drive) => drive.toUpperCase());
const vitest = join(cwd, "node_modules", "vitest", "vitest.mjs");

const { status } = spawnSync(process.execPath, [vitest, ...process.argv.slice(2)], { cwd, stdio: "inherit" });
process.exit(status ?? 1);

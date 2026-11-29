#!/usr/bin/env node
// Live end-to-end pass against the shared gateway: doctor, read-only probes, plugin flows, and
// (with --agent-turn) one real LLM turn. Stops at the first failing step and always cleans up.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERIFY = join(dirname(fileURLToPath(import.meta.url)), "verify-brightway.mjs");
const OPENCLAW_CONFIG = join(homedir(), ".openclaw", "openclaw.json");

if (!existsSync(OPENCLAW_CONFIG) || spawnSync("openclaw", ["--version"]).status !== 0) {
  console.log(`Skipping end-to-end tests: they need the openclaw CLI and a configured gateway at ${OPENCLAW_CONFIG}.`);
  process.exit(0);
}

const runId = `e2e-${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${process.pid}`;
const verify = (...args) =>
  spawnSync(process.execPath, [VERIFY, ...args, "--run-id", runId], { stdio: "inherit" }).status === 0;

const steps = [["doctor"], ["probe", "all"], ["flows"]];
if (process.argv.includes("--agent-turn")) steps.push(["agent-turn"]);

const failed = steps.find((step) => !verify(...step));
verify("cleanup");

console.log(`\nEvidence: /tmp/brightway-verify-evidence/${runId}/`);
if (failed) {
  console.error(`End-to-end pass failed at: ${failed.join(" ")}`);
  process.exit(1);
}
console.log(`End-to-end pass succeeded: ${steps.map((s) => s.join(" ")).join(", ")}`);

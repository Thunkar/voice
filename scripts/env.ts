/**
 * Loads env from the repo root into `process.env` (Node 24 native — no dotenv).
 * Import this FIRST in any script entrypoint that reads deployment config:
 *
 *   import "./env.ts";
 *
 * Precedence (highest first): real environment variable  >  .env.<network>  >  .env.
 * The network is taken from `--network <name>` (or `--network=<name>`), else the
 * `NETWORK` env var, else "local". `.env` holds shared/mandatory values;
 * `.env.<network>` (e.g. .env.testnet) holds per-network overrides. See
 * `.env.example`.
 */
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

function targetNetwork(): string {
  const argv = process.argv;
  const i = argv.indexOf("--network");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith("--network="));
  if (eq) return eq.slice("--network=".length);
  return process.env.NETWORK ?? "local";
}

/** Fill only currently-unset keys, so more-specific files (loaded first) and the
 *  real environment both win. */
function load(relPath: string): void {
  const path = new URL(relPath, import.meta.url);
  if (!existsSync(path)) return;
  const parsed = parseEnv(readFileSync(path, "utf8")) as Record<string, string>;
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== "" && process.env[key] === undefined) process.env[key] = value;
  }
}

const network = targetNetwork();
load(`../.env.${network}`); // per-network overrides win
load("../.env"); // shared / mandatory base

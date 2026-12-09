#!/usr/bin/env node
/**
 * `npm run dev`: wrangler dev with the Hyperdrive local connection string.
 *
 * The Worker only ever connects through the HYPERDRIVE binding, so locally
 * wrangler needs to emulate that binding from a connection string. Wrangler
 * reads it from the CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
 * environment variable — never from the wrangler config — and that string
 * contains the connector password, so this wrapper loads it from the
 * git-ignored .dev.vars and exports it for wrangler instead of asking you to
 * paste it into a shell (where it would end up in your command history).
 * Nothing read here is ever printed.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HYPERDRIVE_LOCAL_VAR, resolveHyperdriveLocalConnectionString } from "./lib.mjs";

const connectionString = resolveHyperdriveLocalConnectionString();
if (!connectionString) {
  console.error(`${HYPERDRIVE_LOCAL_VAR} is not set and .dev.vars has no CONNECTOR_DATABASE_URL.`);
  console.error("Copy .dev.vars.example to .dev.vars and fill in the connector");
  console.error("URL for the Neon step-06-dev branch, then run npm run dev again.");
  process.exit(1);
}

const wranglerBin = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const child = spawn(
  process.execPath,
  [wranglerBin, "dev", ...process.argv.slice(2)],
  {
    stdio: "inherit",
    env: { ...process.env, [HYPERDRIVE_LOCAL_VAR]: connectionString },
  },
);

// Forward wrangler's exit status so `npm run dev` fails when it does.
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});

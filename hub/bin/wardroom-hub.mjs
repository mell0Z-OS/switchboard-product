#!/usr/bin/env node
// Wardroom hub command line.
//
//   wardroom-hub serve                      run the hub
//   wardroom-hub floor add <id>             enrol a floor (or rotate its token); prints the token once
//   wardroom-hub floor import <id> <file>   enrol a floor with the token already in <file>
//   wardroom-hub floor revoke <id>          stop accepting that floor's token
//   wardroom-hub floor list                 floors and when each last checked in
//   wardroom-hub admin-token                create or replace the admin token; prints it once
//
// Settings come from the environment:
//   WARDROOM_DATA         folder holding hub.db            (default ./data)
//   WARDROOM_HOST         address to listen on             (default 0.0.0.0)
//   WARDROOM_PORT         port                             (default 7420)
//   WARDROOM_DEV_NO_AUTH  1 = no token for loopback viewers (development only)

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { createApp } from "../src/app.js";
import { serve } from "../../shared/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));

function open() {
  const dir = resolve(process.env.WARDROOM_DATA || "./data");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return openDb(join(dir, "hub.db"));
}

const when = (ms) => (ms ? new Date(ms).toISOString() : "never");

function usage(code) {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 15);
  console.log(lines.map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(code);
}

async function main(argv) {
  const [cmd, sub, ...rest] = argv;

  if (cmd === "serve") {
    const db = open();
    const devNoAuth = process.env.WARDROOM_DEV_NO_AUTH === "1";
    const app = createApp({
      registry: new Registry(db),
      auth: new Auth(db, { devNoAuth }),
      version: pkg.version,
      publicDir: join(here, "../public"),
    });
    const host = process.env.WARDROOM_HOST || "0.0.0.0";
    const port = Number(process.env.WARDROOM_PORT || 7420);
    const server = await serve(app, { host, port });
    console.log(JSON.stringify({ app: "wardroom-hub", version: pkg.version, listening: `${host}:${port}`, devNoAuth }));
    const stop = () => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      server.closeIdleConnections();
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    return;
  }

  if (cmd === "floor") {
    const auth = new Auth(open());
    if (sub === "add" && rest[0]) {
      const token = auth.addFloor(rest[0]);
      console.log(`Floor ${rest[0]} enrolled. Its token, shown once:\n${token}`);
      return;
    }
    if (sub === "import" && rest[0] && rest[1]) {
      auth.importFloor(rest[0], readFileSync(rest[1], "utf8").trim());
      console.log(`Floor ${rest[0]} enrolled with the token from ${rest[1]}.`);
      return;
    }
    if (sub === "revoke" && rest[0]) {
      console.log(auth.revokeFloor(rest[0]) ? `Floor ${rest[0]} revoked.` : `No active floor named ${rest[0]}.`);
      return;
    }
    if (sub === "list") {
      const floors = auth.floors();
      if (!floors.length) console.log("No floors enrolled.");
      for (const f of floors) {
        console.log(`${f.id.padEnd(32)} ${f.revokedAt ? "revoked" : "active "}  last check-in ${when(f.lastReport)}`);
      }
      return;
    }
    usage(2);
  }

  if (cmd === "admin-token") {
    const token = new Auth(open()).resetAdminToken();
    console.log(`Admin token, shown once:\n${token}`);
    return;
  }

  usage(cmd === "help" || cmd === "--help" ? 0 : 2);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});

#!/usr/bin/env node
// Switchboard hub command line.
//
//   switchboard-hub serve                         run the hub
//
//   switchboard-hub user add <username> --role owner|manager [--name "Full Name"]
//   switchboard-hub user passwd <username>        set a new password; signs that person out everywhere
//   switchboard-hub user disable|enable <username>
//   switchboard-hub user list
//
//   switchboard-hub floor add <id>                enrol a floor (or rotate its token); prints the token once
//   switchboard-hub floor import <id> <file>      enrol a floor with the token already in <file>
//   switchboard-hub floor revoke <id>             stop accepting that floor's token
//   switchboard-hub floor list                    floors and when each last checked in
//   switchboard-hub floor code [--hub <url>]      the one-line install for a new floor, with a 15-minute code
//
//   switchboard-hub profile <agent id> staff|equipment|ignored|review [--name ..] [--title ..] [--department ..] [--note ..]
//                                              what the owner decides on the Staff page, from here
//
//   switchboard-hub subcontractor add-routine "<name>" --id trig_… [--schedule "weekdays 7:00"]
//                                              add a Claude routine; its API token is read like a password
//   switchboard-hub subcontractor token "<name>"   replace a routine's API token
//   switchboard-hub subcontractor remove|list
//
//   switchboard-hub site name "Company Name"      the name shown on the Staff page
//   switchboard-hub setup-link [--host <address>] [--days 1-60]
//                                              a one-time link to the setup wizard (until an owner exists)
//   switchboard-hub backup [--dir <folder>] [--keep 14]
//   switchboard-hub restore <backup file> [--yes]  put a backup back (stop the hub first)
//   switchboard-hub update-target                  the version the provider wants this hub on
//   switchboard-hub enrol --backend <url> --code <code> [--replace]
//                                              join once; --replace overwrites a live credential
//
// Passwords are typed at a prompt, or read from standard input when it is piped.
//
// Settings come from the environment:
//   SWITCHBOARD_DATA         folder holding hub.db              (default ./data)
//   SWITCHBOARD_HOST         address to listen on               (default 0.0.0.0)
//   SWITCHBOARD_PORT         port                               (default 7420)
//   SWITCHBOARD_DEV_NO_AUTH  1 = no sign-in for loopback browsers (development only)
//   SWITCHBOARD_PROVIDER_TIMEOUT_MS       short calls to the provider, in ms (default 15000, at least 1000)
//   SWITCHBOARD_PROVIDER_POLL_TIMEOUT_MS  support poll, in ms (default the longer of that and 30000)

import { mkdirSync, readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { Site } from "../src/site.js";
import { ProviderLink } from "../src/provider.js";
import { Profiles } from "../src/profiles.js";
import { Connectors } from "../src/connectors.js";
import { createApp } from "../src/app.js";
import { Setup } from "../src/setup.js";
import { observeLan } from "../src/lan.js";
import { piHealth } from "../src/hardware.js";
import { backup, check, restore } from "../src/backup.js";
import { startLogbook } from "../src/logbook.js";
import { serve } from "../../shared/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));

function open() {
  const dir = resolve(process.env.SWITCHBOARD_DATA || "./data");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return openDb(join(dir, "hub.db"));
}

const when = (ms) => (ms ? new Date(ms).toISOString() : "never");

function usage(code) {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 42);
  console.log(lines.map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(code);
}

// A positive whole number of milliseconds, or undefined when the variable is unset.
function envMs(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1000) throw new Error(`${name} must be a whole number of milliseconds, at least 1000`);
  return Number(raw);
}

function providerOptions() {
  const timeoutMs = envMs("SWITCHBOARD_PROVIDER_TIMEOUT_MS");
  const pollTimeoutMs = envMs("SWITCHBOARD_PROVIDER_POLL_TIMEOUT_MS");
  return {
    allowHttp: process.env.SWITCHBOARD_INSECURE_BACKEND === "1",
    shipToken: process.env.SWITCHBOARD_SHIP_TOKEN || null,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(pollTimeoutMs === undefined ? {} : { pollTimeoutMs }),
  };
}

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

// One line typed without echo.
function ask(label) {
  return new Promise((done, fail) => {
    const { stdin, stderr } = process;
    stderr.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let text = "";
    const finish = (err) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stderr.write("\n");
      if (err) fail(err);
      else done(text);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") text = text.slice(0, -1);
        else if (ch >= " ") text += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function readPassword({ confirm = true } = {}) {
  if (process.stdin.isTTY) {
    const first = await ask(confirm ? "Password: " : "> ");
    if (!confirm) return first;
    const second = await ask("Again: ");
    if (first !== second) throw new Error("the two passwords differ");
    return first;
  }
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text.split("\n")[0].replace(/\r$/, "");
}

async function main(argv) {
  const [cmd, sub, ...rest] = argv;

  if (cmd === "serve") {
    const db = open();
    const devNoAuth = process.env.SWITCHBOARD_DEV_NO_AUTH === "1";
    const auth = new Auth(db, { devNoAuth });
    const registry = new Registry(db);
    const dataDir = resolve(process.env.SWITCHBOARD_DATA || "./data");
    startLogbook(join(dataDir, "hub.log"));
    const backendUrl = process.env.SWITCHBOARD_BACKEND || null;
    const link = new ProviderLink(db, providerOptions());
    const app = createApp({
      registry,
      auth,
      link,
      backendUrl,
      dataDir,
      site: new Site(db),
      version: pkg.version,
      publicDir: join(here, "../public"),
    });
    const host = process.env.SWITCHBOARD_HOST || "0.0.0.0";
    const port = Number(process.env.SWITCHBOARD_PORT || 7420);
    const certFile = process.env.SWITCHBOARD_TLS_CERT;
    const keyFile = process.env.SWITCHBOARD_TLS_KEY;
    if (Boolean(certFile) !== Boolean(keyFile)) throw new Error("set both SWITCHBOARD_TLS_CERT and SWITCHBOARD_TLS_KEY");
    const tls = certFile ? { cert: readFileSync(certFile), key: readFileSync(keyFile) } : null;
    const server = await serve(app, { host, port, tls });
    console.log(JSON.stringify({ app: "switchboard-hub", version: pkg.version, listening: `${host}:${port}`, devNoAuth }));
    if (!devNoAuth && !auth.users().length) {
      console.log("Not set up yet. Get a link to the setup wizard: sudo switchboard-hub setup-link");
    }
    // The provider link: one outbound check-in a minute, counts only.
    const profiles = new Profiles(db);
    let linkState = null;
    let announced = null;
    const setupState = new Setup(db);
    const installTick = async () => {
      try {
        const report = await app.install.tick({
          observe: ({ discovery }) => observeLan({ discovery: discovery && process.env.SWITCHBOARD_DISCOVERY !== "0" }),
          reach: () => link.reach(backendUrl),
          diskFree: async () => {
            const s = await statfs(dataDir);
            return Number(s.bavail) * Number(s.bsize);
          },
          hardware: piHealth,
          owner: () => auth.users().some((u) => u.role === "owner" && !u.disabledAt),
          enrolled: () => link.status().enrolled,
          setup: () => setupState.linkState(),
        });
        const ship = process.env.SWITCHBOARD_SHIP_TOKEN;
        if (!link.status().enrolled && ship && (link.status().url || backendUrl)) {
          await link.arrive({ backend: backendUrl, shipToken: ship, install: report.public });
        }
      } catch (err) {
        console.error(JSON.stringify({ app: "switchboard-hub", error: `install: ${err.message}` }));
      }
    };
    const checkin = async () => {
      const staff = profiles.staffCount();
      const floors = auth.floors().filter((f) => !f.revokedAt).length;
      const state = await link.checkin({ hubVersion: pkg.version, floors, staff, install: app.install.report() });
      if (state !== linkState) console.log(JSON.stringify({ app: "switchboard-hub", providerLink: state }));
      linkState = state;
      const target = link.updateTarget();
      if (target && target !== pkg.version && target !== announced) {
        console.log(JSON.stringify({ app: "switchboard-hub", updateAvailable: target, running: pkg.version }));
        announced = target;
      }
    };
    // Subcontractors check in from inside the hub on the floors' schedule.
    const connectors = new Connectors(db, { registry });
    const subTick = () => connectors.tick().catch((err) => console.error(JSON.stringify({ app: "switchboard-hub", error: `subcontractors: ${err.message}` })));
    subTick();
    const subTimer = setInterval(subTick, 15_000);
    // Remote support: asks the provider for requests only while the owner has a grant open.
    const supportTimer = setInterval(() => app.support.poll(), 2_000);
    let linkTimer = null;
    // Always scheduled: a hub enrolled later, from the setup wizard, starts
    // checking in within a minute without a restart. Until then it does nothing.
    const tick = () => (link.status().enrolled ? checkin() : undefined);
    tick();
    linkTimer = setInterval(tick, 60_000);
    installTick();
    const installTimer = setInterval(installTick, 20_000);
    const stop = () => {
      clearInterval(linkTimer);
      clearInterval(installTimer);
      clearInterval(subTimer);
      clearInterval(supportTimer);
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

  if (cmd === "user") {
    const auth = new Auth(open());
    const username = rest[0];
    if (sub === "add" && username) {
      const role = flag(rest, "--role");
      if (!role) throw new Error("say which role: --role owner or --role manager");
      const user = await auth.addUser({ username, role, displayName: flag(rest, "--name"), password: await readPassword() });
      console.log(`${user.displayName} (${user.username}) can now sign in as ${user.role}.`);
      return;
    }
    if (sub === "passwd" && username) {
      await auth.setPassword(username, await readPassword());
      console.log(`Password changed for ${username}. They are signed out everywhere.`);
      return;
    }
    if ((sub === "disable" || sub === "enable") && username) {
      auth.setDisabled(username, sub === "disable");
      console.log(`${username} is ${sub}d.`);
      return;
    }
    if (sub === "list") {
      const users = auth.users();
      if (!users.length) console.log("No accounts.");
      for (const u of users) console.log(`${u.username.padEnd(32)} ${u.role.padEnd(8)} ${u.disabledAt ? "disabled" : "active  "}  ${u.displayName}`);
      return;
    }
    usage(2);
  }

  if (cmd === "floor" && sub === "code") {
    const db = open();
    const link = new ProviderLink(db);
    const backend = link.status().url || process.env.SWITCHBOARD_BACKEND;
    if (!backend) throw new Error("this hub is not connected to a provider, so there is no installer to point at");
    let hub = flag(rest, "--hub");
    if (!hub) {
      try {
        hub = readFileSync("/etc/switchboard/hub-url", "utf8").trim();
      } catch {
        hub = `http://localhost:${process.env.SWITCHBOARD_PORT || 7420}`;
      }
    }
    const { code, expiresAt } = new Setup(db).issueJoinCode("hub command line");
    console.log(`Run this on the new machine, as the person whose agents it reports (works once, until ${new Date(expiresAt).toLocaleTimeString()}):`);
    console.log(`  curl -fsSL ${backend}/install.sh | sudo sh -s -- floor --hub ${hub.replace(/\/+$/, "")} --code ${code}`);
    return;
  }

  if (cmd === "profile" && sub && rest[0]) {
    const out = new Profiles(open()).set(sub, {
      kind: rest[0],
      displayName: flag(rest, "--name"),
      title: flag(rest, "--title"),
      department: flag(rest, "--department"),
      note: flag(rest, "--note"),
    }, "hub command line");
    if (out.error) throw new Error(out.error === "bad_kind" ? "say staff, equipment, ignored or review" : "agent ids look like <floor>/<name>, as on the Staff page");
    console.log(`${sub}: ${rest[0]}`);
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

  if (cmd === "subcontractor") {
    const db = open();
    const connectors = new Connectors(db, { registry: new Registry(db) });
    const name = rest[0];
    if (sub === "add-routine" && name) {
      const routineId = flag(rest, "--id");
      if (!routineId) throw new Error("say which routine: --id trig_… (from the routine's page on claude.ai)");
      console.error("Paste the routine's API token (from its API trigger on claude.ai/code/routines):");
      const token = (await readPassword({ confirm: false })).trim();
      const added = connectors.addRoutine({ name, routineId, token, schedule: flag(rest, "--schedule") });
      console.log(`${added.name} added under Subcontractors. Its routine prompt must tell it to act on the instructions it is sent (see the README).`);
      return;
    }
    if (sub === "token" && name) {
      console.error("Paste the new API token:");
      connectors.setToken(name, (await readPassword({ confirm: false })).trim());
      console.log(`Token replaced for ${name}.`);
      return;
    }
    if (sub === "remove" && name) {
      console.log(connectors.remove(name) ? `${name} removed.` : `No subcontractor named ${name}.`);
      return;
    }
    if (sub === "list") {
      const all = connectors.list();
      if (!all.length) console.log("No subcontractors.");
      for (const c of all) console.log(`${c.name.padEnd(28)} ${c.routineId}  ${c.lastError ? `last error: ${c.lastError}` : c.lastFiredAt ? `last run ${when(c.lastFiredAt)}` : "never started from here"}`);
      return;
    }
    usage(2);
  }

  if (cmd === "enrol") {
    const args = [sub, ...rest];
    const backend = flag(args, "--backend");
    const code = flag(args, "--code");
    if (!backend || !code) throw new Error("usage: switchboard-hub enrol --backend https://… --code XXXXX-XXXXX-XXXXX-XXXXX-XXXXX [--replace]");
    const out = await new ProviderLink(open(), providerOptions()).enrol({
      backend, code, hubVersion: pkg.version, replace: args.includes("--replace"),
    });
    console.log(`Enrolled as ${out.hubId} for ${out.tenant.name}. The install code is now spent.`);
    return;
  }

  if (cmd === "setup-link") {
    const days = Math.min(60, Math.max(1, Number(flag([sub, ...rest], "--days")) || 1));
    const token = new Setup(open()).newToken(days);
    if (!token) {
      console.log("This hub is already set up. Sign in on the Staff page.");
      return;
    }
    const host = flag([sub, ...rest], "--host") || "localhost";
    const port = process.env.SWITCHBOARD_PORT || 7420;
    const within = days === 1 ? "within 24 hours" : `within ${days} days`;
    const scheme = process.env.SWITCHBOARD_TLS_CERT && process.env.SWITCHBOARD_TLS_KEY ? "https" : "http";
    console.log(`Open this link in a browser on your network, ${within}:\n  ${scheme}://${host}:${port}/setup#${token}`);
    return;
  }

  if (cmd === "prepare-shipment") {
    const db = open();
    if (!new Setup(db).needed() || new ProviderLink(db).status().enrolled) throw new Error("cannot prepare an enrolled or owned hub for shipment");
    db.prepare("DELETE FROM meta WHERE key = ?").run("install_run");
    db.close();
    console.log("First-boot observations cleared. Leave the hub stopped until shipment.");
    return;
  }

  if (cmd === "update-target") {
    const target = new ProviderLink(open()).updateTarget();
    if (target) console.log(target);
    return;
  }

  if (cmd === "backup") {
    const dir = flag([sub, ...rest], "--dir") || join(resolve(process.env.SWITCHBOARD_DATA || "./data"), "backups");
    console.log(`Backed up to ${await backup(open(), dir, { keep: flag([sub, ...rest], "--keep") === undefined ? 14 : Number(flag([sub, ...rest], "--keep")) })}`);
    return;
  }

  if (cmd === "restore" && sub) {
    const info = check(sub);
    if (!rest.includes("--yes")) {
      console.log(`${sub} is a good hub backup (schema v${info.schema}).`);
      console.log("Stop the hub first (sudo systemctl stop switchboard-hub), then run this again with --yes.");
      return;
    }
    const aside = await restore(sub, resolve(process.env.SWITCHBOARD_DATA || "./data"));
    console.log(`Restored. ${aside ? `The database it replaced is at ${aside}. ` : ""}Start the hub: sudo systemctl start switchboard-hub`);
    return;
  }

  if (cmd === "site" && sub === "name" && rest[0]) {
    console.log(`Company name set to: ${new Site(open()).setName(rest.join(" "))}`);
    return;
  }

  usage(cmd === "help" || cmd === "--help" ? 0 : 2);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});

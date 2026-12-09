#!/usr/bin/env node
// mell0Z.switchboard backend command line.
//
//   mell0z-switchboard serve      apply pending migrations, then run the backend
//   mell0z-switchboard migrate    apply pending migrations and exit
//   mell0z-switchboard release key          create the repository signing key (once) and export it
//   mell0z-switchboard release add <.deb>   add a build to the repository; it is on no channel until promoted
//
// Settings come from the environment:
//   DATABASE_URL        postgres://… connection string            (production)
//   PGLITE_DIR          folder for a PGlite database              (development; used when DATABASE_URL is unset)
//   ACCESS_TEAM_DOMAIN  <team>.cloudflareaccess.com
//   ACCESS_AUD          the Access application's audience tag
//   OPERATOR_EMAILS     comma-separated emails allowed to sign in
//   PUBLIC_URL          https://… address hubs reach the backend at (printed in install commands)
//   INSTALL_CODE_DAYS   days an unused install code stays valid   (default 7)
//   REPO_DIR            folder holding the package repository     (served at /repo/)
//   RELEASE_GNUPGHOME   folder holding the signing key; keep it off REPO_DIR
//   QUIET_AFTER_MIN     minutes of silence before a hub is flagged quiet (default 10)
//   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS   the mailbox for console email and mail-bot (off when unset)
//   SMTP_URL            smtp://user:pass@host:587, the same mailbox in one line; set this or SMTP_HOST, not both
//   MAIL_FROM           the From line for everything sent
//   HOST                address to listen on                      (default 127.0.0.1)
//   PORT                port                                      (default 7430)
//   DEV_NO_AUTH         1 = loopback is signed in as dev@localhost (PGlite only)

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate, openPg, openPglite } from "../src/db.js";
import { createAuth } from "../src/auth.js";
import { createApp } from "../src/app.js";
import { append } from "../src/records.js";
import { createTenants } from "../src/tenants.js";
import { createHealth } from "../src/health.js";
import { createMail, createMailBot, letterTransport, smtpFromEnv } from "../src/mail.js";
import { createReleases } from "../src/releases.js";
import { createDiagnostics } from "../src/diagnostics.js";
import { ensureKey } from "../src/repo.js";
import { serve } from "../../shared/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));
const env = process.env;

async function open() {
  if (env.DATABASE_URL) return openPg(env.DATABASE_URL);
  if (env.PGLITE_DIR) return openPglite(env.PGLITE_DIR);
  throw new Error("set DATABASE_URL (PostgreSQL) or PGLITE_DIR (development)");
}

function usage(code) {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 26);
  console.log(lines.map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(code);
}

async function main([cmd, sub, arg]) {
  if (cmd !== "serve" && cmd !== "migrate" && cmd !== "release") usage(cmd === "help" || cmd === "--help" ? 0 : 2);

  const db = await open();
  const applied = await migrate(db);
  for (const name of applied) {
    await append(db, { actor: "backend", actorKind: "backend", action: "schema.migrate", target: name });
  }
  const repoDir = env.REPO_DIR || null;
  const gnupgHome = env.RELEASE_GNUPGHOME || null;
  const releases = createReleases({ db, repoDir, gnupgHome });

  if (cmd === "release") {
    if (!repoDir || !gnupgHome) throw new Error("set REPO_DIR and RELEASE_GNUPGHOME");
    if (sub === "key") {
      const fpr = await ensureKey(gnupgHome, repoDir);
      await append(db, { actor: "backend", actorKind: "backend", action: "release.key", detail: { fingerprint: fpr } });
      await releases.republish();
      console.log(`Signing key ${fpr}. Public key: ${repoDir}/switchboard.asc`);
    } else if (sub === "add" && arg) {
      const deb = await releases.add(arg, env.USER || "operator");
      console.log(`Added ${deb.package} ${deb.version} (${deb.architecture}). It is on no channel yet; send it to pilot from the console.`);
    } else {
      usage(2);
    }
    await db.close();
    return;
  }

  if (cmd === "migrate") {
    console.log(applied.length ? `applied: ${applied.join(", ")}` : "nothing to apply");
    await db.close();
    return;
  }

  const devNoAuth = env.DEV_NO_AUTH === "1";
  if (devNoAuth && db.kind !== "pglite") {
    throw new Error("DEV_NO_AUTH is only allowed with a PGlite development database");
  }
  const operators = (env.OPERATOR_EMAILS || "").split(",");
  const auth = createAuth({ teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, operators, devNoAuth });
  const publicUrl = (env.PUBLIC_URL || "").replace(/\/+$/, "");
  const tenants = createTenants({ db, codeDays: Number(env.INSTALL_CODE_DAYS || 7), publicUrl });
  const health = createHealth({ db, quietAfterMin: Number(env.QUIET_AFTER_MIN || 10) });
  const smtp = await smtpFromEnv(env);
  const mail = createMail({ db, ...smtp });
  const mailbot = createMailBot({ db, transport: letterTransport(smtp) });
  const app = createApp({ db, auth, tenants, health, releases, mail, mailbot, publicUrl: publicUrl || null, version: pkg.version, publicDir: join(here, "../public") });
  const sweep = () => health.sweep().catch((err) => console.error(JSON.stringify({ app: "mell0z-switchboard", error: `sweep: ${err.message}` })));
  const sweeper = setInterval(sweep, 30_000);
  // Diagnostics bundles older than 30 days are deleted, checked hourly.
  const diag = createDiagnostics({ db });
  const expire = () => diag.expire().catch((err) => console.error(JSON.stringify({ app: "mell0z-switchboard", error: `expire: ${err.message}` })));
  const expirer = setInterval(expire, 3600_000);
  expire();
  sweep();
  const host = env.HOST || "127.0.0.1";
  const port = Number(env.PORT || 7430);
  const server = await serve(app, { host, port });
  await append(db, { actor: "backend", actorKind: "backend", action: "backend.start", detail: { version: pkg.version } });
  console.log(JSON.stringify({ app: "mell0z-switchboard", version: pkg.version, listening: `${host}:${port}`, database: db.kind, devNoAuth, mail: mail.enabled }));

  const stop = () => {
    clearInterval(sweeper);
    clearInterval(expirer);
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
    server.closeIdleConnections();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { Setup } from "../src/setup.js";

test("shipment clears only preparation observations and refuses an enrolled hub", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-shipment-"));
  const file = join(dir, "hub.db");
  const cli = fileURLToPath(new URL("../bin/switchboard-hub.mjs", import.meta.url));
  const run = (command) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, command], {
    env: { ...process.env, SWITCHBOARD_DATA: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let db = openDb(file);
    const token = new Setup(db).newToken();
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("install_run", '{"phase":"ready"}');
    db.close();
    run("prepare-shipment");
    db = openDb(file);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = ?").get("install_run"), undefined);
    assert.equal(new Setup(db).tokenOk(new Request("http://hub", { headers: { "x-setup-token": token } })), true);
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("provider_credential", "credential");
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("install_run", '{"phase":"ready"}');
    db.close();
    assert.throws(() => run("prepare-shipment"), /enrolled or owned hub/);
    db = openDb(file);
    assert.ok(db.prepare("SELECT value FROM meta WHERE key = ?").get("install_run"));
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

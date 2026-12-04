// switchboard-open, the app-menu launcher: which address it opens the Staff page at.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = new URL("../../packaging/files/switchboard-open", import.meta.url).pathname;

// Run the launcher against a config folder holding `files`, with a stub chromium
// first on PATH that prints the --app= address instead of opening a window.
async function opens(files) {
  const dir = await mkdtemp(join(tmpdir(), "sb-open-"));
  try {
    const etc = join(dir, "etc");
    const bin = join(dir, "bin");
    execFileSync("mkdir", ["-p", etc, bin]);
    for (const [name, body] of Object.entries(files)) await writeFile(join(etc, name), body);
    await writeFile(join(bin, "chromium"), '#!/bin/sh\nfor a; do case "$a" in --app=*) echo "${a#--app=}";; esac; done\n');
    await chmod(join(bin, "chromium"), 0o755);
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, SWITCHBOARD_ETC: etc };
    return execFileSync("sh", [SCRIPT], { env, encoding: "utf8" }).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("hub-url wins when it is there", async () => {
  assert.equal(await opens({ "hub-url": "http://switchboard.local:7420\n", "hub.env": "SWITCHBOARD_HOST=192.168.0.34\n" }),
    "http://switchboard.local:7420/");
});

test("without hub-url, a hub opens the address it listens on", async () => {
  assert.equal(await opens({ "hub.env": "SWITCHBOARD_HOST=192.168.0.34\n" }), "http://192.168.0.34:7420/");
});

test("an empty hub-url counts as missing", async () => {
  assert.equal(await opens({ "hub-url": "\n", "hub.env": "SWITCHBOARD_HOST=192.168.0.34\n" }), "http://192.168.0.34:7420/");
});

test("hub.env's port and quoting are honoured", async () => {
  assert.equal(await opens({ "hub.env": "# set by the installer\nSWITCHBOARD_HOST=\"10.0.0.5\"\nSWITCHBOARD_PORT=8000\n" }),
    "http://10.0.0.5:8000/");
});

test("a hub listening on every address opens localhost", async () => {
  assert.equal(await opens({ "hub.env": "SWITCHBOARD_HOST=0.0.0.0\n" }), "http://localhost:7420/");
});

test("an IPv6 listen address is bracketed", async () => {
  assert.equal(await opens({ "hub.env": "SWITCHBOARD_HOST=fd00::34\n" }), "http://[fd00::34]:7420/");
});

test("with no config at all it still opens localhost", async () => {
  assert.equal(await opens({}), "http://localhost:7420/");
});

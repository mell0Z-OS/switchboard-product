import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubAddress, hubAddressFrom, parseEnvFile } from "../src/hub-address.js";

test("the installer's hub-url wins, without a trailing slash", () => {
  assert.equal(
    hubAddressFrom({ hubUrl: "http://switchboard.local:7420/\n", env: { SWITCHBOARD_HOST: "10.0.0.2" } }),
    "http://switchboard.local:7420",
  );
});

test("a hub set up by hand is reached on the address it listens on, not localhost", () => {
  assert.equal(hubAddressFrom({ env: { SWITCHBOARD_HOST: "192.168.0.34" } }), "http://192.168.0.34:7420");
  assert.equal(hubAddressFrom({ env: { SWITCHBOARD_HOST: "fd00::5", SWITCHBOARD_PORT: "8000" } }), "http://[fd00::5]:8000");
});

test("a hub listening everywhere, or with no settings, is reached on localhost", () => {
  assert.equal(hubAddressFrom({ env: { SWITCHBOARD_HOST: "0.0.0.0" } }), "http://localhost:7420");
  assert.equal(hubAddressFrom({ env: { SWITCHBOARD_HOST: "::" } }), "http://localhost:7420");
  assert.equal(hubAddressFrom(), "http://localhost:7420");
});

test("hub.env is read like systemd reads it: KEY=value lines, later lines win", () => {
  assert.deepEqual(parseEnvFile("# note\nSWITCHBOARD_HOST=a\nSWITCHBOARD_HOST=b\n\nnot a line\n"), { SWITCHBOARD_HOST: "b" });
});

test("on disk: hub.env alone gives the LAN address; hub-url overrides it", () => {
  const etc = mkdtempSync(join(tmpdir(), "sb-etc-"));
  const saved = { host: process.env.SWITCHBOARD_HOST, port: process.env.SWITCHBOARD_PORT };
  delete process.env.SWITCHBOARD_HOST;
  delete process.env.SWITCHBOARD_PORT;
  try {
    assert.equal(hubAddress(etc), "http://localhost:7420");
    writeFileSync(join(etc, "hub.env"), "SWITCHBOARD_HOST=192.168.0.34\n");
    assert.equal(hubAddress(etc), "http://192.168.0.34:7420");
    writeFileSync(join(etc, "hub-url"), "http://hub.example:7420\n");
    assert.equal(hubAddress(etc), "http://hub.example:7420");
  } finally {
    if (saved.host !== undefined) process.env.SWITCHBOARD_HOST = saved.host;
    if (saved.port !== undefined) process.env.SWITCHBOARD_PORT = saved.port;
    rmSync(etc, { recursive: true, force: true });
  }
});

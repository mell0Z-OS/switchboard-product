import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { InstallRun } from "../src/install-run.js";

const network = {
  address: "192.168.1.8",
  gateway: "192.168.1.1",
  scanLimited: false,
  mdns: true,
  devices: [
    { ip: "192.168.1.1", name: null, type: "router" },
    { ip: "192.168.1.20", name: "study", type: "computer" },
    { ip: "192.168.1.30", name: "hp", type: "printer" },
  ],
};

test("the first boot walks power, link, scan, reach, ready, then looks a second time", async () => {
  const time = { now: Date.parse("2026-11-22T12:00:00Z") };
  const run = new InstallRun(openDb(), { clock: () => time.now });
  let looks = 0;
  const tick = (extra = {}) => run.tick({
    observe: async () => {
      looks += 1;
      return network;
    },
    reach: async () => "ok",
    diskFree: async () => 8 * 1024 ** 3,
    owner: () => false,
    enrolled: () => false,
    setup: () => ({ expired: false, missing: false }),
    ...extra,
  });

  const first = await tick();
  assert.deepEqual(first.local.events, ["power", "link", "scan", "reach", "ready"]);
  assert.equal(first.local.phase, "ready");
  assert.equal(first.local.complete, false);
  assert.deepEqual(first.local.devices.map((d) => d.name), [null, "study", "hp"]);
  assert.equal(first.public.counts.computer, 1);
  assert.equal(first.public.counts.printer, 1);
  assert.equal(JSON.stringify(first.public).includes("study"), false);
  assert.equal(looks, 1);

  time.now += 20_000;
  await tick();
  assert.equal(looks, 1);

  time.now += 30_000;
  const second = await tick();
  assert.equal(looks, 2);
  assert.equal(second.local.events.includes("scan"), true);
  assert.equal(second.local.issues.some((i) => i.code === "no_computer"), false);

  time.now += 60_000;
  await tick();
  assert.equal(looks, 2);
});

test("no cable stays at power, and a second hub blocks completion", async () => {
  const time = { now: Date.parse("2026-11-22T12:00:00Z") };
  const run = new InstallRun(openDb(), { clock: () => time.now });
  const quiet = await run.tick({
    observe: async () => ({ address: null, gateway: null, devices: [], scanLimited: false, mdns: false }),
    reach: async () => "ok",
    owner: () => false,
    enrolled: () => false,
    setup: () => ({ expired: false, missing: false }),
  });
  assert.deepEqual(quiet.local.events, ["power"]);
  assert.deepEqual(quiet.local.issues.map((i) => i.code), ["no_link"]);

  const crowded = new InstallRun(openDb(), { clock: () => time.now });
  await crowded.tick({
    observe: async () => ({ ...network, devices: [...network.devices, { ip: "192.168.1.9", name: "switchboard", type: "other_hub" }] }),
    reach: async () => "ok",
    diskFree: async () => 8 * 1024 ** 3,
    owner: () => true,
    enrolled: () => true,
    setup: () => ({ expired: false, missing: false }),
  });
  const view = crowded.view();
  assert.equal(view.complete, false);
  assert.equal(view.issues.some((i) => i.code === "second_hub"), true);
  assert.equal(view.phase, "owner");
});

test("an owner with nothing blocking finishes, and a full disk reopens it", async () => {
  const time = { now: Date.parse("2026-11-22T12:00:00Z") };
  const run = new InstallRun(openDb(), { clock: () => time.now });
  const base = {
    observe: async () => network,
    reach: async () => "ok",
    owner: () => true,
    enrolled: () => true,
    setup: () => ({ expired: false, missing: false }),
  };
  const done = await run.tick({ ...base, diskFree: async () => 8 * 1024 ** 3 });
  assert.equal(done.local.complete, true);
  assert.equal(done.public.setupComplete, true);
  assert.deepEqual(done.local.events, ["power", "link", "scan", "reach", "ready", "enrol", "owner", "complete"]);

  time.now += 50_000;
  const tight = await run.tick({ ...base, diskFree: async () => 1000 });
  assert.equal(tight.local.complete, false);
  assert.equal(tight.local.issues.some((i) => i.code === "disk_low"), true);
});

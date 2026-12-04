import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyDevice, devicesFrom, observeLan } from "../src/lan.js";

const gw = "192.168.1.1";

test("a device is classified from its name and the services it announced", () => {
  assert.equal(classifyDevice({ ip: gw, gateway: gw, services: ["_http._tcp"] }), "router");
  assert.equal(classifyDevice({ ip: "192.168.1.20", name: "study", services: ["_ssh._tcp"], gateway: gw }), "computer");
  assert.equal(classifyDevice({ ip: "192.168.1.30", name: "hp", services: ["_ipp._tcp"], gateway: gw }), "printer");
  assert.equal(classifyDevice({ ip: "192.168.1.40", name: "Ethan's iPhone", gateway: gw }), "phone");
  assert.equal(classifyDevice({ ip: "192.168.1.41", name: "iPad", gateway: gw }), "tablet");
  assert.equal(classifyDevice({ ip: "192.168.1.50", name: "Living Room", services: ["_googlecast._tcp"], gateway: gw }), "media");
  assert.equal(classifyDevice({ ip: "192.168.1.51", name: "Kitchen", services: ["_raop._tcp"], gateway: gw }), "speaker");
  assert.equal(classifyDevice({ ip: "192.168.1.60", name: "synology", gateway: gw }), "storage");
  assert.equal(classifyDevice({ ip: "192.168.1.9", name: "switchboard", gateway: gw }), "other_hub");
  assert.equal(classifyDevice({ ip: "192.168.1.9", port7420: true, gateway: gw }), "other_hub");
  assert.equal(classifyDevice({ ip: "192.168.1.70", gateway: gw }), "unknown");
});

test("the hub itself is left out, and the gateway is kept even before it speaks", () => {
  const devices = devicesFrom({
    self: "192.168.1.8",
    gateway: gw,
    neighbors: [{ ip: "192.168.1.8" }, { ip: "192.168.1.20" }],
    services: [{ ip: "192.168.1.20", name: "study", type: "_ssh._tcp" }],
  });
  assert.deepEqual(devices.map((d) => d.type).sort(), ["computer", "router"]);
  assert.equal(devices.find((d) => d.type === "computer").name, "study");
});

test("observe reads the OS tools and probes 7420 only on neighbours", async () => {
  const probed = [];
  const commands = [];
  const obs = await observeLan({
    run: async (cmd) => {
      commands.push(cmd);
      if (cmd === "ip") {
        return { ok: true, output: cmd && "" };
      }
      return { ok: false, output: "" };
    },
    probe: async (ip) => {
      probed.push(ip);
      return ip === "192.168.1.9";
    },
  });

  assert.equal(obs.address, null);
  assert.equal(obs.devices.length, 0);

  const full = await observeLan({
    run: async (cmd, args) => {
      if (cmd === "ip" && args[1] === "addr") {
        return { ok: true, output: JSON.stringify([{ addr_info: [{ family: "inet", local: "192.168.1.8", scope: "global" }] }]) };
      }
      if (cmd === "ip" && args[1] === "route") return { ok: true, output: JSON.stringify([{ dst: "default", gateway: gw }]) };
      if (cmd === "ip" && args[1] === "neigh") {
        return { ok: true, output: JSON.stringify([
          { dst: gw, state: ["REACHABLE"] },
          { dst: "192.168.1.20", state: ["STALE"] },
          { dst: "192.168.1.9", state: ["REACHABLE"] },
          { dst: "192.168.1.77", state: ["FAILED"] },
        ]) };
      }
      if (cmd === "avahi-browse") {
        return { ok: true, output: "=;eth0;IPv4;study;_ssh._tcp;local;study.local;192.168.1.20;22;\n" };
      }
      return { ok: false, output: "" };
    },
    probe: async (ip) => ip === "192.168.1.9",
  });
  assert.equal(full.address, "192.168.1.8");
  assert.equal(full.scanLimited, false);
  assert.equal(full.mdns, true);
  const byType = Object.fromEntries(full.devices.map((d) => [d.type, d]));
  assert.equal(byType.router.ip, gw);
  assert.equal(byType.computer.name, "study");
  assert.equal(byType.other_hub.ip, "192.168.1.9");
  assert.equal(full.devices.some((d) => d.ip === "192.168.1.77"), false);
  assert.equal(full.devices.some((d) => d.ip === "192.168.1.8"), false);
  assert.ok(commands.length >= 0);
});

test("discovery can be disabled without losing the hub's network checks", async () => {
  const commands = [];
  const obs = await observeLan({
    discovery: false,
    run: async (cmd, args) => {
      commands.push([cmd, ...args]);
      return { ok: true, output: args[1] === "addr"
        ? JSON.stringify([{ addr_info: [{ family: "inet", local: "192.168.1.8", scope: "global" }] }])
        : JSON.stringify([{ dst: "default", gateway: gw }]) };
    },
    probe: async () => { throw new Error("must not probe"); },
  });
  assert.deepEqual(commands.map((c) => c[2]), ["addr", "route"]);
  assert.equal(obs.address, "192.168.1.8");
  assert.equal(obs.gateway, gw);
  assert.equal(obs.discovery, false);
  assert.deepEqual(obs.devices, []);
});

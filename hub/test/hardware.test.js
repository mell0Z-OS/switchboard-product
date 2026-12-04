import { test } from "node:test";
import assert from "node:assert/strict";
import { piHealth } from "../src/hardware.js";

test("Pi health reports current undervoltage and high temperature without blocking setup", async () => {
  const read = async (path) => path.includes("model") ? "Raspberry Pi 5" : "80000";
  assert.deepEqual(await piHealth({ read, run: async () => ({ stdout: "throttled=0x50001\n" }) }), ["temperature_high", "power_low"]);
  assert.deepEqual(await piHealth({ read: async (path) => path.includes("model") ? "Raspberry Pi 5" : "40000", run: async () => ({ stdout: "throttled=0x50000\n" }) }), []);
});

test("unavailable Pi checks are reported, while non-Pi systems are skipped", async () => {
  const read = async (path) => {
    if (path.includes("model")) return "Raspberry Pi 5";
    throw new Error("no sensor");
  };
  assert.deepEqual(await piHealth({ read, run: async () => { throw new Error("not installed"); } }), ["hardware_unknown"]);
  assert.deepEqual(await piHealth({ read: async () => { throw Object.assign(new Error("not found"), { code: "ENOENT" }); } }), []);
});

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function piHealth({ read = readFile, run = exec } = {}) {
  let model;
  try {
    model = await read("/proc/device-tree/model", "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    return ["hardware_unknown"];
  }
  if (!model.includes("Raspberry Pi")) return [];
  const issues = [];
  let unavailable = false;
  try {
    const raw = (await read("/sys/class/thermal/thermal_zone0/temp", "utf8")).trim();
    const temp = Number(raw);
    if (!raw || !Number.isFinite(temp)) unavailable = true;
    else if (temp >= 80_000) issues.push("temperature_high");
  } catch {
    unavailable = true;
  }
  try {
    const { stdout } = await run("vcgencmd", ["get_throttled"], { timeout: 3000 });
    const match = /^throttled=0x([0-9a-f]+)\s*$/i.exec(stdout);
    if (!match) unavailable = true;
    else if (Number.parseInt(match[1], 16) & 1) issues.push("power_low");
  } catch {
    unavailable = true;
  }
  if (unavailable) issues.push("hardware_unknown");
  return issues;
}

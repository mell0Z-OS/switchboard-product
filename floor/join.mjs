#!/usr/bin/env node
// Join a hub with the short-lived code from the Staff page. Writes this
// machine's floor config and token, then the floor service can start.
//
//   join.mjs --hub http://<hub>:7420 --code <code> [--name <floor name>]
//
// The floor's name defaults to this machine's hostname.

import { chmod, mkdir, writeFile, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join as joinPath } from "node:path";
import { pathToFileURL } from "node:url";

export function floorName(raw) {
  const name = String(raw || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "").slice(0, 32);
  if (!name || name === "subcontractors") throw new Error("pick a floor name with --name (letters, digits, - or _)");
  return name;
}

// Swap the code for this floor's token and write its config. Returns the config path.
export async function join({ hub, code, name, home, fetchImpl = fetch }) {
  const base = new URL(hub);
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("--hub must be an http(s) address");
  const floor = floorName(name || hostname());
  let res;
  try {
    res = await fetchImpl(new URL("/api/floor/join", base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: floor }),
    });
  } catch (err) {
    throw new Error(`could not reach the hub at ${base.origin} (${err.cause?.code || err.message})`);
  }
  if (res.status === 401) throw new Error("that code is wrong, used or expired; ask the owner for a new line from the Staff page");
  if (res.status === 409) throw new Error(`the hub already has a floor named ${floor}; join with a different --name, or ask the owner to re-enrol it on the hub (switchboard-hub floor add ${floor})`);
  if (res.status === 429) throw new Error("too many wrong codes; wait ten minutes");
  if (!res.ok) throw new Error(`the hub answered ${res.status}`);
  const out = await res.json();
  if (typeof out.token !== "string" || out.floor !== floor) throw new Error("the hub's answer was not understood");

  const dir = joinPath(home, ".config", "switchboard");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tokenFile = joinPath(dir, "token");
  await writeFile(tokenFile, `${out.token}\n`, { mode: 0o600 });
  await chmod(tokenFile, 0o600);
  const configFile = joinPath(dir, "floor.json");
  let keep = {};
  try {
    keep = JSON.parse(await readFile(configFile, "utf8"));
  } catch { /* new floor */ }
  const config = {
    ...keep,
    machine: floor,
    endpoint: new URL("/api/report", base).toString(),
    tokenFile,
    stateFile: joinPath(home, ".local", "state", "switchboard", "floor.json"),
  };
  await mkdir(dirname(config.stateFile), { recursive: true });
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return { floor, configFile };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const hub = arg("--hub");
  const code = arg("--code");
  if (!hub || !code) {
    console.error("usage: switchboard-floor join --hub http://<hub>:7420 --code <code> [--name <floor name>]");
    process.exit(2);
  }
  join({ hub, code, name: arg("--name"), home: process.env.HOME })
    .then(({ floor, configFile }) => console.log(`Joined as floor ${floor}. Config: ${configFile}`))
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}

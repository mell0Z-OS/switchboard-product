// The address other machines and the app window use to reach this hub.
//
// The installer writes it to /etc/switchboard/hub-url. A hub set up by hand may not have
// that file, so fall back to the address the hub listens on (SWITCHBOARD_HOST in hub.env):
// a hub told to listen on its LAN address only does not answer on localhost.
// packaging/files/switchboard-open follows the same rule in shell.

import { readFileSync } from "node:fs";

const read = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

/** Values from a KEY=value file such as hub.env; later lines win. */
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Pure: the hub's address from the hub-url file's text and the hub.env values. */
export function hubAddressFrom({ hubUrl = "", env = {} } = {}) {
  const given = hubUrl.trim().replace(/\/+$/, "");
  if (given) return given;
  let host = (env.SWITCHBOARD_HOST || "").trim();
  if (!host || host === "0.0.0.0" || host === "::") host = "localhost";
  else if (host.includes(":")) host = `[${host}]`;
  return `http://${host}:${(env.SWITCHBOARD_PORT || "").trim() || 7420}`;
}

/** The hub's address on this machine. */
export function hubAddress(etc = process.env.SWITCHBOARD_ETC || "/etc/switchboard") {
  const fromFile = parseEnvFile(read(`${etc}/hub.env`));
  // The service's own environment (systemd loads hub.env) wins over the file.
  const env = { ...fromFile };
  for (const k of ["SWITCHBOARD_HOST", "SWITCHBOARD_PORT"]) if (process.env[k]) env[k] = process.env[k];
  return hubAddressFrom({ hubUrl: read(`${etc}/hub-url`), env });
}

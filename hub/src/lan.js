// First look at the tenant's network, from the hub, on the hub.
//
// It reads the neighbour table and, when avahi is installed, multicast DNS.
// It then tries port 7420 on those neighbours only, to notice a second hub.
// It does not scan the subnet. Names and addresses stay on the hub.

import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";

const exec = promisify(execFile);
const V4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function isV4(ip) {
  if (!V4.test(ip || "")) return false;
  return ip.split(".").every((n) => Number(n) <= 255);
}

const clip = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) : "");

// One neighbour, already gathered. gateway is this hub's default route.
export function classifyDevice({ ip, name, services = [], port7420 = false, gateway }) {
  const n = (name || "").toLowerCase();
  const svc = new Set(services.map((s) => String(s).toLowerCase()));
  if (port7420 || n === "switchboard" || n.startsWith("switchboard.")) return "other_hub";
  if (ip && ip === gateway) return "router";
  if (svc.has("_ipp._tcp") || svc.has("_printer._tcp") || svc.has("_pdl-datastream._tcp") || /printer|\bprint\b/.test(n)) return "printer";
  if (svc.has("_raop._tcp") || /sonos|homepod/.test(n)) return "speaker";
  if (svc.has("_googlecast._tcp") || svc.has("_airplay._tcp") || /roku|chromecast|apple-?tv|fire-?tv|smart-?tv/.test(n)) return "media";
  if (/iphone|android|pixel|galaxy/.test(n) || svc.has("_companion-link._tcp")) return "phone";
  if (/ipad|\btablet\b/.test(n)) return "tablet";
  if (/nas|synology|qnap|truenas/.test(n)) return "storage";
  if (svc.has("_ssh._tcp") || svc.has("_workstation._tcp") || svc.has("_sftp-ssh._tcp") || svc.has("_rdp._tcp") || svc.has("_rfb._tcp")) return "computer";
  if (svc.has("_smb._tcp") && svc.has("_device-info._tcp")) return "computer";
  if (svc.has("_smb._tcp") || svc.has("_afpovertcp._tcp")) return "storage";
  return "unknown";
}

// Merge neighbours, mDNS records and 7420 probes into one list. The hub itself
// is left out. At most 64 devices, so a noisy network cannot fill the database.
export function devicesFrom({ self, gateway, neighbors = [], services = [], open7420 = [] } = {}) {
  const byIp = new Map();
  const touch = (ip) => {
    if (!isV4(ip) || ip === self) return null;
    let row = byIp.get(ip);
    if (!row) {
      row = { ip, name: null, services: [], port7420: false };
      byIp.set(ip, row);
    }
    return row;
  };
  for (const n of neighbors) {
    const row = touch(n.ip);
    if (!row) continue;
  }
  for (const s of services) {
    const row = touch(s.ip);
    if (!row) continue;
    if (s.type) row.services.push(String(s.type).toLowerCase());
    const name = clip(s.name);
    if (name && !row.name) row.name = name;
  }
  for (const ip of open7420) {
    const row = touch(ip);
    if (row) row.port7420 = true;
  }
  if (isV4(gateway) && gateway !== self) touch(gateway);
  return [...byIp.values()].slice(0, 64).map((row) => ({
    ip: row.ip,
    name: row.name,
    type: classifyDevice({ ...row, gateway }),
  }));
}

function ownAddress(addrJson) {
  let list;
  try {
    list = JSON.parse(addrJson);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  for (const iface of list) {
    for (const a of iface.addr_info || []) {
      if (a.family === "inet" && a.scope === "global" && isV4(a.local)) return a.local;
    }
  }
  return null;
}

function gatewayOf(routeJson) {
  let list;
  try {
    list = JSON.parse(routeJson);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const def = list.find((r) => r.dst === "default" && isV4(r.gateway));
  return def?.gateway || null;
}

const ALIVE = new Set(["REACHABLE", "STALE", "DELAY", "PROBE", "PERMANENT"]);

function neighborsOf(neighJson) {
  let list;
  try {
    list = JSON.parse(neighJson);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const n of list) {
    const state = Array.isArray(n.state) ? n.state : [];
    if (!state.some((s) => ALIVE.has(s))) continue;
    if (isV4(n.dst)) out.push({ ip: n.dst });
  }
  return out;
}

// avahi-browse -artpk -t lines: =;iface;proto;name;type;domain;host;ip;port;txt
function servicesOf(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    if (!line.startsWith("=")) continue;
    const p = line.split(";");
    const ip = p[7];
    if (!isV4(ip)) continue;
    out.push({ ip, name: p[3] || "", type: (p[4] || "").toLowerCase() });
  }
  return out;
}

async function defaultRun(cmd, args, timeout) {
  try {
    const { stdout } = await exec(cmd, args, { timeout, maxBuffer: 1_000_000 });
    return { ok: true, output: stdout };
  } catch (err) {
    return { ok: false, output: err.stdout || "" };
  }
}

function defaultProbe(ip, port, ms) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: ip, port, timeout: ms });
    const done = (open) => {
      sock.destroy();
      resolve(open);
    };
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

// { address, gateway, devices, scanLimited, mdns }.
// run(cmd, args, timeoutMs) and probe(ip, port, ms) stand in for the OS in tests.
export async function observeLan({ run = defaultRun, probe = defaultProbe, probeMs = 300, maxProbe = 32, discovery = true } = {}) {
  const [addr, route, neigh, browse] = await Promise.all([
    run("ip", ["-json", "addr"], 3000),
    run("ip", ["-json", "route"], 3000),
    discovery ? run("ip", ["-json", "neigh"], 3000) : null,
    discovery ? run("avahi-browse", ["-artpk", "-t"], 5000) : null,
  ]);
  if (!discovery) {
    return {
      address: addr.ok ? ownAddress(addr.output) : null,
      gateway: route.ok ? gatewayOf(route.output) : null,
      scanLimited: !addr.ok || !route.ok,
      networkError: !addr.ok || !route.ok,
      mdns: true,
      devices: [],
      discovery: false,
    };
  }
  const scanLimited = !addr.ok || !neigh.ok;
  const address = addr.ok ? ownAddress(addr.output) : null;
  const gateway = route.ok ? gatewayOf(route.output) : null;
  const neighbors = neigh.ok ? neighborsOf(neigh.output) : [];
  const mdns = browse.ok;
  const services = mdns ? servicesOf(browse.output) : [];
  const candidates = [];
  const seen = new Set();
  for (const n of [...neighbors, ...services]) {
    if (!n.ip || n.ip === address || n.ip === gateway || seen.has(n.ip)) continue;
    seen.add(n.ip);
    candidates.push(n.ip);
    if (candidates.length >= maxProbe) break;
  }
  const opened = [];
  for (let i = 0; i < candidates.length; i += 8) {
    const batch = candidates.slice(i, i + 8);
    const hits = await Promise.all(batch.map(async (ip) => ((await probe(ip, 7420, probeMs)) ? ip : null)));
    opened.push(...hits.filter(Boolean));
  }
  return {
    address,
    gateway,
    scanLimited,
    networkError: !addr.ok || !route.ok,
    mdns,
    devices: devicesFrom({ self: address, gateway, neighbors, services, open7420: opened }),
  };
}

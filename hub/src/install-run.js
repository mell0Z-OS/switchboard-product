// The initial installation run. It starts the first time the hub process
// comes up, walks a fixed order of events, and keeps the result in the hub
// database. Two passes over the network, then it stops looking: this is not
// a continuous scan.
//
// Order, once each becomes true:
//   power → link → scan → reach → ready → enrol → owner → complete
// reach waits until the provider answers. ready means the wizard can be used.
// complete needs an owner and no blocking issue. A later blocking issue (a
// second hub, a full disk) steps the phase back, and mail starts again.

import { blockingIssues, DEVICE_TYPES, ISSUES, PHASES, sanitizeInstall } from "../../shared/install-report.js";

const KEY = "install_run";
const RESCAN_MS = 45_000;
const DISK_LOW = 1024 ** 3;
const CLOCK_FLOOR = Date.parse("2024-01-01T00:00:00Z");

const empty = () => ({
  events: [],
  passes: 0,
  scannedAt: 0,
  address: null,
  gateway: null,
  networkError: false,
  devices: [],
  scanLimited: false,
  mdns: true,
  discovery: true,
  enrolled: false,
  owner: false,
  issues: [],
  phase: "power",
});

export class InstallRun {
  constructor(db, { clock = Date.now } = {}) {
    this.clock = clock;
    this.q = {
      get: db.prepare("SELECT value FROM meta WHERE key = ?"),
      put: db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
    };
  }

  #load() {
    const raw = this.q.get.get(KEY)?.value;
    if (!raw) return empty();
    try {
      const saved = JSON.parse(raw);
      return {
        ...empty(),
        ...saved,
        events: Array.isArray(saved.events) ? saved.events : [],
        devices: Array.isArray(saved.devices) ? saved.devices : [],
        issues: Array.isArray(saved.issues) ? saved.issues.filter((code) => ISSUES[code]) : [],
      };
    } catch {
      return empty();
    }
  }

  #save(state) {
    this.q.put.run(KEY, JSON.stringify(state));
  }

  #see(state, phase, at) {
    if (!PHASES.includes(phase)) return;
    if (!state.events.some((e) => e.phase === phase)) state.events.push({ phase, at });
  }

  #phase(state, issues) {
    const seen = new Set(state.events.map((e) => e.phase));
    let phase = "power";
    for (const name of PHASES) {
      if (name === "complete") continue;
      if (seen.has(name)) phase = name;
    }
    if (state.owner && seen.has("owner") && blockingIssues(issues).length === 0) return "complete";
    return phase;
  }

  #apply(state, issues, at) {
    state.issues = issues;
    if (this.#phase(state, issues) === "complete") this.#see(state, "complete", at);
    state.phase = this.#phase(state, issues);
    this.#save(state);
  }

  #issues({ address, gateway, provider, diskFree, setup, otherHub, state, hardware }) {
    const issues = [];
    const add = (code) => {
      if (ISSUES[code] && !issues.includes(code)) issues.push(code);
    };
    if (state.networkError) add("network_check_failed");
    else if (!address) add("no_link");
    else if (!gateway) add("no_gateway");
    if (this.clock() < CLOCK_FLOOR || provider === "clock_off") add("clock_off");
    if (typeof diskFree === "number" && diskFree < DISK_LOW) add("disk_low");
    if (provider === "unreachable") add("provider_unreachable");
    if (provider === "dns_error") add("dns_error");
    for (const code of hardware || []) {
      if (["temperature_high", "power_low", "hardware_unknown"].includes(code)) add(code);
    }
    if (otherHub || state.devices.some((d) => d.type === "other_hub")) add("second_hub");
    if (!state.owner && setup?.expired) add("setup_expired");
    if (!state.owner && setup?.missing) add("setup_missing");
    if (state.passes > 0 && state.scanLimited) add("scan_limited");
    if (state.passes > 0 && state.mdns === false) add("mdns_quiet");
    const hasComputer = state.devices.some((d) => d.type === "computer" || d.type === "tablet");
    if (state.passes >= 2 && state.discovery && !hasComputer) add("no_computer");
    return issues;
  }

  // Flags the wizard learns immediately, without waiting for the next look.
  mark({ enrolled, owner } = {}) {
    const state = this.#load();
    const at = this.clock();
    if (enrolled) state.enrolled = true;
    if (owner) state.owner = true;
    if (state.enrolled) this.#see(state, "enrol", at);
    if (state.owner) this.#see(state, "owner", at);
    this.#apply(state, state.issues, at);
    return this.view();
  }

  // What the setup wizard shows. Names and addresses stay here.
  view() {
    const state = this.#load();
    const events = PHASES.filter((name) => state.events.some((e) => e.phase === name) && (name !== "complete" || state.phase === "complete"));
    return {
      phase: state.phase || "power",
      events,
      issues: state.issues.map((code) => ({ code, text: ISSUES[code].text })),
      devices: state.devices.map((d) => ({ type: d.type, name: d.name || null, ip: d.ip })),
      complete: state.phase === "complete",
    };
  }

  #counts(devices) {
    const counts = {};
    for (const type of DEVICE_TYPES) counts[type] = 0;
    for (const d of devices) if (counts[d.type] !== undefined) counts[d.type] += 1;
    return counts;
  }

  // What may leave the site. sanitizeInstall drops anything else.
  report() {
    const state = this.#load();
    return sanitizeInstall({
      phase: PHASES.includes(state.phase) ? state.phase : "power",
      setupComplete: state.phase === "complete",
      issues: state.issues,
      counts: this.#counts(state.devices),
    });
  }

  // observe() -> { address, gateway, devices, scanLimited, mdns }
  // reach() -> "ok" | "unreachable" | "skipped" | "clock_off"
  // diskFree() -> bytes free, or null
  // owner() / enrolled() -> booleans
  // setup() -> { expired, missing }
  async tick({ observe, reach, diskFree, hardware, owner, enrolled, setup } = {}) {
    const state = this.#load();
    const at = this.clock();
    this.#see(state, "power", at);
    if (enrolled?.()) state.enrolled = true;
    if (owner?.()) state.owner = true;

    let obs = null;
    const wantScan = state.passes < 2 && (state.passes === 0 || at - state.scannedAt >= RESCAN_MS);
    if (observe) {
      try {
        obs = await observe({ discovery: wantScan });
      } catch {
        obs = { address: null, gateway: null, networkError: true };
      }
    }
    if (obs) {
      state.address = obs.address || null;
      state.gateway = obs.gateway || null;
      state.networkError = Boolean(obs.networkError);
    }
    const address = state.address;
    const gateway = state.gateway;
    if (address) this.#see(state, "link", at);
    if (wantScan && obs?.address) {
      state.devices = Array.isArray(obs.devices) ? obs.devices.slice(0, 64) : [];
      state.scanLimited = Boolean(obs.scanLimited);
      state.mdns = obs.mdns !== false;
      state.discovery = obs.discovery !== false;
      state.passes += 1;
      state.scannedAt = at;
      this.#see(state, "scan", at);
    }

    let provider = "skipped";
    if (reach && address) {
      try {
        provider = await reach();
      } catch {
        provider = "unreachable";
      }
      if (provider === "ok" || provider === "clock_off") this.#see(state, "reach", at);
    }
    let free = null;
    if (diskFree) {
      try {
        free = await diskFree();
      } catch {
        free = null;
      }
    }
    let health = [];
    if (hardware) {
      try {
        health = await hardware();
      } catch {
        health = ["hardware_unknown"];
      }
    }
    const issues = this.#issues({
      address,
      gateway,
      provider,
      diskFree: free,
      setup: setup?.() || {},
      otherHub: false,
      state,
      hardware: health,
    });
    const scanned = state.events.some((e) => e.phase === "scan");
    const reached = state.events.some((e) => e.phase === "reach") || provider === "skipped";
    if (scanned && reached && (provider === "ok" || provider === "skipped")) this.#see(state, "ready", at);
    if (state.enrolled) this.#see(state, "enrol", at);
    if (state.owner) this.#see(state, "owner", at);
    this.#apply(state, issues, at);
    return { local: this.view(), public: this.report() };
  }
}

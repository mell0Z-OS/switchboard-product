// The hub's screen feed: what the three OLEDs show, made from state the hub
// already holds.
//
// The registry keeps only the latest snapshot of each agent, not a history, so
// nothing here can be read straight off a table. DisplayFeed remembers the
// previous snapshot and turns the differences into events: a task started, a
// failure, a failure cleared. Events live in a small in-memory ring. After a
// hub restart the feed seeds itself again from the current state and says
// nothing about it, which is what the screens want (they redraw from the
// snapshot). Nothing is stored and nothing leaves the site.
//
// The screen service asks for view(since) every couple of seconds; each call
// refreshes first, so the feed only does work while someone is watching.
//
// The body lists fields one by one instead of passing objects through: the
// install view also carries device names and addresses, and none of that may
// reach the glass. Only names the owner already sees on the Staff page, task
// titles and the first line of a failed order go out, and never a credential.

import { ISSUES } from "../../shared/install-report.js";
import { faceRows } from "../public/face.js";

// A floor that has not reported for this long is "quiet". Laptops that sleep
// land here, so it is a notice and never a failure.
const FLOOR_QUIET_MS = 120_000;
// A stop or start-over order this recent explains an agent stopping.
const ORDER_WINDOW_MS = 120_000;
// Only an order that was actually sent on can explain a stop. One held for the
// owner's sign-off (pending) or refused (declined) never reached the floor, so
// an agent that stops meanwhile did so on its own.
const SENT_STATES = new Set(["queued", "acked", "done", "failed"]);
// A failed work order counts toward the strip's F for this long. Longer than
// its warning card stays up, so the count outlives the card. The same hour is
// how far back the registry is asked for failed orders.
const COMMAND_FAILED_MS = 3_600_000;
// Square B has 21 columns; a failure reason is one line of that, clipped.
const REASON_MAX = 60;
// Hardware warnings are not "blocking" setup, but a hot or underpowered hub
// is exactly what the person in the closet needs to see.
const ALWAYS_FAILURES = new Set(["temperature_high", "power_low"]);

const STOPPED = "agent_stopped:";
const INSTALL = "install_issue:";

const isFailureCode = (code) => ISSUES[code]?.blocking === true || ALWAYS_FAILURES.has(code);

// The first line of a work order's output, short enough for the glass.
function firstLine(output) {
  return String(output ?? "").trim().split(/\r?\n/)[0].trim().slice(0, REASON_MAX);
}

export class DisplayFeed {
  #registry;
  #auth;
  #install;
  #site;
  #profiles;
  #version;
  #clock;
  #size;
  #seeded = false;
  #seq = 0;
  #ring = [];
  // The previous snapshot, as maps the next refresh compares against.
  #statuses = new Map(); // agent id -> status
  #assignments = new Map(); // "agentId|assignmentId" -> status
  #failedOrders = new Set(); // work order ids already seen failed
  // When each work order failure was noticed, for the strip's count. Kept
  // apart from the ring, which caps how many events it holds, not how old.
  #failedAt = [];
  // Failures that stay up until they clear, by "agent_stopped:<agentId>" or
  // "install_issue:<code>". The values are the entries view() lists.
  #active = new Map();
  // What the last refresh read, for the parts of view() that are not events.
  #latest = { agents: [], floors: [], install: null };

  constructor({ registry, auth, install, site, profiles = null, version, clock = Date.now, size = 100 }) {
    this.#registry = registry;
    this.#auth = auth;
    this.#install = install;
    this.#site = site;
    // Only for the emblems the owner has chosen. Without it every agent still
    // has the face generated from its id, which is better on a device that
    // must keep showing than refusing to draw at all.
    this.#profiles = profiles;
    this.#version = version;
    this.#clock = clock;
    this.#size = size;
  }

  // Compare the hub's state with the last refresh and append what changed.
  // The first call only records the state: whatever was already true when the
  // hub started is not news.
  refresh(now = this.#clock()) {
    const { agents } = this.#registry.agents(now);
    const { commands } = this.#registry.history(now);
    // Not from history(): that is the latest 50 orders by creation, and an
    // order acked and then pushed out of it can still fail.
    const failed = this.#registry.failedSince(now - COMMAND_FAILED_MS, now);
    this.#latest = { agents, floors: this.#auth.floors(), install: this.#install.view() };
    this.#diffAgents(agents, commands, now);
    this.#diffOrders(failed, now);
    this.#diffInstall(this.#latest.install, now);
    this.#seeded = true;
  }

  // The body of GET /api/display. `since` is a cursor, not the last seq seen:
  // callers pass back the `next` they were given, and get every event with
  // seq >= since. next is one past the newest seq, so the next call starts at
  // the first event nobody has been handed yet. (Filtering with > would drop
  // exactly that event.) Anything that is not a number reads as "from the start".
  view(since = 0, now = this.#clock()) {
    this.refresh(now);
    const from = Number.isFinite(Number(since)) ? Number(since) : 0;
    const { agents, floors, install } = this.#latest;
    const faces = this.#profiles?.faces() ?? new Map();

    const quiet = floors.filter((f) => f.revokedAt == null && f.lastReport != null && now - f.lastReport >= FLOOR_QUIET_MS);
    const notices = [
      ...quiet.map((f) => ({ sub: "floor_quiet", machine: f.id, since: f.lastReport })),
      ...agents.filter((a) => a.status === "unknown").map((a) => ({ sub: "agent_unknown", agent: a.name, machine: a.machine })),
      ...install.issues.filter((i) => !isFailureCode(i.code)).map((i) => ({ sub: i.code, text: i.text })),
    ];

    // An offline agent's last snapshot is stale: a laptop that slept mid-task
    // would otherwise show busy until it next reports.
    let busy = 0;
    let idle = 0;
    for (const a of agents) {
      if (a.presence === "offline") continue;
      for (const s of a.assignments) {
        if (s.status === "busy") busy += 1;
        else idle += 1;
      }
    }

    const events = this.#ring.filter((e) => e.seq >= from).map((e) => ({ ...e }));
    return {
      site: this.#site.name() ?? null,
      version: this.#version,
      install: {
        phase: install.phase,
        events: [...install.events],
        issues: install.issues.map(({ code, text }) => ({ code, text })),
        devices: install.devices.length,
        complete: install.complete,
      },
      counts: {
        busy,
        idle,
        failures: this.#active.size + this.#failedAt.length,
        unknown: agents.filter((a) => a.status === "unknown").length,
        floors: floors.filter((f) => f.revokedAt == null).length,
        floorsQuiet: quiet.length,
      },
      active: [...this.#active.values()].map((e) => ({ ...e })),
      // Square B's cards. Offline agents stay in the list: the screens leave them out themselves.
      // `since` is when the assignment's status last changed, so for a busy one it is how long it has been busy.
      agents: agents.map((a) => ({
        name: a.name,
        machine: a.machine,
        status: a.status,
        presence: a.presence,
        // The pixels, not the name of an emblem: the device stamps what it is
        // given, so the icon on the glass and the icon on the panel are the
        // same drawing worked out once, here.
        face: faceRows(a.id, faces.get(a.id) ?? null),
        assignments: a.assignments.map((s) => ({ title: s.title, status: s.status, since: s.updatedAt ?? null })),
      })),
      notices,
      events,
      next: this.#seq + 1,
    };
  }

  // Events are only appended after the seeding pass, so the first event is
  // seq 1 and a restart never replays old news.
  #emit(kind, fields, now) {
    if (!this.#seeded) return;
    if (fields.sub === "command_failed") this.#failedAt.push(now);
    this.#ring.push({ seq: ++this.#seq, at: now, kind, ...fields });
    if (this.#ring.length > this.#size) this.#ring.splice(0, this.#ring.length - this.#size);
  }

  // A failure that stays up: listed in `active` until #clear().
  #fail(key, fields, now) {
    this.#active.set(key, { kind: "failure", ...fields, since: now });
    this.#emit("failure", fields, now);
  }

  #clear(key, now) {
    // What is left once kind, reason and since are set aside says who it was.
    const { kind, reason, since, ...who } = this.#active.get(key);
    this.#active.delete(key);
    this.#emit("cleared", who, now);
  }

  #diffAgents(agents, commands, now) {
    const statuses = new Map();
    const assignments = new Map();
    for (const a of agents) {
      const before = this.#statuses.get(a.id);
      const key = STOPPED + a.id;

      // A stop the owner asked for is not a failure. The order is checked now,
      // not when it was given: the floor takes a report or two to act on it.
      if (before === "running" && a.status === "stopped") {
        const ordered = commands.some(
          (c) =>
            (c.action === "stop" || c.action === "restart") &&
            SENT_STATES.has(c.state) &&
            c.agentId === a.id &&
            c.createdAt >= now - ORDER_WINDOW_MS,
        );
        if (!ordered) this.#fail(key, { sub: "agent_stopped", agent: a.name, machine: a.machine, reason: "stopped on its own" }, now);
      }
      if (a.status === "running" && this.#active.has(key)) this.#clear(key, now);

      // Agents without sessions (systemd services) have no busy edge, so
      // starting up is their "task".
      if ((before === "stopped" || before === "unknown") && a.status === "running" && a.assignments.length === 0) {
        this.#emit("task_started", { agent: a.name, machine: a.machine, task: a.detail || "" }, now);
      }

      for (const s of a.assignments) {
        const id = `${a.id}|${s.id}`;
        // A new id that is already busy counts, as does idle to busy.
        if (s.status === "busy" && this.#assignments.get(id) !== "busy") {
          this.#emit("task_started", { agent: a.name, machine: a.machine, task: s.title }, now);
        }
        assignments.set(id, s.status);
      }
      statuses.set(a.id, a.status);
    }

    // An agent that left the registry has nothing left to be stopped.
    for (const key of [...this.#active.keys()]) {
      if (key.startsWith(STOPPED) && !statuses.has(key.slice(STOPPED.length))) this.#clear(key, now);
    }
    this.#statuses = statuses;
    this.#assignments = assignments;
  }

  // A work order that ended failed, including the registry's expiry of an
  // order the floor acked and never answered. It is one-off: it fires once and
  // is never "active". `orders` are the failed ones from the last hour, in any
  // order; they are emitted oldest first, by when they finished and then by
  // when they were made, so the newest failure of an agent is the last event.
  // The set is rebuilt each time, so it drops ids that are an hour old.
  #diffOrders(orders, now) {
    // Inclusive at the edge, like the 2-minute order window.
    this.#failedAt = this.#failedAt.filter((at) => at >= now - COMMAND_FAILED_MS);
    const failed = new Set();
    const oldestFirst = [...orders].sort((a, b) => a.finishedAt - b.finishedAt || a.createdAt - b.createdAt);
    for (const c of oldestFirst) {
      failed.add(c.id);
      if (this.#failedOrders.has(c.id)) continue;
      this.#emit(
        "failure",
        { sub: "command_failed", agent: c.agentName, machine: c.machine ?? String(c.agentId).split("/")[0], action: c.action, reason: firstLine(c.output) },
        now,
      );
    }
    this.#failedOrders = failed;
  }

  // Blocking install issues (and a hot or underpowered hub) are failures while
  // listed. The rest are notices, worked out in view().
  #diffInstall(install, now) {
    const listed = new Set();
    for (const issue of install.issues) {
      if (!isFailureCode(issue.code)) continue;
      listed.add(issue.code);
      const key = INSTALL + issue.code;
      if (!this.#active.has(key)) this.#fail(key, { sub: "install_issue", code: issue.code, reason: issue.text }, now);
    }
    for (const key of [...this.#active.keys()]) {
      if (key.startsWith(INSTALL) && !listed.has(key.slice(INSTALL.length))) this.#clear(key, now);
    }
  }
}

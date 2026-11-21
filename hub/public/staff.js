// Turns what the hub reports (agents, floors, commands) into what the Staff
// page shows, in the product's wording. No DOM in here, so it is tested on Node.
//
// Wording: an agent is a member of staff, a machine is a floor, a command is a
// work order, a live session is an assignment. States are Busy, Available and
// Out. ("On a schedule" arrives with scheduled routines.) Things that fail the
// staff test are equipment; things nobody has decided about are "to review".

export const STATES = {
  Busy: { pill: "ms-pill--run", glyph: "ms-glyph--ring" },
  Available: { pill: "ms-pill--ok", glyph: "ms-glyph--disc" },
  Out: { pill: "ms-pill--off", glyph: "ms-glyph--hollow" },
  "On a schedule": { pill: "ms-pill--off", glyph: "ms-glyph--dashed" },
};

// The hub's own floor for off-site staff (hub/src/connectors.js).
export const SUBCONTRACTORS = "subcontractors";

const DAY_MS = 24 * 3600_000;

// "3s", "12m", "4h", "2d". Never negative.
export function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

// "in 2h (06:00)", "in 40s"; a time already past reads "now".
export function whenNext(at, now) {
  if (at <= now) return "now";
  const clock = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return at - now < 60 * 60_000 ? `in ${span(at - now)}` : `in ${span(at - now)} (${clock})`;
}

export function initials(name) {
  const words = String(name || "").trim().split(/[\s._-]+/).filter(Boolean);
  if (!words.length) return "?";
  const letters = words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0];
  return letters.toUpperCase();
}

function job(a, now) {
  const meta = [];
  if (a.startedAt) meta.push(`started ${span(now - a.startedAt)} ago`);
  meta.push(a.status === "busy" ? "working now" : a.updatedAt ? `idle ${span(now - a.updatedAt)}` : "idle");
  return { id: a.id, title: a.title, busy: a.status === "busy", meta: meta.join(" · "), where: a.where || "" };
}

export function staffMember(agent, now) {
  const offline = agent.presence === "offline";
  const jobs = offline ? [] : (agent.assignments || []).map((a) => job(a, now));
  const working = jobs.filter((j) => j.busy).length;
  let state = "Out";
  let task = "Not checking in.";
  const sched = agent.schedule;
  if (!offline && sched && agent.source !== "routine") {
    // A service a timer starts: busy during a run, otherwise waiting for the next.
    if (agent.status === "running") {
      state = "Busy";
      task = "Doing its scheduled run now.";
    } else {
      state = "On a schedule";
      task = sched.next ? `Next run ${whenNext(sched.next, now)}.` : "No run scheduled.";
      if (sched.last) task += ` Last ran ${span(now - sched.last)} ago.`;
    }
  } else if (!offline && agent.source === "claude-agent") {
    // A Claude Code subagent: on call whenever its floor is, brought in by a session.
    state = "Available";
    task = ["On call through Claude Code.", agent.detail].filter(Boolean).join(" ");
  } else if (!offline && agent.source === "routine") {
    state = "On a schedule";
    task = agent.currentTask || "Runs on its own schedule. Instructions start a run.";
  } else if (!offline) {
    if (agent.status === "running") {
      state = agent.currentTask || working ? "Busy" : "Available";
      if (jobs.length) {
        const n = `${jobs.length} ${jobs.length === 1 ? "assignment" : "assignments"}`;
        task = working ? `Working on ${working} of ${n}.` : `${n} open, none being worked on right now.`;
        if (jobs.length === 1 && working) task = "Working on 1 assignment.";
      } else {
        task = agent.currentTask || "Ready for instructions.";
      }
    } else {
      task = agent.status === "stopped" ? "Stopped." : "The floor cannot tell whether they are working.";
    }
  }
  const age = span(now - agent.lastSeen);
  return {
    id: agent.id,
    name: agent.displayName || agent.name,
    reportedAs: agent.name,
    title: agent.title || "",
    department: agent.department || "",
    role: [agent.title, agent.department].filter(Boolean).join(" · "),
    jobs,
    // What this floor can carry out for them. No list from the floor means it did not say: offer everything.
    canDirect: !agent.can || agent.can.includes("direct"),
    canStop: !agent.can || agent.can.includes("stop"),
    canRestart: !agent.can || agent.can.includes("restart"),
    floor: agent.machine,
    state,
    task,
    out: state === "Out",
    notCheckingIn: offline,
    checkin: agent.source === "routine" ? "reached through claude.ai" : agent.presence === "online" ? `checked in ${age} ago` : `last checked in ${age} ago`,
    silentFor: age,
    version: agent.version,
    workspaceUrl: agent.playgroundUrl,
    workspaceLabel: agent.source === "routine" ? "Open last run" : "Open workspace",
    logs: agent.logs || [],
    ...STATES[state],
  };
}

// Equipment has a condition, not a state: it does not take instructions.
export function equipmentItem(agent, now) {
  const cond = agent.presence === "offline"
    ? { cond: "Not reporting", pill: "ms-pill--off", glyph: "ms-glyph--hollow" }
    : agent.schedule && agent.status !== "running"
      ? { cond: "On a schedule", pill: "ms-pill--off", glyph: "ms-glyph--dashed" }
    : agent.status === "running"
      ? { cond: "Running", pill: "ms-pill--ok", glyph: "ms-glyph--disc" }
      : agent.status === "stopped"
        ? { cond: "Stopped", pill: "ms-pill--off", glyph: "ms-glyph--hollow" }
        : { cond: "Not known", pill: "ms-pill--off", glyph: "ms-glyph--dashed" };
  return {
    id: agent.id,
    name: agent.displayName || agent.name,
    reportedAs: agent.name,
    what: [agent.note || agent.detail || "", agent.schedule?.next && agent.status !== "running" ? `next run ${whenNext(agent.schedule.next, now)}` : null]
      .filter(Boolean).join(" · "),
    where: agent.machine,
    kind: agent.kind,
    ...cond,
  };
}

const FLOOR_STATES = {
  online: { status: "Open", pill: "ms-pill--ok", glyph: "ms-glyph--disc" },
  stale: { status: "Quiet", pill: "ms-pill--warn", glyph: "ms-glyph--half" },
  offline: { status: "Closed", pill: "ms-pill--off", glyph: "ms-glyph--hollow" },
};

const ORDER_ACTIONS = {
  direct: { label: "Instructions", to: true, failed: "did not take the instructions" },
  restart: { label: "Start over", to: false, failed: "did not start over" },
  stop: { label: "Pull off the job", to: false, failed: "was not pulled off the job" },
  broadcast: { label: "All-staff memo", to: true, failed: "did not get the all-staff memo" },
};

const ORDER_STATES = {
  queued: { state: "Waiting", pill: "ms-pill--off", glyph: "ms-glyph--dashed", mark: "" },
  acked: { state: "In progress", pill: "ms-pill--run", glyph: "ms-glyph--ring", mark: "" },
  done: { state: "Done", pill: "ms-pill--ok", glyph: "ms-glyph--check", mark: "✓" },
  failed: { state: "Not done", pill: "ms-pill--fail ms-pill--solid", glyph: "ms-glyph--x", mark: "×" },
  pending: { state: "Sign-off", pill: "ms-pill--warn ms-pill--solid", glyph: "ms-glyph--bang", mark: "!" },
  declined: { state: "Declined", pill: "ms-pill--off", glyph: "ms-glyph--hollow", mark: "" },
};

// "Sam wants to …" on a sign-off.
const WANTS = {
  direct: (name) => `give ${name} instructions`,
  restart: (name) => `start ${name} over`,
  stop: (name) => `pull ${name} off the job`,
  broadcast: (name, n) => `send an all-staff memo to ${n} staff`,
};

export function workOrder(command, now) {
  const action = ORDER_ACTIONS[command.action] || { label: command.action, to: false, failed: "did not finish" };
  const meta = [command.sentByName || command.sentBy, `${span(now - command.createdAt)} ago`, command.machine === SUBCONTRACTORS ? "off-site" : `floor ${command.machine}`].filter(Boolean);
  if (command.state === "queued") meta.push("starts at the next check-in");
  if (command.state === "pending") meta.push("waiting for the owner");
  if (command.decidedBy && command.state !== "declined") meta.push(`signed off by ${command.decidedBy}`);
  if (command.state === "done" && command.finishedAt) meta.push(`done in ${span(command.finishedAt - command.createdAt)}`);
  const plain = command.output === "ok" || command.output === "failed" || !command.output;
  return {
    id: command.id,
    ...(ORDER_STATES[command.state] || ORDER_STATES.queued),
    failed: command.state === "failed",
    pending: command.state === "pending",
    sentBy: command.sentByName || command.sentBy || "Someone",
    risk: command.risk || "",
    batch: command.batch || null,
    wants: (WANTS[command.action] || ((name) => `direct ${name}`)),
    waiting: span(now - command.createdAt),
    action: action.label,
    target: `${action.to ? "to " : ""}${command.agentName}`,
    agentName: command.agentName,
    failedText: action.failed,
    message: command.message || "",
    output: plain ? "" : command.output,
    meta: meta.join(" · "),
  };
}

const matches = (member, query) =>
  !query || [member.name, member.floor, member.task, member.role, ...member.jobs.map((j) => j.title)]
    .some((text) => String(text).toLowerCase().includes(query));

// Everything the page draws. filter is "all" or a state name; query is free text.
// One sign-off per order; an all-staff memo is one sign-off for all its copies.
function signoffs(pending, now) {
  const seen = new Map();
  for (const c of pending) {
    const key = c.batch || c.id;
    if (seen.has(key)) seen.get(key).count += 1;
    else seen.set(key, { order: workOrder(c, now), count: 1 });
  }
  return [...seen.values()].map(({ order, count }) => ({
    kind: "signoff",
    id: order.id,
    order,
    text: `${order.sentBy} wants to ${order.wants(order.agentName, count)}`,
    meta: [`waiting ${order.waiting}`, order.risk].filter(Boolean).join(" · "),
  }));
}

export function buildView({ agents = [], floors = [], commands = [], pending = [], now, filter = "all", query = "" }) {
  // kind comes from the hub: staff, equipment, ignored, or review (undecided).
  const kindOf = (a) => a.kind || "staff";
  const staff = agents.filter((a) => kindOf(a) === "staff").map((a) => staffMember(a, now));
  const byName = (a, b) => a.name.localeCompare(b.name) || a.where.localeCompare(b.where);
  const equipment = agents.filter((a) => kindOf(a) === "equipment").map((a) => equipmentItem(a, now)).sort(byName);
  const review = agents.filter((a) => kindOf(a) === "review").map((a) => equipmentItem(a, now)).sort(byName);
  const ignored = agents.filter((a) => kindOf(a) === "ignored").map((a) => equipmentItem(a, now)).sort(byName);
  const count = (state) => staff.filter((m) => m.state === state).length;
  const q = query.trim().toLowerCase();

  // Enrolled floors first, then any floor that still has staff listed.
  const known = new Map(floors.map((f) => [f.id, f]));
  for (const m of staff) if (!known.has(m.floor)) known.set(m.floor, { id: m.floor, lastReport: null, presence: "offline" });
  // Subcontractors are not a floor: they always come last and say so.
  const off = known.get(SUBCONTRACTORS);
  known.delete(SUBCONTRACTORS);
  const floorViews = [...known.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((f) => {
      const all = staff.filter((m) => m.floor === f.id).sort((a, b) => a.name.localeCompare(b.name));
      const shown = all.filter((m) => (filter === "all" || m.state === filter) && matches(m, q));
      const checkin = f.lastReport ? `checked in ${span(now - f.lastReport)} ago` : "has not checked in yet";
      return {
        id: f.id,
        ...FLOOR_STATES[f.presence] || FLOOR_STATES.offline,
        stats: `${all.length} on staff · ${checkin}`,
        staff: shown,
        empty: all.length === 0,
        // A floor with staff stays visible only if some match; an empty floor shows only when nothing is filtered.
        visible: shown.length > 0 || (all.length === 0 && filter === "all" && !q),
      };
    });

  if (off) {
    const all = staff.filter((m) => m.floor === SUBCONTRACTORS).sort((a, b) => a.name.localeCompare(b.name));
    const shown = all.filter((m) => (filter === "all" || filter === "sub" || m.state === filter) && matches(m, q));
    floorViews.push({
      id: "Subcontractors",
      offsite: true,
      status: "Off-site",
      pill: "ms-pill--off",
      glyph: "ms-glyph--dashed",
      stats: `${all.length} on contract · work off-site, no floor`,
      staff: shown,
      empty: all.length === 0,
      visible: shown.length > 0,
    });
  }
  if (filter === "sub") for (const f of floorViews) if (!f.offsite) f.visible = false;

  const recent = commands.filter((c) => now - c.createdAt < DAY_MS);
  const failed = recent.filter((c) => c.state === "failed");
  const capped = commands.length >= 50 && recent.length === commands.length;
  const plus = (n) => (capped ? `${n}+` : String(n));
  const names = (list) => (list.length ? list.slice(0, 2).map((m) => m.name).join(", ") + (list.length > 2 ? ` +${list.length - 2}` : "") : "nobody");

  const waiting = signoffs(pending, now);
  const tiles = [
    { group: "now", label: "Busy", value: String(count("Busy")), sub: `of ${staff.length} on staff`, glyph: "ms-glyph--ring", mark: "", tone: "tone-ink" },
    { group: "now", label: "Available", value: String(count("Available")), sub: names(staff.filter((m) => m.state === "Available")), glyph: "ms-glyph--disc", mark: "", tone: "tone-ok" },
    { group: "now", label: "Out", value: String(count("Out")), sub: names(staff.filter((m) => m.out)), glyph: "ms-glyph--hollow", mark: "", tone: "tone-off" },
    { group: "orders", label: "Sign-offs", value: String(waiting.length), sub: waiting.length ? `waiting ${waiting[0].order.waiting}` : "none waiting", glyph: "ms-glyph--bang", mark: "!", tone: "tone-warn" },
    { group: "orders", label: "Not done 24h", value: plus(failed.length), sub: failed.length ? names(failed.map((c) => ({ name: c.agentName }))) : "nothing failed", glyph: "ms-glyph--x", mark: "×", tone: "tone-fail" },
    { group: "orders", label: "Instructions 24h", value: plus(recent.length), sub: `${recent.filter((c) => c.state === "done").length} done`, glyph: "ms-glyph--ring", mark: "", tone: "tone-ink" },
  ];

  const attention = [
    ...waiting,
    ...failed.slice(0, 5).map((c) => ({ kind: "failed", order: workOrder(c, now) })),
    ...staff.filter((m) => m.notCheckingIn).map((m) => ({ kind: "out", member: m })),
  ];

  const realFloors = floorViews.filter((f) => !f.offsite);
  const openFloors = realFloors.filter((f) => f.status === "Open").length;
  const subs = staff.filter((m) => m.floor === SUBCONTRACTORS).length;
  const summary = realFloors.length || subs
    ? [
      `${staff.length} on staff`,
      realFloors.length ? `${realFloors.length} ${realFloors.length === 1 ? "floor" : "floors"}, ${openFloors} open` : null,
      subs ? `${subs} ${subs === 1 ? "subcontractor" : "subcontractors"}` : null,
      equipment.length ? `${equipment.length} equipment` : null,
      review.length ? `${review.length} to review` : null,
    ].filter(Boolean).join(" · ")
    : "No floors yet";

  return {
    summary,
    tiles,
    attention,
    chips: [["all", `All ${staff.length}`], ["Busy", `Busy ${count("Busy")}`], ["Available", `Available ${count("Available")}`], ["Out", `Out ${count("Out")}`], ...(count("On a schedule") ? [["On a schedule", `On a schedule ${count("On a schedule")}`]] : []), ...(staff.some((m) => m.floor === SUBCONTRACTORS) ? [["sub", `Subcontractors ${staff.filter((m) => m.floor === SUBCONTRACTORS).length}`]] : [])]
      .map(([id, label]) => ({ id, label, pressed: filter === id })),
    floors: floorViews,
    equipment,
    review,
    ignored,
    noFloors: floorViews.length === 0,
    noMatches: floorViews.length > 0 && !floorViews.some((f) => f.visible),
    orders: commands.slice(0, 12).map((c) => workOrder(c, now)),
  };
}

// The Org Chart + Directory tab: staff grouped by department, and every floor
// with what is on it. Subcontractors are listed as a place of their own.
export function buildDirectory({ agents = [], floors = [], now }) {
  const kindOf = (a) => a.kind || "staff";
  const staff = agents.filter((a) => kindOf(a) === "staff").map((a) => staffMember(a, now));
  const equipment = agents.filter((a) => kindOf(a) === "equipment");
  const byDept = new Map();
  for (const m of staff) {
    const dept = m.department || "";
    if (!byDept.has(dept)) byDept.set(dept, []);
    byDept.get(dept).push(m);
  }
  const departments = [...byDept.entries()]
    .sort(([a], [b]) => (a === "") - (b === "") || a.localeCompare(b))
    .map(([name, members]) => ({
      name: name || "No department yet",
      unset: name === "",
      members: members
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((m) => ({ id: m.id, name: m.name, title: m.title, floor: m.floor === SUBCONTRACTORS ? "Subcontractor" : m.floor, state: m.state, pill: m.pill, glyph: m.glyph })),
    }));

  const ids = new Set(floors.map((f) => f.id).filter((id) => id !== SUBCONTRACTORS));
  for (const a of agents) if (a.machine && a.machine !== SUBCONTRACTORS && kindOf(a) !== "ignored") ids.add(a.machine);
  const known = new Map(floors.map((f) => [f.id, f]));
  const places = [...ids].sort((a, b) => a.localeCompare(b)).map((id) => {
    const f = known.get(id) || { presence: "offline", lastReport: null };
    return {
      id,
      ...FLOOR_STATES[f.presence] || FLOOR_STATES.offline,
      staff: staff.filter((m) => m.floor === id).length,
      equipment: equipment.filter((a) => a.machine === id).length,
      checkin: f.lastReport ? `checked in ${span(now - f.lastReport)} ago` : "has not checked in yet",
    };
  });
  const subs = staff.filter((m) => m.floor === SUBCONTRACTORS).length;
  if (subs) places.push({ id: "Subcontractors", status: "Off-site", pill: "ms-pill--off", glyph: "ms-glyph--dashed", staff: subs, equipment: 0, checkin: "work off-site, no floor", offsite: true });

  return { departments, places, staffCount: staff.length, deptCount: departments.filter((d) => !d.unset).length };
}

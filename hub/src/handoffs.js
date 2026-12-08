// Between staff: handoffs written as a conversation, one short line each.
//
// Three sources are merged, oldest first:
//   the decision log   orders and proposals, spoken by whoever did it
//   reports            spoken by the member of staff who wrote them
//   the lead's orders  that the log has no line for yet (waiting for a busy
//                      member of staff); once sent, the log's line stands
//
// An item is { at, who, verb, title, state?, ref }. ref names the text the
// line's `›` opens: a report, a proposal or a run's answer.
//
// Who is who: the log and the reports name staff as their floor does
// ("sentinel"), the page by display name ("Security"). Every mention is
// turned into a key, the agent id ("hq/sentinel") when the hub knows the
// member of staff, so the staff filter is an agent id and works whatever
// they are called; and staff are shown by their display names.

import { cleanTitle, orderTitle } from "./ledger.js";
import { slug } from "./registry.js";

// members: [{ id, machine, name, displayName }].
function identities(members) {
  const byId = new Map(members.map((m) => [m.id, m]));
  const byName = new Map();
  for (const m of members) {
    for (const n of [m.name, m.displayName]) {
      const k = String(n ?? "").toLowerCase();
      if (k && !byName.has(k)) byName.set(k, m.id);
    }
  }
  // The key for a name, said on a machine when known.
  const key = (name, machine = null) => {
    if (!name) return null;
    if (machine && byId.has(`${machine}/${slug(name)}`)) return `${machine}/${slug(name)}`;
    if (byId.has(name)) return name;
    return byName.get(String(name).toLowerCase()) ?? `name:${name}`;
  };
  // How to show a member of staff: their display name, else as written.
  const show = (name, machine = null) => byId.get(key(name, machine))?.displayName ?? name;
  return { key, show };
}

const LEAD = / \(lead\)$/;
const firstLine = (s) => String(s ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";

// A status note says "Applied ... by operator" when the change was made. If it
// ends "by <name>" and that is a member of staff, they spoke; else the author.
const APPLIED = /^\s*applied\b/i;
function statusSpeaker(note, staffNames) {
  const said = firstLine(note).replace(/[.\s]+$/, "").toLowerCase();
  return staffNames.find((name) => said.endsWith(` by ${name.toLowerCase()}`));
}

// A proposal's lines are spoken by its author (the ledger's staff: the file
// name before its date), decisions by the person who made them.
function proposalItem(l, staffNames, ids) {
  const author = l.staff ? ids.show(l.staff, l.machine) : "staff";
  const ref = { kind: "proposal", id: l.subject };
  const line = { at: l.at, title: l.title, ref };
  switch (l.event) {
    case "proposed": return { ...line, who: author, verb: "proposed", state: l.note?.replace(/^Risk:\s*/i, "") || undefined };
    case "changed": return { ...line, who: author, verb: "changed" };
    case "approved":
    case "declined": return { ...line, who: l.byName ?? l.by ?? "someone", verb: l.event };
    case "status": return {
      ...line, who: statusSpeaker(l.note, staffNames) ?? author, verb: APPLIED.test(l.note ?? "") ? "applied" : "updated the status", title: firstLine(l.note) || l.title,
    };
    default: return { ...line, who: author, verb: "withdrew", ref: null };
  }
}

// An order's lines: given or held and decided by people, then started and
// ended on the floor (spoken by the member of staff it was for).
function orderItem(l, ids) {
  const line = { at: l.at, title: l.title, ref: null };
  const person = l.byName ?? l.by ?? "someone";
  const staff = l.staff ? ids.show(l.staff, l.machine) : null;
  const floor = staff ?? l.machine ?? "floor";
  switch (l.event) {
    case "sent":
    case "held": return { ...line, who: person, verb: `→ ${staff ?? "all staff"}`, state: l.event };
    case "signed-off": return { ...line, who: person, verb: "approved" };
    case "declined": return { ...line, who: person, verb: "declined" };
    case "done": return { ...line, who: floor, verb: "started" };
    case "failed": return { ...line, who: floor, verb: "started", state: "could not start" };
    default: {
      const state = String(l.note ?? "").split(" · ")[0] || undefined;
      return { ...line, who: floor, verb: "ended", state, ref: state === "answered" ? { kind: "answer", id: l.subject } : null };
    }
  }
}

// A line is about the member of staff it names, and about the lead that gave
// an order (its `by` is "lead:<agent id>").
const LEAD_BY = /^lead:(.+)$/;
const ledgerItem = (staffNames, ids) => (l) => ({
  ...(l.kind === "proposal" ? proposalItem(l, staffNames, ids) : orderItem(l, ids)),
  about: [ids.key(l.staff, l.machine), LEAD_BY.exec(l.by ?? "")?.[1]],
});

const waitingItem = (ids) => (o) => ({
  at: o.at, who: o.lead ? `${o.lead} (lead)` : "the lead", verb: `→ ${o.toId ? ids.show(o.toId) : o.to}`, title: cleanTitle(orderTitle({ action: "direct", message: o.text })),
  state: o.state, ref: null, about: [o.toId ?? ids.key(o.to), o.leadId ?? ids.key(o.lead)],
});

const reportItem = (ids) => (r) => ({
  at: r.at, who: ids.show(r.staff, r.machine), verb: "posted a report", title: r.title, ref: { kind: "report", id: `${r.machine}/${r.staff}/${r.file}` },
  about: [ids.key(r.staff, r.machine)],
});

// ledgerLines: the decision log's lines as Ledger.list gives them.
// reports: [{ machine, staff, file, title, at }]. conversationOrders: the
// lead's orders [{ at, lead, leadId, to, toId, text, state, commandId }].
// members: the members of staff [{ id, machine, name, displayName }];
// staffNames their display names (by default from members). staff, an agent
// id (or a name), keeps what that member of staff said, was told or was
// asked by the lead.
export function buildHandoffs({ ledgerLines = [], reports = [], conversationOrders = [], members = [], staffNames = members.map((m) => m.displayName), since = 0, staff = null }) {
  const ids = identities(members);
  const logged = new Set(ledgerLines.map((l) => l.subject));
  const want = staff ? ids.key(staff) : null;
  return [
    ...[...ledgerLines].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).map(ledgerItem(staffNames, ids)),
    ...conversationOrders.filter((o) => !logged.has(o.commandId)).map(waitingItem(ids)),
    ...reports.map(reportItem(ids)),
  ]
    .map((i) => ({ ...i, about: [...i.about, ids.key(i.who), ids.key(i.who.replace(LEAD, ""))] }))
    .filter((i) => i.at >= since && (!want || i.about.includes(want)))
    .sort((a, b) => a.at - b.at)
    .map(({ about, ...item }) => item);
}

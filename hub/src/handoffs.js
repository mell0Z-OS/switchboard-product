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

import { cleanTitle, orderTitle } from "./ledger.js";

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
function proposalItem(l, staffNames) {
  const author = l.staff ?? "staff";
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
function orderItem(l) {
  const line = { at: l.at, title: l.title, ref: null };
  const person = l.byName ?? l.by ?? "someone";
  const floor = l.staff ?? l.machine ?? "floor";
  switch (l.event) {
    case "sent":
    case "held": return { ...line, who: person, verb: `→ ${l.staff ?? "all staff"}`, state: l.event };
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

const ledgerItem = (staffNames) => (l) => ({ ...(l.kind === "proposal" ? proposalItem(l, staffNames) : orderItem(l)), about: [l.staff] });

const waitingItem = (o) => ({
  at: o.at, who: o.lead ? `${o.lead} (lead)` : "the lead", verb: `→ ${o.to}`, title: cleanTitle(orderTitle({ action: "direct", message: o.text })),
  state: o.state, ref: null, about: [o.to, o.lead],
});

const reportItem = (r) => ({
  at: r.at, who: r.staff, verb: "posted a report", title: r.title, ref: { kind: "report", id: `${r.machine}/${r.staff}/${r.file}` }, about: [r.staff],
});

// ledgerLines: the decision log's lines as Ledger.list gives them.
// reports: [{ machine, staff, file, title, at }]. conversationOrders: the
// lead's orders [{ at, lead, to, text, state, commandId }]. staffNames are the
// members of staff's display names. staff keeps what one member of staff said,
// was told or was asked by the lead.
export function buildHandoffs({ ledgerLines = [], reports = [], conversationOrders = [], staffNames = [], since = 0, staff = null }) {
  const logged = new Set(ledgerLines.map((l) => l.subject));
  return [
    ...[...ledgerLines].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).map(ledgerItem(staffNames)),
    ...conversationOrders.filter((o) => !logged.has(o.commandId)).map(waitingItem),
    ...reports.map(reportItem),
  ]
    .map((i) => ({ ...i, about: [...i.about, i.who, i.who.replace(LEAD, "")] }))
    .filter((i) => i.at >= since && (!staff || i.about.includes(staff)))
    .sort((a, b) => a.at - b.at)
    .map(({ about, ...item }) => item);
}

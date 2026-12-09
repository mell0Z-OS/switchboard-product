// The Home tab's view logic: no DOM in here, so it can be tested on its own.
//
// Home re-derives nothing. buildView (staff.js) already works out who is busy,
// what waits for a decision and what was found on the floors; this turns that
// into the four regions of the page: the queue of things that need you, the
// roster rail, the strip the hub's own screens draw, and the few true facts
// about this hub.

import { buildProposals, span } from "./staff.js";

const PROVIDER = { connected: "linked to mell0Z", revoked: "link revoked", none: "not linked" };

const names = (list) => (list.length > 2 ? `${list.slice(0, 2).join(", ")} +${list.length - 2}` : list.join(", "));

// Every card in the rail is the same shape, busy or failed.
const card = (m) => ({ id: m.id, name: m.name, task: m.task, state: m.state, meta: m.checkin, face: m.face });

// One row of the queue. `actions` are what this person can really do from here:
// decide (the hub's sign-off or proposal routes), peek (open it in the drawer),
// or go (a link to the page that holds the rest). `who` is the agent the row
// is about, as an agent id, so the row can draw that member of staff's face.
const row = (r) => ({ evidence: null, ref: null, tone: "", actions: [], who: null, ...r });

const act = (label, kind, value, tone = "quiet") => ({ label, kind, value, tone });

// What needs a person, newest blocking thing first within each kind: sign-offs
// (oldest first, they are already waiting), then proposals (riskiest, then
// oldest), then what was found on the floors, then today's failures.
export function buildQueue({ view, proposals = [], role = null, now = Date.now() }) {
  const owner = role === "owner";
  const attention = view.attention || [];
  const out = [];

  for (const a of attention.filter((i) => i.kind === "signoff")) {
    out.push(row({
      id: a.id, kind: "signoff", tone: "hold", who: a.order.agentId,
      cap: `Sign-off · waiting ${a.order.waiting}`,
      text: a.text,
      meta: [a.order.risk, a.order.meta].filter(Boolean).join(" · "),
      evidence: a.order.message || null,
      actions: owner
        ? [act("Send", "signoff", `${a.id}:yes`, "secondary"), act("Decline", "signoff", `${a.id}:no`)]
        : [act("The owner decides", "none", null)],
    }));
  }

  const waiting = buildProposals(proposals).needs;
  for (const p of waiting) {
    out.push(row({
      // A proposal names its author, not an id: on its floor that name is the
      // agent, which is how a floor reports one (machine/name, lowercased).
      id: p.id, kind: "proposal", who: p.author ? `${p.machine}/${p.author}`.toLowerCase() : null,
      cap: `Proposal · ${p.author || "unsigned"} · ${p.risk ? `${p.risk} risk` : "risk not stated"}`,
      text: p.title,
      meta: `floor ${p.machine} · written ${span(now - p.updatedAt)} ago${p.stage === "changed" ? " · rewritten since you decided" : ""}`,
      ref: { kind: "proposal", id: p.id },
      actions: owner
        ? [act("Approve", "decide", `${p.id}:yes`, "secondary"), act("Decline", "decide", `${p.id}:no`), act("Read it", "peek", p.id)]
        : [act("Read it", "peek", p.id, "secondary")],
    }));
  }

  if (view.review?.length) {
    out.push(row({
      id: "review", kind: "review",
      cap: `Review · found on your floors`,
      text: `${view.review.length} ${view.review.length === 1 ? "thing" : "things"} nobody has decided about`,
      meta: names(view.review.map((r) => r.name)),
      actions: [act("Decide", "go", "#staff", "secondary")],
    }));
  }

  for (const f of attention.filter((i) => i.kind === "failed")) {
    out.push(row({
      id: f.order.id, kind: "failed", tone: "fail", who: f.order.agentId,
      cap: `Not done · ${f.order.waiting} ago`,
      text: `${f.order.agentName} ${f.order.failedText}`,
      meta: f.order.meta,
      evidence: f.order.output || null,
      actions: [act("Open the log", "go", "#staff", "secondary")],
    }));
  }

  return out;
}

export function buildHome({ view, proposals = [], lead = null, provider = null, version = null, role = null, now = Date.now() } = {}) {
  const attention = view.attention || [];
  const queue = buildQueue({ view, proposals, role, now });

  const staff = (view.floors || []).flatMap((f) => f.staff || []);
  const failed = attention.filter((a) => a.kind === "failed").map((a) => ({
    id: a.order.id, name: a.order.agentName, task: a.order.failedText, meta: a.order.meta,
  }));
  const busy = staff.filter((m) => m.state === "Busy").map(card);
  const idle = staff.filter((m) => m.state !== "Busy" && !m.out).map((m) => ({ id: m.id, name: m.name }));
  // Staff who have not checked in. Without them a hub whose floors are all
  // quiet reads "0 busy 0 idle" and looks empty when nine people are enrolled.
  const out = staff.filter((m) => m.out).map((m) => ({ id: m.id, name: m.name }));
  const roster = {
    busy, idle, out, failed,
    counts: { busy: busy.length, idle: idle.length, out: out.length, failed: failed.length },
    // With no floors at all the rail says so rather than showing an empty list.
    note: (view.floors || []).length ? null : view.summary,
  };

  const strip = {
    mark: queue.length ? "!" : "OK",
    busy: busy.length, idle: idle.length, failed: failed.length,
  };

  const places = (view.floors || []).filter((f) => !f.offsite);
  const open = places.filter((f) => f.status === "Open").length;
  const hub = [
    { label: "FLOORS", value: places.length ? `${open} of ${places.length} open` : "none yet" },
    { label: "PROVIDER", value: PROVIDER[provider?.state] || PROVIDER.none },
    { label: "LEAD", value: lead?.name || "not chosen yet" },
    // The hub's version, from the health route every page can read.
    ...(version ? [{ label: "HUB", value: version }] : []),
  ];

  return { queue, roster, strip, hub };
}

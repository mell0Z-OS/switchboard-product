// The Home tab's view logic: no DOM in here, so it can be tested on its own.
//
// Home re-derives nothing. buildView (staff.js) already works out who is busy,
// what waits for a decision and what was found on the floors; this turns that
// into the four regions of the page: what needs you, the roster rail, the
// strip the hub's own screens draw, and the few true facts about this hub.

const PROVIDER = { connected: "linked to mell0Z", revoked: "link revoked", none: "not linked" };

const reviewText = (n) => `${n} ${n === 1 ? "thing" : "things"} found on your floors to review`;

const names = (list) => (list.length > 2
  ? `${list.slice(0, 2).join(", ")} +${list.length - 2}`
  : list.join(", "));

// Every card in the rail is the same shape, busy or failed.
const card = (m) => ({ id: m.id, name: m.name, task: m.task, state: m.state, meta: m.checkin });

export function buildHome({ view, lead = null, provider = null, version = null, role = null, now = Date.now() } = {}) {
  const attention = view.attention || [];
  const owner = role === "owner";

  // Only what cannot move without a decision. Failures are the rail's job, and
  // a member who stopped checking in is the roster's.
  const needs = [
    ...attention.filter((a) => a.kind === "signoff").map((a) => ({
      kind: "signoff", id: a.id, text: a.text, meta: a.meta, canDecide: owner, href: null,
    })),
    ...attention.filter((a) => a.kind === "proposals").map((a) => ({
      kind: "proposals", id: "proposals", text: a.text, meta: a.meta, canDecide: false, href: "#proposals",
    })),
    ...(view.review?.length ? [{
      kind: "review", id: "review", text: reviewText(view.review.length),
      meta: names(view.review.map((r) => r.name)), canDecide: false, href: "#staff",
    }] : []),
  ];

  const staff = (view.floors || []).flatMap((f) => f.staff || []);
  const failed = attention.filter((a) => a.kind === "failed").map((a) => ({
    id: a.order.id, name: a.order.agentName, task: a.order.failedText, meta: a.order.meta,
  }));
  const busy = staff.filter((m) => m.state === "Busy").map(card);
  const idle = staff.filter((m) => m.state !== "Busy" && !m.out).map((m) => ({ id: m.id, name: m.name }));
  const roster = {
    busy, idle, failed,
    counts: { busy: busy.length, idle: idle.length, failed: failed.length },
    // With no floors at all the rail says so rather than showing an empty list.
    note: (view.floors || []).length ? null : view.summary,
  };

  const strip = {
    mark: needs.length || failed.length ? "!" : "OK",
    busy: busy.length, idle: idle.length, failed: failed.length,
  };

  const places = (view.floors || []).filter((f) => !f.offsite);
  const open = places.filter((f) => f.status === "Open").length;
  const hub = [
    { label: "FLOORS", value: places.length ? `${open} of ${places.length} open` : "none yet" },
    { label: "PROVIDER", value: PROVIDER[provider?.state] || PROVIDER.none },
    { label: "LEAD", value: lead?.name || "not chosen yet" },
    // The hub's version only reaches an owner, through /api/settings.
    ...(version ? [{ label: "HUB", value: version }] : []),
  ];

  return { needs, roster, strip, hub };
}

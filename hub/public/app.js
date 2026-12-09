// Staff page. Plain DOM, no dependencies, no inline script or style (strict CSP).
// staff.js decides what to show; this file draws it and talks to the hub.

import { buildView, buildDirectory, buildLedger, buildProposals, initials, livePanel, liveRun, RISKS, span } from "/staff.js";
import { buildHome } from "/home.js";
import { watch as watchHeadings } from "/scramble.js";
import { startDust } from "/dust.js";
import { FACES, FACE_NAMES, H as FACE_H, W as FACE_W, facePath, faceRows } from "/face.js";
import { buildThread, formatText, buildHandoffLines, textKept } from "/conversation.js";

const POLL_MS = 5000;
const $ = (id) => document.getElementById(id);
const dust = startDust($("oled-dust"), document.querySelector(".strip"));

const ui = { filter: "all", query: "", density: "live", openLogs: new Set(), openMenus: new Set(), tab: "home", archive: "proposals", queueAt: 0, proposalAuthor: "all", ledgerStaff: "", ledgerKind: "" };
// Four tabs are in the bar; Conversation and Directory keep working as
// destinations (Home and Archive link to them) but no longer cost a slot.
const TABS = { home: "Home", staff: "Staff", archive: "Archive", conversation: "Conversation", org: "Directory", settings: "Settings" };
const TAB_ALIAS = { proposals: "archive", decisions: "archive" };
let siteName = "Switchboard";
let data = null; // { agents, floors, commands, now, at }
let me = null;
let setupNeeded = false;
let support = null;
let providerLink = null;
let timer = null;
let proposals = null; // [proposal] from /api/proposals
let proposalsDrawn = "";
const openProposals = new Set();
let ledger = null; // { lines, more, staff, older } from /api/ledger; older is true once "Show older" was used
let ledgerDrawn = "";
let liveDrawn = "";
let hubVersion = null; // from /_health, for the "This hub" rows
let queue = []; // the Home queue as buildHome last built it

const REVOKED = "Your provider has revoked this hub. It has stopped checking in. Enrol again with a new install code.";

// h("div", { class: "x" }, child, "text") — attributes set to null or false are skipped.
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

// Updates parent's children in place to match next, so focus, typed text, open
// details, scroll and live regions survive the poll. Children with data-key are
// matched by key; the rest by position and tag.
function patch(parent, next) {
  next = next.flat().filter((c) => c !== null && c !== undefined && c !== false)
    .map((c) => (typeof c === "string" ? document.createTextNode(c) : c));
  const keyed = new Map();
  for (const c of parent.children) if (c.dataset.key) keyed.set(c.dataset.key, c);
  next.forEach((n, i) => {
    const cur = parent.childNodes[i] || null;
    const key = n.dataset?.key;
    const match = key ? keyed.get(key)
      : cur && !cur.dataset?.key && cur.nodeName === n.nodeName ? cur : null;
    if (!match) return parent.insertBefore(n, cur);
    if (match !== cur) parent.insertBefore(match, cur);
    if (n.nodeType === Node.TEXT_NODE) {
      if (match.data !== n.data) match.data = n.data;
      return;
    }
    for (const { name } of [...match.attributes]) if (!n.hasAttribute(name)) match.removeAttribute(name);
    for (const { name, value } of n.attributes) if (match.getAttribute(name) !== value) match.setAttribute(name, value);
    patch(match, [...n.childNodes]);
  });
  while (parent.childNodes.length > next.length) parent.lastChild.remove();
}

// Asks before anything that cannot be taken back. Resolves true on the confirm button.
function ask(title, text, yes) {
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-yes").textContent = yes;
  $("confirm").returnValue = "";
  $("confirm").showModal();
  return new Promise((resolve) => {
    $("confirm").addEventListener("close", () => resolve($("confirm").returnValue === "yes"), { once: true });
  });
}

const pill = (classes, glyph, text, mark = "") =>
  h("span", { class: `ms-pill ${classes}` }, h("span", { class: `ms-glyph ${glyph}`, "aria-hidden": "true" }, mark), text);

async function api(path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(path, init);
  if (!res.ok) throw Object.assign(new Error(`${path} ${res.status}`), { status: res.status });
  return res.json();
}

// ---- sign-in ----

function showSignIn(message = "") {
  clearTimeout(timer);
  stopConversation();
  me = null;
  data = null;
  $("app").hidden = true;
  $("signin").hidden = false;
  $("signin-setup").hidden = !setupNeeded;
  $("signin-form").querySelectorAll("label, button[type=submit]").forEach((el) => { el.hidden = setupNeeded; });
  $("signin-error").textContent = message;
  $("signin-error").hidden = !message;
  $("signin-password").value = "";
  ($("signin-username").value ? $("signin-password") : $("signin-username")).focus();
}

function showApp(user) {
  me = user;
  $("signin").hidden = true;
  $("app").hidden = false;
  $("who-avatar").textContent = initials(user.displayName);
  $("who-name").textContent = `${user.displayName} · ${user.role}`;
  $("floor-open").hidden = user.role !== "owner";
  $("diag-open").hidden = user.role !== "owner";
  $("support-open").hidden = user.role !== "owner";
  if (ui.tab === "settings") loadSettings();
  refresh();
  pollConversation();
}

$("signin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("signin-submit");
  button.setAttribute("aria-busy", "true");
  try {
    const out = await api("/api/login", { username: $("signin-username").value, password: $("signin-password").value });
    showApp(out.user);
  } catch (err) {
    showSignIn(
      err.status === 401 ? "That username and password do not match."
        : err.status === 429 ? "Too many tries. Wait ten minutes, then try again."
          : "The hub did not answer. Check it is running, then try again.",
    );
  } finally {
    button.removeAttribute("aria-busy");
  }
});

$("signout").addEventListener("click", async () => {
  await api("/api/logout", {}).catch(() => {});
  showSignIn();
});

// Theme: auto (follows the device), light or dark, remembered on this browser.
const THEMES = ["auto", "light", "dark"];
function showTheme() {
  let chosen = "auto";
  try { chosen = localStorage.getItem("theme") || "auto"; } catch { /* storage blocked */ }
  $("theme").replaceChildren(h("span", { class: "theme__word" }, "Theme: "), chosen);
  $("theme").setAttribute("aria-label", `Theme: ${chosen}`);
  return chosen;
}
$("theme").addEventListener("click", () => {
  const next = THEMES[(THEMES.indexOf(showTheme()) + 1) % THEMES.length];
  try {
    if (next === "auto") localStorage.removeItem("theme");
    else localStorage.setItem("theme", next);
  } catch { /* storage blocked */ }
  window.applyTheme();
  showTheme();
});
showTheme();

// ---- data ----

async function refresh() {
  clearTimeout(timer);
  try {
    const [agents, floors, commands, supportNow, providerNow] = await Promise.all([
      api("/api/agents"), api("/api/floors"), api("/api/commands"),
      api("/api/support").catch(() => null), api("/api/provider").catch(() => null),
      api("/api/proposals").then((p) => { proposals = p.proposals; }).catch(() => null),
    ]);
    support = supportNow;
    providerLink = providerNow;
    data = { agents: agents.agents, floors: floors.floors, commands: commands.commands, pending: commands.pending || [], now: agents.now, at: Date.now() };
    $("stale").hidden = true;
    if (ui.tab === "decisions" && !ledger?.older) await loadLedger();
  } catch (err) {
    if (err.status === 403) return showSignIn("You were signed out. Sign in again.");
    $("stale").hidden = false;
  }
  draw();
  if (me) timer = setTimeout(refresh, POLL_MS);
}

document.addEventListener("visibilitychange", () => {
  if (!me) return;
  if (document.hidden) {
    clearTimeout(timer);
    stopConversation();
  } else {
    refresh();
    pollConversation();
  }
});

// ---- drawing ----

function card(m) {
  const log = m.logs.length
    ? h("details", { class: "log", "data-log": m.id, open: ui.openLogs.has(m.id) },
      h("summary", { class: "ms-meta" }, `Work log · last ${m.logs.length} ${m.logs.length === 1 ? "line" : "lines"}`),
      h("pre", { class: "ms-cmd__out log__lines", tabindex: "0" }, m.logs.join("\n")))
    : null;
  return h("article", { class: "ms-card", "data-key": m.id },
    h("div", { class: "ms-card__head" },
      memberFace(m, "md"),
      h("div", {},
        h("h3", { class: "ms-card__title" }, m.name),
        m.role ? h("div", { class: "card__sub" }, m.role) : null,
        h("div", { class: "ms-meta" }, [m.checkin, m.version ? `version ${m.version}` : null].filter(Boolean).join(" · "))),
      pill(m.pill, m.glyph, m.state)),
    h("p", { class: `card__task${m.out ? " is-out" : ""}` }, m.task),
    m.live
      ? h("div", { class: "ms-card__row card__live" },
        m.live.running ? h("span", { class: "ms-glyph ms-glyph--ring ms-spin", "aria-hidden": "true" }) : null,
        h("span", { class: "card__now" }, m.live.running ? (m.live.current || "Starting…") : `Last run: ${m.live.outcome.toLowerCase()} · ${m.live.end}`),
        h("span", { class: "ms-spacer" }),
        h("button", { type: "button", class: `ms-btn ms-btn--compact ${m.live.running ? "ms-btn--primary" : "ms-btn--quiet"}`, "data-watch": m.id }, m.live.running ? "Watch live" : "Watch last run"))
      : null,
    m.proposals
      ? h("a", { class: "ms-btn ms-btn--secondary ms-btn--compact card__ask", href: "#proposals", "data-author": m.reportedAs },
        `${m.proposals} ${m.proposals === 1 ? "proposal waits" : "proposals wait"} for you`)
      : null,
    m.jobs.length
      ? h("div", { class: "jobs" },
        h("span", { class: "ms-meta" }, "Assignments"),
        m.jobs.map((j) => h("div", { class: "job", title: j.where || null },
          h("span", { class: `ms-glyph ${j.busy ? "ms-glyph--ring ms-spin" : "ms-glyph--hollow tone-off"}`, "aria-hidden": "true" }),
          h("div", { class: "job__body" }, h("span", { class: "job__title" }, j.title), h("span", { class: "ms-meta" }, j.meta)))))
      : null,
    log,
    m.canDirect
      ? h("form", { class: "ms-card__row", "data-direct": m.id },
        h("input", { class: "ms-input", name: "message", maxlength: "2000", autocomplete: "off", placeholder: `Give ${m.name} instructions`, "aria-label": `Give ${m.name} instructions`, "data-keep": `direct:${m.id}` }),
        h("button", { type: "submit", class: "ms-btn ms-btn--primary" }, "Send"))
      : h("p", { class: "ms-meta card__note" }, m.canRestart || m.canStop
        ? `${m.name} cannot take written instructions from this page.`
        : `${m.name}'s floor reports their work but cannot pass on instructions yet.`),
    m.canDirect && m.out ? h("p", { class: "ms-meta card__note" }, `${m.name} is out. Instructions wait until they check back in.`) : null,
    lastOrder(m),
    h("div", { class: "ms-card__row" },
      m.workspaceUrl ? h("a", { class: "ms-btn ms-btn--quiet", href: m.workspaceUrl, target: "_blank", rel: "noopener noreferrer" }, m.workspaceLabel) : null,
      h("span", { class: "ms-spacer" }),
      h("details", { class: "more", "data-menu": m.id, open: ui.openMenus.has(m.id) },
        h("summary", { class: "ms-btn ms-btn--quiet ms-btn--compact", "aria-label": `More for ${m.name}` }, "More"),
        h("div", { class: "more__menu" },
          m.canRestart ? h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact", "data-act": "restart", "data-id": m.id, "data-name": m.name }, "Start over") : null,
          m.canStop ? h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact more__danger", "data-act": "stop", "data-id": m.id, "data-name": m.name }, "Stop") : null,
          h("a", { class: "ms-btn ms-btn--quiet ms-btn--compact", href: "#decisions", "data-history": m.reportedAs }, "Decisions"),
          owner() ? h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact", "data-edit": m.id }, "Edit profile") : null))));
}

const owner = () => me?.role === "owner";

// The newest order sent to one member and how it went, shown on their card or panel.
const lastOrder = (m) => m.lastOrder
  ? h("div", { class: `ms-card__row card__order${m.lastOrder.failed ? " is-fail" : ""}` },
    pill(m.lastOrder.pill, m.lastOrder.glyph, m.lastOrder.state, m.lastOrder.mark),
    h("span", { class: "card__order-text" }, m.lastOrder.action, m.lastOrder.message ? `: “${m.lastOrder.message}”` : ""),
    h("span", { class: "ms-meta" }, m.lastOrder.waiting, " ago"))
  : null;

// A row in the review and ignored lists.
function found(item, action) {
  return h("div", { class: "ms-cmd" },
    pill(item.pill, item.glyph, item.cond),
    h("div", { class: "ms-cmd__body" },
      h("span", { class: "ms-cmd__what" }, h("b", {}, item.reportedAs), item.what ? ` · ${item.what}` : ""),
      h("span", { class: "ms-meta" }, `floor ${item.where}`)),
    owner()
      ? h("div", { class: "ms-cmd__actions" }, h("button", { type: "button", class: "ms-btn ms-btn--secondary ms-btn--compact", "data-edit": item.id }, action))
      : null);
}

function equipmentRow(e) {
  return h("tr", {},
    h("td", { class: "equip__name" }, e.name),
    h("td", {}, e.what),
    h("td", { class: "ms-meta" }, e.where),
    h("td", {}, pill(e.pill, e.glyph, e.cond)),
    h("td", { class: "equip__act" }, owner()
      ? h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--row", "data-edit": e.id, "aria-label": `Change ${e.name}` }, "Change")
      : null));
}

function row(m) {
  return h("tr", {},
    h("td", {}, h("div", { class: "rows__who" }, memberFace(m, "sm"),
      h("div", {}, m.name, m.role ? h("div", { class: "ms-meta" }, m.role) : null))),
    h("td", { class: "rows__state" }, pill(m.pill, m.glyph, m.state)),
    h("td", { class: m.out ? "is-out" : null }, m.task),
    h("td", { class: "ms-meta" }, m.checkin));
}

// ---- the live wall ----

// How many lines of each run were already drawn, so only new ones animate in.
const seenLines = new Map();
const FEED_MARK = { cmd: "$", ok: "✓", fail: "✗", blocked: "⊘", look: "◇", write: "✎", say: "·", start: "▶", summary: "=" };
// What each mark means, for screen readers: the marks themselves are hidden.
const FEED_SAYS = { cmd: "Ran: ", ok: "Worked: ", fail: "Failed: ", blocked: "Blocked: ", look: "Looked at: ", write: "Wrote: ", start: "Started: ", summary: "Summary: " };
const feedLine = (l, cls, key) => h("li", { class: `live__line live__line--${l.kind}${cls}`, "data-key": key, title: l.text },
  h("span", { class: "live__mark", "aria-hidden": "true" }, FEED_MARK[l.kind] || "·"),
  h("span", { class: "live__text" }, FEED_SAYS[l.kind] ? h("span", { class: "ms-sr" }, FEED_SAYS[l.kind]) : null, l.text));

function panel(m) {
  const p = livePanel(m);
  const before = seenLines.get(p.key) ?? p.lines;
  seenLines.set(p.key, p.lines);
  const firstNew = p.feed.length - Math.max(0, Math.min(p.feed.length, p.lines - before));
  const running = p.run?.running;
  const stopped = (p.run && !running && p.run.outcome === "Stopped") || m.lastOrder?.failed;
  const asking = m.proposals || m.lastOrder?.pending;
  const look = stopped ? " is-stopped" : asking ? " is-asking" : m.out ? " is-out" : running ? " is-busy" : "";
  return h("article", { class: `wall__panel${look}`, "data-key": m.id },
    h("div", { class: "wall__head" },
      memberFace(m, "lg"),
      h("div", { class: "wall__who" },
        h("h3", { class: "wall__name" }, m.name),
        m.role ? h("div", { class: "ms-meta" }, m.role) : null),
      pill(m.pill, m.glyph, m.state)),
    p.run?.order ? h("p", { class: "wall__order", title: p.run.order }, `“${p.run.order}”`) : null,
    h("p", { class: "wall__now" },
      running ? h("span", { class: "ms-glyph ms-glyph--ring ms-spin", "aria-hidden": "true" }) : null,
      h("span", {}, p.headline)),
    p.steps.length
      ? h("ol", { class: "wall__track", "aria-label": "Steps" }, p.steps.map((s) =>
        h("li", { class: `wall__seg wall__seg--${s.state}`, title: `${s.title} (${s.state})` })))
      : null,
    h("ul", { class: "wall__feed", "aria-live": running ? "polite" : "off" }, p.feed.length
      ? p.feed.map((l, i) => feedLine(l, i >= firstNew ? " is-new" : "", `${p.key}:${p.lines - p.feed.length + i}`))
      : h("li", { class: "wall__quiet" }, "Nothing in the work log yet.")),
    h("div", { class: "wall__foot" },
      h("span", { class: "ms-meta" }, p.meta),
      h("span", { class: "ms-spacer" }),
      m.proposals ? h("a", { class: "ms-btn ms-btn--secondary ms-btn--compact", href: "#proposals", "data-author": m.reportedAs }, `${m.proposals} waiting`) : null,
      running && m.canStop ? h("button", { type: "button", class: "ms-btn ms-btn--danger ms-btn--compact", "data-act": "stop", "data-id": m.id, "data-name": m.name }, "Stop") : null,
      p.run ? h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact", "data-watch": m.id }, running ? "Watch live" : "Watch last run") : null),
    lastOrder(m),
    m.canDirect
      ? h("form", { class: "ms-card__row wall__direct", "data-direct": m.id },
        h("input", { class: "ms-input", name: "message", maxlength: "2000", autocomplete: "off", placeholder: `Instructions for ${m.name}`, "aria-label": `Give ${m.name} instructions`, "data-keep": `direct:${m.id}` }),
        h("button", { type: "submit", class: "ms-btn ms-btn--primary ms-btn--compact" }, "Send"))
      : null);
}

function floor(f) {
  const body = f.empty
    ? h("p", { class: "floor__empty" }, "Nobody on staff on this floor yet.")
    : ui.density === "live"
      ? h("div", { class: "wall" }, f.staff.map(panel))
      : ui.density === "compact"
        ? h("div", { class: "floor__scroll" }, h("table", { class: "rows" }, h("tbody", {}, f.staff.map(row))))
        : h("div", { class: "floor__cards" }, f.staff.map(card));
  return h("div", { class: "floor", "data-key": f.id },
    h("div", { class: "floor__head" },
      pill(f.pill, f.glyph, f.status),
      h("span", { class: "floor__name" }, f.id),
      h("span", { class: "ms-spacer" }),
      h("span", { class: "ms-meta" }, f.stats)),
    body);
}

function order(o) {
  return h("div", { class: `ms-cmd${o.failed ? " ms-cmd--fail" : o.pending ? " ms-cmd--warn" : ""}`, "data-key": o.id },
    pill(o.pill, o.glyph, o.state, o.mark),
    h("div", { class: "ms-cmd__body" },
      h("span", { class: "ms-cmd__what" }, h("b", {}, o.action), ` ${o.target}`),
      o.message ? h("span", { class: "order__quote" }, `“${o.message}”`) : null,
      o.output ? h("pre", { class: "ms-cmd__out" }, o.output) : null,
      h("span", { class: "ms-meta" }, o.meta)));
}

function attentionItem(item) {
  if (item.kind === "proposals") {
    return h("div", { class: "ms-cmd ms-cmd--warn" },
      pill("ms-pill--warn ms-pill--solid", "ms-glyph--bang", "Decide", "!"),
      h("div", { class: "ms-cmd__body" },
        h("span", { class: "ms-cmd__what" }, item.text),
        h("span", { class: "ms-meta" }, `from ${item.meta}`)),
      h("div", { class: "ms-cmd__actions" }, h("a", { class: "ms-btn ms-btn--primary ms-btn--compact", href: "#proposals", "data-author": "all" }, "Open proposals")));
  }
  if (item.kind === "signoff") {
    const o = item.order;
    return h("div", { class: "ms-cmd ms-cmd--warn" },
      pill(o.pill, o.glyph, o.state, o.mark),
      h("div", { class: "ms-cmd__body" },
        h("span", { class: "ms-cmd__what" }, item.text),
        o.message ? h("span", { class: "order__quote" }, `“${o.message}”`) : null,
        h("span", { class: "ms-meta" }, item.meta)),
      owner()
        ? h("div", { class: "ms-cmd__actions" },
          h("button", { type: "button", class: "ms-btn ms-btn--primary ms-btn--compact", ...decideAttrs(item.id), "data-approve": "yes" }, "Sign off"),
          h("button", { type: "button", class: "ms-btn ms-btn--secondary ms-btn--compact", ...decideAttrs(item.id), "data-approve": "no" }, "Decline"))
        : h("div", { class: "ms-cmd__actions" }, h("span", { class: "ms-meta" }, "The owner decides")));
  }
  if (item.kind === "failed") {
    const o = item.order;
    return h("div", { class: "ms-cmd ms-cmd--fail" },
      pill(o.pill, o.glyph, o.state, o.mark),
      h("div", { class: "ms-cmd__body" },
        h("span", { class: "ms-cmd__what" }, h("b", {}, o.agentName), ` ${o.failedText}`),
        o.message ? h("span", { class: "order__quote" }, `“${o.message}”`) : null,
        o.output ? h("pre", { class: "ms-cmd__out" }, o.output) : null,
        h("span", { class: "ms-meta" }, o.meta)));
  }
  const m = item.member;
  return h("div", { class: "ms-cmd" },
    pill(m.pill, m.glyph, m.state),
    h("div", { class: "ms-cmd__body" },
      h("span", { class: "ms-cmd__what" }, h("b", {}, m.name), ` has not checked in for ${m.silentFor}`),
      h("span", { class: "ms-meta" }, `floor ${m.floor}`)));
}

function empty(title, text, action = null) {
  return h("div", { class: "ms-empty" },
    h("div", { class: "ms-empty__roll", "aria-hidden": "true" },
      h("span", { class: "ms-glyph ms-glyph--lg ms-glyph--hollow" }),
      h("span", { class: "ms-glyph ms-glyph--lg ms-glyph--hollow" }),
      h("span", { class: "ms-glyph ms-glyph--lg ms-glyph--hollow" })),
    h("p", { class: "ms-empty__title" }, title),
    h("p", { class: "ms-empty__text" }, text),
    action);
}

function draw() {
  if (!data) return;
  // The hub's clock at fetch time, moved on by how long ago that was.
  const now = data.now + (Date.now() - data.at);
  const view = buildView({ ...data, proposals: proposals || [], now, filter: ui.filter, query: ui.query });

  $("summary").textContent = view.summary;

  const revoked = providerLink?.state === "revoked";
  $("provider-banner").hidden = !revoked;
  if (revoked) {
    const backend = providerLink.url || "https://…";
    $("provider-banner-text").textContent = `${REVOKED} sudo switchboard-hub enrol --backend ${backend} --code …`;
  }

  const open = support?.active;
  $("support-banner").hidden = !open;
  if (open) {
    const until = new Date(open.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    $("support-banner-title").textContent = open.level === "act"
      ? `Your provider can see this page and give instructions until ${until}`
      : `Your provider can see this page until ${until}`;
    $("support-banner-text").textContent = `Granted by ${open.grantedBy}. ${open.log.length} ${open.log.length === 1 ? "request" : "requests"} so far.`;
    $("support-banner-end").hidden = !owner();
  }

  // A sign-off waiting or an order not done is worth a second look, so it is tinted.
  const stat = (t) => {
    const zero = /^0\+?$/.test(t.value);
    const flag = zero ? "" : t.tone === "tone-warn" ? " stat--warn" : t.tone === "tone-fail" ? " stat--fail" : "";
    return h("div", { class: `stat${zero ? " stat--zero" : ""}${flag}` },
      h("span", { class: "ms-label stat__label" }, h("span", { class: `ms-glyph ${t.glyph} ${t.tone}`, "aria-hidden": "true" }, t.mark), t.label),
      h("span", { class: "stat__value" }, t.value),
      h("span", { class: "ms-meta stat__sub", title: t.sub }, t.sub));
  };
  patch($("tiles-now"), view.tiles.filter((t) => t.group === "now").map(stat));
  patch($("tiles-orders"), view.tiles.filter((t) => t.group === "orders").map(stat));

  drawDirectory(now);
  drawProposals(now);
  drawLive(now);
  drawHome(now);

  // Home's queue owns every decision. Staff keeps what is only Staff's — who
  // has stopped checking in — and one line for the rest, so the same cards are
  // not read twice on two tabs.
  const silent = view.attention.filter((a) => a.kind === "out");
  // The same number Home's badge shows: drawHome has just rebuilt the queue.
  const decisions = queue.length;
  $("attention").hidden = !silent.length && !decisions;
  $("attention-head").textContent = silent.length
    ? `Not checking in · ${silent.length}` : "Not checking in";
  patch($("attention-list"), [
    decisions ? h("div", { class: "ms-cmd ms-cmd--warn" },
      pill("ms-pill--warn ms-pill--solid", "ms-glyph--bang", "Decide", "!"),
      h("div", { class: "ms-cmd__body" },
        h("span", { class: "ms-cmd__what" }, `${decisions} ${decisions === 1 ? "thing needs" : "things need"} you`),
        h("span", { class: "ms-meta" }, "sign-offs, proposals and anything that did not run")),
      h("div", { class: "ms-cmd__actions" },
        h("a", { class: "ms-btn ms-btn--primary ms-btn--compact", href: "#home" }, "Open Home"))) : null,
    ...silent.map(attentionItem),
  ]);

  $("review").hidden = view.review.length === 0;
  $("review-head").textContent = `To review · ${view.review.length}`;
  $("review-who").textContent = owner() ? "Say which each one is." : "The owner decides which each one is.";
  patch($("review-list"), view.review.map((item) => found(item, "Decide")));

  $("equipment").hidden = view.equipment.length === 0;
  $("equipment-head").textContent = `Equipment · ${view.equipment.length}`;
  patch($("equipment-rows"), view.equipment.map(equipmentRow));

  $("ignored").hidden = view.ignored.length === 0 || !owner();
  $("ignored-head").textContent = `Ignored · ${view.ignored.length}`;
  patch($("ignored-list"), view.ignored.map((item) => found(item, "Decide again")));

  patch($("chips"), view.chips.map((c) =>
    h("button", { type: "button", class: "ms-btn ms-btn--compact chip", "data-filter": c.id, "aria-pressed": String(c.pressed) }, c.label)));

  const floors = $("floors");
  if (view.noFloors) {
    patch(floors, [owner()
      ? empty("No floors yet", "A floor is a machine that checks in to this hub. Add one and run the line it gives you on that machine.",
        h("button", { type: "button", class: "ms-btn ms-btn--primary", "data-open": "floor-open" }, "Add a floor"))
      : empty("No floors yet", "A floor is a machine that checks in to this hub. Ask the owner to add one.")]);
  } else if (view.noMatches) {
    patch(floors, [empty("Nobody matches", "No one on staff fits that filter and search. Clear the search or choose All.")]);
  } else {
    patch(floors, view.floors.filter((f) => f.visible).map(floor));
  }

  patch($("orders"), [view.orders.length
    ? h("div", { class: "ms-cmds" }, view.orders.map(order))
    : empty("No work orders yet", "Instructions given to staff are listed here with what came of them.")]);
}

function proposalItem(p, now) {
  const read = h("details", { class: "proposal__read", "data-proposal": p.id, open: openProposals.has(p.id) },
    h("summary", { class: "ms-meta" }, "Read the proposal"),
    h("pre", { class: "ms-cmd__out" }, p.body));
  const asking = p.stage === "waiting" || p.stage === "changed";
  let actions;
  if (!owner()) actions = h("span", { class: "ms-meta" }, asking ? "The owner decides" : "");
  else if (asking) {
    actions = [
      h("label", { class: "ms-field proposal__note" },
        h("span", { class: "ms-field__label" }, "Note for the team, optional"),
        h("input", { class: "ms-input", id: `note-${p.id}` })),
      h("button", { type: "button", class: "ms-btn ms-btn--primary ms-btn--compact", "data-decide": p.id, "data-approve": "yes" }, p.stage === "changed" ? "Approve this version" : "Approve"),
      h("button", { type: "button", class: "ms-btn ms-btn--secondary ms-btn--compact", "data-decide": p.id, "data-approve": "no" }, "Decline"),
    ];
  } else {
    const flip = p.decision === "approved" ? "no" : "yes";
    actions = h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact", "data-decide": p.id, "data-approve": flip, "data-flip": "yes" }, flip === "yes" ? "Approve instead" : "Decline instead");
  }
  const who = [p.author || "unsigned", `floor ${p.machine}`, `written ${span(now - p.updatedAt)} ago`].join(" · ");
  const verdict = p.decision === "approved" ? "Approved" : "Declined";
  return h("div", { class: `ms-cmd${p.stage === "changed" ? " ms-cmd--fail" : asking ? " ms-cmd--warn" : ""}` },
    pill(p.pill, p.glyph, p.state, p.mark),
    h("div", { class: "ms-cmd__body" },
      h("span", { class: "ms-cmd__what" }, h("b", {}, p.title), p.risk ? h("span", { class: `ms-pill ${RISKS[p.risk]} proposal__risk` }, `${p.risk} risk`) : null),
      h("span", { class: "ms-meta" }, `${who} · ${p.file}`),
      p.decision ? h("span", { class: "ms-meta" }, `${verdict} by ${p.decidedByName} ${span(now - p.decidedAt)} ago${p.decisionNote ? `: “${p.decisionNote}”` : ""}`) : null,
      p.stage === "changed" ? h("span", { class: "proposal__changed" }, `Rewritten after it was ${p.decision}. The decision was about the earlier text: read this version and decide again.`) : null,
      p.status ? h("pre", { class: "ms-cmd__out" }, p.status) : null,
      read),
    h("div", { class: "ms-cmd__actions" }, actions));
}

// Redrawn only when a proposal changes, so a note being typed survives the poll.
function drawProposals(now) {
  if (!proposals) return;
  const view = buildProposals(proposals, { author: ui.proposalAuthor });
  $("proposals-count").hidden = !view.waiting;
  $("proposals-count").textContent = String(view.waiting);
  const sig = JSON.stringify([owner(), ui.proposalAuthor, proposals.map((p) => [p.id, p.updatedAt, p.decidedAt, p.decision, p.status, p.changedSinceDecided])]);
  if (sig === proposalsDrawn) return;
  proposalsDrawn = sig;
  patch($("proposals-chips"), view.chips.map((c) =>
    h("button", { type: "button", class: "ms-btn ms-btn--compact chip", "data-author": c.id, "aria-pressed": String(c.pressed) }, c.label)));
  patch($("proposals-waiting"), (view.needs.length
    ? view.needs.map((p) => proposalItem(p, now))
    : [empty("Nothing waiting", "When staff need something changed that they may not change themselves, their proposal shows up here.")]));
  patch($("proposals-open"), view.open.map((p) => proposalItem(p, now)));
  $("proposals-open-head").parentElement.hidden = !view.open.length;
  patch($("proposals-decided"), view.closed.map((p) => proposalItem(p, now)));
  $("proposals-decided-head").parentElement.hidden = !view.closed.length;
}

// ---- watching a run live ----

const STEP_LOOK = {
  done: { glyph: "ms-glyph--check tone-ok", mark: "✓" },
  active: { glyph: "ms-glyph--ring ms-spin tone-ink", mark: "" },
  stopped: { glyph: "ms-glyph--x tone-fail", mark: "×" },
};

function drawLive(now) {
  if (!ui.watching || !data) return;
  const agent = data.agents.find((a) => a.id === ui.watching);
  const run = agent ? liveRun(agent.logs || [], now) : null;
  const sig = JSON.stringify([ui.watching, agent?.logs, run?.elapsed, agent?.presence]);
  if (sig === liveDrawn) return;
  liveDrawn = sig;
  const name = agent ? agent.displayName || agent.name : "They";
  $("live-title").textContent = run?.running ? `${name} is working` : `${name}'s last run`;
  $("live-pill").replaceChildren(run
    ? pill(run.running ? "ms-pill--run" : run.outcome === "Stopped" ? "ms-pill--fail" : "ms-pill--ok",
      run.running ? "ms-glyph--ring" : run.outcome === "Stopped" ? "ms-glyph--x" : "ms-glyph--check", run.outcome)
    : "");
  $("live-meta").textContent = run
    ? [run.started ? `ordered ${new Date(run.started).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : null,
      run.running ? `${run.elapsed} so far` : run.end,
      `${run.commands} ${run.commands === 1 ? "command" : "commands"}`,
      run.blocks ? `${run.blocks} blocked by the gate` : null,
      agent?.presence !== "online" ? "floor not reporting" : null].filter(Boolean).join(" · ")
    : "No narrated run in the work log yet. Runs started after the team's narrator was installed show up here.";
  $("live-order").textContent = run?.order ? `“${run.order}”` : "";
  const box = $("live-steps");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  patch(box, (run?.steps || []).map((s, si) => h("li", { class: `live__step live__step--${s.state}`, "data-key": `${run.started}:${si}` },
    h("div", { class: "live__steptitle" }, h("span", { class: `ms-glyph ${STEP_LOOK[s.state].glyph}`, "aria-hidden": "true" }, STEP_LOOK[s.state].mark), h("b", {}, s.title)),
    h("ul", { class: "live__lines" }, s.lines.map((l, li) => feedLine(l, "", String(li)))))));
  if (atBottom || run?.running) box.scrollTop = box.scrollHeight;
  $("live-summary").hidden = !run?.summary.length;
  patch($("live-summary"), (run?.summary || []).map((t) => h("p", {}, t)));
  $("live-stop").hidden = !run?.running;
  $("live-stop").dataset.name = name;
}

document.addEventListener("click", (event) => {
  const id = event.target.closest?.("[data-watch]")?.dataset.watch;
  if (!id) return;
  ui.watching = id;
  liveDrawn = "";
  drawLive(data.now + (Date.now() - data.at));
  $("live").showModal();
  $("live-steps").scrollTop = $("live-steps").scrollHeight;
});
$("live-close").addEventListener("click", () => $("live").close());
$("live").addEventListener("close", () => { ui.watching = null; });
$("live-stop").addEventListener("click", async () => {
  const name = $("live-stop").dataset.name;
  if (await ask(`Stop ${name}?`, "The run ends where it is. Whatever already ran stays done.", "Stop")) {
    sendOrder({ action: "stop", agentId: ui.watching }, `${name} is being stopped.`);
  }
});

// ---- decisions (the ledger) ----

async function loadLedger(older = false) {
  const q = new URLSearchParams();
  if (ui.ledgerStaff) q.set("staff", ui.ledgerStaff);
  if (ui.ledgerKind) q.set("kind", ui.ledgerKind);
  if (older && ledger?.lines.length) q.set("before", String(ledger.lines.at(-1).seq));
  const page = await api(`/api/ledger?${q}`);
  ledger = older ? { ...page, lines: [...ledger.lines, ...page.lines], older: true } : page;
  drawLedger();
}

function drawLedger() {
  if (!ledger || !data) return;
  const now = data.now + (Date.now() - data.at);
  const sig = JSON.stringify([ui.ledgerStaff, ui.ledgerKind, ledger.more, ledger.lines.map((l) => l.seq), Math.floor(now / 60_000)]);
  if (sig === ledgerDrawn) return;
  ledgerDrawn = sig;
  const names = ledger.staff.map((s) => s.name);
  if (ui.ledgerStaff && !names.includes(ui.ledgerStaff)) names.push(ui.ledgerStaff);
  patch($("ledger-chips"), [["", "Everyone"], ...names.map((n) => [n, n])].map(([id, label]) =>
    h("button", { type: "button", class: "ms-btn ms-btn--compact chip", "data-staff": id, "aria-pressed": String(ui.ledgerStaff === id) }, label)));
  for (const b of $("ledger-kind").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.kind === ui.ledgerKind));
  const days = buildLedger(ledger.lines, now);
  patch($("ledger-list"), (days.length
    ? days.map((d) => h("section", { class: "stack-3" },
      h("h2", { class: "ms-label section-head" }, d.name),
      h("div", { class: "ms-cmds" }, d.items.map((l) => h("div", { class: "ms-cmd" },
        pill(l.pill, l.glyph, l.state, l.mark),
        h("div", { class: "ms-cmd__body" },
          h("span", { class: "ms-cmd__what" }, h("span", { class: "ms-meta ledger__kind" }, l.kind), " ", h("b", {}, l.title)),
          l.note ? h("span", { class: "order__quote" }, l.note) : null,
          h("span", { class: "ms-meta" }, l.meta)))))))
    : [empty("No decisions yet", ui.ledgerStaff || ui.ledgerKind
      ? "Nothing recorded for this filter. Choose Everyone and All to see every line."
      : "Proposals approved or declined and instructions given to staff are recorded here from now on.")]));
  $("ledger-more").hidden = !ledger.more;
}

$("ledger-chips").addEventListener("click", (event) => {
  const b = event.target.closest("[data-staff]");
  if (!b) return;
  ui.ledgerStaff = b.dataset.staff;
  loadLedger().catch(() => flash("The hub did not answer. Try again.", true));
});

$("ledger-kind").addEventListener("click", (event) => {
  const b = event.target.closest("[data-kind]");
  if (!b) return;
  ui.ledgerKind = b.dataset.kind;
  loadLedger().catch(() => flash("The hub did not answer. Try again.", true));
});

$("ledger-more").addEventListener("click", () => loadLedger(true).catch(() => flash("The hub did not answer. Try again.", true)));

// Links from staff cards and the attention list: open a tab already filtered.
document.addEventListener("click", (event) => {
  const author = event.target.closest?.("a[data-author]")?.dataset.author;
  if (author) ui.proposalAuthor = author;
  const staff = event.target.closest?.("a[data-history]")?.dataset.history;
  if (staff !== undefined) {
    ui.ledgerStaff = staff;
    ledger = null;
  }
});

$("proposals-chips").addEventListener("click", (event) => {
  const b = event.target.closest("[data-author]");
  if (!b) return;
  ui.proposalAuthor = b.dataset.author;
  drawProposals(data.now + (Date.now() - data.at));
});

$("view-proposals").addEventListener("toggle", (event) => {
  const id = event.target.dataset?.proposal;
  if (!id) return;
  if (event.target.open) openProposals.add(id);
  else openProposals.delete(id);
}, true);

// Approve or decline a proposal, from the Archive tab or the peek drawer.
async function decideProposal(button) {
  const id = button.dataset.decide;
  const approve = button.dataset.approve === "yes";
  // Reversing a decision already sent to the floor is asked about first.
  if (button.dataset.flip && !await ask(approve ? "Approve instead?" : "Decline instead?",
    "This replaces the decision already written back to the floor. Staff may have acted on it.", approve ? "Approve" : "Decline")) return;
  button.disabled = true;
  try {
    await api("/api/proposals/decide", { id, approve, note: document.getElementById(`note-${id}`)?.value || "" });
    // Approved from Home: its row blows away into the flow, as a card leaves the glass.
    const row = approve && document.querySelector(`#home-queue [data-queue-row="${CSS.escape(id)}"]`);
    if (row) dust.dustify(row);
    flash(approve ? "Approved. The floor will write the decision next to the proposal." : "Declined. The floor will write the decision next to the proposal.");
    // An approved row keeps its place while its specks leave, then the queue closes up.
    if (row) return setTimeout(refresh, 900);
  } catch {
    button.disabled = false;
    return flash("The hub did not take that. Try again.", true);
  }
  refresh();
}

$("view-proposals").addEventListener("click", (event) => {
  const button = event.target.closest("[data-decide]");
  if (button) decideProposal(button);
});

function drawDirectory(now) {
  const dir = buildDirectory({ agents: data.agents, floors: data.floors, now });
  $("dir-summary").textContent = dir.staffCount
    ? `${dir.staffCount} on staff · ${dir.deptCount} ${dir.deptCount === 1 ? "department" : "departments"} · ${dir.places.length} ${dir.places.length === 1 ? "place" : "places"}`
    : "";
  patch($("dir-depts"), (dir.departments.length
    ? dir.departments.map((d) => h("div", { class: "stack-3" },
      h("h3", { class: `org__h3${d.unset ? " is-out" : ""}` }, d.name, h("span", { class: "ms-meta" }, ` · ${d.members.length}`)),
      d.unset && owner() ? h("p", { class: "ms-meta" }, "Give them a department with Edit profile on the Staff tab.") : null,
      h("div", { class: "ms-tablewrap" }, h("table", { class: "dirt" },
        h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Title"), h("th", {}, "Where"), h("th", {}, "Now"), owner() ? h("th", {}, h("span", { class: "ms-sr" }, "Change")) : null)),
        h("tbody", {}, d.members.map((m) => h("tr", {},
          h("td", {}, h("div", { class: "dirt__name" }, memberFace(m, "sm"), h("span", {}, m.name))),
          h("td", { class: m.title ? null : "ms-meta" }, m.title || "No title"),
          h("td", { class: "ms-meta" }, m.floor),
          h("td", {}, pill(m.pill, m.glyph, m.state)),
          owner() ? h("td", { class: "equip__act" }, h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--row", "data-edit": m.id, "aria-label": `Edit profile for ${m.name}` }, "Edit")) : null)))))))
    : [empty("Nobody on staff yet", "When the owner marks something found on a floor as staff, it is listed here by department.")]));
  patch($("dir-places"), (dir.places.length
    ? dir.places.map((p) => h("div", { class: "ms-cmd" },
      pill(p.pill, p.glyph, p.status),
      h("div", { class: "ms-cmd__body" },
        h("span", { class: "ms-cmd__what" }, h("b", {}, p.id)),
        h("span", { class: "ms-meta" }, [`${p.staff} on staff`, p.offsite ? null : `${p.equipment} equipment`, p.checkin].filter(Boolean).join(" · ")))))
    : [h("p", { class: "ms-meta" }, "No floors yet.")]));
}

// ---- home ----

const SVG_NS = "http://www.w3.org/2000/svg";

// One of the panels' own pixel figures, from the <symbol>s in index.html.
function px(symbol, classes) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `px ${classes}`);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#${symbol}`);
  svg.append(use);
  return svg;
}

// An agent's face: the same icon the hub's screens stamp on its card, worked
// out by the same module (public/face.js). Decorative here, because the name
// is always beside it. The path for an agent rarely changes, so it is kept.
const facePaths = new Map();
function faceEl(id, name = null, size = "sm") {
  const key = `${id}|${name || ""}`;
  let d = facePaths.get(key);
  if (d === undefined) facePaths.set(key, d = facePath(faceRows(id, name)));
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `face face--${size}`);
  svg.setAttribute("viewBox", `0 0 ${FACE_W} ${FACE_H}`);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

// The face of a member of staff, as the view model carries them.
const memberFace = (m, size) => faceEl(m.id, m.face, size);

// The emblem an agent id was given, for a row that carries an id and no
// member of its own. An id the hub does not know still has its generated
// face, which is the point: a face is never missing.
const faceOf = (id) => (data?.agents || []).find((a) => a.id === id)?.face ?? null;

const busyFigure = (size = "md") => h("span", { class: "pxwrap pxwrap--busy" },
  px("px-busy", `px--${size}`), h("span", { class: `orbit${size === "sm" ? " orbit--sm" : ""}`, "aria-hidden": "true" }, h("i", {})));

const BAD_STATES = ["could not start", "failed", "refused", "declined", "expired"];
const stateClass = (state) => BAD_STATES.includes(state) ? "is-fail"
  : /^waiting/.test(state) || state === "held" ? "is-warn"
    : state === "done" ? "is-ok" : "";

// One handoff between staff: who, what, how it ended, when.
const handoffRow = (l, key, ref = null) => h("li", { class: "feed__line", "data-key": key },
  h("div", { class: "feed__row" },
    h("b", { class: "feed__who" }, l.who),
    h("span", { class: "feed__what" }, h("span", { class: "feed__verb" }, l.verb), l.title ? ` \u00b7 ${l.title}` : ""),
    h("span", { class: `conv__label ${stateClass(l.state)}` }, l.state),
    h("span", { class: "ms-meta feed__time" }, l.time),
    ref),
  refText(l.ref));

// ---- the queue ----

const BTN = { secondary: "ms-btn--secondary", quiet: "ms-btn--quiet" };

// One action on a queue row. Everything it offers is something the hub can
// really do: sign off, decide a proposal, peek at it, or go to the page.
function queueAction(a) {
  if (a.kind === "none") return h("span", { class: "q__meta" }, a.label);
  if (a.kind === "go") return h("a", { class: `ms-btn ${BTN[a.tone]} ms-btn--compact`, href: a.value }, a.label);
  const cls = `ms-btn ${BTN[a.tone]} ms-btn--compact`;
  if (a.kind === "peek") return h("button", { type: "button", class: cls, "data-peek": a.value }, a.label);
  const [id, yes] = a.value.split(":");
  const attrs = a.kind === "signoff" ? decideAttrs(id) : { "data-decide": id };
  return h("button", { type: "button", class: cls, ...attrs, "data-approve": yes }, a.label);
}

const queueRow = (r, i) => h("div", {
  class: `q__row${r.tone ? ` q__row--${r.tone}` : ""}`, "data-key": r.id,
  role: "listitem", tabindex: i === 0 ? "0" : "-1", "data-queue-row": r.id,
},
  h("div", { class: "q__top" },
    h("span", { class: "pxwrap" }, px(r.tone === "fail" ? "px-fail" : "px-idle", `px--sm${r.tone === "fail" ? " px--fail" : ""}`)),
    r.who ? faceEl(r.who, faceOf(r.who), "sm") : h("span", { class: "face face--sm" }),
    h("div", { class: "q__col" },
      h("div", { class: "q__kind" }, r.cap),
      h("p", { class: "q__what" }, r.text),
      h("span", { class: "q__meta" }, r.meta)),
    h("div", { class: "q__act" }, r.actions.map(queueAction))),
  r.evidence ? h("div", { class: "q__rule", "aria-hidden": "true" }) : null,
  r.evidence ? h("div", { class: "q__more" }, h("pre", { class: "q__ev" }, r.evidence)) : null);

const glassCard = (c) => h("div", { class: "glass", "data-key": c.id },
  h("span", { class: "glass__mark" },
    c.state === "Busy" ? busyFigure() : h("span", { class: "pxwrap" }, px("px-idle", "px--md")),
    faceEl(c.id, c.face, "md")),
  h("h3", { class: "glass__name" }, c.name),
  h("div", { class: "glass__rule", "aria-hidden": "true" }),
  h("p", { class: "glass__task" }, c.task),
  h("div", { class: "glass__foot" }, h("b", {}, c.meta),
    c.state === "Busy" ? h("span", { class: "dashes", "aria-hidden": "true" }) : null));

const rosterRow = (m) => h("li", { class: "rost__row", "data-key": m.id },
  h("span", { class: "rost__mark" }, busyFigure("sm"), memberFace(m, "sm")),
  h("span", { class: "rost__name" }, m.name),
  h("span", { class: "rost__task", title: m.task }, m.task),
  h("span", { class: "rost__stat" }, m.meta, h("span", { class: "dashes", "aria-hidden": "true" })));

function drawHome(now) {
  // The rail shows everyone, whatever the Staff tab is filtered to.
  const view = buildView({ ...data, proposals: proposals || [], now, filter: "all", query: "" });
  const home = buildHome({
    view, proposals: proposals || [], lead: conv.lead, provider: providerLink,
    version: hubVersion, role: me?.role, now,
  });
  queue = home.queue;

  $("home-title").textContent = siteName;
  $("home-summary").replaceChildren(view.summary, h("span", { class: "caret", "aria-hidden": "true" }));
  $("home-floor").hidden = !owner();

  // One atomic status, not a bare number: "3 waiting on you".
  $("needs-count").hidden = !home.queue.length;
  $("needs-count").textContent = String(home.queue.length);
  $("needs-count").setAttribute("aria-label", `${home.queue.length} waiting on you`);
  $("h-needs").textContent = home.queue.length ? `Needs you \u00b7 ${home.queue.length}` : "Needs you";
  $("home-queue-none").hidden = home.queue.length > 0;
  $("q-keys").hidden = home.queue.length === 0;
  patch($("home-queue"), home.queue.map(queueRow));

  const cards = home.roster.busy.length
    ? home.roster.busy.map(glassCard)
    : [h("p", { class: "quiet" }, home.roster.note || "Nobody is working right now.")];
  patch($("home-cards"), cards);

  patch($("home-hub"), home.hub.map((r) => h("p", { class: "leader" },
    h("span", {}, r.label), h("span", { class: "leader__fill", "aria-hidden": "true" }),
    h("span", { class: "leader__val" }, r.value))));

  const feed = conv.feed || [];
  const lines = buildHandoffLines(feed, { now });
  const last = lines.slice(-5);
  patch($("home-feed"), last.length
    ? last.map((l, i) => handoffRow(l, `${feed[lines.length - last.length + i]?.at}|${l.who}|${l.verb}|${l.title}`))
    : [h("li", { class: "quiet" }, "No handoffs in the last day.")]);

  const s = home.strip;
  $("home-strip-ok").textContent = s.mark;
  $("home-strip-ok").classList.toggle("is-fail", s.mark === "!");
  $("home-strip-busy").textContent = String(s.busy);
  $("home-strip-idle").textContent = String(s.idle);
  $("home-strip-failed").textContent = String(s.failed);
  dust.set({ ...s, stale: !$("stale").hidden, floors: (data.floors || []).length });

  const r = home.roster;
  patch($("home-rost-sum"), [
    h("span", {}, `${r.counts.busy} busy`),
    h("span", {}, `${r.counts.idle} idle`),
    r.counts.out ? h("span", { class: "quiet" }, `${r.counts.out} out`) : null,
    r.counts.failed ? h("span", { class: "is-fail" }, `${r.counts.failed} failed`) : null,
  ]);
  // Failures live in the queue, where they can be acted on. The rail keeps the
  // count so the number is still glanceable, and does not print the row twice.
  patch($("home-rost-list"), [
    ...r.busy.map(rosterRow),
    r.idle.length ? h("li", { class: "rost__idle" },
      h("span", { class: "rost__idle-cap" }, `IDLE \u00b7 ${r.idle.length}`),
      h("span", { class: "rost__idle-names" }, r.idle.map((m) => m.name).join(" \u00b7 "))) : null,
    r.out.length ? h("li", { class: "rost__idle" },
      h("span", { class: "rost__idle-cap" }, `OUT \u00b7 ${r.out.length}`),
      h("span", { class: "rost__idle-names" }, r.out.map((m) => m.name).join(" \u00b7 "))) : null,
    !r.busy.length && !r.idle.length && !r.out.length && !r.failed.length
      ? h("li", { class: "rost__idle" }, h("span", { class: "rost__idle-names" }, r.note || "No staff yet.")) : null,
  ]);
}

// The thread on Home: the last few lines of the same conversation, with the
// same empty states the tab shows. Saying something goes through the composer.
function drawHomeThread(now) {
  const leadName = conv.lead?.name || null;
  $("h-ask").textContent = `Ask ${leadName || "the lead"}`;
  if (!conv.items) return;
  const all = buildThread(conv.items, { leadName, now, role: me?.role });
  const lines = all.slice(-4);
  $("home-scroll").hidden = !lines.length;
  keepBottom($("home-scroll"), () => patch($("home-thread"), lines.map(threadLine)));
  patch($("home-empty"), [!conv.lead
    ? empty("No lead yet", owner() ? "Choose a lead in Settings to talk to one member of staff who can delegate." : "The owner has not chosen a lead yet.",
      owner() ? h("a", { class: "ms-btn ms-btn--primary", href: "#settings" }, "Open Settings") : null)
    : !lines.length ? empty("Nothing said yet", `Ask ${leadName} a question or tell them what to do. They can hand work to other staff, and you see it here.`) : null]);
  $("home-hint").hidden = !conv.lead || !conv.busy;
  $("home-hint").textContent = conv.busy ? `${leadName} is working. A new message waits its turn and goes when they finish.` : "";
  $("home-ask-foot").hidden = !lines.length;
  $("home-ask-count").textContent = all.length > lines.length ? `last ${lines.length} lines of ${all.length}` : `${all.length} ${all.length === 1 ? "line" : "lines"}`;
  $("home-ask-sub").hidden = Boolean(!conv.lead);
}

$("home-memo").addEventListener("click", () => $("memo-open").click());
$("home-floor").addEventListener("click", () => $("floor-open").click());

$("view-home").addEventListener("click", async (event) => {
  const peek = event.target.closest("[data-peek]");
  if (peek) return openPeek(peek.dataset.peek);
  const decide = event.target.closest("[data-signoff]");
  if (decide) {
    await signoff(decide);
    return pollConversation();
  }
  const proposal = event.target.closest("[data-decide]");
  if (proposal) return decideProposal(proposal);
  // The handoffs link opens the Conversation tab on Between staff.
  if (event.target.closest("#home-feed-link")) conv.view = "between";
});

// ---- the queue's keyboard ----

// Single keys only while the queue itself has focus, so they never steal a
// keystroke from a text field or from someone using the rest of the page.
$("home-queue").addEventListener("keydown", (event) => {
  const rows = [...$("home-queue").querySelectorAll("[data-queue-row]")];
  const here = event.target.closest("[data-queue-row]");
  const at = rows.indexOf(here);
  if (at < 0) return;
  const move = (to) => {
    const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
    if (!next) return;
    for (const r of rows) r.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  };
  const press = (sel) => here.querySelector(sel)?.click();
  // Enter reads; it never decides. A selector list would take whichever button
  // came first in the row, and on a proposal that is Approve.
  const open = () => (here.querySelector("[data-peek]") || here.querySelector("a"))?.click();
  switch (event.key) {
    case "j": case "ArrowDown": event.preventDefault(); return move(at + 1);
    case "k": case "ArrowUp": event.preventDefault(); return move(at - 1);
    case "Enter": event.preventDefault(); return open();
    case "y": event.preventDefault(); return press('[data-approve="yes"]');
    case "n": event.preventDefault(); return press('[data-approve="no"]');
    default:
  }
});

// ---- the peek drawer ----

// A proposal read without leaving the page. The decide buttons carry the same
// data-decide the Archive tab uses, so one handler serves both.
function openPeek(id) {
  const p = (proposals || []).find((x) => x.id === id);
  if (!p) return flash("That proposal is no longer on the floor.", true);
  const stage = p.decision ? (p.changedSinceDecided ? "changed" : p.decision) : "waiting";
  $("peek-cap").textContent = `Proposal \u00b7 ${p.author || "unsigned"} \u00b7 ${p.risk ? `${p.risk} risk` : "risk not stated"}`;
  $("peek-title").textContent = p.title;
  $("peek-meta").textContent = `${p.file} \u00b7 floor ${p.machine} \u00b7 written ${span(hubNow() - p.updatedAt)} ago`;
  patch($("peek-body"), [h("pre", {}, p.body)]);
  const asking = stage === "waiting" || stage === "changed";
  patch($("peek-act"), owner() && asking
    ? [h("button", { type: "button", class: "ms-btn ms-btn--primary", "data-decide": p.id, "data-approve": "yes" }, "Approve"),
      h("button", { type: "button", class: "ms-btn ms-btn--secondary", "data-decide": p.id, "data-approve": "no" }, "Decline"),
      h("span", { class: "ms-spacer" }),
      h("span", { class: "ms-meta" }, "Approving sends it back to the floor")]
    : [h("span", { class: "ms-meta" }, owner() ? `Already ${p.decision}.` : "The owner decides."),
      h("span", { class: "ms-spacer" }),
      h("a", { class: "ms-btn ms-btn--quiet ms-btn--compact", href: "#proposals" }, "Open Archive \u203a")]);
  $("peek").showModal();
}

$("peek-close").addEventListener("click", () => $("peek").close());
$("peek").addEventListener("click", async (event) => {
  const decide = event.target.closest("[data-decide]");
  if (!decide) return;
  await decideProposal(decide);
  $("peek").close();
});

// ---- ask the lead from anywhere ----

// "/" opens the composer over whatever page you are on, unless you are typing.
const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")
  || document.activeElement?.isContentEditable;

document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
  if (!me || typing() || $("peek").open || $("ask-anywhere").open) return;
  event.preventDefault();
  openAsk();
});

function openAsk() {
  const name = conv.lead?.name || "the lead";
  $("ask-anywhere-cap").textContent = `Ask ${name}`;
  $("ask-anywhere-label").textContent = `Message ${name}`;
  $("ask-anywhere-busy").textContent = conv.busy ? `${name} is working \u2014 this waits its turn` : "";
  $("ask-anywhere").showModal();
  $("ask-anywhere-text").focus();
}

$("ask-anywhere-text").addEventListener("keydown", async (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    const said = $("ask-anywhere-text").value.trim();
    if (!said) return;
    $("ask-anywhere-text").value = "";
    $("ask-anywhere").close();
    await sendToLead(said);
  }
});

// ---- the reply dock ----

// The lead's newest reply, wherever you are. It is a status, not a dialog: it
// never takes focus, and it closes itself once you have been shown it on Home.
let dockSeq = 0;
function drawDock() {
  const last = [...(conv.items || [])].reverse().find((i) => i.kind === "reply" || i.kind === "answer");
  if (!last || last.seq === dockSeq) return;
  if (ui.tab === "home" || !conv.lead) return;
  dockSeq = last.seq;
  $("dock-who").textContent = `${(last.whoName || conv.lead.name).toUpperCase()} \u00b7 ${new Date(last.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  $("dock-text").textContent = last.text || "";
  $("dock").hidden = false;
  document.body.classList.add("has-dock");
}

const closeDock = () => {
  $("dock").hidden = true;
  document.body.classList.remove("has-dock");
};
$("dock-dismiss").addEventListener("click", closeDock);
$("dock-reply").addEventListener("click", () => { closeDock(); openAsk(); });

// ---- tabs ----

function showTab(tab) {
  // #proposals and #decisions are where Archive's two halves live.
  if (TAB_ALIAS[tab]) { ui.archive = tab; tab = TAB_ALIAS[tab]; }
  ui.tab = TABS[tab] ? tab : "home";
  // A drawer or the composer belongs to the page it was opened from: leaving
  // that page closes it rather than stranding it over the next one.
  if ($("peek").open) $("peek").close();
  if ($("ask-anywhere").open) $("ask-anywhere").close();
  for (const a of document.querySelectorAll("[data-tab]")) {
    if (a.dataset.tab === ui.tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  $("view-home").hidden = ui.tab !== "home";
  $("view-staff").hidden = ui.tab !== "staff";
  $("view-conversation").hidden = ui.tab !== "conversation";
  $("view-org").hidden = ui.tab !== "org";
  $("view-archive").hidden = ui.tab !== "archive";
  $("view-proposals").hidden = ui.archive !== "proposals";
  $("view-decisions").hidden = ui.archive !== "decisions";
  for (const b of $("archive-switch").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.archive === ui.archive));
  $("view-settings").hidden = ui.tab !== "settings";
  $("staff-actions").hidden = ui.tab !== "staff";
  // Home carries its own head, inside the grid, so the shared one steps aside.
  $("page-head").hidden = ui.tab === "home";
  // The terminal treatment is Home's alone, so the page head follows the tab.
  document.body.dataset.tab = ui.tab;
  $("page-title").textContent = ui.tab === "home" ? siteName : TABS[ui.tab];
  document.title = `${TABS[ui.tab]} · ${siteName}`;
  if (ui.tab === "settings" && me) loadSettings();
  if (ui.tab === "archive" && ui.archive === "decisions" && me) loadLedger().catch(() => null);
  if (ui.tab === "archive" && ui.archive === "proposals" && data) drawProposals(data.now + (Date.now() - data.at));
  // Every tab polls the thread: the reply dock only works if the hub keeps
  // reading the conversation while you are somewhere else.
  pollConversation();
}
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

$("archive-switch").addEventListener("click", (event) => {
  const which = event.target.closest("[data-archive]")?.dataset.archive;
  if (!which || which === ui.archive) return;
  location.hash = which;
});

// ---- controls ----

$("chips").addEventListener("click", (event) => {
  const id = event.target.closest("button")?.dataset.filter;
  if (!id) return;
  ui.filter = id;
  draw();
});

$("staff-search").addEventListener("input", (event) => {
  ui.query = event.target.value;
  draw();
});

$("density").addEventListener("click", (event) => {
  const choice = event.target.closest("button")?.dataset.density;
  if (!choice) return;
  ui.density = choice;
  for (const b of $("density").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.density === choice));
  try { localStorage.setItem("staffView", choice); } catch { /* storage blocked */ }
  draw();
});

// Remember which work logs are open across redraws.
$("floors").addEventListener("toggle", (event) => {
  const { log, menu } = event.target.dataset || {};
  const set = log ? ui.openLogs : menu ? ui.openMenus : null;
  if (!set) return;
  if (event.target.open) set.add(log || menu);
  else set.delete(log || menu);
}, true);

// A card's More menu closes on a choice, a click elsewhere or Escape.
const closeMenus = (except = null) => {
  for (const d of document.querySelectorAll("details.more[open]")) if (d !== except) d.open = false;
};
document.addEventListener("click", (event) => {
  const menu = event.target.closest?.("details.more");
  closeMenus(menu && !event.target.closest(".more__menu") ? menu : null);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const menu = document.activeElement?.closest?.("details.more[open]");
  if (menu) {
    menu.open = false;
    menu.querySelector("summary").focus();
  }
});

// ---- direction ----

const ORDER_ERRORS = {
  message_required: "Write the instructions first.",
  not_staff: "Only staff take instructions.",
  cannot_do_that: "That floor cannot carry this out for them.",
  unknown_agent: "They are no longer on the staff list.",
  no_online_agents: "Nobody who can take a memo is checked in right now.",
  owner_only: "Only the owner can do that.",
  not_pending: "That one has already been decided.",
};

let flashTimer = null;
function flash(text, bad = false) {
  const el = $("flash");
  el.className = `ms-alert${bad ? " ms-alert--fail" : ""}`;
  $("flash-text").textContent = text;
  el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, 7000);
}

// Send a work order. Returns true when the hub took it.
async function sendOrder(body, done) {
  try {
    const res = await fetch("/api/commands", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = await res.json();
    if (res.status === 403 && out.error === "forbidden") return showSignIn("You were signed out. Sign in again."), false;
    if (!res.ok) return flash(ORDER_ERRORS[out.error] || "The hub did not take that. Try again.", true), false;
    flash(out.held ? "Sent to the owner for sign-off. It will not start until they sign off." : done);
    refresh();
    return true;
  } catch {
    flash("The hub did not answer. Nothing was sent.", true);
    return false;
  }
}

$("floors").addEventListener("submit", async (event) => {
  const id = event.target.dataset?.direct;
  if (!id) return;
  event.preventDefault();
  const input = event.target.elements.message;
  const message = input.value.trim();
  if (!message) return flash(ORDER_ERRORS.message_required, true);
  if (await sendOrder({ action: "direct", agentId: id, message }, "Instructions sent.")) {
    for (const el of document.querySelectorAll(`[data-keep="direct:${CSS.escape(id)}"]`)) el.value = "";
  }
});

$("floors").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-act]");
  if (!button) return;
  const { act, id, name } = button.dataset;
  const sure = act === "stop"
    ? await ask(`Stop ${name}?`, "They stop what they are doing. Whatever already ran stays done.", "Stop")
    : await ask(`Start ${name} over?`, "They stop and begin again from the start.", "Start over");
  if (sure) sendOrder({ action: act, agentId: id }, act === "stop" ? `${name} is being stopped.` : `${name} is starting over.`);
});

// Held orders being decided now, by id. Both buttons of one stay disabled
// until the hub answers, and drawing keeps them so, so a poll cannot re-enable them.
const deciding = new Set();
const decideAttrs = (id) => ({ "data-signoff": id, disabled: deciding.has(id) });
const syncDeciding = (id) => {
  for (const b of document.querySelectorAll(`[data-signoff="${CSS.escape(id)}"]`)) b.disabled = deciding.has(id);
};

// Sign off or decline a held order: on the Staff page and in the conversation.
// said is the flash wording for { yes, no }; an order's by default.
async function signoff(button, said = {
  yes: "Signed off. It starts at the next check-in.",
  waits: "Signed off. It goes as soon as that member of staff is free.",
  no: "Declined. It will not be carried out.",
}) {
  const id = button.dataset.signoff;
  if (deciding.has(id)) return;
  const approve = button.dataset.approve === "yes";
  deciding.add(id);
  syncDeciding(id);
  try {
    const out = await api("/api/signoff", { id, approve });
    // Conversation work signed off while its member of staff is busy waits in the hub.
    flash(!approve ? said.no : out?.state === "approved" ? said.waits : said.yes);
  } catch (err) {
    flash(err.status === 409 ? ORDER_ERRORS.not_pending : err.status === 403 ? ORDER_ERRORS.owner_only : "The hub did not take that. Try again.", true);
  } finally {
    deciding.delete(id);
  }
  await refresh();
  syncDeciding(id);
}

$("attention-list").addEventListener("click", (event) => {
  const button = event.target.closest("[data-signoff]");
  if (button) signoff(button);
});

$("memo-open").addEventListener("click", () => {
  $("memo-form").reset();
  $("memo").showModal();
});
$("memo-cancel").addEventListener("click", () => $("memo").close());
$("memo-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = event.target.elements.message.value.trim();
  if (!message) return;
  $("memo").close();
  await sendOrder({ action: "broadcast", message }, "Memo sent to all staff who are checked in.");
});

// ---- remote support ----

function showSupport() {
  const open = support?.active;
  $("support-error").hidden = true;
  $("support-start").hidden = Boolean(open);
  $("support-now").hidden = !open;
  $("support-go").hidden = Boolean(open) || !owner();
  $("support-end").hidden = !open || !owner();
  if (open) {
    const until = new Date(open.expiresAt).toLocaleString();
    $("support-now-text").textContent = `${open.level === "act" ? "View and act" : "View only"}, granted by ${open.grantedBy}, until ${until}.`;
    $("support-log").replaceChildren(...(open.log.length ? open.log : [null]).map((l) => l
      ? h("div", { class: "ms-cmd" },
        pill(l.status < 400 ? "ms-pill--ok" : "ms-pill--off", l.status < 400 ? "ms-glyph--check" : "ms-glyph--x", l.status < 400 ? "Done" : "Refused", l.status < 400 ? "✓" : "×"),
        h("div", { class: "ms-cmd__body" },
          h("span", { class: "ms-cmd__what" }, h("b", {}, `${l.method} ${l.path}`)),
          h("span", { class: "ms-meta" }, `${l.operator} · ${new Date(l.at).toLocaleTimeString()}`)))
      : h("p", { class: "ms-meta" }, "Nothing yet.")));
  }
  if (!$("support").open) $("support").showModal();
}

for (const id of ["support-open", "support-banner-log"]) {
  $(id).addEventListener("click", async () => {
    support = await api("/api/support").catch(() => support);
    showSupport();
  });
}
$("support-cancel").addEventListener("click", () => $("support").close());
$("support-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  try {
    const res = await fetch("/api/support", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: f.level.value, minutes: Number(f.minutes.value) }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(out.error === "revoked" ? REVOKED
        : out.error === "not_enrolled" ? "This hub is not connected to a provider."
          : out.message || "Your provider could not be reached, so nothing was granted.");
    }
    $("support").close();
    flash("Remote support is open. Your provider can now see this page; it ends on its own.");
    refresh();
  } catch (err) {
    $("support-error").textContent = err.message;
    $("support-error").hidden = false;
  }
});
const endSupport = async () => {
  await api("/api/support/end", {}).catch(() => {});
  if ($("support").open) $("support").close();
  flash("Remote support ended.");
  refresh();
};
$("support-end").addEventListener("click", endSupport);
$("support-banner-end").addEventListener("click", endSupport);

// ---- diagnostics (owner) ----

$("diag-open").addEventListener("click", async () => {
  $("diag-form").reset();
  $("diag-error").hidden = true;
  $("diag-preview").textContent = "…";
  $("diag-history").textContent = "";
  $("diag-send").disabled = false;
  $("diag").showModal();
  try {
    const out = await api("/api/diagnostics");
    $("diag-preview").textContent = JSON.stringify(out.preview, null, 2);
    const last = out.sent[0];
    $("diag-history").textContent = last
      ? `Last sent ${new Date(last.sentAt).toLocaleString()} by ${last.sentBy}. ${out.sent.length} sent in all.`
      : "Nothing has been sent from this hub before.";
    if (out.revoked) {
      $("diag-send").disabled = true;
      $("diag-error").textContent = REVOKED;
      $("diag-error").hidden = false;
    } else if (!out.connected) {
      $("diag-send").disabled = true;
      $("diag-error").textContent = "This hub is not connected to a provider, so there is nowhere to send it.";
      $("diag-error").hidden = false;
    }
  } catch {
    $("diag-preview").textContent = "";
    $("diag-error").textContent = "The hub did not build the bundle. Try again.";
    $("diag-error").hidden = false;
  }
});
$("diag-cancel").addEventListener("click", () => $("diag").close());
$("diag-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("diag-send").disabled = true;
  try {
    const res = await fetch("/api/diagnostics", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: event.target.elements.note.value }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error === "revoked" ? REVOKED : out.message || "The hub could not send it.");
    $("diag").close();
    flash("Sent to your provider. They can now read it; it is deleted on their side after 30 days.");
  } catch (err) {
    $("diag-error").textContent = err.message;
    $("diag-error").hidden = false;
    $("diag-send").disabled = false;
  }
});

// ---- adding a floor (owner) ----

document.addEventListener("click", (event) => {
  const id = event.target.closest?.("[data-open]")?.dataset.open;
  if (id) $(id).click();
});

$("floor-open").addEventListener("click", async () => {
  $("addfloor-cmd").textContent = "…";
  $("addfloor-expires").textContent = "";
  $("addfloor-error").hidden = true;
  $("addfloor").showModal();
  try {
    const out = await api("/api/floors/code", {});
    $("addfloor-cmd").textContent = out.command;
    $("addfloor-expires").textContent = `The code in it works once, until ${new Date(out.expiresAt).toLocaleTimeString()}.`;
  } catch (err) {
    $("addfloor-cmd").textContent = "";
    $("addfloor-error").textContent = err.status === 409
      ? "This hub is not connected to your provider yet, so it cannot print an install line."
      : "The hub did not give a code. Try again.";
    $("addfloor-error").hidden = false;
  }
});
$("addfloor-close").addEventListener("click", () => { $("addfloor").close(); refresh(); });
$("addfloor-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("addfloor-cmd").textContent);
    $("addfloor-copy").textContent = "Copied";
  } catch {
    $("addfloor-copy").textContent = "Select it by hand";
  }
  setTimeout(() => { $("addfloor-copy").textContent = "Copy"; }, 2000);
});

// ---- profiles (owner) ----

const profile = { id: null };

function syncProfileFields() {
  const kind = $("profile-form").elements.kind.value;
  for (const field of $("profile-form").querySelectorAll("[data-for]")) {
    field.hidden = !field.dataset.for.split(" ").includes(kind);
  }
}

function openProfile(id) {
  const agent = data?.agents.find((a) => a.id === id);
  if (!agent || !owner()) return;
  profile.id = id;
  const f = $("profile-form").elements;
  $("profile-title").textContent = agent.kind === "review" ? `What is ${agent.name}?` : `Profile for ${agent.displayName}`;
  $("profile-reported").textContent = [`Reported as ${agent.name} on floor ${agent.machine}`, agent.detail].filter(Boolean).join(" · ");
  f.kind.value = agent.kind === "review" ? "" : agent.kind;
  f.displayName.value = agent.displayName || agent.name;
  f.title.value = agent.title || "";
  f.department.value = agent.department || "";
  f.note.value = agent.note || "";
  // Automatic first, showing the face this agent already has, then the set.
  patch($("profile-faces"), [null, ...FACE_NAMES].map((name) => h("label", { class: "faces__pick" },
    h("input", {
      type: "radio", name: "face", class: "ms-sr", value: name || "",
      ...((agent.face || null) === name ? { checked: "" } : {}),
    }),
    faceEl(agent.id, name, "lg"),
    h("span", { class: "faces__name" }, name || "Automatic"))));
  $("profile-error").hidden = true;
  syncProfileFields();
  $("profile").showModal();
}

document.addEventListener("click", (event) => {
  const id = event.target.closest?.("[data-edit]")?.dataset.edit;
  if (id) openProfile(id);
});

$("profile-form").addEventListener("change", syncProfileFields);
$("profile-cancel").addEventListener("click", () => $("profile").close());

$("profile-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  const fail = (text) => {
    $("profile-error").textContent = text;
    $("profile-error").hidden = false;
  };
  if (!f.kind.value) return fail("Choose staff, equipment or ignore.");
  try {
    await api("/api/profile", {
      id: profile.id, kind: f.kind.value, displayName: f.displayName.value,
      title: f.title.value, department: f.department.value, note: f.note.value,
      // "" is Automatic: the face generated from this agent's id.
      face: f.face?.value || null,
    });
    $("profile").close();
    refresh();
  } catch (err) {
    fail(err.status === 403 ? "Only the owner can change this." : "The hub did not save that. Try again.");
  }
});

// ---- the conversation ----
//
// Polled every 3 s only while the tab is shown. The whole thread is fetched
// each time (a line already shown can change state), then patched in place by
// line id: changed lines are updated, new ones added, nothing is redrawn.

const CONV_MS = 3000;
const RANGES = { "24h": 24 * 3600_000, "7d": 7 * 24 * 3600_000, "30d": 30 * 24 * 3600_000 };
const conv = { view: "thread", staff: "", staffName: "", range: "7d", items: null, lead: null, busy: false, feed: null, timer: null, seq: 0, forceBottom: false };
const openWhy = new Set(); // order cards whose "why" is open
const openTexts = new Set(); // `${kind}:${id}` of texts opened with ›
const texts = new Map(); // `${kind}:${id}` → { state: "loading" | "ok" | "gone" | "error", text? }

const CONV_ERRORS = {
  bad_text: "Write a message of up to 4000 characters.",
};

const hubNow = () => (data ? data.now + (Date.now() - data.at) : Date.now());

function stopConversation() {
  clearTimeout(conv.timer);
  conv.seq++;
}

// One poll, then the next in 3 s. A newer call (a tab switch, a send) cancels
// the schedule of any poll still in flight, so only one loop ever runs.
async function pollConversation() {
  clearTimeout(conv.timer);
  const seq = ++conv.seq;
  if (!me || document.hidden) return;
  // "Between staff" is the one view that does not need the thread.
  const between = ui.tab === "conversation" && conv.view === "between";
  try {
    if (!between) {
      const out = await api("/api/conversation");
      if (seq !== conv.seq) return;
      Object.assign(conv, { items: out.items, lead: out.lead, busy: out.busy });
      if (ui.tab === "home") {
        const since = String(Math.round(hubNow() - RANGES["24h"]));
        const feed = await api(`/api/handoffs?since=${since}`).catch(() => null);
        if (seq !== conv.seq) return;
        if (feed) conv.feed = feed.items;
      }
    } else {
      const q = new URLSearchParams({ since: String(Math.round(hubNow() - RANGES[conv.range])) });
      if (conv.staff) q.set("staff", conv.staff);
      const out = await api(`/api/handoffs?${q}`);
      if (seq !== conv.seq) return;
      conv.feed = out.items;
      // The lead's name for the switch, without a second request each poll.
      if (conv.lead === null && conv.items === null) {
        const l = await api("/api/conversation").catch(() => null);
        if (l && seq === conv.seq) Object.assign(conv, { items: l.items, lead: l.lead, busy: l.busy });
      }
    }
  } catch (err) {
    if (err.status === 403) return showSignIn("You were signed out. Sign in again.");
  }
  if (seq !== conv.seq) return;
  drawConversation();
  conv.timer = setTimeout(pollConversation, CONV_MS);
}

// A reply's text in blocks; a proposal's file name links to the Proposals tab.
function textBlocks(text) {
  const inline = (line) => line.map((part) => (typeof part === "string" ? part
    : h("a", { href: "#proposals", "data-author": "all", class: "conv__file" }, part.link)));
  const lines = (ls) => ls.flatMap((l, i) => (i ? [h("br"), ...inline(l)] : inline(l)));
  return formatText(text).map((b) => (b.type === "code"
    ? h("pre", { class: "ms-cmd__out conv__code" }, b.lines.join("\n"))
    : b.type === "list"
      ? h(b.ordered ? "ol" : "ul", { class: "conv__list", start: b.ordered && b.start !== 1 ? String(b.start) : null }, b.lines.map((l) => h("li", {}, inline(l))))
      : h("p", { class: "conv__p" }, lines(b.lines))));
}

// The `›` that opens a text in place, and the text once open.
const refKey = (ref) => `${ref.kind}:${ref.id}`;
const refButton = (ref, what) => h("button", {
  type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact conv__more", "data-ref-kind": ref.kind, "data-ref-id": ref.id,
  "aria-expanded": String(openTexts.has(refKey(ref))), "aria-label": openTexts.has(refKey(ref)) ? `Hide ${what}` : `Read ${what}`,
}, "›");
function refText(ref) {
  if (!ref || !openTexts.has(refKey(ref))) return null;
  const t = texts.get(refKey(ref));
  if (!t || t.state === "loading") return h("div", { class: "conv__ref ms-meta" }, "Loading…");
  if (t.state === "gone") return h("div", { class: "conv__ref ms-meta" }, "This is no longer available.");
  if (t.state === "error") return h("div", { class: "conv__ref ms-meta" }, "The hub did not send it. Close it and try again.");
  return h("div", { class: "conv__ref" }, textBlocks(t.text));
}

const STATUS_LOOK = (status) => (status === "thinking…" ? "is-busy" : /^not sent/.test(status) ? "is-fail" : /^waiting:/.test(status) ? "is-warn" : "");

function decideButtons(commandId, canDecide) {
  if (canDecide) {
    return h("div", { class: "ms-cmd__actions conv__actions" },
      h("button", { type: "button", class: "ms-btn ms-btn--primary ms-btn--compact", ...decideAttrs(commandId), "data-approve": "yes" }, "Send"),
      h("button", { type: "button", class: "ms-btn ms-btn--secondary ms-btn--compact", ...decideAttrs(commandId), "data-approve": "no" }, "Decline"));
  }
  return h("div", { class: "ms-cmd__actions conv__actions" }, h("span", { class: "ms-meta" }, "The owner decides"));
}

const CARD_LOOK = { held: " ms-cmd--warn", refused: " ms-cmd--fail", declined: " ms-cmd--fail", expired: " ms-cmd--fail", failed: " ms-cmd--fail" };

function threadLine(l) {
  const head = (who, ...extra) => h("div", { class: "conv__head" },
    h("b", { class: "conv__who" }, who), h("span", { class: "ms-meta" }, l.time), ...extra);
  if (l.kind === "divider") {
    return h("li", { class: "conv__line conv__divider", "data-key": l.id }, h("span", { class: "ms-meta" }, `${l.text} · ${l.who} · ${l.time}`));
  }
  if (l.card) {
    const c = l.card;
    const ended = c.label === "failed" ? " ms-cmd--fail" : "";
    return h("li", { class: "conv__line conv__line--card", "data-key": l.id },
      h("div", { class: `ms-cmd conv__card${CARD_LOOK[c.state] ?? ended}` },
        h("div", { class: "ms-cmd__body" },
          h("div", { class: "conv__cardhead" },
            h("span", { class: "ms-meta" }, l.kind === "refusal" ? "refused order" : "order", " → ", h("b", {}, c.to)),
            h("span", { class: "ms-spacer" }),
            h("span", { class: `conv__label ${/^waiting/.test(c.label) ? "is-warn" : ["failed", "refused", "declined", "expired", "could not start"].includes(c.label) ? "is-fail" : c.label === "done" ? "is-ok" : ""}` }, c.label)),
          h("span", { class: "order__quote" }, c.text),
          c.why ? h("details", { class: "conv__why", "data-why": l.id, open: openWhy.has(l.id) },
            h("summary", { class: "ms-meta" }, l.kind === "refusal" ? "Why it was refused" : "Why"), h("p", { class: "conv__p" }, c.why)) : null,
          h("span", { class: "ms-meta" }, `${l.who} · ${l.time}`)),
        c.state === "held" ? decideButtons(c.commandId, c.canDecide) : null));
  }
  if (l.kind === "result") {
    return h("li", { class: "conv__line conv__line--result", "data-key": l.id },
      h("div", { class: "conv__head" },
        h("b", { class: "conv__who" }, l.who),
        h("span", { class: `conv__label ${l.label === "done" ? "is-ok" : "is-fail"}` }, l.label),
        h("span", { class: "ms-meta" }, l.time),
        h("span", { class: "conv__first" }, l.text),
        l.ref ? refButton(l.ref, "the full answer") : null),
      refText(l.ref));
  }
  if (l.kind === "reply") {
    return h("li", { class: `conv__line conv__line--reply${l.failed ? " is-fail" : ""}`, "data-key": l.id },
      head(l.who), h("div", { class: "conv__body" }, textBlocks(l.text)));
  }
  // A message to the lead, or the hub's follow-up.
  const mine = l.kind === "message";
  return h("li", { class: `conv__line ${mine ? "conv__line--mine" : "conv__line--followup"}`, "data-key": l.id },
    head(l.who, l.status ? h("span", { class: `conv__status ${STATUS_LOOK(l.status)}` },
      l.status === "thinking…" ? h("span", { class: "ms-glyph ms-glyph--ring ms-spin", "aria-hidden": "true" }) : null, l.status) : null),
    h("div", { class: "conv__body conv__plain" }, l.text),
    l.status && /^waiting:/.test(l.status) && l.commandId ? decideButtons(l.commandId, l.canDecide) : null);
}

// Keeps a scroll box at the bottom when it was there (or when asked to).
function keepBottom(box, draw) {
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  draw();
  if (atBottom || conv.forceBottom) box.scrollTop = box.scrollHeight;
}

function drawConversation() {
  const now = hubNow();
  drawDock();
  if (ui.tab === "home") return drawHomeThread(now);
  // Other tabs read the thread only to feed the dock; nothing of theirs shows it.
  if (ui.tab !== "conversation") return;
  const leadName = conv.lead?.name || null;
  $("conv-switch-thread").textContent = `You and ${leadName || "the lead"}`;
  for (const b of $("conv-switch").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.conv === conv.view));
  $("conv-thread-pane").hidden = conv.view !== "thread";
  $("conv-between-pane").hidden = conv.view !== "between";
  $("conv-fresh").hidden = conv.view !== "thread" || !conv.lead;
  if (conv.view === "thread" && conv.items) {
    const lines = buildThread(conv.items, { leadName, now, role: me?.role });
    $("conv-scroll").hidden = !lines.length;
    keepBottom($("conv-scroll"), () => patch($("conv-thread"), lines.map(threadLine)));
    patch($("conv-empty"), [!conv.lead
      ? empty("No lead yet", owner() ? "Choose a lead in Settings to talk to one member of staff who can delegate." : "The owner has not chosen a lead yet.",
        owner() ? h("a", { class: "ms-btn ms-btn--primary", href: "#settings" }, "Open Settings") : null)
      : !lines.length ? empty("Nothing said yet", `Ask ${leadName} a question or tell them what to do. They can hand work to other staff, and you see it here.`) : null]);
    $("conv-form").hidden = !conv.lead;
    $("conv-text").placeholder = `Ask or tell ${leadName || "the lead"}…`;
    $("conv-text-label").textContent = `Message ${leadName || "the lead"}`;
    $("conv-hint").hidden = !conv.lead || !conv.busy;
    $("conv-hint").textContent = conv.busy ? `${leadName} is working. A new message waits its turn and goes when they finish.` : "";
  }
  if (conv.view === "between" && conv.feed) drawFeed(now);
  conv.forceBottom = false;
}

function drawFeed(now) {
  // The filter is an agent id, so a renamed member of staff keeps their lines;
  // the chip shows their display name.
  const members = (data?.agents || []).filter((a) => a.kind === "staff").map((a) => [a.id, a.displayName || a.name]).sort((a, b) => a[1].localeCompare(b[1]));
  if (conv.staff && !members.some(([id]) => id === conv.staff)) members.push([conv.staff, conv.staffName || conv.staff]);
  const chosen = members.find(([id]) => id === conv.staff)?.[1] ?? conv.staff;
  patch($("feed-staff"), [["", "Everyone"], ...members].map(([id, label]) =>
    h("button", { type: "button", class: "ms-btn ms-btn--compact chip", "data-feed-staff": id, "aria-pressed": String(conv.staff === id) }, label)));
  for (const b of $("feed-range").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.range === conv.range));
  const lines = buildHandoffLines(conv.feed, { now });
  const seen = new Map();
  const rows = lines.map((l, i) => {
    // No id on a handoff: who, what and when name it, and its state may change.
    const base = `${conv.feed[i].at}|${l.who}|${l.verb}|${l.title}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return handoffRow(l, `${base}#${n}`, l.ref
      ? refButton(l.ref, l.ref.kind === "report" ? "the report" : l.ref.kind === "proposal" ? "the proposal" : "the answer")
      : h("span", { class: "conv__more-gap" }));
  });
  keepBottom($("feed-scroll"), () => patch($("feed-list"), rows.length ? rows
    : [h("li", { class: "feed__empty" }, empty("Nothing handed off", conv.staff
      ? `Nothing about ${chosen} in this time. Choose Everyone or a longer time.`
      : "Reports, proposals, decisions and the lead's orders show up here as they happen."))]));
}

$("conv-switch").addEventListener("click", (event) => {
  const view = event.target.closest("[data-conv]")?.dataset.conv;
  if (!view || view === conv.view) return;
  conv.view = view;
  conv.forceBottom = true;
  drawConversation();
  pollConversation();
});

$("feed-staff").addEventListener("click", (event) => {
  const b = event.target.closest("[data-feed-staff]");
  if (!b) return;
  conv.staff = b.dataset.feedStaff;
  // Kept so the chip keeps its label if that member of staff drops out of the list.
  conv.staffName = b.textContent;
  conv.forceBottom = true;
  pollConversation();
});

$("feed-range").addEventListener("click", (event) => {
  const range = event.target.closest("[data-range]")?.dataset.range;
  if (!range) return;
  conv.range = range;
  conv.forceBottom = true;
  pollConversation();
});

$("view-conversation").addEventListener("toggle", (event) => {
  const id = event.target.dataset?.why;
  if (!id) return;
  if (event.target.open) openWhy.add(id);
  else openWhy.delete(id);
}, true);

$("view-conversation").addEventListener("click", async (event) => {
  const decide = event.target.closest("[data-signoff]");
  if (decide) {
    // A held message goes to the lead; a held order to the member of staff.
    const lead = conv.lead?.name || "the lead";
    await signoff(decide, decide.closest(".conv__line--mine")
      ? { yes: `Sent to ${lead}.`, waits: `Signed off. It goes to ${lead} once ${lead} is free.`, no: `Declined. It will not be sent to ${lead}.` }
      : undefined);
    return pollConversation();
  }
  const b = event.target.closest("[data-ref-kind]");
  if (!b) return;
  const ref = { kind: b.dataset.refKind, id: b.dataset.refId };
  const key = refKey(ref);
  if (openTexts.has(key)) {
    openTexts.delete(key);
    return drawConversation();
  }
  openTexts.add(key);
  // Only an answer is kept; a report or proposal may have a newer version.
  if (texts.get(key)?.state !== "ok" || !textKept(ref)) {
    texts.set(key, { state: "loading" });
    drawConversation();
    try {
      const out = await api(`/api/handoffs/text?${new URLSearchParams(ref)}`);
      texts.set(key, { state: "ok", text: out.text });
    } catch (err) {
      if (err.status === 403) return showSignIn("You were signed out. Sign in again.");
      texts.set(key, { state: err.status === 404 ? "gone" : "error" });
    }
  }
  drawConversation();
});

// One way to say something to the lead: the Conversation tab's composer, and
// the one "/" opens over any page.
async function sendToLead(said) {
  try {
    const res = await fetch("/api/conversation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: said }) });
    const out = await res.json().catch(() => ({}));
    if (res.status === 403 && out.error === "forbidden") return showSignIn("You were signed out. Sign in again."), false;
    if (!res.ok) return flash(CONV_ERRORS[out.error] || "The hub did not take that. Try again.", true), false;
    conv.forceBottom = true;
    pollConversation();
    return true;
  } catch {
    flash("The hub did not answer. Nothing was sent.", true);
    return false;
  }
}

// The composer on the Conversation tab.
function wireComposer(form, text, send) {
  $(form).addEventListener("submit", async (event) => {
    event.preventDefault();
    // Enter again while the first send is on its way must not send it twice.
    if ($(send).disabled) return;
    const said = $(text).value.trim();
    if (!said) return;
    $(send).disabled = true;
    try {
      if (await sendToLead(said)) $(text).value = "";
    } finally {
      $(send).disabled = false;
    }
  });

  // Enter sends; Shift+Enter starts a new line.
  $(text).addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    $(form).requestSubmit();
  });
}

wireComposer("conv-form", "conv-text", "conv-send");

$("conv-fresh").addEventListener("click", async () => {
  try {
    await api("/api/conversation/fresh", {});
    flash(`Your next message starts ${conv.lead?.name || "the lead"} on a new conversation. Earlier messages stay here.`);
    conv.forceBottom = true;
    pollConversation();
  } catch (err) {
    if (err.status === 403) return showSignIn("You were signed out. Sign in again.");
    flash("The hub did not take that. Try again.", true);
  }
});

// ---- settings ----

const SETTINGS_ERRORS = {
  owner_only: "Only an owner can change this.",
  not_yourself: "You cannot disable your own account. Ask another owner.",
  wrong_password: "That is not your current password.",
  unknown_user: "That account no longer exists.",
  unknown_floor: "That floor is already revoked.",
};

function settingsError(id, err) {
  const el = $(id);
  el.textContent = err.message || "The hub did not save that. Try again.";
  el.hidden = false;
}

// Like api(), but carries the hub's own explanation of a refusal.
async function post(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(SETTINGS_ERRORS[out.error] || out.message || "The hub did not save that. Try again."), { status: res.status });
  return out;
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error("That file could not be read."));
    r.readAsDataURL(file);
  });
}

const resetFor = { username: null };

async function loadSettings() {
  $("settings-owner").hidden = !owner();
  if (!owner()) return;
  let s;
  try {
    s = await api("/api/settings");
  } catch {
    return flash("The hub did not send its settings. Try again.", true);
  }
  const f = $("site-form").elements;
  f.name.value = s.site.name;
  f.accent.value = s.site.accent;
  f.logo.value = "";
  f.removeLogo.checked = false;
  $("site-logo-remove-row").hidden = !s.site.hasLogo;

  $("people").replaceChildren(...s.users.map((u) => h("tr", {},
    h("td", {}, u.displayName),
    h("td", {}, u.username),
    h("td", {}, u.role),
    h("td", {}, u.disabledAt ? "Disabled" : "Active"),
    h("td", { class: "is-right" },
      h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact", "data-reset": u.username }, "Reset password"),
      u.username === me.username ? null
        : h("button", { type: "button", class: "ms-btn ms-btn--quiet ms-btn--compact", "data-disable": u.username, "data-to": String(!u.disabledAt) }, u.disabledAt ? "Enable" : "Disable")))));

  const now = Date.now();
  $("settings-floors").replaceChildren(...(s.floors.length ? s.floors.map((fl) => h("tr", {},
    h("td", {}, fl.id),
    h("td", {}, fl.revokedAt ? "Revoked" : fl.presence),
    h("td", {}, fl.lastReport ? `${span(now - fl.lastReport)} ago` : "never"),
    h("td", { class: "is-right" }, fl.revokedAt ? null
      : h("button", { type: "button", class: "ms-btn ms-btn--danger ms-btn--compact", "data-revoke": fl.id }, "Revoke"))))
    : [h("tr", {}, h("td", { colspan: "4" }, "No floors yet."))]));

  drawLeadSettings().catch(() => flash("The hub did not send the lead settings. Try again.", true));

  const PROVIDER = { connected: "Connected", revoked: "Revoked by your provider", none: "Not connected" };
  $("hub-facts").replaceChildren(
    h("dt", {}, "Version"), h("dd", {}, s.hub.version),
    h("dt", {}, "Provider"), h("dd", {}, PROVIDER[s.hub.provider] + (s.hub.url ? ` · ${s.hub.url}` : "")),
    ...(s.hub.hubId ? [h("dt", {}, "Hub id"), h("dd", {}, s.hub.hubId)] : []),
  );
}

// The lead and who applies changes. Ids stored as applying changes that are not
// on the list now (their floor is not reporting) are kept when saving, since the
// hub replaces the whole list.
const leadSettings = { hiddenApplies: [] };

const LEAD_ERRORS = {
  not_staff: "Only staff can lead. Choose someone on staff.",
  no_answers: "Their floor does not send back answers, so they cannot lead.",
  unknown_agent: "They are no longer on the staff list.",
};

async function drawLeadSettings() {
  const [agents, lead] = await Promise.all([api("/api/agents"), api("/api/lead")]);
  const staff = agents.agents.filter((a) => a.kind === "staff")
    .map((a) => ({ id: a.id, name: a.displayName || a.name, machine: a.machine, answers: a.answers }))
    .sort((x, y) => x.name.localeCompare(y.name));
  const can = staff.filter((a) => a.answers);
  $("lead-pick").replaceChildren(
    h("option", { value: "" }, "No lead"),
    ...can.map((a) => h("option", { value: a.id, selected: lead.lead?.agentId === a.id }, `${a.name} · floor ${a.machine}`)));
  $("lead-pick").value = lead.lead?.agentId ?? "";
  $("lead-none").hidden = can.length > 0;
  $("lead-error").hidden = true;
  const shown = new Set(staff.map((a) => a.id));
  const marked = new Set(lead.appliesChanges);
  leadSettings.hiddenApplies = lead.appliesChanges.filter((id) => !shown.has(id));
  $("applies-list").replaceChildren(...(staff.length
    ? staff.map((a) => h("label", { class: "choice" },
      h("input", { type: "checkbox", name: "applies", value: a.id, checked: marked.has(a.id) }),
      h("span", {}, h("b", {}, a.name), ` · floor ${a.machine}`)))
    : [h("p", { class: "ms-meta" }, "Nobody on staff is reporting right now.")]));
  $("applies-error").hidden = true;
}

$("lead-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("lead-error").hidden = true;
  const agentId = $("lead-pick").value || null;
  try {
    const res = await fetch("/api/settings/lead", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentId }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(LEAD_ERRORS[out.error] || SETTINGS_ERRORS[out.error] || "The hub did not save that. Try again.");
    flash(agentId ? `${$("lead-pick").selectedOptions[0].textContent.split(" · ")[0]} is the lead. Talk to them on the Conversation tab.` : "No lead. The Conversation tab waits until you choose one.");
    conv.lead = null;
    conv.items = null;
    drawLeadSettings().catch(() => null);
  } catch (err) {
    settingsError("lead-error", err);
  }
});

$("applies-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("applies-error").hidden = true;
  const checked = [...$("applies-list").querySelectorAll("input[name=applies]:checked")].map((i) => i.value);
  try {
    await post("/api/settings/applies-changes", { agentIds: [...checked, ...leadSettings.hiddenApplies] });
    flash("Saved. The lead's orders to them wait for your sign-off.");
    drawLeadSettings().catch(() => null);
  } catch (err) {
    settingsError("applies-error", err);
  }
});

$("site-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  $("site-error").hidden = true;
  const body = { name: f.name.value, accent: f.accent.value };
  try {
    const file = f.logo.files[0];
    if (file) {
      if (file.size > 28_000) throw new Error("The logo must be under 28 KB.");
      body.logo = await readFile(file);
    } else if (f.removeLogo.checked) body.logo = null;
    await post("/api/settings/site", body);
    location.reload(); // the name, accent and logo appear on every part of the page
  } catch (err) {
    settingsError("site-error", err);
  }
});

$("user-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  $("user-error").hidden = true;
  try {
    const out = await post("/api/users", { displayName: f.displayName.value, username: f.username.value, role: f.role.value, password: f.password.value });
    event.target.reset();
    flash(`${out.user.displayName} can now sign in as ${out.user.username}.`);
    loadSettings();
  } catch (err) {
    settingsError("user-error", err);
  }
});

$("view-settings").addEventListener("click", async (event) => {
  const b = event.target.closest("button");
  if (!b) return;
  try {
    if (b.dataset.disable) {
      if (b.dataset.to === "true" && !await ask(`Disable ${b.dataset.disable}?`, "They are signed out at once and cannot sign in until an owner enables them again.", "Disable")) return;
      await post("/api/users/disable", { username: b.dataset.disable, disabled: b.dataset.to === "true" });
      flash(b.dataset.to === "true" ? `${b.dataset.disable} is disabled and signed out.` : `${b.dataset.disable} can sign in again.`);
      loadSettings();
    } else if (b.dataset.revoke) {
      if (!await ask(`Revoke floor ${b.dataset.revoke}?`, "The hub stops accepting its reports at once. To bring it back, add it again.", "Revoke")) return;
      await post("/api/floors/revoke", { id: b.dataset.revoke });
      flash(`Floor ${b.dataset.revoke} is revoked.`);
      loadSettings();
      refresh();
    } else if (b.dataset.reset) {
      resetFor.username = b.dataset.reset;
      $("reset-title").textContent = `Reset password for ${b.dataset.reset}`;
      $("reset-form").reset();
      $("reset-error").hidden = true;
      $("reset").showModal();
    }
  } catch (err) {
    flash(err.message, true);
  }
});

$("reset-cancel").addEventListener("click", () => $("reset").close());
$("reset-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await post("/api/users/password", { username: resetFor.username, password: event.target.elements.password.value });
    $("reset").close();
    if (resetFor.username === me.username) return showSignIn("Your password was changed. Sign in with the new one.");
    flash(`${resetFor.username} is signed out and can sign in with the new password.`);
  } catch (err) {
    settingsError("reset-error", err);
  }
});

$("mypass-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  $("mypass-error").hidden = true;
  try {
    await post("/api/me/password", { current: f.current.value, password: f.password.value });
    event.target.reset();
    showSignIn("Your password was changed. Sign in with the new one.");
  } catch (err) {
    settingsError("mypass-error", err);
  }
});

// ---- start ----

async function start() {
  try {
    // The view chosen last; the live wall when there is none.
    const saved = localStorage.getItem("staffView") || "live";
    $("density").querySelector(`[data-density="${saved}"]`)?.click();
  } catch { /* storage blocked */ }

  const health = await fetch("/_health").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  hubVersion = health?.version || null;

  const site = await api("/api/site").catch(() => ({ name: null }));
  setupNeeded = site.setupNeeded === true;
  const name = site.name || "Switchboard";
  for (const id of ["site-name", "signin-site"]) $(id).textContent = name;
  // A site with no name yet keeps the Switchboard mark the page ships with.
  for (const id of ["site-logo", "signin-logo"]) {
    if (site.hasLogo) $(id).replaceChildren(h("img", { class: "logo-img", src: "/logo", alt: "" }));
    else if (site.name) $(id).textContent = initials(name);
    else continue;
    $(id).classList.remove("ms-bar__logo--mark");
  }
  $("foot-site").textContent = name;
  siteName = name;
  showTab(location.hash.slice(1));
  // Titles and headings resolve with a scramble, and again when one changes.
  watchHeadings();

  try {
    showApp(await api("/api/me"));
  } catch {
    showSignIn();
  }
}

start();

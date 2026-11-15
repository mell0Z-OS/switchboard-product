// Staff page. Plain DOM, no dependencies, no inline script or style (strict CSP).
// staff.js decides what to show; this file draws it and talks to the hub.

import { buildView, initials } from "/staff.js";

const POLL_MS = 5000;
const $ = (id) => document.getElementById(id);

const ui = { filter: "all", query: "", density: "comfortable", openLogs: new Set() };
let data = null; // { agents, floors, commands, now, at }
let me = null;
let timer = null;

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
  me = null;
  data = null;
  $("app").hidden = true;
  $("signin").hidden = false;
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
  refresh();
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

// ---- data ----

async function refresh() {
  clearTimeout(timer);
  try {
    const [agents, floors, commands] = await Promise.all([api("/api/agents"), api("/api/floors"), api("/api/commands")]);
    data = { agents: agents.agents, floors: floors.floors, commands: commands.commands, now: agents.now, at: Date.now() };
    $("stale").hidden = true;
  } catch (err) {
    if (err.status === 403) return showSignIn("You were signed out. Sign in again.");
    $("stale").hidden = false;
  }
  draw();
  if (me) timer = setTimeout(refresh, POLL_MS);
}

document.addEventListener("visibilitychange", () => {
  if (!me) return;
  if (document.hidden) clearTimeout(timer);
  else refresh();
});

// ---- drawing ----

function card(m) {
  const log = m.logs.length
    ? h("details", { class: "log", "data-log": m.id, open: ui.openLogs.has(m.id) },
      h("summary", { class: "ms-meta" }, `Work log · last ${m.logs.length} ${m.logs.length === 1 ? "line" : "lines"}`),
      h("pre", { class: "ms-cmd__out log__lines", tabindex: "0" }, m.logs.join("\n")))
    : null;
  return h("article", { class: "ms-card" },
    h("div", { class: "ms-card__head" },
      h("div", {},
        h("h3", { class: "ms-card__title" }, m.name),
        h("div", { class: "ms-meta" }, [m.checkin, m.version ? `version ${m.version}` : null].filter(Boolean).join(" · "))),
      pill(m.pill, m.glyph, m.state)),
    h("p", { class: `card__task${m.out ? " is-out" : ""}` }, m.task),
    log,
    m.workspaceUrl
      ? h("div", { class: "ms-card__row" }, h("a", { class: "ms-btn ms-btn--quiet", href: m.workspaceUrl, target: "_blank", rel: "noopener noreferrer" }, "Open workspace"))
      : null);
}

function row(m) {
  return h("tr", {},
    h("td", {}, m.name),
    h("td", { class: "rows__state" }, pill(m.pill, m.glyph, m.state)),
    h("td", { class: m.out ? "is-out" : null }, m.task),
    h("td", { class: "ms-meta" }, m.checkin));
}

function floor(f) {
  const body = f.empty
    ? h("p", { class: "floor__empty" }, "Nobody on staff on this floor yet.")
    : ui.density === "compact"
      ? h("div", { class: "floor__scroll" }, h("table", { class: "rows" }, h("tbody", {}, f.staff.map(row))))
      : h("div", { class: "floor__cards" }, f.staff.map(card));
  return h("div", { class: "floor" },
    h("div", { class: "floor__head" },
      pill(f.pill, f.glyph, f.status),
      h("span", { class: "floor__name" }, f.id),
      h("span", { class: "ms-spacer" }),
      h("span", { class: "ms-meta" }, f.stats)),
    body);
}

function order(o) {
  return h("div", { class: `ms-cmd${o.failed ? " ms-cmd--fail" : ""}` },
    pill(o.pill, o.glyph, o.state, o.mark),
    h("div", { class: "ms-cmd__body" },
      h("span", { class: "ms-cmd__what" }, h("b", {}, o.action), ` ${o.target}`),
      o.message ? h("span", { class: "order__quote" }, `“${o.message}”`) : null,
      o.output ? h("pre", { class: "ms-cmd__out" }, o.output) : null,
      h("span", { class: "ms-meta" }, o.meta)));
}

function attentionItem(item) {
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

function empty(title, text) {
  return h("div", { class: "ms-empty" },
    h("div", { class: "ms-empty__roll", "aria-hidden": "true" },
      h("span", { class: "ms-glyph ms-glyph--lg ms-glyph--hollow" }),
      h("span", { class: "ms-glyph ms-glyph--lg ms-glyph--hollow" }),
      h("span", { class: "ms-glyph ms-glyph--lg ms-glyph--hollow" })),
    h("p", { class: "ms-empty__title" }, title),
    h("p", { class: "ms-empty__text" }, text));
}

function draw() {
  if (!data) return;
  // The hub's clock at fetch time, moved on by how long ago that was.
  const now = data.now + (Date.now() - data.at);
  const view = buildView({ ...data, now, filter: ui.filter, query: ui.query });

  $("summary").textContent = view.summary;

  $("tiles").replaceChildren(...view.tiles.map((t) =>
    h("div", { class: `tile${t.value === "0" ? " tile--zero" : ""}` },
      h("span", { class: "ms-label tile__label" }, h("span", { class: `ms-glyph ${t.glyph} ${t.tone}`, "aria-hidden": "true" }, t.mark), t.label),
      h("span", { class: "tile__value" }, t.value),
      h("span", { class: "ms-meta" }, t.sub))));

  $("attention").hidden = view.attention.length === 0;
  $("attention-head").textContent = `Needs your attention · ${view.attention.length}`;
  $("attention-list").replaceChildren(...view.attention.map(attentionItem));

  $("chips").replaceChildren(...view.chips.map((c) =>
    h("button", { type: "button", class: "ms-btn ms-btn--compact chip", "data-filter": c.id, "aria-pressed": String(c.pressed) }, c.label)));

  const floors = $("floors");
  if (view.noFloors) {
    floors.replaceChildren(empty("No floors yet", "A floor is a machine that checks in to this hub. Enrol one on the hub with: wardroom-hub floor add <name>, then start the floor service on that machine with the token it prints."));
  } else if (view.noMatches) {
    floors.replaceChildren(empty("Nobody matches", "No one on staff fits that filter and search. Clear the search or choose All."));
  } else {
    floors.replaceChildren(...view.floors.filter((f) => f.visible).map(floor));
  }

  $("orders").replaceChildren(view.orders.length
    ? h("div", { class: "ms-cmds" }, view.orders.map(order))
    : empty("No work orders yet", "Instructions given to staff are listed here with what came of them."));
}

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
  try { localStorage.setItem("density", choice); } catch { /* storage blocked */ }
  draw();
});

// Remember which work logs are open across redraws.
$("floors").addEventListener("toggle", (event) => {
  const id = event.target.dataset?.log;
  if (!id) return;
  if (event.target.open) ui.openLogs.add(id);
  else ui.openLogs.delete(id);
}, true);

// ---- start ----

async function start() {
  try {
    const saved = localStorage.getItem("density");
    if (saved === "compact") $("density").querySelector('[data-density="compact"]').click();
  } catch { /* storage blocked */ }

  const site = await api("/api/site").catch(() => ({ name: null }));
  const name = site.name || "Wardroom";
  for (const id of ["site-name", "signin-site"]) $(id).textContent = name;
  for (const id of ["site-logo", "signin-logo"]) $(id).textContent = initials(name);
  $("foot-site").textContent = name;
  document.title = `Staff · ${name}`;

  try {
    showApp(await api("/api/me"));
  } catch {
    showSignIn();
  }
}

start();

// Provider console. Plain DOM, no dependencies, no inline script (strict CSP).

const $ = (id) => document.getElementById(id);
let next = null;

// The backend answers in JSON, errors included. Anything else was written in
// front of it: Cloudflare's error page, or the Access sign-in page once a
// session has run out. Say so, rather than letting JSON.parse fail and
// reporting its message as though the backend had sent it.
const NOT_JSON = "The backend did not answer. Reload the page and sign in again.";

async function jsonBody(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function api(path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(path, init);
  if (!res.ok) throw Object.assign(new Error(`${path} ${res.status}`), { status: res.status });
  const out = await jsonBody(res);
  if (out === null) throw Object.assign(new Error(NOT_JSON), { status: res.status });
  return out;
}

function notice(text) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

function show(view) {
  for (const section of document.querySelectorAll("section[data-view]")) section.hidden = section.dataset.view !== view;
  for (const button of document.querySelectorAll("#nav button")) {
    if (button.dataset.view === view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  // The section is in the address, so a reload or a shared link opens it again.
  if (view !== "tenants") history.replaceState(null, "", `#${view}`);
  if (view === "records") loadRecords(true).catch(fail);
  if (view === "tenants") showTenantList().catch(fail);
  if (view === "health") loadHealth().catch(fail);
  if (view === "releases") loadReleases().catch(fail);
}

// ---- releases ----

function releaseActions(r) {
  const wrap = document.createElement("div");
  wrap.className = "acts";
  const button = (label, data) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    Object.assign(b.dataset, data);
    wrap.append(b);
  };
  if (r.state === "Pulled") {
    wrap.textContent = `Pulled by ${r.pulledBy}: ${r.pullReason}`;
    return wrap;
  }
  if (r.state === "Not released") button("Send to pilot", { version: r.version, to: "pilot" });
  if (r.state === "Pilot") button("Stable for 10% of hubs", { version: r.version, to: "stable", percent: "10" });
  if (r.stablePercent && r.stablePercent < 100) {
    for (const p of [25, 50, 100]) if (p > r.stablePercent) button(p === 100 ? "All hubs" : `${p}%`, { version: r.version, to: "stable", percent: String(p) });
  }
  if (r.state !== "Not released") button("Pull back", { version: r.version, pull: "1" });
  return wrap;
}

async function loadReleases() {
  const { releases } = await api("/api/releases");
  $("releases").replaceChildren(...releases.map((r) =>
    rowOf([r.version, r.architectures.join(", "), r.state, `${when(r.addedAt)} by ${r.addedBy}`, releaseActions(r)], r.state === "Pulled" ? "pulled" : "")));
  $("releases-table").hidden = releases.length === 0;
  $("releases-empty").hidden = releases.length > 0;
}

$("releases").addEventListener("click", async (event) => {
  const b = event.target.closest("button");
  if (!b) return;
  const { version, to, percent, pull } = b.dataset;
  let body;
  if (pull) {
    const reason = prompt(`Pull ${version} back? Hubs on it go back to the release before. Say why, for the records:`);
    if (!reason?.trim()) return;
    body = { version, pull: reason };
  } else {
    const what = to === "pilot" ? "pilot tenants" : percent === "100" ? "every stable hub" : `${percent}% of stable hubs`;
    if (!confirm(`Release ${version} to ${what}?`)) return;
    body = { version, to, percent: percent ? Number(percent) : undefined };
  }
  try {
    await api("/api/releases", body);
    notice("");
  } catch (err) {
    notice(err.status === 409 ? "That step is not allowed from here. Reload and try again." : `Something went wrong: ${err.message}`);
  }
  loadReleases().catch(fail);
});

$("detail-channel").addEventListener("change", async (event) => {
  try {
    await api("/api/tenant/channel", { tenantId: openTenant, channel: event.target.value });
  } catch (err) {
    fail(err);
  }
});

$("detail-support").addEventListener("change", async (event) => {
  try {
    await api("/api/tenant", { tenantId: openTenant, support: event.target.value });
  } catch (err) {
    fail(err);
  }
});

// ---- site health ----

function ago(iso, now) {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.parse(now) - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

async function loadHealth() {
  const data = await api("/api/health");
  const n = data.alerts.length;
  $("health-badge").textContent = String(n);
  $("health-badge").hidden = n === 0;
  $("health-alerts").hidden = n === 0;
  $("health-alerts-title").textContent = n === 1 ? "1 site has gone quiet" : `${n} sites have gone quiet`;
  $("health-alerts-list").replaceChildren(...data.alerts.map((h) => {
    const li = document.createElement("li");
    li.textContent = `${h.tenant}: last heard from ${ago(h.lastCheckin, data.now)}, flagged ${ago(h.quietSince, data.now)}`;
    return li;
  }));
  $("health-rows").replaceChildren(...data.hubs.map((h) => {
    const tr = rowOf([h.tenant, h.state, ago(h.lastCheckin, data.now), h.floors ?? "", h.staff ?? "", h.version || "", h.target || "", h.id],
      h.state === "Quiet" ? "quiet" : h.state === "Out of date" ? "behind" : "");
    return tr;
  }));
  $("health-table").hidden = data.hubs.length === 0;
  $("health-empty").hidden = data.hubs.length > 0;
  $("health-note").textContent = data.hubs.length
    ? `A hub is flagged quiet after ${data.quietAfterMin} minutes without a check-in. Hubs send their version and two counts, nothing else.`
    : "";
}

// Keep the badge and the open view current.
setInterval(() => {
  if (document.hidden) return;
  loadHealth().catch(() => {});
}, 30_000);

// ---- tenants ----

const when = (iso) => (iso ? new Date(iso).toLocaleString() : "");
let openTenant = null;

function rowOf(cells, className) {
  const tr = document.createElement("tr");
  if (className) tr.className = className;
  for (const c of cells) {
    const td = document.createElement("td");
    if (c instanceof Node) td.append(c);
    else td.textContent = c ?? "";
    tr.append(td);
  }
  return tr;
}

async function showTenantList() {
  openTenant = null;
  if (location.hash) history.replaceState(null, "", location.pathname);
  $("tenant-detail").hidden = true;
  $("tenant-list").hidden = false;
  const { tenants } = await api("/api/tenants");
  $("tenants").replaceChildren(...tenants.map((t) => {
    const tr = rowOf([t.name, t.status, String(t.hubs), `${t.contactName} · ${t.contactEmail}`, when(t.createdAt)], "pick");
    tr.tabIndex = 0;
    tr.dataset.id = t.id;
    return tr;
  }));
  $("tenants-table").hidden = tenants.length === 0;
  $("tenants-empty").hidden = tenants.length > 0;
}

function showInstall(install) {
  $("install").hidden = !install;
  if (!install) return;
  $("install-code").textContent = install.code;
  $("install-command").textContent = install.command;
  $("install-expires").textContent = `Valid until ${when(install.expiresAt)}, or until it is used.`;
}

async function showTenant(id, install = null) {
  const data = await api(`/api/tenant?id=${encodeURIComponent(id)}`);
  openTenant = id;
  // A tenant's page has its own address, so it can be bookmarked or reloaded.
  history.replaceState(null, "", `#tenant=${encodeURIComponent(id)}`);
  $("tenant-list").hidden = true;
  $("tenant-detail").hidden = false;
  $("detail-name").textContent = data.tenant.name;
  $("detail-channel").value = data.tenant.channel || "stable";
  $("detail-support").value = data.tenant.support || "off";
  const edit = $("tenant-edit").elements;
  edit.name.value = data.tenant.name;
  edit.accent.value = data.tenant.accent || "#2847c9";
  edit.contactName.value = data.tenant.contactName;
  edit.contactEmail.value = data.tenant.contactEmail;
  edit.logo.value = "";
  edit.clearLogo.checked = false;
  const archived = Boolean(data.tenant.archivedAt);
  $("tenant-archive").hidden = archived;
  $("code-new").disabled = archived;
  $("ship-new").disabled = archived;
  $("detail-meta").textContent = archived
    ? `${data.tenant.contactName} · ${data.tenant.contactEmail} · archived ${when(data.tenant.archivedAt)} by ${data.tenant.archivedBy}`
    : `${data.tenant.contactName} · ${data.tenant.contactEmail} · created ${when(data.tenant.createdAt)} by ${data.tenant.createdBy}`;
  showInstall(install);
  $("ship").hidden = true;
  $("hubs").replaceChildren(...data.hubs.map((h) => {
    let action = "";
    if (!h.revokedAt) {
      action = document.createElement("button");
      action.type = "button";
      action.textContent = "Revoke";
      action.className = "danger";
      action.dataset.revoke = h.id;
    }
    return rowOf([h.id, when(h.enrolledAt), h.version || "", h.revokedAt ? `Revoked ${when(h.revokedAt)} by ${h.revokedBy}` : "Enrolled", action]);
  }));
  $("hubs-table").hidden = data.hubs.length === 0;
  $("hubs-empty").hidden = data.hubs.length > 0;
  $("codes").replaceChildren(...data.codes.map((c) => rowOf([when(c.createdAt), c.createdBy, when(c.expiresAt), c.state])));
  const mail = await api(`/api/messages?tenant=${encodeURIComponent(id)}`);
  $("mail-form").hidden = !mail.enabled || archived;
  $("mail-state").textContent = !mail.enabled
    ? "Email is off: the backend has no SMTP settings."
    : archived
      ? "This tenant is archived, so no email can be sent."
      : `Sent from ${mail.from} to ${data.tenant.contactName} <${data.tenant.contactEmail}>. Replies arrive in that mailbox.`;
  $("mail-rows").replaceChildren(...mail.messages.map((m) => rowOf([when(m.at), m.sentBy, m.subject, m.state === "sent" ? "Sent" : `Failed: ${m.error}`])));
  $("mail-table").hidden = mail.messages.length === 0;
  const sup = await api(`/api/support?tenant=${encodeURIComponent(id)}`);
  $("sup-view").hidden = true;
  $("sup-rows").replaceChildren(...sup.sessions.map((s) => {
    let action = "";
    if (s.open) {
      action = document.createElement("button");
      action.type = "button";
      action.textContent = "Open support view";
      action.dataset.grant = s.id;
      action.dataset.level = s.level;
    }
    return rowOf([when(s.openedAt), s.grantedBy, s.level === "act" ? "View and act" : "View", when(s.expiresAt), s.open ? "Open" : `Ended: ${s.endReason}`, action]);
  }));
  $("sup-table").hidden = sup.sessions.length === 0;
  $("sup-empty").hidden = sup.sessions.length > 0;
  const diag = await api(`/api/diagnostics?tenant=${encodeURIComponent(id)}`);
  $("diag-view").hidden = true;
  $("diag-rows").replaceChildren(...diag.diagnostics.map((d) => {
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = "Open";
    open.dataset.diag = d.id;
    return rowOf([when(d.receivedAt), d.sentBy, d.note || "", `${Math.round(d.size / 1024)} KB`, open]);
  }));
  $("diag-table").hidden = diag.diagnostics.length === 0;
  $("diag-empty").hidden = diag.diagnostics.length > 0;
}

const readFile = (file) => new Promise((done, bad) => {
  const reader = new FileReader();
  reader.onload = () => done(reader.result);
  reader.onerror = () => bad(reader.error);
  reader.readAsDataURL(file);
});

const TENANT_ERRORS = {
  name_required: "Enter the company name.",
  accent_invalid: "Choose an accent colour.",
  contact_name_required: "Enter a contact name.",
  contact_email_invalid: "Enter a contact email address.",
  logo_invalid: "The logo must be a PNG, JPEG or WebP under 28 KB.",
};

function tenantError(text) {
  $("tenant-error").textContent = text;
  $("tenant-error").hidden = !text;
}

$("tenant-new").addEventListener("click", () => {
  $("tenant-form").hidden = false;
  $("tenant-form").elements.name.focus();
});

$("tenant-cancel").addEventListener("click", () => {
  $("tenant-form").reset();
  $("tenant-form").hidden = true;
  tenantError("");
});

$("tenant-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  const body = { name: f.name.value, accent: f.accent.value, contactName: f.contactName.value, contactEmail: f.contactEmail.value };
  try {
    const file = f.logo.files[0];
    if (file) {
      if (file.size > 28_000) return tenantError(TENANT_ERRORS.logo_invalid);
      body.logo = await readFile(file);
    }
    const res = await fetch("/api/tenants", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = await jsonBody(res);
    if (out === null) return tenantError(NOT_JSON);
    if (!res.ok) return tenantError(TENANT_ERRORS[out.error] || `The backend refused: ${out.error || res.status}`);
    event.target.reset();
    event.target.hidden = true;
    tenantError("");
    await showTenant(out.tenant.id, out.install);
  } catch (err) {
    tenantError(`Something went wrong: ${err.message}`);
  }
});

function pickTenant(event) {
  const id = event.target.closest("tr")?.dataset.id;
  if (id && (event.type === "click" || event.key === "Enter")) showTenant(id).catch(fail);
}
$("tenants").addEventListener("click", pickTenant);
$("tenants").addEventListener("keydown", pickTenant);

$("tenant-back").addEventListener("click", () => showTenantList().catch(fail));

// ---- remote support view ----

let supGrant = null;
async function relay(method, path, body) {
  const res = await fetch("/api/support/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grantId: supGrant.id, method, path, body }) });
  const out = (await jsonBody(res)) ?? {};
  if (!res.ok) throw Object.assign(new Error(out.error || String(res.status)), { status: res.status, delivered: out.delivered === true });
  return out;
}

async function loadSupportView() {
  $("sup-view-note").textContent = "Asking the hub…";
  try {
    const { agents } = await relay("GET", "/api/agents");
    $("sup-staff").replaceChildren(...agents.map((a) => rowOf([a.displayName || a.name, a.machine, a.kind, a.presence, a.currentTask || ""])));
    const staff = agents.filter((a) => a.kind === "staff");
    $("sup-order-to").replaceChildren(...staff.map((a) => {
      const o = document.createElement("option");
      o.value = a.id;
      o.textContent = a.displayName || a.name;
      return o;
    }));
    $("sup-order").hidden = supGrant.level !== "act" || staff.length === 0;
    $("sup-view-note").textContent = `Read through the hub at ${new Date().toLocaleTimeString()}. Every request is recorded on both sides.`;
  } catch (err) {
    $("sup-view-note").textContent = err.message === "no_open_grant"
      ? "The session has ended."
      : err.status === 504 ? "The hub did not answer in time. It may be offline." : `The hub refused: ${err.message}`;
  }
}

$("sup-rows").addEventListener("click", (event) => {
  const b = event.target.closest("button[data-grant]");
  if (!b) return;
  supGrant = { id: b.dataset.grant, level: b.dataset.level };
  $("sup-view-title").textContent = `Support view (${supGrant.level === "act" ? "view and act" : "view only"})`;
  $("sup-view").hidden = false;
  loadSupportView();
});
$("sup-refresh").addEventListener("click", loadSupportView);
$("sup-order").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const out = await relay("POST", "/api/commands", { action: "direct", agentId: $("sup-order-to").value, message: $("sup-order-text").value });
    $("sup-order-text").value = "";
    $("sup-view-note").textContent = out.held ? "Sent. It waits for the owner's sign-off." : "Sent. It goes out at the floor's next check-in.";
  } catch (err) {
    $("sup-view-note").textContent = err.status === 504 && err.delivered
      ? "The hub took the instruction but did not confirm in time. Check the staff list before sending it again."
      : err.status === 504 ? "Not sent: the hub did not answer in time. It may be offline." : `Not sent: ${err.message}`;
  }
});

$("diag-rows").addEventListener("click", async (event) => {
  const id = event.target.dataset?.diag;
  if (!id) return;
  try {
    const d = await api(`/api/diagnostic?id=${encodeURIComponent(id)}`);
    const { log, ...rest } = d.bundle;
    $("diag-view").textContent = `${JSON.stringify(rest, null, 2)}\n\n--- hub log ---\n${log || "(empty)"}`;
    $("diag-view").hidden = false;
    $("diag-view").scrollIntoView({ block: "nearest" });
  } catch (err) {
    fail(err);
  }
});

function editError(text) {
  $("edit-error").textContent = text;
  $("edit-error").hidden = !text;
}

$("tenant-edit").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  const body = { tenantId: openTenant, name: f.name.value, accent: f.accent.value, contactName: f.contactName.value, contactEmail: f.contactEmail.value };
  try {
    if (f.clearLogo.checked) body.logo = null;
    else if (f.logo.files[0]) {
      if (f.logo.files[0].size > 28_000) return editError(TENANT_ERRORS.logo_invalid);
      body.logo = await readFile(f.logo.files[0]);
    }
    const res = await fetch("/api/tenant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = await jsonBody(res);
    if (out === null) return editError(NOT_JSON);
    if (!res.ok) return editError(TENANT_ERRORS[out.error] || `The backend refused: ${out.error || res.status}`);
    editError("");
    await showTenant(openTenant);
  } catch (err) {
    editError(`Something went wrong: ${err.message}`);
  }
});

const MAIL_ERRORS = {
  subject_required: "Enter a subject.",
  text_required: "Write the message.",
  mail_not_configured: "Email is off: the backend has no SMTP settings.",
  tenant_archived: "This tenant is archived.",
  send_failed: "The mail server refused it. The reason is in the list below.",
};

function mailError(text) {
  $("mail-error").textContent = text;
  $("mail-error").hidden = !text;
}

$("mail-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const res = await fetch("/api/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: openTenant, subject: form.elements.subject.value, text: form.elements.text.value }),
    });
    const out = await jsonBody(res);
    if (out === null) mailError(NOT_JSON);
    else if (!res.ok) mailError(MAIL_ERRORS[out.error] || `The backend refused: ${out.error || res.status}`);
    else {
      mailError("");
      form.reset();
    }
    await showTenant(openTenant);
  } catch (err) {
    mailError(`Something went wrong: ${err.message}`);
  } finally {
    button.disabled = false;
  }
});

$("tenant-archive").addEventListener("click", async () => {
  const name = $("detail-name").textContent;
  if (!confirm(`Archive ${name}? Its hubs are revoked, unused install codes expire, and it cannot enrol again. This cannot be undone from here.`)) return;
  try {
    await api("/api/tenant/archive", { tenantId: openTenant });
    await showTenant(openTenant);
  } catch (err) {
    editError(err.status === 409 ? "This tenant is already archived." : `Something went wrong: ${err.message}`);
  }
});

$("ship-new").addEventListener("click", async () => {
  if (!confirm("Prepare a box for this tenant? Any previous box token stops working.")) return;
  try {
    const out = await api("/api/tenant/ship", { tenantId: openTenant });
    $("ship").hidden = false;
    $("ship-token").textContent = out.token;
  } catch (err) {
    fail(err);
  }
});

$("code-new").addEventListener("click", async () => {
  if (!confirm("Issue a new install code? Any unused code for this tenant stops working.")) return;
  try {
    const out = await api("/api/tenant/code", { tenantId: openTenant });
    await showTenant(openTenant, out.install);
  } catch (err) {
    fail(err);
  }
});

$("hubs").addEventListener("click", async (event) => {
  const hubId = event.target.dataset?.revoke;
  if (!hubId || !confirm(`Revoke ${hubId}? The hub will learn on its next check-in, stop contacting the backend, and can enrol again with a new install code.`)) return;
  try {
    await api("/api/hubs/revoke", { hubId });
    await showTenant(openTenant);
  } catch (err) {
    fail(err);
  }
});

for (const [button, source] of [["copy-code", "install-code"], ["copy-command", "install-command"], ["copy-ship", "ship-token"]]) {
  $(button).addEventListener("click", async () => {
    const label = $(button).textContent;
    try {
      await navigator.clipboard.writeText($(source).textContent);
      $(button).textContent = "Copied";
    } catch {
      $(button).textContent = "Copy failed. Select it by hand.";
    }
    setTimeout(() => { $(button).textContent = label; }, 2000);
  });
}

function detailText(record) {
  const parts = [];
  if (record.target) parts.push(record.target);
  for (const [k, v] of Object.entries(record.detail || {})) parts.push(k === "text" ? String(v) : `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  return parts.join(" · ");
}

function cell(className, text) {
  const td = document.createElement("td");
  td.className = className;
  td.textContent = text;
  return td;
}

async function loadRecords(reset) {
  const data = await api(`/api/records${!reset && next ? `?before=${encodeURIComponent(next)}` : ""}`);
  const body = $("records");
  if (reset) body.replaceChildren();
  for (const record of data.records) {
    const tr = document.createElement("tr");
    tr.append(
      cell("when", new Date(record.at).toLocaleString()),
      cell("who", record.actor),
      cell("action", record.action),
      cell("detail", detailText(record)),
    );
    body.append(tr);
  }
  next = data.next;
  $("more").hidden = !next;
  $("records-empty").hidden = body.children.length > 0;
}

function fail(err) {
  notice(err.status === 403
    ? "You are not signed in as an operator. Sign in through Cloudflare Access, and check your email is on the operator list."
    : `Something went wrong: ${err.message}`);
}

async function start() {
  const me = await api("/api/me");
  $("who").textContent = me.email;
  // One sign-in record per browser session, not per page load.
  let seen = false;
  try { seen = sessionStorage.getItem("signed-in") === me.email; } catch { /* storage blocked */ }
  if (!seen) {
    await api("/api/session", {});
    try { sessionStorage.setItem("signed-in", me.email); } catch { /* storage blocked */ }
  }
  loadHealth().catch(() => {});
  if (location.hash === "#health") return show("health");
  if (location.hash === "#releases") return show("releases");
  if (location.hash === "#records") return show("records");
  const linked = /^#tenant=([\w%-]+)$/.exec(location.hash);
  if (linked) await showTenant(decodeURIComponent(linked[1])).catch(() => showTenantList());
  else await showTenantList();
}

$("nav").addEventListener("click", (event) => {
  const view = event.target.closest("button")?.dataset.view;
  if (view) show(view);
});

$("more").addEventListener("click", () => loadRecords(false).catch(fail));

$("note").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("note-text");
  const text = input.value.trim();
  if (!text) return;
  try {
    await api("/api/notes", { text });
    input.value = "";
    notice("");
    await loadRecords(true);
  } catch (err) {
    fail(err);
  }
});

start().catch(fail);

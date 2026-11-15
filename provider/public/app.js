// Provider console. Plain DOM, no dependencies, no inline script (strict CSP).

const $ = (id) => document.getElementById(id);
let next = null;

async function api(path, body) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(path, init);
  if (!res.ok) throw Object.assign(new Error(`${path} ${res.status}`), { status: res.status });
  return res.json();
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
  if (view === "records") loadRecords(true).catch(fail);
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

// Setup wizard. The one-time token comes in the link's #fragment, which
// browsers never send to a server or write to a log.

const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, "", "/setup");

async function call(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-setup-token": token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  return { status: res.status, out };
}

function stop(title, text) {
  $("setup-stop-title").textContent = title;
  $("setup-stop-text").textContent = text;
  $("setup-stop").hidden = false;
  $("enrol").hidden = true;
  $("owner").hidden = true;
}

function error(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}

const PHASE = {
  power: "Power on",
  link: "Network cable has an address",
  scan: "Looked at the devices on this network",
  reach: "Reached Switchboard",
  ready: "Waiting for you",
  enrol: "Connected with the install code",
  owner: "Owner account created",
  complete: "Setup finished",
};
const TYPE = {
  router: "Router", computer: "Computer", printer: "Printer", phone: "Phone", tablet: "Tablet",
  media: "Media", speaker: "Speaker", storage: "Storage", other_hub: "Other hub", unknown: "Unknown",
};

function showFound(install) {
  if (!install) return;
  const events = (install.events || []).map((name) => PHASE[name] || name);
  $("found-phase").textContent = PHASE[install.phase] || "Starting";
  const fill = (id, items) => {
    const list = $(id);
    list.replaceChildren(...items.map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
    list.hidden = items.length === 0;
  };
  fill("found-events", events);
  fill("found-issues", (install.issues || []).map((issue) => issue.text));
  fill("found-devices", (install.devices || []).map((device) => [TYPE[device.type] || device.type, device.name, device.ip].filter(Boolean).join(" · ")));
  $("found").hidden = false;
}

function showOwner(state, oneStep) {
  const f = $("owner").elements;
  f.siteName.value = state.name || "";
  if (state.accent) f.accent.value = state.accent;
  $("owner-step").textContent = oneStep ? "Your account and your company" : "Step 2 of 2 · Your account and your company";
  $("enrol").hidden = true;
  $("owner").hidden = false;
  (f.siteName.value ? f.displayName : f.siteName).focus();
}

const readFile = (file) => new Promise((done, bad) => {
  const r = new FileReader();
  r.onload = () => done(r.result);
  r.onerror = () => bad(r.error);
  r.readAsDataURL(file);
});

async function start() {
  const site = await fetch("/api/site").then((r) => r.json()).catch(() => ({}));
  if (site.setupNeeded === false) {
    location.replace("/");
    return;
  }
  if (!token) return stop("This link is not complete", "Open the whole link the installer printed. To get a new one, run on the hub: sudo switchboard-hub setup-link");
  const { status, out } = await call("/api/setup");
  if (status !== 200) return stop("This link has expired or was already used", "Run on the hub: sudo switchboard-hub setup-link, then open the new link.");
  showFound(out.install);
  if (out.enrolled || !out.backend) showOwner(out, true);
  else $("enrol").hidden = false;
}

$("enrol").addEventListener("submit", async (event) => {
  event.preventDefault();
  const { status, out } = await call("/api/setup/enrol", { code: event.target.elements.code.value });
  if (status !== 200) return error("enrol-error", out.message || "That did not work. Check the code and try again.");
  error("enrol-error", "");
  showOwner({ name: out.name, accent: out.accent }, false);
});

$("owner").addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = event.target.elements;
  const body = {
    siteName: f.siteName.value, accent: f.accent.value, displayName: f.displayName.value,
    username: f.username.value.trim().toLowerCase(), password: f.password.value,
  };
  const file = f.logo.files[0];
  if (file) {
    if (file.size > 28_000) return error("owner-error", "The logo must be under 28 KB.");
    body.logo = await readFile(file);
  }
  const { status, out } = await call("/api/setup/finish", body);
  if (status === 403) return stop("This link has expired or was already used", "Run on the hub: sudo switchboard-hub setup-link, then open the new link.");
  if (status !== 200) return error("owner-error", out.message || "That did not work. Try again.");
  location.replace("/");
});

start();

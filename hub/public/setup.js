// Setup wizard. The one-time token comes in the link's #fragment, which
// browsers never send to a server or write to a log.

const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1) || sessionStorage.getItem("switchboard-setup-token") || "";
if (token) sessionStorage.setItem("switchboard-setup-token", token);
history.replaceState(null, "", "/setup");
if (location.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) $("insecure-warning").hidden = false;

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
    sessionStorage.removeItem("switchboard-setup-token");
    location.replace("/");
    return;
  }
  if (!token) return stop("This link is not complete", "Open the whole link the installer printed. To get a new one, run on the hub: sudo switchboard-hub setup-link");
  let response;
  try {
    response = await call("/api/setup");
  } catch {
    return stop("Cannot reach the hub", "Check the network and try the link again. Ask your network administrator to check the hub's address and port 7420.");
  }
  const { status, out } = response;
  if (status === 403) return stop("This link has expired or was already used", "Attach a screen and keyboard to the hub and run sudo switchboard-hub setup-link --host followed by its hostname, or contact support.");
  if (status !== 200) return stop("Setup is unavailable", "The hub returned an error. Try again or contact support.");
  showFound(out.install);
  if (out.enrolled || !out.backend) showOwner(out, true);
  else $("enrol").hidden = false;
}

$("enrol").addEventListener("submit", async (event) => {
  event.preventDefault();
  let response;
  try {
    response = await call("/api/setup/enrol", { code: event.target.elements.code.value });
  } catch {
    return error("enrol-error", "Cannot reach the hub. Check the network and try again.");
  }
  const { status, out } = response;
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
  let response;
  try {
    response = await call("/api/setup/finish", body);
  } catch {
    return error("owner-error", "Cannot reach the hub. Check the network, then reopen the setup link. If the account was created, sign in instead.");
  }
  const { status, out } = response;
  if (status === 403) return stop("This link has expired or was already used", "Attach a screen and keyboard to the hub and run sudo switchboard-hub setup-link --host followed by its hostname, or contact support.");
  if (status !== 200) return error("owner-error", out.message || "That did not work. Try again.");
  sessionStorage.removeItem("switchboard-setup-token");
  $("owner").hidden = true;
  $("finished").hidden = false;
  try {
    const me = await fetch("/api/me");
    $("finished-session").textContent = me.ok ? "You are signed in as the owner." : "Sign in with your new owner account on the Staff page.";
  } catch {
    $("finished-session").textContent = "Could not confirm your sign-in. Open the Staff page and sign in with your new account.";
  }
});

start();

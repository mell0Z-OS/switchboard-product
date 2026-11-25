// What a hub may tell the provider about its first boot. Codes and counts only:
// names, addresses and anything else in the body are dropped, here, before a
// letter is written. The hub keeps the device list; the provider never sees it.

export const PHASES = ["power", "link", "scan", "reach", "ready", "enrol", "owner", "complete"];

export const DEVICE_TYPES = ["router", "computer", "printer", "phone", "tablet", "media", "speaker", "storage", "other_hub", "unknown"];

// blocking: setup is not finished while this is true, so mail keeps going.
export const ISSUES = {
  no_link: { blocking: true, text: "The network cable has no address yet. Plug it into the router, then into the hub, and wait a minute." },
  no_gateway: { blocking: true, text: "The hub has an address but no route off this network. Check the router." },
  clock_off: { blocking: true, text: "The hub's clock is wrong, so secure connections fail until it corrects itself." },
  disk_low: { blocking: true, text: "The hub is nearly out of disk space." },
  provider_unreachable: { blocking: true, text: "The hub cannot reach Switchboard over the internet." },
  second_hub: { blocking: true, text: "Another Switchboard hub is already on this network. Two hubs on one network are not supported." },
  setup_expired: { blocking: true, text: "The setup link on the card has expired. Ask for a new one." },
  setup_missing: { blocking: true, text: "This hub has no setup link. On the hub, run: sudo switchboard-hub setup-link" },
  scan_limited: { blocking: false, text: "The hub could not use its network tools, so the list of devices may be short." },
  no_computer: { blocking: false, text: "No computer has shown up yet. Adding a floor needs a computer on this network." },
  mdns_quiet: { blocking: false, text: "The name switchboard.local may not open. Use the address on the card if the name does not." },
};

const PHASE_TEXT = {
  power: "The hub has power and is waiting for the network.",
  link: "The hub has an address and is looking at the network.",
  scan: "The hub has looked at the devices on the network.",
  reach: "The hub can reach Switchboard.",
  ready: "The hub is waiting for you to open the link on the card.",
  enrol: "The hub is connected and is waiting for your account.",
  owner: "Your account exists. The hub is still checking the last items.",
  complete: "Setup is finished.",
};

const TYPE_WORD = {
  router: ["router", "routers"],
  computer: ["computer", "computers"],
  printer: ["printer", "printers"],
  phone: ["phone", "phones"],
  tablet: ["tablet", "tablets"],
  media: ["media device", "media devices"],
  speaker: ["speaker", "speakers"],
  storage: ["storage device", "storage devices"],
  other_hub: ["other Switchboard hub", "other Switchboard hubs"],
  unknown: ["device it could not identify", "devices it could not identify"],
};

const countOf = (v) => (Number.isInteger(v) && v >= 0 && v <= 500 ? v : 0);

// The only object the provider will keep from a hub's install report.
export function sanitizeInstall(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (!PHASES.includes(body.phase)) return null;
  if (typeof body.setupComplete !== "boolean") return null;
  const issues = [];
  if (Array.isArray(body.issues)) {
    for (const code of body.issues) {
      if (typeof code === "string" && ISSUES[code] && !issues.includes(code)) issues.push(code);
    }
  }
  const counts = {};
  const given = body.counts && typeof body.counts === "object" ? body.counts : {};
  for (const type of DEVICE_TYPES) counts[type] = countOf(given[type]);
  return { phase: body.phase, setupComplete: body.setupComplete, issues, counts };
}

export function blockingIssues(codes) {
  return codes.filter((code) => ISSUES[code]?.blocking);
}

function plural(n, pair) {
  return `${n} ${n === 1 ? pair[0] : pair[1]}`;
}

// A letter to the tenant's contact. Built only from the sanitized report and
// the name and address already stored for that tenant.
export function renderInstallLetter(tenant, clean) {
  const name = typeof tenant.contact_name === "string" && tenant.contact_name.trim() ? tenant.contact_name.trim() : "there";
  if (clean.setupComplete) {
    return {
      kind: "install_done",
      subject: "Switchboard is set up",
      body: [
        `Hello ${name},`,
        "",
        "Your Switchboard hub is set up. These messages stop now.",
        "",
        "Add each computer from the Staff page when you want it on the list.",
      ].join("\n"),
    };
  }
  const seen = DEVICE_TYPES.filter((type) => clean.counts[type] > 0).map((type) => plural(clean.counts[type], TYPE_WORD[type]));
  const lines = [
    `Hello ${name},`,
    "",
    "Your Switchboard hub is on the network and has not finished setting up.",
    "",
    PHASE_TEXT[clean.phase],
    "",
    seen.length ? `It saw ${seen.join(", ")}.` : "It has not seen another device yet.",
  ];
  if (clean.issues.length) {
    lines.push("", "Still in the way:");
    for (const code of clean.issues) lines.push(`- ${ISSUES[code].text}`);
  }
  lines.push(
    "",
    "Open the link on the card in the box, enter the install code from your welcome email, and create your owner account.",
    "",
    "You will keep getting this until setup is finished.",
  );
  return { kind: "install_progress", subject: "Switchboard: setup is not finished", body: lines.join("\n") };
}

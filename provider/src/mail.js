// mail-bot. Emails the tenant's contact while the hub's first installation is
// unfinished, then sends one last letter and stops.
//
// A letter goes out when the report changes, and again every remindMs while
// setup is still open. A failed send is tried again on the next report.
// Without an SMTP transport the letter is stored as "held" so it can be read
// back; it is not thrown away.

import { createHash } from "node:crypto";
import { append } from "./records.js";
import { renderInstallLetter, sanitizeInstall } from "../../shared/install-report.js";

const DAY = 24 * 3600_000;
const fingerprint = (kind, clean) => createHash("sha256").update(`${kind}\n${JSON.stringify(clean)}`).digest("hex");

export function createMailBot({ db, transport, clock = Date.now, remindMs = DAY }) {
  const send = transport || (async () => ({ status: "held" }));

  return {
    // tenant is a tenants row. install is the hub's report, sanitized here.
    async consider(tenant, install) {
      const clean = sanitizeInstall(install);
      if (!clean || !tenant?.id || !tenant.contact_email) return { skipped: true };
      const letter = renderInstallLetter(tenant, clean);
      const fp = fingerprint(letter.kind, clean);
      const prev = (await db.query("SELECT kind, fingerprint, status, created_at FROM letters WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [tenant.id])).rows[0];
      if (prev && prev.status !== "failed") {
        if (clean.setupComplete && prev.kind === "install_done") return { skipped: true };
        if (!clean.setupComplete && prev.kind === "install_progress" && prev.fingerprint === fp) {
          const at = prev.created_at instanceof Date ? prev.created_at.getTime() : Date.parse(prev.created_at);
          if (clock() - at < remindMs) return { skipped: true };
        }
      }
      let status = "failed";
      try {
        const out = await send({ to: tenant.contact_email, subject: letter.subject, body: letter.body });
        status = out?.status === "sent" ? "sent" : "held";
      } catch {
        status = "failed";
      }
      await db.query(
        "INSERT INTO letters (tenant_id, kind, fingerprint, to_email, subject, body, status) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [tenant.id, letter.kind, fp, tenant.contact_email, letter.subject, letter.body, status],
      );
      await append(db, { actor: "backend", actorKind: "backend", action: "mail.send", target: tenant.id, detail: { kind: letter.kind, status } });
      return { status, kind: letter.kind };
    },
  };
}

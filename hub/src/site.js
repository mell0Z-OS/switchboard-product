// Site settings: what the tenant chose for their own hub. Phase 2 has the
// company name; the logo and accent colour arrive with the setup wizard.

export class Site {
  constructor(db) {
    this.q = {
      get: db.prepare("SELECT value FROM meta WHERE key = ?"),
      put: db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
    };
  }

  name() {
    return this.q.get.get("site_name")?.value ?? null;
  }

  setName(name) {
    const clean = String(name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 80);
    if (!clean) throw new Error("company name is empty");
    this.q.put.run("site_name", clean);
    return clean;
  }
}

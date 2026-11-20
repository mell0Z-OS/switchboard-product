// Site settings: what the tenant chose for their own hub. Phase 2 has the
// company name; the logo and accent colour arrive with the setup wizard.

const LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;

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

  // The tenant's accent colour (#rrggbb) and logo (a data: URL), or null.
  accent() {
    const v = this.q.get.get("tenant_accent")?.value;
    return /^#[0-9a-f]{6}$/i.test(v || "") ? v.toLowerCase() : null;
  }

  logo() {
    const v = this.q.get.get("tenant_logo")?.value;
    return LOGO.test(v || "") ? v : null;
  }

  setAccent(value) {
    const v = String(value || "").trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(v)) throw new Error("accent must be a colour like #0f6e6a");
    this.q.put.run("tenant_accent", v);
  }

  setLogo(value) {
    if (value === null || value === "") return this.q.put.run("tenant_logo", "");
    if (typeof value !== "string" || value.length > 40_000 || !LOGO.test(value)) throw new Error("logo must be a PNG, JPEG or WebP under 28 KB");
    this.q.put.run("tenant_logo", value);
  }

  // The accent as CSS for the Staff page; the product's own blue when unset.
  // On-accent text is dark or light by the accent's lightness, so a pale
  // brand colour still gets readable buttons.
  css() {
    const accent = this.accent();
    if (!accent) return "/* no tenant accent set */\n";
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(accent.slice(i, i + 2), 16) / 255);
    const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const light = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) > 0.25;
    const on = light ? "#15191c" : "#ffffff";
    return `:root, [data-theme="light"] { --accent: ${accent}; --on-accent: ${on}; --accent-soft: color-mix(in srgb, ${accent} 12%, #ffffff); }
[data-theme="dark"] { --accent: color-mix(in srgb, ${accent} 70%, #ffffff); --on-accent: #0e1113; --accent-soft: color-mix(in srgb, ${accent} 22%, #0e1113); }
`;
  }

  setName(name) {
    const clean = String(name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 80);
    if (!clean) throw new Error("company name is empty");
    this.q.put.run("site_name", clean);
    return clean;
  }
}

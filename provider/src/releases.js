// Releases: what is published on each channel, and which version each hub
// should be running.
//
//   add       a .deb goes into the pool, not yet on any channel
//   pilot     on the pilot channel, for tenants who follow pilot
//   stable    on the stable channel for a percentage of stable hubs, then all
//   pull      off every channel; hubs fall back to the release before it
//
// A hub's place in a staged rollout comes from a hash of its id and the
// version, so the same hubs get it as the percentage rises, and a different
// slice goes first next time.

import { createHash } from "node:crypto";
import { append } from "./records.js";
import { CHANNELS, addToPool, inspectDeb, publish, repoFile, withRepoLock } from "./repo.js";

const iso = (d) => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));
const parts = (v) => v.split(".").map(Number);
export const compareVersions = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};
export const bucket = (hubId, version) => createHash("sha256").update(`${hubId}:${version}`).digest().readUInt16BE(0) % 100;

function state(r) {
  if (r.pulled_at) return "Pulled";
  if (r.stable_at) return r.stable_percent < 100 ? `Stable ${r.stable_percent}%` : "Stable";
  if (r.pilot_at) return "Pilot";
  return "Not released";
}

export function createReleases({ db, repoDir = null, gnupgHome = null }) {
  // One row per version; a version may hold several architectures.
  async function versions() {
    // Every row of a version shares its channel state (add() copies it and
    // change() updates by version); ordering keeps the merge deterministic.
    const rows = (await db.query("SELECT * FROM releases ORDER BY version, architecture")).rows;
    const byVersion = new Map();
    for (const r of rows) {
      if (!byVersion.has(r.version)) byVersion.set(r.version, { ...r, architectures: [] });
      byVersion.get(r.version).architectures.push(r.architecture);
    }
    return [...byVersion.values()].sort((a, b) => compareVersions(b.version, a.version));
  }

  // Reads the releases inside the lock, so whichever publish runs last
  // reflects the latest database state.
  async function republish() {
    if (!repoDir || !gnupgHome) return;
    await withRepoLock(repoDir, async () => {
      const rows = (await db.query("SELECT * FROM releases WHERE pulled_at IS NULL")).rows;
      await publish({
        repoDir,
        gnupgHome,
        suites: { pilot: rows.filter((r) => r.pilot_at), stable: rows.filter((r) => r.stable_at) },
      });
    });
  }

  // The version a hub of this tenant should run, or null when nothing is out.
  function target(list, hubId, channel) {
    const live = list.filter((r) => !r.pulled_at);
    if (channel === "pilot") {
      // Pilot hubs take the newest of pilot and stable.
      return live.find((r) => r.pilot_at || r.stable_at)?.version ?? null;
    }
    const stable = live.filter((r) => r.stable_at);
    if (!stable.length) return null;
    // Newest first: the first release that is fully out, or whose staged
    // slice this hub falls in. A hub outside an older staged slice keeps
    // walking back rather than getting that release by default.
    for (const r of stable) {
      if ((r.stable_percent ?? 100) >= 100 || bucket(hubId, r.version) < r.stable_percent) return r.version;
    }
    return null;
  }

  async function change(version, actor, sql, params, action, detail = {}) {
    const res = await db.query(sql, [version, actor, ...params]);
    if (!res.rowCount) return null;
    await append(db, { actor, action, target: version, detail });
    await republish();
    return { ok: true };
  }

  return {
    // Add a .deb to the pool. Not on any channel until promoted.
    async add(file, actor) {
      if (!repoDir) throw new Error("REPO_DIR is not set");
      const deb = await inspectDeb(file);
      const exists = await db.query("SELECT version FROM releases WHERE version = $1 AND architecture = $2", [deb.version, deb.architecture]);
      if (exists.rows.length) throw new Error(`${deb.version} for ${deb.architecture} is already in the repository; give the new build a new version`);
      const all = await versions();
      const newer = all.find((r) => compareVersions(r.version, deb.version) > 0);
      if (newer) throw new Error(`${deb.version} is older than ${newer.version}, which is already in the repository`);
      // Another architecture of a version already in the repo joins it on the
      // channels it is already on, so the version's state stays one thing.
      const same = all.find((r) => r.version === deb.version);
      if (same?.pulled_at) throw new Error(`${deb.version} was pulled; give the new build a new version`);
      const filename = await addToPool(repoDir, file, deb);
      await db.query(
        "INSERT INTO releases (version, architecture, filename, sha256, size, control, added_by, " +
          "pilot_at, pilot_by, stable_at, stable_by, stable_percent) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        [deb.version, deb.architecture, filename, deb.sha256, deb.size, deb.control, actor,
          same?.pilot_at ?? null, same?.pilot_by ?? null, same?.stable_at ?? null, same?.stable_by ?? null, same?.stable_percent ?? null],
      );
      await append(db, { actor, action: "release.add", target: deb.version, detail: { architecture: deb.architecture, sha256: deb.sha256 } });
      await republish();
      return deb;
    },

    async list() {
      return {
        releases: (await versions()).map((r) => ({
          version: r.version,
          architectures: r.architectures.sort(),
          state: state(r),
          stablePercent: r.stable_at ? r.stable_percent : null,
          addedAt: iso(r.added_at),
          addedBy: r.added_by,
          pilotAt: iso(r.pilot_at),
          stableAt: iso(r.stable_at),
          pulledAt: iso(r.pulled_at),
          pulledBy: r.pulled_by,
          pullReason: r.pull_reason,
        })),
      };
    },

    async toPilot(version, actor) {
      const out = await change(version, actor,
        "UPDATE releases SET pilot_at = now(), pilot_by = $2 WHERE version = $1 AND pilot_at IS NULL AND pulled_at IS NULL", [],
        "release.pilot");
      return out || { error: "not_allowed", status: 409 };
    },

    // percent is 1-100; raising it later widens the rollout to more hubs.
    async toStable(version, percent, actor) {
      const p = Number(percent);
      if (!Number.isInteger(p) || p < 1 || p > 100) return { error: "bad_percent", status: 400 };
      const out = await change(version, actor,
        "UPDATE releases SET stable_at = COALESCE(stable_at, now()), stable_by = COALESCE(stable_by, $2), stable_percent = $3 " +
          "WHERE version = $1 AND pilot_at IS NOT NULL AND pulled_at IS NULL AND (stable_percent IS NULL OR stable_percent < $3)",
        [p], "release.stable", { percent: p });
      return out || { error: "not_allowed", status: 409 };
    },

    async pull(version, reason, actor) {
      const why = typeof reason === "string" ? reason.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 300) : "";
      if (!why) return { error: "reason_required", status: 400 };
      const out = await change(version, actor,
        "UPDATE releases SET pulled_at = now(), pulled_by = $2, pull_reason = $3 WHERE version = $1 AND pulled_at IS NULL", [why],
        "release.pull", { reason: why });
      return out || { error: "not_allowed", status: 409 };
    },

    // hub is { id, tenantId }.
    async targetFor(hub) {
      const t = await db.query("SELECT channel FROM tenants WHERE id = $1", [hub.tenantId]);
      return target(await versions(), hub.id, t.rows[0]?.channel ?? "stable");
    },

    // Targets for many hubs at once: [{ id, tenantId, channel }] -> Map(id -> version).
    async targetsFor(hubs) {
      const list = await versions();
      return new Map(hubs.map((h) => [h.id, target(list, h.id, h.channel)]));
    },

    async setChannel(tenantId, channel, actor) {
      if (!CHANNELS.includes(channel)) return { error: "bad_channel", status: 400 };
      const known = await db.query("SELECT 1 FROM tenants WHERE id = $1", [String(tenantId || "")]);
      if (!known.rows.length) return { error: "unknown_tenant", status: 404 };
      const res = await db.query("UPDATE tenants SET channel = $2 WHERE id = $1 AND channel <> $2", [String(tenantId || ""), channel]);
      if (res.rowCount) await append(db, { actor, action: "tenant.channel", target: tenantId, detail: { channel } });
      return { ok: true };
    },

    file: (path) => repoFile(repoDir, path),
    republish,
  };
}

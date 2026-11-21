// The package repository on disk: a signed APT repository with one suite per
// channel (pilot, stable). Built with the standard Debian tools, so a hub
// installs from it with apt like any other source.
//
//   <repo>/adsumus.asc                         public signing key
//   <repo>/wardroom.asc                        the same key, where hubs installed before the rename fetch it
//   <repo>/pool/main/a/adsumus/<file>.deb      every adsumus release
//   <repo>/pool/main/w/wardroom/<file>.deb     every wardroom release: the old package, and since the
//                                              rename the transitional one that moves a machine to adsumus
//   <repo>/dists/<channel>/InRelease            signed index
//   <repo>/dists/<channel>/main/binary-<arch>/Packages(.gz)
//
// A suite lists every release on that channel that has not been pulled. Which
// one a given hub should run is the backend's decision, sent on check-in.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";

export const ARCHES = ["amd64", "arm64"];
export const CHANNELS = ["pilot", "stable"];
// The product was called Wardroom until 21 November 2026. The signing key was
// made under that name and installed hubs trust it, so it keeps the name; the
// key is found by this user id.
const KEY_UID = "mell0Z.wardroom releases <releases@wardroom.invalid>";
// Packages the repository takes: the product, and the transitional package
// that moves a machine installed before the rename onto it.
export const PACKAGES = ["adsumus", "wardroom"];

function run(cmd, args, { input, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    // A tool may exit without reading its input; that is not an error here.
    child.stdin?.on("error", () => {});
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => reject(err.code === "ENOENT" ? new Error(`${cmd} is not installed`) : err));
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(`${cmd} failed: ${stderr.trim() || `exit ${code}`}`))));
    child.stdin?.end(input);
  });
}

const gpg = (home, args, opts) => run("gpg", ["--batch", "--yes", "--homedir", home, ...args], opts);

// Fingerprint of the signing key in this GnuPG home, or null.
export async function keyFingerprint(home) {
  try {
    const out = await gpg(home, ["--with-colons", "--list-secret-keys", KEY_UID]);
    return /^fpr:+([0-9A-F]{40}):/m.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
}

// Create the signing key if it does not exist, and export its public half.
// The key has no passphrase: it lives on the backend server, readable only by
// the backend's user, so the release service can sign unattended.
export async function ensureKey(home, repoDir) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  let fpr = await keyFingerprint(home);
  if (!fpr) {
    await gpg(home, ["--pinentry-mode", "loopback", "--passphrase", "", "--quick-gen-key", KEY_UID, "ed25519", "sign", "never"]);
    fpr = await keyFingerprint(home);
  }
  await mkdir(repoDir, { recursive: true });
  const key = await gpg(home, ["--armor", "--export", fpr]);
  await writeFile(join(repoDir, "adsumus.asc"), key);
  await writeFile(join(repoDir, "wardroom.asc"), key);
  return fpr;
}

// The control fields of a .deb, checked to be ours.
export async function inspectDeb(file) {
  const text = (await run("dpkg-deb", ["--field", file])).trim();
  const fields = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z0-9-]+):\s?(.*)$/.exec(line);
    if (m) fields[m[1]] = m[2];
  }
  if (!PACKAGES.includes(fields.Package)) throw new Error(`not an adsumus package (Package: ${fields.Package || "missing"})`);
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(fields.Version || "")) throw new Error(`version must look like 1.2.3 (got ${fields.Version || "none"})`);
  if (![...ARCHES, "all"].includes(fields.Architecture)) throw new Error(`architecture must be amd64, arm64 or all (got ${fields.Architecture || "none"})`);
  const data = await readFile(file);
  return {
    package: fields.Package,
    version: fields.Version,
    architecture: fields.Architecture,
    control: text,
    sha256: createHash("sha256").update(data).digest("hex"),
    size: data.length,
  };
}

export const poolPath = (version, arch, pkg = "adsumus") => `pool/main/${pkg[0]}/${pkg}/${pkg}_${version}_${arch}.deb`;

export async function addToPool(repoDir, file, { package: pkg = "adsumus", version, architecture }) {
  const rel = poolPath(version, architecture, pkg);
  await mkdir(join(repoDir, `pool/main/${pkg[0]}/${pkg}`), { recursive: true });
  await copyFile(file, join(repoDir, rel));
  return rel;
}

const hash = (algo, data) => createHash(algo).update(data).digest("hex");

function paragraph(r) {
  return `${r.control}\nFilename: ${r.filename}\nSize: ${r.size}\nSHA256: ${r.sha256}\n`;
}

// Run fn while holding the repository's publish lock: one publish at a time,
// within this process (a queue) and across processes (a lock file, so the
// CLI's `release add` and the server cannot swap dists/ at the same moment).
// A lock left by a process that died is taken over.
const queues = new Map();
export function withRepoLock(repoDir, fn, { waitMs = 120_000 } = {}) {
  const prev = queues.get(repoDir) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const lock = join(repoDir, ".publish.lock");
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        const fh = await open(lock, "wx");
        await fh.writeFile(String(process.pid));
        await fh.close();
        break;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        const pid = Number(await readFile(lock, "utf8").catch(() => ""));
        let alive = false;
        if (pid > 0) try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; }
        if (!alive) { await rm(lock, { force: true }); continue; }
        if (Date.now() > deadline) throw new Error(`the repository is being published by process ${pid}; try again shortly`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      return await fn();
    } finally {
      await rm(lock, { force: true });
    }
  });
  queues.set(repoDir, run);
  run.finally(() => { if (queues.get(repoDir) === run) queues.delete(repoDir); }).catch(() => {});
  return run;
}

// Rewrite dists/ from the given suites: { pilot: [release rows], stable: [...] }.
// The new tree is built beside the old one and swapped in.
export async function publish({ repoDir, gnupgHome, suites, now = new Date() }) {
  const fpr = await keyFingerprint(gnupgHome);
  if (!fpr) throw new Error("no signing key yet: run `mell0z-adsumus release key` first");
  const build = await mkdtemp(join(repoDir, ".dists-"));
  // mkdtemp makes the folder 0700; dists/ is a public apt tree.
  await chmod(build, 0o755);
  for (const channel of CHANNELS) {
    const rows = suites[channel] || [];
    const index = [];
    for (const arch of ARCHES) {
      const body = rows.filter((r) => r.architecture === arch || r.architecture === "all").map(paragraph).join("\n");
      const dir = join(build, channel, "main", `binary-${arch}`);
      await mkdir(dir, { recursive: true });
      const gz = gzipSync(body);
      await writeFile(join(dir, "Packages"), body);
      await writeFile(join(dir, "Packages.gz"), gz);
      index.push([`main/binary-${arch}/Packages`, body], [`main/binary-${arch}/Packages.gz`, gz]);
    }
    // Origin and Label keep the old name: apt refuses to update from a source
    // whose Origin or Label changed, which would strand every installed hub.
    const release = [
      "Origin: mell0Z.wardroom",
      "Label: Wardroom",
      `Suite: ${channel}`,
      `Codename: ${channel}`,
      `Date: ${now.toUTCString().replace("GMT", "UTC")}`,
      `Architectures: ${ARCHES.join(" ")}`,
      "Components: main",
      "SHA256:",
      ...index.map(([name, data]) => ` ${hash("sha256", data)} ${String(Buffer.byteLength(data)).padStart(8)} ${name}`),
      "",
    ].join("\n");
    const releaseFile = join(build, channel, "Release");
    await writeFile(releaseFile, release);
    await gpg(gnupgHome, ["--local-user", fpr, "--clearsign", "--output", join(build, channel, "InRelease"), releaseFile]);
    await gpg(gnupgHome, ["--local-user", fpr, "--armor", "--detach-sign", "--output", join(build, channel, "Release.gpg"), releaseFile]);
  }
  const live = join(repoDir, "dists");
  const old = join(await mkdtemp(join(repoDir, ".dists-old-")), "dists");
  const had = await stat(live).then(() => true, () => false);
  if (had) await rename(live, old);
  await rename(build, live);
  await rm(dirname(old), { recursive: true, force: true });
}

const REPO_TYPES = {
  ".deb": "application/vnd.debian.binary-package",
  ".gz": "application/gzip",
  ".asc": "text/plain; charset=utf-8",
  ".gpg": "application/pgp-signature",
};

// A file from the repository for GET /repo/<path>, or null.
export async function repoFile(repoDir, path) {
  if (!repoDir || !/^[A-Za-z0-9._/-]+$/.test(path) || path.split("/").some((part) => part === "" || part.startsWith("."))) return null;
  try {
    const data = await readFile(join(repoDir, path));
    const ext = path.slice(path.lastIndexOf("."));
    return new Response(data, { headers: { "content-type": REPO_TYPES[ext] || "text/plain; charset=utf-8", "cache-control": "no-cache" } });
  } catch {
    return null;
  }
}

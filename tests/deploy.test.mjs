// deploy.sh is the deploy keys' forced command: what it accepts is what GitHub Actions can do on
// the server. Run: node --test
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "scripts/deploy.sh");
const run = (arg) =>
  spawnSync("sh", [script], { env: { ...process.env, SSH_ORIGINAL_COMMAND: arg, DEPLOY_DRY_RUN: "1" }, encoding: "utf8" });

describe("scripts/deploy.sh", () => {
  it("refuses anything but a known target", () => {
    for (const arg of ["", "db", "selfhost", "kosh; id", "kosh$(id)", "../kosh", "kosh search"]) {
      assert.equal(run(arg).status, 2, JSON.stringify(arg));
    }
  });

  it("accepts kosh, search, kosh-db, infra and thitivar", () => {
    for (const arg of ["kosh", "search", "kosh-db", "infra", "thitivar"]) {
      const r = run(arg);
      assert.equal(r.status, 0, arg);
      assert.match(r.stdout, new RegExp(`^deploy ${arg}$`, "m"));
    }
  });
});

// A static site arrives as a gzipped tarball on stdin (`ssh <host> thitivar < site.tgz`): unpacked
// into a new release folder, then `current` is swapped to it in one rename, so a visitor never sees
// half a site. Caddy serves <site>/current, so nothing restarts.
describe("deploy.sh thitivar (a static site over stdin)", () => {
  const tarball = (files) => {
    const src = mkdtempSync(join(tmpdir(), "site-src-"));
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(src, name)), { recursive: true });
      writeFileSync(join(src, name), body);
    }
    return execFileSync("tar", ["-czf", "-", "-C", src, "."]);
  };
  const deploy = (sites, input) =>
    spawnSync("sh", [script], { env: { ...process.env, SSH_ORIGINAL_COMMAND: "thitivar", SITES_DIR: sites }, input, encoding: "utf8" });

  it("unpacks a release and points current at it, relative so it resolves inside the container", () => {
    const sites = mkdtempSync(join(tmpdir(), "sites-"));
    const r = deploy(sites, tarball({ "index.html": "<h1>one</h1>", "assets/app.js": "1" }));
    assert.equal(r.status, 0, r.stderr);
    const link = readlinkSync(join(sites, "thitivar/current"));
    assert.match(link, /^releases\/[\w.-]+$/);
    assert.equal(readFileSync(join(sites, "thitivar/current/index.html"), "utf8"), "<h1>one</h1>");
    assert.equal(readFileSync(join(sites, "thitivar/current/assets/app.js"), "utf8"), "1");
  });

  it("swaps to the newest release and keeps only the last three", () => {
    const sites = mkdtempSync(join(tmpdir(), "sites-"));
    for (const n of [1, 2, 3, 4, 5]) assert.equal(deploy(sites, tarball({ "index.html": String(n) })).status, 0);
    assert.equal(readFileSync(join(sites, "thitivar/current/index.html"), "utf8"), "5");
    assert.equal(readdirSync(join(sites, "thitivar/releases")).length, 3);
  });

  it("refuses a tarball without index.html, and leaves the live site alone", () => {
    const sites = mkdtempSync(join(tmpdir(), "sites-"));
    assert.equal(deploy(sites, tarball({ "index.html": "good" })).status, 0);
    const r = deploy(sites, tarball({ "other.html": "bad" }));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /index\.html/);
    assert.equal(readFileSync(join(sites, "thitivar/current/index.html"), "utf8"), "good");
    assert.equal(readdirSync(join(sites, "thitivar/releases")).length, 1);
  });

  it("refuses an empty or non-gzip upload", () => {
    const sites = mkdtempSync(join(tmpdir(), "sites-"));
    assert.notEqual(deploy(sites, "").status, 0);
    assert.notEqual(deploy(sites, "not a tarball").status, 0);
    assert.equal(existsSync(join(sites, "thitivar/current")), false);
  });

  it("never writes outside the release folder", () => {
    const sites = mkdtempSync(join(tmpdir(), "sites-"));
    const src = mkdtempSync(join(tmpdir(), "evil-"));
    writeFileSync(join(src, "index.html"), "x");
    // GNU tar refuses members with .. in them on extraction; prove it here.
    const evil = execFileSync("tar", ["-czf", "-", "-C", src, "--transform", "s,^\\./index.html,../escape.html,", "./index.html", "."]);
    deploy(sites, evil);
    assert.equal(existsSync(join(sites, "thitivar/escape.html")), false);
    assert.equal(existsSync(join(sites, "escape.html")), false);
  });
});

// An app deploy that fails or hangs must put the previous image back (gurmukhi-kosh#452). Docker,
// git and timeout are stubs on PATH; the fake compose fails `up` until it sees KOSH_TAG=rollback.
describe("scripts/deploy.sh app deploys", () => {
  const stub = (dir, name, body) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  const deploy = (upSucceeds) => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-"));
    const log = join(dir, "calls.log");
    mkdirSync(join(dir, "selfhost"));
    stub(dir, "git", "exit 0");
    stub(dir, "timeout", 'shift; exec "$@"');
    stub(dir, "docker", `echo "docker $*" >> ${log}; [ "$1" != inspect ] || echo sha256:old`);
    writeFileSync(
      join(dir, "compose.sh"),
      `echo "compose \${KOSH_TAG:-latest} $*" >> ${log}
case "$1" in
  ps) [ "$2" != -q ] || echo cid123 ;;
  up) ${upSucceeds ? "true" : '[ "${KOSH_TAG:-}" = rollback ]'} ;;
esac`,
    );
    const r = spawnSync("sh", [script], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SSH_ORIGINAL_COMMAND: "kosh", KOSH_DIR: dir, COMPOSE_SH: join(dir, "compose.sh") },
      encoding: "utf8",
    });
    return { r, calls: readFileSync(log, "utf8") };
  };

  it("reloads Caddy and prunes after a healthy up", () => {
    const { r, calls } = deploy(true);
    assert.equal(r.status, 0, r.stderr);
    assert.match(calls, /exec -T gateway caddy reload/);
    assert.doesNotMatch(calls, /docker tag/);
  });

  it("starts the previous image again and fails when up fails", () => {
    const { r, calls } = deploy(false);
    assert.equal(r.status, 1);
    assert.match(calls, /docker tag sha256:old ghcr\.io\/thehimmat\/gurmukhi-kosh:rollback/);
    assert.match(calls, /compose rollback up -d/);
    assert.doesNotMatch(calls, /caddy reload/);
  });
});

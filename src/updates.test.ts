import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isNewer, versionFromLocation } from "./updates";

test("isNewer compares versions as numbers, not text", () => {
  assert.equal(isNewer("0.7.0", "0.6.2"), true);
  assert.equal(isNewer("v0.10.0", "0.9.9"), true); // "10" > "9" even though "1" < "9" as text
  assert.equal(isNewer("1.0.0", "0.99.99"), true);
  assert.equal(isNewer("0.6.2", "0.6.2"), false);
  assert.equal(isNewer("0.6.1", "0.6.2"), false); // running a newer dev build than the release
});

test("isNewer says no when a version is not plain x.y.z", () => {
  assert.equal(isNewer("1.0.0-beta.1", "0.6.2"), false);
  assert.equal(isNewer("latest", "0.6.2"), false);
  assert.equal(isNewer("", "0.6.2"), false);
});

test("versionFromLocation reads the tag from GitHub's redirect", () => {
  assert.equal(versionFromLocation("https://github.com/VladUdri/quotapus/releases/tag/v0.7.0"), "0.7.0");
  assert.equal(versionFromLocation("https://github.com/VladUdri/quotapus/releases"), null); // no releases yet
  assert.equal(versionFromLocation("https://github.com/VladUdri/quotapus/releases/tag/nightly"), null);
  assert.equal(versionFromLocation(null), null);
});

// install.sh is plain text; pull one shell function out of it so the test can run the real code.
const installer = fs.readFileSync(path.join(__dirname, "../install.sh"), "utf8");

test("install.sh stops the old app only after everything is downloaded", () => {
  const steps = installer.slice(0, installer.indexOf("quotapus.new")).split("\n");
  const lastDownload = steps.reduce((n, l, i) => (l.includes("curl -f") ? i : n), -1);
  const firstStop = steps.findIndex((l, i) => i > steps.findIndex((x) => x.startsWith("stop_app()")) + 10 && l.trim() === "stop_app");
  assert.ok(firstStop > lastDownload, "stop_app must come after the last download");
  assert.ok(!installer.slice(0, installer.indexOf("stop_app() {")).includes("pkill"), "no kill before the download");
});

test("install.sh brings the old app back if it fails after stopping it, and starts the new one last", () => {
  assert.match(installer, /trap '.*\[ -z "\$STOPPED" \].*Contents\/MacOS\/Electron.*' EXIT/);
  assert.ok(installer.indexOf("STOPPED=1") > 0 && installer.lastIndexOf('"$BIN/quotapus" start') > installer.lastIndexOf("stop_app"));
});

test("stop_app returns only once the old app has really exited", () => {
  const fn = /^stop_app\(\) \{\n[\s\S]*?^\}$/m.exec(installer)?.[0];
  assert.ok(fn, "stop_app is defined in install.sh");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "quotapus-stop-"));
  const bin = path.join(home, "Applications/Quotapus.app/Contents/MacOS/slow");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "#!/bin/bash\ntrap 'sleep 1; exit 0' TERM\nwhile :; do sleep 0.1; done\n", { mode: 0o755 });
  const pid = Number(execFileSync("/bin/bash", ["-c", `"${bin}" >/dev/null 2>&1 & echo $!`]).toString()); // not our child, so no zombie
  try {
    execFileSync("/bin/bash", ["-c", `APP="${home}/Applications/Quotapus.app"; HOME="${home}"; ${fn}\nsleep 0.5; stop_app`]);
    assert.throws(() => process.kill(pid, 0)); // no such process any more
  } finally {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

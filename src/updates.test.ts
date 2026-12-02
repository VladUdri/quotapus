import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isNewer, takeFailedUpdate, versionFromLocation } from "./updates";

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

// Runs the real install.sh in a throwaway home, with stand-ins for the network and macOS tools. The old app is
// "running" until pkill, then keeps showing up in pgrep a few more times while it shuts down.
function runInstall(fail?: "download" | "move" | "finish", newElectron = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "quotapus-install-"));
  const stubs = path.join(home, "stubs");
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };
  const app = path.join(home, "Applications/Quotapus.app/Contents");
  write(path.join(app, "MacOS/Electron"), '#!/bin/bash\necho started >> "$HOME/started"\n');
  write(path.join(app, "Resources/.electron-version"), newElectron ? "29.0.0-arm64\n" : "30.0.0-arm64\n");
  write(path.join(app, "Resources/app/package.json"), '{ "version": "8.0.0" }\n');
  write(path.join(home, "release/package.json"), '{ "version": "9.9.9", "devDependencies": { "electron": "30.0.0" } }\n');
  execFileSync("tar", ["czf", path.join(home, "release.tgz"), "-C", path.join(home, "release"), "."]);
  write(path.join(stubs, "uname"), '#!/bin/bash\n[ "${1:-}" = -m ] && echo arm64 || echo Darwin\n');
  write(path.join(stubs, "curl"), `#!/bin/bash\n[ "$FAIL" = download ] && exit 22\n[[ "$*" == *SHASUMS256* ]] && echo "f00 *electron-v30.0.0-darwin-arm64.zip"\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && cp "${home}/release.tgz" "$2"; shift; done\n`);
  write(path.join(stubs, "shasum"), '#!/bin/bash\necho "f00  $3"\n');
  write(path.join(stubs, "unzip"), `#!/bin/bash\nmkdir -p "$4/Electron.app/Contents/Resources" && cp -R "${app}/MacOS" "$4/Electron.app/Contents/"\n`);
  write(path.join(stubs, "gh"), "#!/bin/bash\nexit 1\n");
  write(path.join(stubs, "pkill"), '#!/bin/bash\necho "$*" >> "$HOME/pkill.log"; echo 3 > "$HOME/exiting"\n');
  write(path.join(stubs, "pgrep"), '#!/bin/bash\nn=$(cat "$HOME/exiting" 2>/dev/null || echo 0)\n[ "$n" -gt 0 ] || exit 1\necho $((n - 1)) > "$HOME/exiting"\n');
  write(path.join(stubs, "plutil"), '#!/bin/bash\n[ "$FAIL" != finish ]\n');
  write(path.join(stubs, "mv"), '#!/bin/bash\n[ "$FAIL" = move ] && [[ "$1" != "$HOME"/* ]] && exit 1\nexec /bin/mv "$@"\n'); // the new files can't be moved in
  for (const t of ["codesign", "mdimport"]) write(path.join(stubs, t), "#!/bin/bash\n");
  const run = spawnSync("/bin/bash", [path.join(__dirname, "../install.sh")], {
    env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: home, FAIL: fail ?? "" }, encoding: "utf8", timeout: 30_000,
  });
  // The app is started in the background; give it a moment to show up.
  execFileSync("/bin/bash", ["-c", `for _ in $(seq 30); do [ -f "${home}/started" ] && break; sleep 0.1; done`]);
  const read = (f: string) => { try { return fs.readFileSync(path.join(home, f), "utf8"); } catch { return null; } };
  const result = {
    status: run.status, started: read("started"), stopped: read("pkill.log") !== null,
    installed: JSON.parse(read("Applications/Quotapus.app/Contents/Resources/app/package.json") ?? "{}").version,
    leftover: [...fs.readdirSync(path.join(home, "Applications")), ...fs.readdirSync(path.join(app, "Resources"))].filter((f) => f.endsWith(".old")),
    failed: read("Library/Application Support/quotapus/update-failed"),
  };
  fs.rmSync(home, { recursive: true, force: true });
  return result;
}

test("install.sh starts the new version once the old one has really exited", () => {
  const r = runInstall();
  assert.equal(r.status, 0);
  assert.equal(r.stopped, true);
  assert.equal(r.started, "started\n"); // not "quotapus is already running"
  assert.equal(r.installed, "9.9.9");
  assert.deepEqual(r.leftover, []);
  assert.equal(r.failed, null);
});

test("install.sh leaves the running app alone when the download fails", () => {
  const r = runInstall("download");
  assert.notEqual(r.status, 0); // the app sees the exit code and shows the error itself
  assert.equal(r.stopped, false);
  assert.equal(r.started, null);
  assert.equal(r.installed, "8.0.0");
  assert.equal(r.failed, null);
});

for (const [fail, when] of [["move", "the new files can't be moved in"], ["finish", "the new files are in"]] as const) {
  test(`install.sh puts the old app back and starts it, with the reason, when it fails after ${when}`, () => {
    const r = runInstall(fail);
    assert.equal(r.status, 1);
    assert.equal(r.stopped, true);
    assert.equal(r.installed, "8.0.0");
    assert.deepEqual(r.leftover, []);
    assert.equal(r.started, "started\n");
    assert.equal(r.failed, "9.9.9\nThe installer stopped (code 1).\n");
  });
}

test("install.sh puts the whole old app back when a new Electron can't be moved in", () => {
  const r = runInstall("move", true);
  assert.equal(r.status, 1);
  assert.equal(r.installed, "8.0.0");
  assert.deepEqual(r.leftover, []);
  assert.equal(r.started, "started\n");
  assert.equal(r.failed, "9.9.9\nThe installer stopped (code 1).\n");
});

test("install.sh can swap in a new Electron as well", () => {
  const r = runInstall(undefined, true);
  assert.equal(r.status, 0);
  assert.equal(r.started, "started\n");
  assert.equal(r.installed, "9.9.9");
  assert.deepEqual(r.leftover, []);
  assert.equal(r.failed, null);
});

test("takeFailedUpdate turns the installer's note into the update card's error, once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quotapus-failed-"));
  const file = path.join(dir, "update-failed");
  fs.writeFileSync(file, "9.9.9\nThe installer stopped (code 1).\n");
  assert.deepEqual(takeFailedUpdate(file, true), {
    version: "9.9.9", canInstall: true,
    error: 'Update didn\'t finish. The installer stopped (code 1). Try "quotapus update" in Terminal.',
  });
  assert.equal(takeFailedUpdate(file, true), null); // gone after the first read
  fs.writeFileSync(file, "\nThe installer stopped (code 1).\n");
  assert.equal(takeFailedUpdate(file, true), null); // no version, no card
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stop_app returns only once the old app has really exited", () => {
  const installer = fs.readFileSync(path.join(__dirname, "../install.sh"), "utf8");
  const fn = /^stop_app\(\) \{\n[\s\S]*?^\}$/m.exec(installer)?.[0]; // run just this function from the real script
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

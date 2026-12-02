import { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeTheme, screen, shell } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { autostartEnabled, setAutostart } from "./autostart";
import { nextDelayMs } from "./backoff";
import { loadConfig, saveConfig } from "./config";
import { downsample, forecast } from "./forecast";
import { History } from "./history";
import { fillGaps, type Point } from "./backfill";
import { activeDays, learnWeights, weightsFromDays, workdayForecast } from "./workdays";
import { disable as disableStatusLine, enable as enableStatusLine, isEnabled as statusLineEnabled } from "./statusline";
import { gaugeIcon } from "./trayIcon";
import { RELEASES_URL, isNewer, latestVersion, runInstaller, takeFailedUpdate } from "./updates";
import { createClaude } from "./providers/claude";
import { createCursor } from "./providers/cursor";
import { mock, mockCursor } from "./providers/mock";
import type { Provider, ProviderResult } from "./providers/types";

// Mock mode gets its own data dir: fake readings must never land in the real history.json, and a separate
// dir also means a separate single-instance lock, so a dev copy can run next to the installed app.
if (process.env.QUOTAPUS_MOCK) app.setPath("userData", path.join(os.tmpdir(), "quotapus-mock"));
const dataDir = app.getPath("userData");
const claudeSettings = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "settings.json");
const history = new History(dataDir);
const providers = process.env.QUOTAPUS_MOCK ? [mock, mockCursor] : [createClaude(dataDir), createCursor(dataDir)]; // add new providers here

const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit(); // never two trays

const config = loadConfig();
const firstRun = !config.onboarded;
let tray: Tray;
let win: BrowserWindow;
let timer: NodeJS.Timeout | undefined;
interface Snapshot {
  results: ProviderResult[];
  updatedAt: number;     // last attempt
  lastOkAt: number;      // last time fresh data actually arrived (0 = never)
  nextRefreshAt: number; // when we'll try again
  welcome: boolean;
  activeProviders: number; // providers switched on in settings (0 = the user turned them all off)
  // A newer release exists. canInstall = we can update in place (installed by install.sh); else we link to the release.
  update?: { version: string; canInstall: boolean; busy?: boolean; error?: string };
}
// Providers the user switched off are never fetched: no Keychain/login reads, no network, no card.
const isOn = (id: string) => !config.disabledProviders.includes(id);
const activeProviders = () => providers.filter((p) => isOn(p.id));
const learnedDays = new Map<string, number[]>(); // per provider: weekdays it's actually used (0 = Sunday), for settings
const seen = new Map<string, ProviderResult>(); // last raw result per provider (incl. hidden ones), for the settings page
let latest: Snapshot = { results: [], updatedAt: 0, lastOkAt: 0, nextRefreshAt: 0, welcome: firstRun, activeProviders: activeProviders().length };
let failures = 0;              // consecutive failed refreshes, drives backoff
let inFlight: Promise<Snapshot> | null = null;
let blockedUntil = 0;          // don't call the API before this (server asked us to wait)
// The usage endpoint rate-limits aggressively and sends "Retry-After: 0" (useless), so we never poll faster than this.
const MIN_REFRESH_SEC = 300;
const WIN_W = 440; // popover width: wide enough for the usage chart
const STALE_AFTER_MS = 10 * 60_000;

// ---- data ----
// Safe to call from anywhere (timer, button, menu): overlapping calls share one request,
// and we never hit the API faster than the server allows.
function refresh(): Promise<Snapshot> {
  if (inFlight) return inFlight;
  const now = Date.now();
  if (now < blockedUntil || (latest.updatedAt && now - latest.updatedAt < 5000)) return Promise.resolve(latest);
  inFlight = doRefresh().finally(() => { inFlight = null; });
  return inFlight;
}

// `only`: fetch just these providers (e.g. one the user just switched on) and keep the others' last results.
// A partial fetch leaves the polling schedule and backoff alone; those belong to the regular full refresh.
async function doRefresh(only?: Provider[]): Promise<Snapshot> {
  const fresh = await Promise.all((only ?? activeProviders()).map((p) => p.fetch()));
  fresh.forEach((r) => seen.set(r.id, r));
  // If a fetch fails but we have good data from before, keep showing it (flagged stale)
  // rather than blanking the UI. A wrong-but-labelled number beats an empty panel.
  const updated = fresh.filter((r) => !r.hidden).map((r) => {
    const prev = latest.results.find((x) => x.id === r.id);
    return r.status === "error" && prev?.status === "ok" && prev.meters.length
      ? { ...prev, stale: true, message: r.message, action: r.action } : r;
  });
  attachForecasts(updated);
  const fetched = new Set(fresh.map((r) => r.id));
  // Cards keep the order of the providers list; providers that were switched off in the meantime drop out.
  const results = activeProviders().flatMap((p) => updated.find((r) => r.id === p.id) ?? (fetched.has(p.id) ? [] : latest.results.filter((r) => r.id === p.id)));
  const now = Date.now();
  const retryAfter = Math.max(0, ...fresh.map((r) => r.retryAfterSec ?? 0));
  if (retryAfter) blockedUntil = now + retryAfter * 1000;
  const gotFresh = fresh.some((r) => r.status === "ok" && !r.stale) || !fresh.length; // nothing to fetch = nothing out of date
  latest = { ...latest, results, updatedAt: now, welcome: firstRun, activeProviders: activeProviders().length, lastOkAt: gotFresh ? now : latest.lastOkAt };
  if (!only) {
    // A result that fell back to old data (stale) still means the live fetch failed, so it counts as a failure.
    failures = fresh.some((r) => (r.status === "error" && !r.recheckSec) || (r.stale && !r.recheckSec)) ? failures + 1 : 0;
    reschedule(retryAfter, Math.min(...fresh.map((r) => r.recheckSec ?? Infinity)));
  }
  updateTray();
  notify(updated);
  win.webContents.send("quota:updated", latest);
  return latest;
}

// Switching a provider on fetches just that one right away; switching it off removes its card at once.
function setProviderOn(id: string, on: boolean) {
  if (isOn(id) === on) return;
  config.disabledProviders = on ? config.disabledProviders.filter((x) => x !== id) : [...config.disabledProviders, id];
  saveConfig(config);
  latest = { ...latest, results: latest.results.filter((r) => isOn(r.id)), activeProviders: activeProviders().length };
  updateTray();
  win.webContents.send("quota:updated", latest);
  const p = providers.find((x) => x.id === id);
  if (on && p) doRefresh([p]).catch(() => {});
}

// What the settings page says under each provider's switch.
function providerDetail(p: Provider): string {
  if (!isOn(p.id)) return "Off. quotapus doesn't read its login or check its usage.";
  const r = seen.get(p.id);
  if (!r) return "Checking…";
  if (r.hidden) return `Not set up on this Mac. Sign in to ${p.id === "claude" ? "Claude Code" : p.name} and it shows up.`;
  if (r.status === "ok") return [r.plan && `${r.plan} plan`, `${r.meters.length} limit${r.meters.length === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
  return r.message ?? "Couldn't check.";
}

// (Re)start the timer for the next fetch. Also called when the user changes the interval.
// `recheckSec`: a local, free problem (like an expired login) is re-checked soon instead of backing off.
function reschedule(retryAfter = 0, recheckSec = Infinity) {
  const normal = nextDelayMs(Math.max(config.refreshSeconds, MIN_REFRESH_SEC), failures, retryAfter);
  const delay = Math.min(normal, recheckSec * 1000);
  clearTimeout(timer);
  timer = setTimeout(refresh, delay);
  latest.nextRefreshAt = Date.now() + delay;
}

// Which meter the menu bar shows: the one picked in settings, "max" = whichever is highest right now,
// otherwise (or if the picked one is gone, e.g. Cursor signed out) the first meter.
function trayMeter() {
  const all = latest.results.filter((r) => r.status === "ok").flatMap((r) => r.meters.map((m) => ({ r, m })));
  if (!all.length) return undefined;
  if (config.menuBarMeter === "max") return all.reduce((a, b) => (b.m.usedPercent > a.m.usedPercent ? b : a));
  return all.find((x) => `${x.r.id}|${x.m.label}` === config.menuBarMeter) ?? all[0];
}

function updateTray() {
  const pick = trayMeter();
  tray.setImage(gaugeIcon(pick ? pick.m.usedPercent : null)); // icon itself fills like a mini gauge
  // "~" = old data. A number in the menu bar that looks live but isn't is worse than no number.
  const old = latest.lastOkAt > 0 && Date.now() - latest.lastOkAt > STALE_AFTER_MS;
  tray.setTitle(config.showPercentInMenuBar && pick ? ` ${old ? "~" : ""}${Math.round(pick.m.usedPercent)}%` : "");
  tray.setToolTip(pick ? `${pick.r.name} · ${pick.m.label}: ${Math.round(pick.m.usedPercent)}% used${old ? " (old data)" : ""}` : "quotapus");
}

// Record each fresh reading, then predict from the recent history.
function attachForecasts(results: ProviderResult[]) {
  const now = Date.now();
  for (const r of results) {
    if (r.status !== "ok" || r.stale) continue; // never learn from stale data
    // Which days you work with this provider: set in Settings, else learned from its history (4 weeks of daily usage).
    const daily = r.meters.find((m) => m.daily && m.daily.length >= 21)?.daily;
    const learnedW = daily ? learnWeights(daily) : null;
    if (learnedW) learnedDays.set(r.id, activeDays(learnedW));
    const custom = config.workDays[r.id];
    const weights = custom ? weightsFromDays(custom) : learnedW;
    for (const m of r.meters) {
      const samples = history.record(`${r.id}|${m.label}`, now, m.usedPercent, m.resetsAt);
      // The provider's own event history beats our readings: from the server (exact) it replaces them,
      // from local logs (estimate) it fills the stretches when quotapus wasn't running.
      const start = m.resetsAt && m.windowMinutes ? Date.parse(m.resetsAt) - m.windowMinutes * 60_000 : NaN;
      const series: Point[] = m.curve && m.curveExact ? m.curve
        : m.curve && !Number.isNaN(start) ? fillGaps(samples, m.curve, start) : samples;
      // Long windows (weekly, monthly) follow the work pattern; a 5-hour session doesn't care about weekdays.
      const work = weights && m.resetsAt && (m.windowMinutes ?? 0) >= 2 * 1440 ? workdayForecast(series, now, m.resetsAt, weights, !custom) : null;
      m.forecast = work ?? m.forecast ?? forecast(series, now, m.resetsAt);
      m.spark ??= downsample(series, 160).map((x) => (x.est ? [x.t, x.p, 1] : [x.t, x.p]));
      delete m.curve; // the renderer only needs the merged series
    }
  }
}

// Warn once per threshold per quota window. The key includes the reset time (rounded to the
// minute, since the API's timestamp has jittery microseconds), so a new window = fresh warnings.
function notify(results: ProviderResult[]) {
  if (!config.notifications) return;
  for (const r of results) for (const m of r.meters) {
    const reset = m.resetsAt ? Math.round(Date.parse(m.resetsAt) / 60000) : "";
    // Early warning: at the current pace the limit arrives soon and before the reset.
    const f = m.forecast, fkey = `${r.id}|${m.label}|${reset}|forecast`;
    if (f?.hitsBeforeReset && f.minutesToLimit !== null && f.minutesToLimit <= 30 && !config.notified.includes(fkey)) {
      config.notified.push(fkey); saveConfig(config);
      new Notification({ title: `${r.name}: ${m.label} may run out in ~${f.minutesToLimit} min`, body: "At your current pace, before it resets." }).show();
    }
    const fresh = config.notifyAt.filter((t) => m.usedPercent >= t && !config.notified.includes(`${r.id}|${m.label}|${reset}|${t}`));
    if (!fresh.length) continue;
    fresh.forEach((t) => config.notified.push(`${r.id}|${m.label}|${reset}|${t}`));
    config.notified = config.notified.slice(-200);
    saveConfig(config);
    new Notification({ title: `${r.name}: ${Math.round(m.usedPercent)}% of ${m.label} used`, body: m.resetsAt ? `Resets ${new Date(m.resetsAt).toLocaleString()}` : "" }).show();
  }
}


// ---- updates ----
// The providers' endpoints are unofficial and will change one day; when that breaks every installed copy,
// this is how people find out a fix exists. One anonymous request to github.com a day, off switch in Settings.
// In-place update only for the install.sh layout; a copy run from source or from a DMG gets a link instead.
const canInstall = app.getAppPath().startsWith(path.join(os.homedir(), "Applications/Quotapus.app") + path.sep);
const pushSnapshot = () => { if (win && !win.isDestroyed()) win.webContents.send("quota:updated", latest); };
const updateError = (why: string) => `Update didn't finish. ${why} Try "quotapus update" in Terminal.`;
const failedUpdate = firstInstance ? takeFailedUpdate(path.join(dataDir, "update-failed")) : null; // a copy that is quitting leaves it alone
if (failedUpdate) latest.update = { version: failedUpdate.version, canInstall, error: updateError(failedUpdate.why) };
async function checkForUpdate() {
  if (!config.checkForUpdates) { if (latest.update) { delete latest.update; pushSnapshot(); } return; }
  if (latest.update?.busy) return;
  const v = process.env.QUOTAPUS_MOCK_UPDATE ?? (process.env.QUOTAPUS_MOCK ? null : await latestVersion()); // dev: QUOTAPUS_MOCK_UPDATE=9.9.9
  if (!v || !isNewer(v, app.getVersion()) || !config.checkForUpdates) return; // a failed check keeps what we knew
  if (latest.update?.version === v) return;
  latest.update = { version: v, canInstall };
  pushSnapshot();
}
async function runUpdate() {
  const u = latest.update;
  if (!u || u.busy) return;
  if (!u.canInstall || process.env.QUOTAPUS_MOCK) { shell.openExternal(RELEASES_URL); return; }
  latest.update = { ...u, busy: true, error: undefined };
  pushSnapshot();
  // On success the installer stops this app and starts the new one, so we only get here when it failed.
  const why = await runInstaller(path.join(dataDir, "update.log"));
  latest.update = { ...u, error: updateError(why) };
  pushSnapshot();
}

// ---- menu (right-click the tray icon, or the ⋯ button in the popup) ----
function buildMenu() {
  const toggle = (label: string, key: "showPercentInMenuBar" | "notifications") => ({
    label, type: "checkbox" as const, checked: config[key],
    click: () => { config[key] = !config[key]; saveConfig(config); updateTray(); },
  });
  return Menu.buildFromTemplate([
    { label: `quotapus v${app.getVersion()}`, enabled: false }, // handy for "which build is actually running?"
    ...(latest.update ? [{ label: latest.update.canInstall ? `Update to v${latest.update.version}` : `v${latest.update.version} is available…`, enabled: !latest.update.busy, click: () => { runUpdate(); } }] : []),
    { type: "separator" },
    { label: "Refresh now", click: () => refresh() },
    { label: "Settings…", click: () => { showWindow(); win.webContents.send("ui:settings"); } },
    { type: "separator" },
    toggle("Show % in menu bar", "showPercentInMenuBar"),
    toggle("Usage notifications", "notifications"),
    { label: "Launch at login", type: "checkbox", checked: autostartEnabled(), click: (i) => setAutostart(i.checked) },
    { type: "separator" },
    { label: "Quit quotapus", click: () => app.quit() },
  ]);
}

// ---- settings (the popup's settings view talks to these two handlers) ----
function readSettings() {
  const { showPercentInMenuBar, notifications, notifyAt, refreshSeconds, checkForUpdates } = config;
  // Choices for "Menu bar shows": every meter we currently know about.
  const meters = latest.results.filter((r) => r.status === "ok").flatMap((r) => r.meters.map((m) => ({ key: `${r.id}|${m.label}`, name: `${r.name} · ${m.label}` })));
  const picked = trayMeter();
  return {
    showPercentInMenuBar, notifications, notifyAt, checkForUpdates, refreshSeconds: Math.max(refreshSeconds, MIN_REFRESH_SEC),
    launchAtLogin: autostartEnabled(), claudeStatusLine: statusLineEnabled(claudeSettings, dataDir),
    menuBarMeter: config.menuBarMeter === "max" ? "max" : picked ? `${picked.r.id}|${picked.m.label}` : "", meters,
    hasClaude: isOn("claude") && latest.results.some((r) => r.id === "claude"), version: app.getVersion(),
    providers: providers.map((p) => ({ id: p.id, name: p.name, on: isOn(p.id), detail: providerDetail(p), workDays: config.workDays[p.id] ?? null, learnedDays: learnedDays.get(p.id) ?? null })),
  };
}

// The renderer is untrusted input: whitelist the keys we know and validate every value.
function applySettings(p: Record<string, unknown>) {
  if (typeof p.showPercentInMenuBar === "boolean") config.showPercentInMenuBar = p.showPercentInMenuBar;
  if (typeof p.notifications === "boolean") config.notifications = p.notifications;
  if (typeof p.launchAtLogin === "boolean") setAutostart(p.launchAtLogin);
  if (typeof p.checkForUpdates === "boolean" && p.checkForUpdates !== config.checkForUpdates) {
    config.checkForUpdates = p.checkForUpdates;
    checkForUpdate(); // on: look now; off: drop the notice
  }
  if (typeof p.menuBarMeter === "string" && p.menuBarMeter.length <= 200) config.menuBarMeter = p.menuBarMeter;
  // { providerId: [weekdays] | null }: the days you work with it (null = learn them from history)
  const wd = p.workDays;
  if (wd && typeof wd === "object" && !Array.isArray(wd)) {
    for (const [id, days] of Object.entries(wd)) {
      if (!providers.some((x) => x.id === id)) continue;
      if (days === null) delete config.workDays[id];
      else if (Array.isArray(days) && days.length >= 1 && days.length <= 7 && days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) config.workDays[id] = [...new Set(days as number[])].sort();
    }
    blockedUntil = 0; latest.updatedAt = 0; refresh(); // re-forecast with the new days
  }
  // { providerId: on/off }, only for providers that exist
  const pr = p.providers;
  if (pr && typeof pr === "object" && !Array.isArray(pr)) {
    for (const [id, on] of Object.entries(pr)) if (typeof on === "boolean" && providers.some((x) => x.id === id)) setProviderOn(id, on);
  }
  if (typeof p.refreshSeconds === "number" && [300, 600, 900].includes(p.refreshSeconds)) config.refreshSeconds = p.refreshSeconds;
  if (Array.isArray(p.notifyAt) && p.notifyAt.length <= 6 && p.notifyAt.every((n) => Number.isInteger(n) && n >= 1 && n <= 100)) {
    config.notifyAt = [...new Set(p.notifyAt as number[])].sort((a, b) => a - b);
  }
  let error: string | undefined;
  if (typeof p.claudeStatusLine === "boolean") {
    try { (p.claudeStatusLine ? enableStatusLine : disableStatusLine)(claudeSettings, dataDir); }
    catch (e) { error = (e as Error).message; }
  }
  saveConfig(config);
  reschedule();
  updateTray();
  if (p.claudeStatusLine === true && !error) { blockedUntil = 0; refresh(); } // pick up data right away
  return { ...readSettings(), error };
}

// ---- window ----
function createWindow() {
  win = new BrowserWindow({
    width: WIN_W, height: 300, show: false, frame: false, resizable: false,
    skipTaskbar: true, alwaysOnTop: true, vibrancy: "popover", visualEffectState: "active",
    webPreferences: { preload: path.join(__dirname, "preload.js") },
  });
  win.loadFile(path.join(__dirname, "renderer/index.html"), { hash: process.env.QUOTAPUS_VIEW }); // dev: settings | expand
  win.on("blur", () => win.hide()); // click away = close, like a native popover
  // Belong to every Space (incl. full-screen apps): showing the popup must never make macOS switch desktops.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); // skip...: keeps the Dock icon hidden
}

// Tallest the popup may get: 720, or less if the screen below the menu bar is shorter. Past that, content scrolls.
// With several displays every menu bar shows the icon, but tray.getBounds() reports just one of them.
// So we anchor to the icon that was actually clicked (the click event's bounds); for opens that don't come
// from a click (menu, first run) we use the display under the mouse pointer.
let anchor: Electron.Rectangle | null = null;
function anchorRect(): Electron.Rectangle {
  if (anchor) return anchor;
  const t = tray.getBounds(), cursor = screen.getCursorScreenPoint();
  const d = screen.getDisplayNearestPoint(cursor);
  // the tray's x within its own display, moved to the pointer's display (menu bars line up the same way)
  const home = screen.getDisplayNearestPoint({ x: t.x, y: t.y });
  return home.id === d.id ? t : { ...t, x: d.bounds.x + (t.x - home.bounds.x), y: d.bounds.y + (t.y - home.bounds.y) };
}
const displayOf = (r: Electron.Rectangle) => screen.getDisplayNearestPoint({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

function maxHeight() {
  const t = anchorRect(), area = displayOf(t).workArea;
  return Math.max(300, Math.min(720, area.y + area.height - (t.y + t.height + 4) - 12));
}

function showWindow(clicked?: Electron.Rectangle) {
  anchor = clicked && clicked.width > 0 ? clicked : null;
  const t = anchorRect(), area = displayOf(t).workArea;
  const w = win.getBounds();
  const x = Math.min(Math.max(Math.round(t.x + t.width / 2 - w.width / 2), area.x + 8), area.x + area.width - w.width - 8); // stay on that screen
  win.setPosition(x, t.y + t.height + 4);
  win.show();
}

app.whenReady().then(async () => {
  app.dock?.hide(); // menu-bar only, no dock icon
  tray = new Tray(gaugeIcon(null));
  tray.on("click", (_e, bounds) => (win.isVisible() ? win.hide() : showWindow(bounds)));
  tray.on("right-click", () => tray.popUpContextMenu(buildMenu()));
  createWindow();

  ipcMain.handle("quota:get", () => latest);
  ipcMain.handle("quota:refresh", refresh);
  ipcMain.handle("provider:action", async (_e, id: unknown, action: unknown) => {
    const p = providers.find((x) => x.id === id);
    if (action !== "refresh-login" || !p?.refreshLogin) return { ok: false, message: "Unknown action." };
    const r = await p.refreshLogin();
    blockedUntil = 0; latest.updatedAt = 0; // let the next refresh through right away
    await refresh();
    return r;
  });
  ipcMain.handle("settings:get", readSettings);
  ipcMain.handle("settings:set", (_e, p) => applySettings(p ?? {}));
  ipcMain.handle("update:run", runUpdate);
  ipcMain.on("ui:hide", () => win.hide());
  ipcMain.on("ui:quit", () => app.quit());
  ipcMain.on("ui:resize", (_e, h: number) => win.setContentSize(WIN_W, Math.max(120, Math.min(maxHeight(), Math.ceil(h)))));

  await refresh();
  setTimeout(checkForUpdate, process.env.QUOTAPUS_MOCK_UPDATE ? 0 : 15_000); // not during startup
  setInterval(checkForUpdate, 24 * 3600_000);

  // First launch: open the popup by itself so the user sees where the app lives.
  if (firstRun) { showWindow(); config.onboarded = true; saveConfig(config); }

  // Dev helper: QUOTAPUS_SNAPSHOT=/tmp/x.png npm start  -> saves a screenshot of the popup and quits.
  // Optional: QUOTAPUS_THEME=light|dark and QUOTAPUS_BG=#hex give a solid backdrop (the real window is translucent,
  // which captures as transparent), so screenshots are usable for the README / website.
  const snap = process.env.QUOTAPUS_SNAPSHOT;
  if (snap) {
    if (process.env.QUOTAPUS_THEME === "light" || process.env.QUOTAPUS_THEME === "dark") nativeTheme.themeSource = process.env.QUOTAPUS_THEME;
    if (process.env.QUOTAPUS_BG) await win.webContents.insertCSS(`body { background: ${process.env.QUOTAPUS_BG.replace(/[^#0-9a-zA-Z]/g, "")} !important }`);
    showWindow();
    setTimeout(async () => { fs.writeFileSync(snap, (await win.webContents.capturePage()).toPNG()); app.quit(); }, 1200);
  }
});

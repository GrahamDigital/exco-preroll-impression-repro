#!/usr/bin/env node
/**
 * EX.CO pre-roll: early CONTENT_RESUME_REQUESTED with remaining time -1, then a missing ad-impression.
 *
 * Runs paired page loads in a throwaway headless Chrome: a control (no extra work) and a trigger
 * (one 150 ms main-thread task in the page when IMA's ads manager reports "loaded"). The browser
 * never talks to a server: every request is answered by this script from the local fixture, from a
 * short list of read-only files that this script downloads itself (no cookies), or is blocked.
 * Nothing in this script edits, drops or creates an IMA or EX.CO event.
 *
 *   node repro.mjs                         Step 1: Google IMA alone (no EX.CO code)
 *   node repro.mjs --exco <TEST_PLAYER_ID> Step 2: the unmodified EX.CO player, same fixture and trigger
 *
 * Run `node repro.mjs --help` for options.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import puppeteer from "puppeteer-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: opt } = parseArgs({
  options: {
    exco: { type: "string" },
    "ima-dir": { type: "string" },
    pairs: { type: "string", default: "3" },
    task: { type: "string", default: "150" },
    wrapper: { type: "string", default: "930" },
    media: { type: "string", default: "1400" },
    seconds: { type: "string" },
    out: { type: "string", default: path.join(here, "results") },
    headful: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});
if (opt.help) {
  console.log(`Usage: node repro.mjs [options]

  --exco <id|url>    Load the EX.CO player for this test player ID (or https://player.ex.co/player/<id>).
                     Without it, a minimal IMA-only page stands in for the player (Step 1).
  --ima-dir <dir>    Serve ima3.js and its bridge<version>_en.html from this folder (fully offline).
                     Without it, only those two files are fetched from imasdk.googleapis.com.
  --pairs <n>        Control/trigger pairs to run (default 3).
  --task <ms>        Length of the trigger task (default 150).
  --wrapper <ms>     Delay before the wrapped VAST is returned (default 930).
  --media <ms>       Delay before the ad media is returned (default 1400).
  --seconds <s>      Observation window per run (default 6 for IMA only, 20 with --exco).
  --out <dir>        Where to write results (default ./results).
  --headful          Show the browser.`);
  process.exit(0);
}

const int = (name, lo, hi) => {
  const n = Number(opt[name]);
  assert(Number.isInteger(n) && n >= lo && n <= hi, `--${name} must be an integer from ${lo} to ${hi}`);
  return n;
};
const pairs = int("pairs", 1, 20);
const taskMs = int("task", 0, 2000);
const wrapperMs = int("wrapper", 0, 5000);
const mediaMs = int("media", 0, 8000);
const excoMode = opt.exco !== undefined;
const seconds = opt.seconds === undefined ? (excoMode ? 20 : 6) : int("seconds", 3, 60);

let loaderUrl = null;
let playerId = null;
if (excoMode) {
  const m =
    opt.exco.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i) ||
    opt.exco.match(/^https:\/\/player\.ex\.co\/player\/([0-9a-f-]{36})(?:[?#].*)?$/i);
  assert(m, "--exco takes a player ID (UUID) or https://player.ex.co/player/<id>");
  playerId = m[1];
  loaderUrl = "https://player.ex.co/player/" + playerId;
}

// ---- Local fixture (served by this script, never from the network) ----
const fixtureDir = path.join(here, "fixture");
const vmap = fs.readFileSync(path.join(fixtureDir, "vmap.xml"), "utf8");
const inline = fs.readFileSync(path.join(fixtureDir, "inline.xml"), "utf8");
const clip = fs.readFileSync(path.join(fixtureDir, "ad-15s-silent.mp4"));
const ORIGIN = "https://repro.invalid";
const SDK = "https://imasdk.googleapis.com/js/sdkloader/ima3.js";

let localSdk = null;
let localBridges = new Map();
if (opt["ima-dir"]) {
  const dir = path.resolve(opt["ima-dir"]);
  localSdk = fs.readFileSync(path.join(dir, "ima3.js"));
  for (const f of fs.readdirSync(dir)) {
    if (/^bridge[0-9.]+_en\.html$/.test(f)) localBridges.set(f, fs.readFileSync(path.join(dir, f)));
  }
  assert(localBridges.size > 0, "--ima-dir needs the bridge file next to ima3.js, e.g. bridge3.802.1_en.html");
}

// Step 1 page: the smallest IMA consumer that uses the same settings as the EX.CO player
// (manual ad breaks, preloading, start() from the LOADED callback). It only listens.
const imaPage = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">
<title>IMA only</title><body style="margin:0">
<div style="position:relative;width:400px;height:240px">
<video id="content" muted playsinline width="400" height="240"></video>
<div id="ads" style="position:absolute;inset:0"></div></div>
<script src="${SDK}"></script>
<script>
const ima = google.ima, T = ima.AdEvent.Type, log = window.__reproLog;
const video = document.getElementById('content');
const adc = new ima.AdDisplayContainer(document.getElementById('ads'), video);
adc.initialize();
const loader = new ima.AdsLoader(adc);
loader.getSettings().setAutoPlayAdBreaks(false);
loader.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, e => log('IMA API', 'AD_ERROR ' + e.getError().getErrorCode()));
loader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, e => {
  const s = new ima.AdsRenderingSettings();
  s.enablePreloading = true;
  s.restoreCustomPlaybackStateOnAdBreakComplete = true;
  const m = e.getAdsManager(video, s);
  m.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, e => log('IMA API', 'AD_ERROR ' + e.getError().getErrorCode()));
  for (const k of ['LOADED','CONTENT_RESUME_REQUESTED','CONTENT_PAUSE_REQUESTED','STARTED','IMPRESSION','FIRST_QUARTILE','COMPLETE','ALL_ADS_COMPLETED']) {
    m.addEventListener(T[k], () => {
      log('IMA API', k, {remaining: m.getRemainingTime()});
      if (k === 'CONTENT_RESUME_REQUESTED') setTimeout(() => log('IMA API', 'remaining time, next task after resume', {remaining: m.getRemainingTime()}), 0);
      if (k === 'LOADED') setTimeout(() => { log('IMA API', 'start() called'); m.start(); }, 0);
    });
  }
  m.init(400, 240, ima.ViewMode.NORMAL);
});
const r = new ima.AdsRequest();
r.adTagUrl = '${ORIGIN}/fixture/vmap.xml';
r.setAdWillAutoPlay(true); r.setAdWillPlayMuted(true);
r.linearAdSlotWidth = 400; r.linearAdSlotHeight = 240; r.nonLinearAdSlotWidth = 400; r.nonLinearAdSlotHeight = 120;
loader.requestAds(r);
</script></body></html>`;

// Step 2 page: EX.CO's documented basic embed, nothing else.
const excoPage = () => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">
<title>EX.CO player only</title><body style="margin:0">
<div style="width:400px;height:240px"><div id="${playerId}"></div></div>
<script src="${loaderUrl}"></script>
</body></html>`;

// Runs in every frame before any page script. Passive observers plus the optional trigger task.
function observer(taskMs) {
  const t0 = performance.timeOrigin;
  const store = (window.__repro = []);
  const now = () => t0 + performance.now();
  window.__reproLog = (source, name, extra = {}) => store.push({ at: now(), source, name, ...extra });
  let loadedSeen = false;
  let lastClock;
  addEventListener(
    "message",
    (e) => {
      // Google IMA bridge -> page messages (what the IMA SDK in this frame receives).
      if (e.origin === "https://imasdk.googleapis.com" && typeof e.data === "string" && e.data.startsWith("ima://")) {
        let m;
        try {
          m = JSON.parse(e.data.slice(6));
        } catch {
          return;
        }
        if (m.name !== "adsManager") return;
        const d = m.data || {};
        if (m.type === "remainingTime" || m.type === "adProgress") {
          const v = d.remainingTime;
          if (typeof v === "number" && v !== lastClock && (v === -1 || lastClock === undefined || lastClock === -1)) {
            store.push({ at: now(), source: "IMA bridge", name: "remainingTime", remaining: v });
          }
          if (typeof v === "number") lastClock = v;
          return;
        }
        if (m.type === "log") return;
        store.push({ at: now(), source: "IMA bridge", name: m.type });
        if (m.type === "loaded" && !loadedSeen) {
          loadedSeen = true;
          if (taskMs > 0) {
            // Trigger: ordinary page work at this moment. The message itself is not touched.
            const s = performance.now();
            while (performance.now() - s < taskMs) {}
            store.push({ at: now(), source: "test", name: `${taskMs} ms page task done` });
          }
        }
        return;
      }
      // EX.CO documented lifecycle events (posted to top and child frames; record once, in top).
      if (self === top && e.data && typeof e.data === "object" && e.data.type === "exco-event") {
        store.push({ at: now(), source: "EX.CO", name: String(e.data.name) });
      }
    },
    { capture: true, passive: true },
  );
}

// ---- Network policy ----
// The only remote requests are these read-only GETs, made by this script (not the browser) without
// cookies: in Step 2 the EX.CO loader, player scripts, player settings, playlist and config; and,
// without --ima-dir, Google's two IMA SDK files. Everything else is answered locally or blocked.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const EXCO_ROUTES = [
  ["player.ex.co", new RegExp(`^/player/${UUID}$`, "i"), ["script"]],
  ["player.ex.co", /^\/(config|ads-home\.js|prebid-bundle)$/, ["script", "fetch", "xhr"]],
  ["cdn.ex.co", /^\/player\/[A-Za-z0-9._\/-]+\.(js|css)$/, ["script", "stylesheet", "other"]],
  ["p.channelexco.com", /^\/player\/player\.js$/, ["fetch", "xhr", "script"]],
  ["ng.channelexco.com", /^\/player\/player\.js$/, ["fetch", "xhr", "script"]],
  ["mcd-playlist.ex.co", new RegExp(`^/api/v3/playlist/${UUID}$`, "i"), ["fetch", "xhr"]],
  ["mcd-playlist.ex.co", /^\/api\/v2\/playlist$/, ["fetch", "xhr"]],
];
const MEDIA = /\.(mp4|m4[sva]|m3u8|ts|mpd|webm|vtt)(?:$|[?#])/i;
const excoReadOnly = (req, u) =>
  req.method() === "GET" &&
  EXCO_ROUTES.some(([h, re, types]) => u.hostname === h && re.test(u.pathname) && types.includes(req.resourceType()));
const isConfig = (u) => ["p.channelexco.com", "ng.channelexco.com"].includes(u.hostname) && u.pathname === "/player/player.js";
// The config request is sent with only these query parameters. The player also adds session, auction and
// consent parameters; none of them leave the browser.
const CONFIG_KEYS = ["pv", "p", "d", "w", "h", "pub", "publisherType", "contentType", "sfid", "b64e", "ijsn"];
function configUrl(u) {
  const out = new URL(u.origin + u.pathname);
  for (const k of CONFIG_KEYS) if (u.searchParams.has(k)) out.searchParams.set(k, u.searchParams.get(k));
  return out;
}
const FORWARD = ["accept", "user-agent", "origin", "referer"];
async function download(url, req) {
  const headers = Object.fromEntries(Object.entries(req.headers()).filter(([k]) => FORWARD.includes(k.toLowerCase())));
  const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
  return { status: res.status, type: res.headers.get("content-type") || "application/octet-stream", body: Buffer.from(await res.arrayBuffer()) };
}

function isGoogleAdRequest(u) {
  return (
    /(^|\.)doubleclick\.net$/.test(u.hostname) &&
    (/^\/(gampad|pagead)\/(live\/)?ads/.test(u.pathname) ||
      u.searchParams.get("env") === "vp" ||
      /vast/i.test(u.searchParams.get("output") || ""))
  );
}

// The player's config (base64 JSON). Fetched with CONFIG_KEYS only; the server normally echoes the
// request's query in supply_params, so the player's own values are put back here, locally.
// demand_list keeps only the first GAM entry (its tag request gets the local fixture) and the untyped
// settings entries, so no bidder code runs. Nothing is written to disk.
function localConfig(body, original) {
  const cfg = JSON.parse(Buffer.from(body.toString(), "base64").toString("utf8"));
  cfg.supply_params = { ...Object.fromEntries(original.searchParams), ...cfg.supply_params };
  const gam = cfg.demand_list.filter((d) => d.type === "gam")[0];
  if (!gam) throw new Error("This player has no GAM demand. Give the test player one with a doubleclick.net VAST tag.");
  cfg.demand_list = [gam, ...cfg.demand_list.filter((d) => !d.type)];
  return Buffer.from(JSON.stringify(cfg)).toString("base64");
}

const chrome =
  process.env.CHROME_PATH ||
  [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ].find((p) => fs.existsSync(p));
assert(chrome, "Chrome not found. Set CHROME_PATH.");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(label, trigger) {
  // The browser itself resolves no host names, so it cannot reach any server.
  const args = ["--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server", "--disable-background-networking", "--disable-quic", "--no-first-run", "--mute-audio"];
  const browser = await puppeteer.launch({ executablePath: chrome, headless: !opt.headful, args });
  const net = { remote: {}, downloaded: {}, local: {}, blocked: {}, substituted: 0, config: 0, tracking: [], passed: new Set(), errors: [] };
  const bump = (o, k) => (o[k] = (o[k] || 0) + 1);
  try {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setBypassServiceWorker(true);
    await page.setViewport({ width: 412, height: 823, isMobile: true, hasTouch: true, deviceScaleFactor: 1.75 });
    await page.evaluateOnNewDocument(observer, trigger.task);
    page.on("response", (r) => {
      if (r.remoteAddress()?.ip) bump(net.remote, new URL(r.url()).hostname);
    });
    await page.setRequestInterception(true);
    page.on("request", async (req) => {
      try {
        const u = new URL(req.url());
        if (["data:", "blob:", "about:"].includes(u.protocol)) return await req.continue();
        const cors = {
          "access-control-allow-origin": req.headers().origin || "*",
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": req.headers()["access-control-request-headers"] || "*",
        };
        const reply = (type, body, status = 200, headers = {}) =>
          req.respond({ status, contentType: type, body, headers: { ...cors, ...headers } });
        const key = `${req.method()} ${u.hostname} ${req.resourceType()}`;
        if (req.method() === "OPTIONS") return await reply("text/plain", "", 204);

        if (u.origin === ORIGIN) {
          bump(net.local, key);
          if (u.pathname === "/") return await reply("text/html", excoMode ? excoPage() : imaPage);
          if (u.pathname === "/fixture/vmap.xml") return await reply("text/xml", vmap);
          if (u.pathname === "/fixture/inline.xml") {
            await sleep(wrapperMs);
            return await reply("text/xml", inline);
          }
          if (u.pathname === "/fixture/ad-15s-silent.mp4") {
            await sleep(mediaMs);
            return await reply("video/mp4", clip, 206, {
              "accept-ranges": "bytes",
              "content-range": `bytes 0-${clip.length - 1}/${clip.length}`,
              "content-length": String(clip.length),
            });
          }
          const seg = u.pathname.match(/^\/content\/(seg\d\.ts)$/)?.[1];
          if (seg) return await reply("video/mp2t", fs.readFileSync(path.join(fixtureDir, "content", seg)));
          if (u.pathname.startsWith("/track/")) {
            net.tracking.push({ at: Date.now(), source: "VAST tracking (local)", name: u.pathname.slice(7) });
            return await reply("text/plain", "", 204);
          }
          return await reply("text/plain", "", 404);
        }

        // Google IMA SDK files only. Nothing else from Google is allowed.
        if (u.hostname === "imasdk.googleapis.com" && req.method() === "GET") {
          const bridge = u.pathname.match(/^\/js\/core\/(bridge[0-9.]+_en\.html)$/)?.[1];
          if (u.href.split("?")[0] === SDK || bridge) {
            if (!localSdk) {
              bump(net.downloaded, u.hostname);
              net.passed.add(`${req.resourceType()} ${u.hostname}${u.pathname}`);
              const r = await download(u.origin + u.pathname, req);
              return await reply(r.type, r.body, r.status);
            }
            const body = bridge ? localBridges.get(bridge) : localSdk;
            if (!body) {
              bump(net.blocked, `missing local ${bridge}`);
              return await req.abort("blockedbyclient");
            }
            bump(net.local, key);
            return await reply(bridge ? "text/html" : "application/javascript", body);
          }
        }

        // Any Google ad request is answered with the local fixture. No ad server is contacted.
        if (isGoogleAdRequest(u)) {
          net.substituted++;
          bump(net.local, "fixture for " + key);
          return await reply("text/xml", vmap);
        }

        if (excoMode && excoReadOnly(req, u)) {
          const sent = isConfig(u) ? configUrl(u) : u;
          net.passed.add(`${req.resourceType()} ${sent.hostname}${sent.pathname}${sent.search ? " ?" + [...sent.searchParams.keys()].join("&") : ""}`);
          bump(net.downloaded, u.hostname);
          const r = await download(sent, req);
          if (!isConfig(u)) return await reply(r.type, r.body, r.status);
          net.config++;
          if (r.status !== 200) throw new Error("config HTTP " + r.status);
          return await reply(r.type, localConfig(r.body, u));
        }
        // Content video: the local silent clip (MP4) or the same clip as HLS.
        if (excoMode && req.method() === "GET" && (req.resourceType() === "media" || MEDIA.test(u.pathname))) {
          bump(net.local, "local content for " + key);
          const name = u.pathname.split("/").pop();
          if (/\.m3u8$/i.test(name)) {
            const m3u8 = fs.readFileSync(path.join(fixtureDir, "content", "content.m3u8"), "utf8");
            return await reply("application/vnd.apple.mpegurl", m3u8.replace(/seg(\d)\.ts/g, `${ORIGIN}/content/seg$1.ts`));
          }
          if (/\.mp4$/i.test(name)) return await reply("video/mp4", clip);
          return await req.abort("blockedbyclient");
        }
        // EX.CO's server-side ad request: answered locally with "no server-side bids".
        if (excoMode && u.hostname === "ars.ex.co") {
          bump(net.local, "local [] " + key);
          return await reply("application/json", "[]");
        }
        // Reporting calls, bid requests and pixels: answered locally (empty 204), never sent.
        if (excoMode && (req.method() === "POST" || ["image", "ping"].includes(req.resourceType()))) {
          bump(net.local, "local 204 " + key);
          return await reply("text/plain", "", 204);
        }
        bump(net.blocked, /google|doubleclick/.test(u.hostname) ? `${key} ${u.pathname}` : key);
        return await req.abort("blockedbyclient");
      } catch (err) {
        net.errors.push(String(err?.message || err).slice(0, 200));
        if (!req.isInterceptResolutionHandled()) await req.abort().catch(() => {});
      }
    });

    await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded", timeout: 20000 });
    // IMA only: stop shortly after the first impression (the order is settled by then).
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
      await sleep(250);
      if (!excoMode && net.tracking.some((t) => t.name === "impression") && Date.now() > end - (seconds - 4) * 1000) break;
    }
    const events = [];
    for (const f of page.frames()) {
      try {
        events.push(...(await f.evaluate(() => window.__repro || [])));
      } catch {}
    }
    events.push(...net.tracking);
    events.sort((a, b) => a.at - b.at);
    return { label, trigger, events, net };
  } finally {
    await browser.close();
  }
}

function analyse(r) {
  const ev = r.events;
  const idx = (pred) => ev.findIndex(pred);
  const bridge = (n) => (e) => e.source === "IMA bridge" && e.name === n;
  const loaded = idx(bridge("loaded"));
  const resume = idx(bridge("contentResumeRequested"));
  const pause = idx(bridge("contentPauseRequested"));
  const minus1BeforePause = ev.some(
    (e, i) =>
      i > loaded && (pause < 0 || i < pause) && e.remaining === -1 && (e.source === "IMA bridge" || e.source === "IMA API"),
  );
  const t0 = loaded >= 0 ? ev[loaded].at : ev[0]?.at ?? 0;
  const first = (pred) => {
    const e = ev.find(pred);
    return e ? Math.round(e.at - t0) : null;
  };
  return {
    t0,
    earlyResume: resume >= 0 && (pause < 0 || resume < pause),
    minus1BeforePause,
    imaImpressions: ev.filter(bridge("impression")).length,
    vastImpressionPings: ev.filter((e) => e.source.startsWith("VAST") && e.name === "impression").length,
    excoImpressions: ev.filter((e) => e.source === "EX.CO" && e.name === "ad-impression").length,
    excoErrors: ev.filter((e) => e.source === "EX.CO" && e.name === "ad-error").length,
    tImaImpression: first(bridge("impression")),
    tExcoImpression: first((e) => e.source === "EX.CO" && e.name === "ad-impression"),
    tExcoError: first((e) => e.source === "EX.CO" && e.name === "ad-error"),
    tContentStart: first((e) => e.source === "EX.CO" && e.name === "content-start"),
  };
}

function format(r, a) {
  const lines = [`\n== ${r.label} ==  (times in ms from IMA's first "loaded" message)`];
  for (const e of r.events) {
    if (e.source === "EX.CO" && e.name === "content-time") continue; // per-second ticks; kept in the JSON
    const t = Math.round(e.at - a.t0);
    const extra = e.remaining !== undefined ? `  remaining=${e.remaining}` : "";
    lines.push(`${(t >= 0 ? "+" : "") + t}`.padStart(8) + "  " + e.source.padEnd(22) + e.name + extra);
  }
  return lines.join("\n");
}

const triggerDesc = `one ${taskMs} ms page task when IMA posts "loaded"`;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(opt.out, stamp);
fs.mkdirSync(outDir, { recursive: true });
const header = [
  `Mode: ${excoMode ? "EX.CO player (unmodified, loaded from EX.CO)" : "Google IMA only (no EX.CO code)"}`,
  `IMA files: ${localSdk ? "local --ima-dir" : "imasdk.googleapis.com (SDK files only)"}`,
  `Fixture: VMAP pre-roll -> VAST wrapper (${wrapperMs} ms) -> 15 s silent linear MP4 (${mediaMs} ms)`,
  `Pairs: ${pairs}; control = no extra work; trigger = ${triggerDesc}`,
  `Chrome: ${chrome}`,
];
console.log(header.join("\n"));
const results = [];
for (let i = 1; i <= pairs; i++) {
  for (const [kind, trig] of [
    ["control", { task: 0 }],
    ["trigger", { task: taskMs }],
  ]) {
    const r = await run(`${kind} #${i}`, trig);
    const a = analyse(r);
    r.kind = kind;
    r.analysis = a;
    results.push(r);
    const text = format(r, a);
    console.log(text);
    fs.writeFileSync(path.join(outDir, `${kind}-${i}.json`), JSON.stringify({ ...r, net: { ...r.net, passed: [...r.net.passed] } }, null, 2));
    fs.appendFileSync(path.join(outDir, "timeline.txt"), text + "\n");
  }
}

// ---- Summary and safety checks ----
const rows = results.map((r) => {
  const a = r.analysis;
  const y = (b) => (b ? "yes" : "no");
  return [
    r.label,
    y(a.earlyResume),
    y(a.minus1BeforePause),
    a.imaImpressions,
    a.vastImpressionPings,
    excoMode ? a.excoImpressions : "n/a",
    excoMode ? (a.tExcoError ?? "-") : "n/a",
    excoMode ? (a.tContentStart ?? "-") : "n/a",
  ];
});
const head = ["run", "resume before pause", "-1 before pause", "IMA impressions", "VAST imp pings", "EX.CO ad-impression", "first EX.CO ad-error", "EX.CO content-start"];
const table = [head, ...rows].map((r) => r.map(String));
const w = head.map((_, i) => Math.max(...table.map((r) => r[i].length)));
const summary = table.map((r) => r.map((c, i) => c.padEnd(w[i])).join("  ")).join("\n");

const remote = {};
const downloaded = {};
const errors = new Set();
const blocked = {};
const local = {};
let substituted = 0;
let configFetches = 0;
const passed = new Set();
for (const r of results) {
  for (const p of r.net.passed) passed.add(p);
  for (const [k, v] of Object.entries(r.net.remote)) remote[k] = (remote[k] || 0) + v;
  for (const [k, v] of Object.entries(r.net.downloaded)) downloaded[k] = (downloaded[k] || 0) + v;
  for (const e of r.net.errors) errors.add(e);
  for (const [k, v] of Object.entries(r.net.blocked)) blocked[k] = (blocked[k] || 0) + v;
  for (const [k, v] of Object.entries(r.net.local)) local[k] = (local[k] || 0) + v;
  substituted += r.net.substituted;
  configFetches += r.net.config;
}
const seenFiles = [...passed].join("\n");
const versions = [
  seenFiles.match(/cdn\.ex\.co\/player\/(\d+\.\d+\.\d+)\//)?.[1] && "EX.CO player " + seenFiles.match(/cdn\.ex\.co\/player\/(\d+\.\d+\.\d+)\//)[1],
  seenFiles.match(/\/player\/ap\/([\w.-]+)\/player\.js/)?.[1] && "EX.CO ad runtime " + seenFiles.match(/\/player\/ap\/([\w.-]+)\/player\.js/)[1],
  (seenFiles.match(/bridge([\d.]+)_en\.html/) || [...localBridges.keys()].join(" ").match(/bridge([\d.]+)_en\.html/))?.[1] &&
    "IMA bridge " + (seenFiles.match(/bridge([\d.]+)_en\.html/) || [...localBridges.keys()].join(" ").match(/bridge([\d.]+)_en\.html/))[1],
].filter(Boolean);
const problems = [];
const remoteHosts = Object.keys(remote);
if (remoteHosts.length) problems.push("the browser received responses from remote servers: " + remoteHosts.join(", "));
if (!excoMode && localSdk && Object.keys(downloaded).length) problems.push("downloads in offline mode");
for (const e of errors) problems.push("runner error: " + e);
for (const r of results) {
  if (r.analysis.imaImpressions < 1) problems.push(`${r.label}: IMA never reported an impression (setup problem)`);
  if (r.analysis.vastImpressionPings !== r.analysis.imaImpressions)
    problems.push(`${r.label}: ${r.analysis.vastImpressionPings} local VAST impression pings vs ${r.analysis.imaImpressions} IMA impressions`);
}
const ctl = results.filter((r) => r.kind === "control");
const trg = results.filter((r) => r.kind === "trigger");
const n = (rs, f) => `${rs.filter(f).length}/${rs.length}`;
const early = (r) => r.analysis.earlyResume && r.analysis.minus1BeforePause;
const lines = [
  "",
  "== Summary ==",
  summary,
  "",
  `Early resume with remaining -1 before the first pause: control ${n(ctl, early)}, trigger ${n(trg, early)}`,
];
if (excoMode) {
  const missed = (r) => r.analysis.imaImpressions > 0 && r.analysis.excoImpressions === 0;
  lines.push(`IMA impression but no EX.CO ad-impression:            control ${n(ctl, missed)}, trigger ${n(trg, missed)}`);
  if (!results.some((r) => r.events.some((e) => e.source === "EX.CO")))
    problems.push("no EX.CO lifecycle events seen: check the player ID, that it starts a pre-roll, and that it has a GAM demand with a doubleclick.net VAST tag");
}
lines.push(
  "",
  "Versions: " + (versions.join(", ") || "unknown"),
  "Network: browser responses from remote servers: " + (remoteHosts.length ? remoteHosts.join(", ") : "none"),
  "Network: read-only files downloaded by this script (no cookies): " +
    (Object.keys(downloaded).length ? Object.entries(downloaded).map(([h, v]) => `${h} (${v})`).join(", ") : "none"),
  ...(excoMode ? [`Network: of those, EX.CO config requests (${CONFIG_KEYS.length} query keys kept): ${configFetches}`] : []),
  "Network: Google ad requests answered with the local fixture: " + substituted,
  "Network: blocked: " + (Object.keys(blocked).length ? Object.entries(blocked).map(([k, v]) => `${k} (${v})`).join("; ") : "none"),
  problems.length ? "\nCHECKS FAILED:\n- " + problems.join("\n- ") : "\nChecks passed.",
  `Results: ${outDir}`,
);
const tail = lines.join("\n");
console.log(tail);
fs.writeFileSync(path.join(outDir, "summary.txt"), header.join("\n") + "\n" + tail + "\n");
fs.writeFileSync(path.join(outDir, "network.json"), JSON.stringify({ remote, downloaded: [...passed].sort(), local, blocked, substituted }, null, 2));
process.exitCode = problems.length ? 1 : 0;

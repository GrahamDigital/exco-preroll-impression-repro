# EX.CO pre-roll: early content resume (remaining −1) and a missing ad-impression

The runner loads a page in a throwaway headless Chrome, then loads it again with one 150 ms
main-thread task when IMA's ads manager posts `loaded`. The task only delays page processing. It
doesn't touch or reorder any message or event. The runner repeats that control/trigger pair a few
times and prints every IMA and EX.CO event in time order for each run, with a summary.

## Requirements

- Node 22.12 or newer
- Google Chrome, or set `CHROME_PATH`
- `npm install`, which installs only `puppeteer-core`. It downloads no browser.

## Step 1: Google IMA only, with no EX.CO code

```sh
npm install
node repro.mjs
```

A small IMA consumer stands in for the player. It uses the same settings as the EX.CO player:
manual ad breaks, preloading, and `start()` from the `LOADED` callback. This step shows Google's
event order on its own: in the trigger runs, `contentResumeRequested` arrives with remaining time
−1 before the first `contentPauseRequested`.

## Step 2: the unmodified EX.CO player

```sh
node repro.mjs --exco <TEST_PLAYER_ID>
```

The page is EX.CO's documented basic embed: `<div id="ID">` plus `https://player.ex.co/player/ID`.
The test player has to meet both of these requirements:

- It starts a pre-roll when it loads, muted.
- It has a **GAM demand** whose tag is a Google Ad Manager VAST URL on `*.doubleclick.net` with
  `/gampad/ads`, `/pagead/ads`, `env=vp` or `output=vast…`. The runner answers that request with
  the local fixture, so the URL is never contacted. A tag on any other host is blocked, and no ad
  plays.

The summary counts runs where IMA reported an impression and EX.CO sent no `ad-impression`.

## What the runner changes, and what it doesn't

- It never edits, drops, delays or creates an IMA or EX.CO event or message. It doesn't patch any
  SDK. It reads events passively from Google's bridge `postMessage`s and EX.CO's documented
  `exco-event` messages.
- The ad comes from `fixture/`: a VMAP pre-roll, a VAST wrapper returned after 930 ms, and a
  15-second silent linear MP4 returned after 1.4 s. Tracking URLs are local.
- The content video is the same silent clip.
- In memory, the runner trims the player's config response to its first GAM demand and its
  untyped settings entries, so no bidder code runs. It also requests that config with 11 query keys
  (`pv p d w h pub publisherType contentType sfid b64e ijsn`) instead of the player's full query.
  The server normally echoes the query in `supply_params`, so the runner fills in the player's own
  values locally.

## Network safety

The browser resolves no host names, so it cannot reach any server. Every request is handled in one
of three ways:

1. **Answered locally:** the page, the fixture, the content clip, and Google ad requests
   (`doubleclick.net` `/gampad/ads`, `/pagead/ads`, `env=vp`, `output=vast*`), which get the
   fixture VMAP. EX.CO reporting calls, bid requests and pixels (POSTs, images) get an empty 204.
   `ars.ex.co` gets `[]`.
2. **Downloaded by the runner** as a read-only GET with no cookies, forwarding only `accept`,
   `user-agent`, `origin` and `referer`:
   - `player.ex.co/player/<uuid>`, `/config`, `/ads-home.js` and `/prebid-bundle`
   - `cdn.ex.co/player/…(.js|.css)`, including the player's worker script
   - `p|ng.channelexco.com/player/player.js` (the config, with the trimmed query)
   - `mcd-playlist.ex.co/api/v3/playlist/<uuid>`, or `/api/v2/playlist?id=…` on newer players
   - `imasdk.googleapis.com/js/sdkloader/ima3.js` and `/js/core/bridge*_en.html`

   In Step 1 the IMA files are the only downloads. With `--ima-dir` there are none.
3. **Blocked:** everything else, including bidders, ID providers, measurement, Google's own pixels,
   and EX.CO's user sync.

The run fails if the browser receives any response from a remote server. Each run writes
`network.json` with every downloaded route, plus counts of what was answered locally and what was
blocked.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--exco <id>` | (none) | Step 2 with this test player ID, or `https://player.ex.co/player/<id>` |
| `--ima-dir <dir>` | (none) | Serve `ima3.js` and `bridge<version>_en.html` from this folder instead of downloading them. This makes Step 1 fully offline. Step 2 still downloads the EX.CO files. |
| `--pairs <n>` | 3 | Control/trigger pairs |
| `--task <ms>` | 150 | Trigger task length |
| `--wrapper <ms>` / `--media <ms>` | 930 / 1400 | Fixture response delays |
| `--seconds <s>` | 6 / 20 | Observation window per run (Step 1 / Step 2) |
| `--out <dir>` | `./results` | Output folder |
| `--headful` | off | Show the browser |

## Reading the output

Times are milliseconds from IMA's first `loaded` message. The sources are:

- `IMA bridge`: Google's bridge messages
- `IMA API`: Step 1 listener callbacks
- `EX.CO`: the player's lifecycle events
- `VAST tracking (local)`: fixture tracking hits
- `test`: the end of the trigger task

The printed timeline leaves out EX.CO's `content-time` ticks. The JSON keeps them.

The runner exits with code 1 only for a setup or safety problem. Examples are no IMA impression,
a mismatch between impression pings and IMA impressions, or a remote response reaching the browser.
Whether the bug reproduced is reported in the summary lines, not in the exit code.

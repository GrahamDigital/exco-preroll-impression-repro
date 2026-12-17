# Pre-roll plays and IMA counts an impression, but the player sends no `ad-impression`

**Versions:** EX.CO player 4.491.1, ad runtime `4.300.0-b5d50e1`, Google IMA HTML5 bridge 3.802.1,
Chrome 159 (headless) on macOS. We also saw it in production on ad runtime 4.298.0.

## What happens

IMA's ads manager sometimes posts `contentResumeRequested` with remaining time −1 before the first
`contentPauseRequested`. When that happens, the ad still loads and plays, and IMA fires its
impression. The player never emits `ad-impression`. About 9 s after the ad started, it emits two
`ad-error` events and starts the content while the ad keeps playing to completion.

Google documents that `getRemainingTime()` returns −1 when the time is unavailable, not only when an
ad has ended.

I can reproduce this every time with your unmodified player. The attached runner (`repro.mjs`)
compares a normal page load with one that has a single 150 ms page task when IMA posts `loaded`.
The task only delays page processing. It doesn't change, drop or reorder any IMA or EX.CO message.

## Expected order (control #1, no extra work)

Times are in ms from IMA's `loaded` message.

```
     +0  IMA bridge   loaded
    +16  IMA bridge   contentPauseRequested
  +1700  IMA bridge   impression
  +1720  EX.CO        ad-impression
  +5415  EX.CO        ad-first-quartile
 +16551  IMA bridge   complete
 +16618  EX.CO        ad-completed
 +16630  EX.CO        content-start
```

## Observed order (trigger #1, 150 ms page task at `loaded`)

```
     +0  IMA bridge   loaded
   +150  test         150 ms page task done
   +153  IMA bridge   remainingTime -1
   +153  IMA bridge   contentResumeRequested     <- before the first pause
   +155  EX.CO        ad-started
   +157  IMA bridge   contentPauseRequested
  +1832  IMA bridge   impression                 <- no EX.CO ad-impression follows
  +1832  local VAST   impression tracking URL hit
  +5542  IMA bridge   firstQuartile              <- no EX.CO ad-first-quartile
  +9163  EX.CO        ad-error
  +9163  EX.CO        ad-error
  +9197  EX.CO        content-start              <- ad still playing
  +9260  IMA bridge   midpoint
 +16700  IMA bridge   complete
```

## Results

| 5 pairs, Dec 14, 2026 | Resume at −1 before pause | IMA impression | EX.CO `ad-impression` | EX.CO `ad-error` |
| --- | ---: | ---: | ---: | ---: |
| Control | 0/5 | 5/5 | 5/5 | 0/5 |
| Trigger | 5/5 | 5/5 | **0/5** | 5/5, at 9,157–9,163 ms |

Step 1 of the runner shows that Google's event order doesn't depend on the player. A minimal IMA
consumer with the same settings (manual ad breaks, preloading, `start()` from `LOADED`) gets the
early resume at −1 in 5/5 trigger runs and 0/5 controls.

## Steps to reproduce

You need Node 22.12+ and Chrome.

1. Clone this repository, then run `cd exco-preroll-impression-repro && npm install`.
2. Run `node repro.mjs`. This is Step 1, IMA only. The summary should show
   `Early resume with remaining -1 before the first pause: control 0/3, trigger 3/3`.
3. Run `node repro.mjs --exco <TEST_PLAYER_ID>`. This is Step 2, with your player. The summary
   should show `IMA impression but no EX.CO ad-impression: control 0/3, trigger 3/3`.

**What you need to provide:** a test player ID whose player starts a muted pre-roll when it loads
and has a GAM demand with a Google Ad Manager VAST tag on `*.doubleclick.net`. The runner answers
that tag with a local VMAP: one pre-roll, a VAST wrapper after 930 ms, and a 15-second silent MP4.
In memory, it keeps only the first GAM demand from the player's config, so no bidder runs.

The browser can't reach any server. The runner downloads only your player's scripts, settings,
playlist and config, plus Google's two IMA SDK files, as cookieless GETs. Every ad request,
bid, tracking call and reporting call is answered locally or blocked, so nothing billable is
sent. `README.md` lists every route.

## What I'm asking

Please check how the ad manager handles `CONTENT_RESUME_REQUESTED` for a linear ad that hasn't
yet had its first pause, start or impression, while `getRemainingTime()` is −1. In an earlier
diagnostic on 4.298.0, I saw the resume handler treat the ad as finished at that point. The
elapsed time it computed equaled the full duration. It then removed the impression listener
before IMA's impression arrived.

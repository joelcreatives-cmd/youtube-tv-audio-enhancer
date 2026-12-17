# YouTube TV Audio Enhancer

A [TizenBrew](https://github.com/reisxd/TizenBrew) module that adds ad blocking, volume boost, sound modes, auto
volume levelling, sponsor/intro skipping, playback speed, jumps in seconds and a sleep timer to YouTube on
Samsung (Tizen) TVs. It runs YouTube's own TV app (youtube.com/tv) and only adds these controls: your
account, subscriptions and the normal YouTube player all stay the same.

## Remote controls

Everything works without opening the menu. Colour keys are the **A B C D** buttons on Samsung
remotes that have them (A red, B green, C yellow, D blue); on smart remotes without them, press the
**123** button to bring up on-screen colour keys.

| Button | Action |
| --- | --- |
| **B** (green) | Boost up (100 → 125 → 150 → 200 → 250 → 300 → 400%) |
| **A** (red) | Boost down |
| **C** (yellow) | Next sound mode |
| **D** (blue) | Open / close the **Enhancer menu** (its last row, **Help**, shows all the buttons on screen) |
| **CH ▲ / CH ▼** | Playback speed faster / slower (0.75× to 2×) |
| **OK** (while sped up and playing) | Back to Normal speed — that press only; the next OK works in YouTube as usual |
| **Numbers** | Type seconds to jump back: **1** = 1 s, **3 0** = 30 s, **1 2 0** = 2 min. Jumps 1.5 s after the last digit |
| **0**, then numbers | Jump forward: **0 1** = forward 1 s, **0 3 0** = forward 30 s (after 0 you have 3 s to type) |
| **GUIDE** | Sleep timer: Off → 15 → 30 → 45 → 60 → 90 → 120 min → End of video → Off |
| **PRE-CH** | Enhancement on / off (compare with the original sound) |
| **D** (hold 3 s) | Try again after "not supported" |

Number keys only jump while a video is open, so typing numbers elsewhere in YouTube isn't affected.

### Enhancer menu (D)
UP/DOWN choose a setting, LEFT/RIGHT change it. **OK** puts the playback speed back to Normal
(on the Help row it opens the help screen instead).
**RETURN/BACK** (or D again) closes the menu. All the buttons above also work while it's open. It closes by itself after 20 s.

| Setting | Choices |
| --- | --- |
| Volume boost | 100–400% |
| Sound mode | the six modes below |
| Enhancement | On / Off (compare with the original sound) |
| Auto level | On / Off: evens out loudness between videos (shows how much it's adjusting, e.g. +6 dB) |
| Skip sponsors & intros | On / Off: skips sponsor segments, self-promotion, subscribe reminders, intros and non-music parts of music videos |
| Sharper thumbnails | On / Off: shows 1280×720 thumbnails instead of YouTube's 320×180 ones (shows how many) |
| Block ads | On / Off: removes video ads and ad tiles, and mutes, speeds up and skips any ad that still plays (shows how many) |
| Playback speed | 0.75×, Normal, 1.25×, 1.5×, 1.75×, 2× — kept for every video until you change it |
| Sleep timer | Off, 15, 30, 45, 60, 90, 120 min, or End of this video |
| Help: all buttons | Press OK to show every button on screen; any button closes it |

**Auto level:** measures how loud each video is and slowly turns quiet ones up (up to +12 dB) and loud
ones down (up to −6 dB), so you don't have to reach for the volume when the next video starts. It works
before your volume boost and sound mode, so those still apply on top. It's part of the enhancement, so it's
off while Enhancement is off.

**Skipping:** segments come from [SponsorBlock](https://sponsor.ajay.app), a free community database.
For privacy only the first 4 characters of a hash of the video ID are sent, never the ID itself. Each part
is skipped once per video: the message shows how far it skipped (e.g. "type 4 5 to go back"), so typing
that number takes you back to watch it. Videos nobody has marked play normally.

**Block ads:** YouTube's TV app reads everything it gets from YouTube's servers with `JSON.parse`; the
module removes the ad parts (`adPlacements`, `playerAds`, `adSlots` and ad tiles in the home rows)
before the app sees them, the same approach TizenTube uses. Some ads still get through (for example ads
stitched into the video stream), so there's a second layer: while YouTube's player shows an ad, the module
mutes it, plays it as fast as the TV allows, presses YouTube's skip button as soon as it appears and jumps
to the end of short ads, then puts your sound and speed back ("Ad skipped"). Ad tiles on the very first
home screen may still show. YouTube changes how it sends ads
from time to time; if a video won't play, turn Block ads off in the D menu and tell us.

**Sharper thumbnails:** YouTube's TV app asks for 320×180 thumbnails, which look pixelated on a big
screen. Most videos also have a 1280×720 version; the module loads it in the background and swaps it in
only if it exists, so a tile never ends up blank. Moving previews on the home screen stay as YouTube sends
them (their quality is chosen inside YouTube's player).

**Help screen:** shows once by itself the first time a new version starts.

**Sleep timer:** a minute before the end a message warns you. Then the sound fades out over 10 seconds,
the video pauses and the screen goes dark. Press any button during the fade to cancel, or any button
afterwards to wake the screen. The timer resets each time you open the module. (Apps can't switch the
TV itself off, so set the TV's own sleep timer too if you want it to turn off.)

**Speed:** if you change speed in YouTube's own menu instead, the module keeps that speed.

Sound modes: **Boost only**, **Clear voice** (default), **Bass boost**, **Movie**, **Music**,
**Night (even volume)**. Settings are remembered on the TV.

## Set up on the TV

### 1. Developer Mode
1. Open **Apps** on the TV.
2. Type `1 2 3 4 5` (use the **123** button for the on-screen number pad if your remote has no numbers).
3. Turn **Developer mode** **On**, set **Host PC IP** to `127.0.0.1`, press **OK**.
4. Restart the TV fully: hold the power button until the Samsung logo shows.

### 2. Install TizenBrew
1. On your Mac (same Wi-Fi as the TV), download **TizenBrew Installer** from
   https://github.com/reisxd/TizenBrewInstaller/releases/latest and open it.
2. Click **Install TizenBrew**. On Tizen 7+ TVs it asks you to sign in to a Samsung account and create a certificate.
3. **TizenBrew** appears in the TV's Apps.

### 3. Add this module
1. Open **TizenBrew** on the TV and go to its module manager (add module).
2. Enter: `gh/joelcreatives-cmd/youtube-tv-audio-enhancer`
   (TizenBrew loads modules from GitHub through jsDelivr, so the repo must be public on GitHub.)
3. Launch **YouTube Audio Enhancer** from TizenBrew. A message at the top shows the current mode and boost.

## If there's no sound
Some TVs decode video in hardware and don't pass its audio to the browser's audio engine. The module
watches for this: if a video plays for 8 seconds with no audio getting through, it shows
"not supported on this TV", switches itself off and reloads, so YouTube plays normally. Hold **BLUE**
for 3 seconds to try again.

## Releasing an update
TizenBrew loads `package.json` and its `main` file through jsDelivr, which caches GitHub files for up to 12
hours and often refuses to clear them early. So `main` is `loader.js`, a small file that never changes. On
each start the loader fetches the current `userScript.js` straight from GitHub (cached for 5 minutes there)
and runs it. If GitHub can't be reached it uses the last copy that worked (saved on the TV), then the copy
bundled with the release (`dist/userScript-<version>.js`).

To release: change `userScript.js` (and `VERSION` in it), push to `main`, wait about 5 minutes, then restart
the TV. The help screen's top line shows the version that's running.

## How it works
`userScript.js` is injected into YouTube's TV page by TizenBrew. It sends the `<video>` element's
audio through Web Audio: auto level → boost gain → low shelf (120 Hz) → mud cut (350 Hz) → presence (2.8 kHz) →
air (9 kHz) → compressor/limiter → make-up gain → output.

## Status
Tested in desktop Chrome with a test page (remote keys, settings saved, silence fallback, auto level,
sponsor skipping against the live SponsorBlock API) and on YouTube's real TV page (menu and help screen).
Working on a Samsung QA50QEF1 (2025) with TizenBrew 2.0.5 (remote BN59-01483C).

Keep Developer Mode on with Host PC IP `127.0.0.1`: TizenBrew needs it every time it runs.
If TizenBrew shows "Launch Service failed: Unknown error.", restart the TV again (see
reisxd/TizenBrew#234 and #244).

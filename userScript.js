/*
 * YouTube TV Audio Enhancer \u2014 TizenBrew site-modification module.
 *
 * Runs inside YouTube's own TV web app (youtube.com/tv) on Samsung Tizen TVs.
 * Routes the player's audio through Web Audio:
 *   video -> auto level -> boost (gain) -> EQ (low shelf, mud cut, presence, air) -> compressor/limiter -> make-up -> fade -> output
 * Also adds ad blocking, playback speed, jumps in seconds, a sleep timer, sponsor/intro skipping (SponsorBlock) and a help screen.
 *
 * Remote control (colour keys; on Samsung smart remotes press the 123 / colour button to show them):
 *   GREEN  = boost up        RED  = boost down
 *   YELLOW = next sound mode BLUE = open / close the Enhancer menu
 * GUIDE = cycle sleep timer. PRE-CH = enhancement on/off.
 * CH UP/DOWN = playback speed; OK (while sped up and playing) = normal speed. Number keys: type seconds to jump back (3 0 = 30 s); start with 0 to jump forward.
 * In the menu: UP/DOWN pick a setting, LEFT/RIGHT change it, OK = normal speed (or opens Help on the Help row), BACK / BLUE close it.
 *
 * Written in ES5-style JavaScript on purpose: older Tizen browser engines don't support newer syntax.
 */
(function () {
  "use strict";

  // Only run in the top-level YouTube page (TizenBrew evaluates the script in every new context).
  if (window.top !== window) return;
  if (!/(^|\.)youtube\.com$/.test(location.hostname)) return;
  if (window.__ytAudioEnhancer) return; // TizenBrew may evaluate the script more than once
  window.__ytAudioEnhancer = true;

  var VERSION = "1.7.0";
  // Shown in green on the help screen the first time this version starts.
  var NEWS = "New: sharper thumbnails on the home screen (Sharper thumbnails, D menu)";
  var STORE_KEY = "ytAudioEnhancer.v1";
  var BOOST_STEPS = [1, 1.25, 1.5, 2, 2.5, 3, 4];
  var SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
  // Sleep timer choices: minutes, or "end" = after the current video.
  var SLEEP_CHOICES = [0, 15, 30, 45, 60, 90, 120, "end"];
  var FADE_SECONDS = 10;

  // Auto level: evens out loudness between videos. Measured on the original audio (before boost/EQ).
  var LEVEL_TARGET_DB = -18;  // target short-term RMS level, dBFS
  var LEVEL_MIN_DB = -6;      // never turn a loud video down by more than this
  var LEVEL_MAX_DB = 12;      // never turn a quiet video up by more than this
  var LEVEL_GATE_DB = -55;    // quieter than this counts as silence: hold the current gain

  // SponsorBlock categories skipped, with the words shown on screen.
  var SKIP_CATS = ["sponsor", "selfpromo", "interaction", "intro", "music_offtopic"];
  var SKIP_NAMES = { sponsor: "sponsor", selfpromo: "self-promotion", interaction: "subscribe reminder", intro: "intro", music_offtopic: "non-music part" };

  // Sound modes. EQ gains in dB; comp = compressor settings (threshold dB, ratio).
  var MODES = [
    { id: "boost", name: "Boost only", low: 0, mud: 0, presence: 0, air: 0, comp: { threshold: -3, ratio: 20 } },
    { id: "voice", name: "Clear voice", low: -2, mud: -3, presence: 5, air: 2, comp: { threshold: -18, ratio: 3 } },
    { id: "bass", name: "Bass boost", low: 7, mud: -1, presence: 1, air: 1, comp: { threshold: -10, ratio: 4 } },
    { id: "movie", name: "Movie", low: 4, mud: -2, presence: 3, air: 3, comp: { threshold: -14, ratio: 3 } },
    { id: "music", name: "Music", low: 3, mud: -1, presence: 1, air: 3, comp: { threshold: -8, ratio: 3 } },
    { id: "night", name: "Night (even volume)", low: -3, mud: -2, presence: 4, air: 0, comp: { threshold: -30, ratio: 8 } }
  ];

  // Tizen key codes. Colour keys are registered via package.json "keys"; arrows, OK and Back always arrive.
  var KEY = { RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009, ESC: 27, CH_UP: 427, CH_DOWN: 428, GUIDE: 458, PRE_CH: 10190 };

  var state = load();
  var ctx = null;
  var chain = null; // { video, source, boost, low, mud, presence, air, comp, makeup, fade, analyser }

  // ---------- settings ----------
  function load() {
    var s = { boostIndex: 2, mode: "voice", enabled: true, unsupported: false, speed: 1, level: true, skip: true, adblock: true, sharpThumbs: true, helpSeen: "" };
    try {
      var saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      for (var k in saved) if (Object.prototype.hasOwnProperty.call(s, k)) s[k] = saved[k];
    } catch (e) {}
    if (s.boostIndex < 0 || s.boostIndex >= BOOST_STEPS.length) s.boostIndex = 2;
    if (!modeById(s.mode)) s.mode = "voice";
    if (SPEEDS.indexOf(s.speed) < 0) s.speed = 1;
    return s;
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {}
  }
  function modeById(id) {
    for (var i = 0; i < MODES.length; i++) if (MODES[i].id === id) return MODES[i];
    return null;
  }
  function modeIndex() {
    for (var i = 0; i < MODES.length; i++) if (MODES[i].id === state.mode) return i;
    return 0;
  }

  // ---------- audio graph ----------
  function makeFilter(type, freq, q) {
    var f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    if (q) f.Q.value = q;
    return f;
  }

  function attach(video) {
    if (state.unsupported) return;
    if (chain && chain.video === video) return;
    if (video.__ytaeAttached) return;
    try {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      var source = ctx.createMediaElementSource(video);
      video.__ytaeAttached = true;
      var c = {
        video: video,
        source: source,
        level: ctx.createGain(),
        meter: ctx.createAnalyser(),
        boost: ctx.createGain(),
        low: makeFilter("lowshelf", 120),
        mud: makeFilter("peaking", 350, 1.0),
        presence: makeFilter("peaking", 2800, 0.9),
        air: makeFilter("highshelf", 9000),
        comp: ctx.createDynamicsCompressor(),
        makeup: ctx.createGain(),
        fade: ctx.createGain(),
        analyser: ctx.createAnalyser()
      };
      c.comp.knee.value = 6;
      c.comp.attack.value = 0.005;
      c.comp.release.value = 0.2;
      c.analyser.fftSize = 2048;
      c.meter.fftSize = 2048;

      source.connect(c.meter); // side tap: measures the original loudness for auto level
      source.connect(c.level);
      c.level.connect(c.boost);
      c.boost.connect(c.low);
      c.low.connect(c.mud);
      c.mud.connect(c.presence);
      c.presence.connect(c.air);
      c.air.connect(c.comp);
      c.comp.connect(c.makeup);
      c.makeup.connect(c.fade);
      c.fade.connect(c.analyser);
      c.analyser.connect(ctx.destination);

      chain = c;
      applySettings();
      watchForSilence(c);
      watchLevel(c);
      video.addEventListener("play", resume);
      resume();
    } catch (e) {
      log("could not attach: " + e);
    }
  }

  function applySettings() {
    if (!chain) return;
    var m = modeById(state.mode);
    var on = state.enabled;
    var boost = on ? BOOST_STEPS[state.boostIndex] : 1;
    setParam(chain.boost.gain, boost);
    setParam(chain.low.gain, on ? m.low : 0);
    setParam(chain.mud.gain, on ? m.mud : 0);
    setParam(chain.presence.gain, on ? m.presence : 0);
    setParam(chain.air.gain, on ? m.air : 0);
    // Bypassed: a compressor at 0 dB threshold and ratio 1 does nothing.
    setParam(chain.comp.threshold, on ? m.comp.threshold : 0);
    setParam(chain.comp.ratio, on ? m.comp.ratio : 1);
    // Make-up gain wins back loudness the compressor took off; capped so the limiter-style modes don't clip.
    var makeup = on ? Math.min(2, 1 + Math.max(0, -m.comp.threshold - 6) / 30) : 1;
    setParam(chain.makeup.gain, makeup);
  }

  function setParam(param, value) {
    // A suspended context's clock is frozen, so set values directly rather than scheduling them.
    try {
      param.cancelScheduledValues(ctx.currentTime);
      if (ctx.state === "running") {
        param.setValueAtTime(param.value, ctx.currentTime);
        param.setTargetAtTime(value, ctx.currentTime, 0.03);
      } else {
        param.value = value;
      }
    } catch (e) {
      param.value = value;
    }
  }

  function resume() {
    if (ctx && ctx.state === "suspended" && ctx.resume) ctx.resume();
  }

  // ---------- ad blocking ----------
  // YouTube's TV app reads every server response with JSON.parse. Wrap it and remove the ad parts before
  // the app sees them: video ads (adPlacements / playerAds / adSlots) and ad tiles in the home rows.
  // Works for every video opened after the module starts.
  var ads = { removed: 0 };
  var AD_HINT = /"(adPlacements|playerAds|adSlots|adSlotRenderer|promotedVideoRenderer)"/;
  var AD_TILES = ["adSlotRenderer", "promotedVideoRenderer"];
  function isAdTile(x) {
    if (!x || typeof x !== "object") return false;
    for (var i = 0; i < AD_TILES.length; i++) if (Object.prototype.hasOwnProperty.call(x, AD_TILES[i])) return true;
    return false;
  }
  function stripAds(o, depth) {
    if (!o || typeof o !== "object" || depth > 60) return;
    if (Array.isArray(o)) {
      for (var i = o.length - 1; i >= 0; i--) {
        if (isAdTile(o[i])) { o.splice(i, 1); ads.removed++; }
        else stripAds(o[i], depth + 1);
      }
      return;
    }
    if (o.adPlacements && o.adPlacements.length) { o.adPlacements = []; ads.removed++; }
    if (o.playerAds) { o.playerAds = []; ads.removed++; }
    if (o.adSlots && o.adSlots.length) { o.adSlots = []; ads.removed++; }
    for (var k in o) {
      if (Object.prototype.hasOwnProperty.call(o, k) && o[k] && typeof o[k] === "object") stripAds(o[k], depth + 1);
    }
  }
  (function hookParse() {
    var origParse = JSON.parse;
    JSON.parse = function (text) {
      var result = origParse.apply(this, arguments);
      try {
        if (state.adblock && typeof text === "string" && result && typeof result === "object" && AD_HINT.test(text)) stripAds(result, 0);
      } catch (e) {}
      return result;
    };
  })();

  // Second layer: some ads still arrive (e.g. ads stitched into the video stream). YouTube's player marks
  // them by adding "ad-showing" / "ad-interrupting" to .html5-video-player. While that's on: mute the ad,
  // play it as fast as the TV allows, press YouTube's skip button when it appears and jump to the end of a
  // short separate ad. When the class goes away, put the sound and the viewer's speed back.
  var ad = { active: false, started: 0, seekDone: false, usedFade: false, mutedEl: null, video: null, skipped: 0 };
  var SKIP_BUTTONS = ".ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button-container button, .ytp-ad-skip-button-container";
  function adShowing() {
    var p = document.querySelector(".html5-video-player");
    return !!(p && p.classList && (p.classList.contains("ad-showing") || p.classList.contains("ad-interrupting")));
  }
  function playingVideo() {
    var vids = document.getElementsByTagName("video");
    for (var i = 0; i < vids.length; i++) if (!vids[i].paused && !vids[i].ended && (vids[i].currentSrc || vids[i].src)) return vids[i];
    return findVideo();
  }
  function fastRate(v) {
    if (v.playbackRate >= 2) return;
    var rates = [16, 8, 4, 2];
    settingRate = true;
    for (var i = 0; i < rates.length; i++) {
      try { v.playbackRate = rates[i]; } catch (e) { continue; }
      if (v.playbackRate === rates[i]) break;
    }
    setTimeout(function () { settingRate = false; }, 0);
  }
  function startAd(v) {
    ad.active = true;
    ad.started = Date.now();
    ad.seekDone = false;
    ad.video = v;
    if (chain && chain.video === v && !sleep.fading) { setParam(chain.fade.gain, 0); ad.usedFade = true; }
    else if (v && !v.muted) { try { v.muted = true; ad.mutedEl = v; } catch (e) {} }
  }
  function endAd() {
    ad.active = false;
    ad.skipped++;
    if (ad.usedFade && chain && !sleep.fading) setParam(chain.fade.gain, 1);
    ad.usedFade = false;
    if (ad.mutedEl) { try { ad.mutedEl.muted = false; } catch (e) {} ad.mutedEl = null; }
    var vids = document.getElementsByTagName("video");
    for (var i = 0; i < vids.length; i++) applySpeed(vids[i]);
    toast("\u23ed Ad skipped", "Block ads is on" + DOT + "D menu to change", 1800);
  }
  function adTick() {
    var showing = state.adblock && adShowing();
    if (showing && !ad.active) startAd(playingVideo());
    else if (!showing && ad.active) endAd();
    if (!ad.active) return;
    var v = playingVideo();
    if (!v) return;
    if (v !== ad.video) { // the ad moved to another element: mute and speed that one instead
      if (ad.mutedEl) { try { ad.mutedEl.muted = false; } catch (e) {} ad.mutedEl = null; }
      ad.video = v;
      if (!(chain && chain.video === v) && !v.muted) { try { v.muted = true; ad.mutedEl = v; } catch (e) {} }
    }
    fastRate(v);
    var b = document.querySelector(SKIP_BUTTONS);
    if (b) { try { b.click(); } catch (e) {} }
    // A short ad played as its own media: jump to its end. Long durations mean the ad is stitched into
    // the video itself, so only the speed-up is used there (a jump would skip the real video).
    if (!ad.seekDone && Date.now() - ad.started > 300 && isFinite(v.duration) && v.duration > 0 && v.duration <= 120) {
      ad.seekDone = true;
      try { v.currentTime = Math.max(0, v.duration - 0.1); } catch (e) {}
    }
  }

  // ---------- sharper thumbnails ----------
  // YouTube's TV app asks for 320x180 thumbnails, which look pixelated when a tile fills a big screen.
  // Most videos also have a 1280x720 version (hq720). Load it in the background first and swap it in only
  // if it really exists (a missing one comes back as a tiny grey placeholder), so no tile ever breaks.
  var thumbs = { upgraded: 0, cache: {} };
  var THUMB_RE = /^(https?:\/\/i\d?\.ytimg\.com\/vi(?:_webp)?\/[A-Za-z0-9_-]{11}\/)(?:hq|mq|sd)?default(_custom_\d+)?\.(jpg|webp)/;
  function bigThumb(url) {
    var m = THUMB_RE.exec(url || "");
    return m ? m[1] + "hq720" + (m[2] || "") + "." + m[3] : null;
  }
  function probeThumb(url, done) {
    var c = thumbs.cache[url];
    if (c === true || c === false) { done(c); return; }
    if (c) { c.push(done); return; } // already loading
    thumbs.cache[url] = [done];
    var img = new Image();
    function finish(ok) {
      var waiting = thumbs.cache[url];
      thumbs.cache[url] = ok;
      for (var i = 0; i < waiting.length; i++) { try { waiting[i](ok); } catch (e) {} }
    }
    img.onload = function () { finish(img.naturalWidth >= 640); };
    img.onerror = function () { finish(false); };
    img.src = url;
  }
  function upgradeImg(img) {
    var src = img.getAttribute("src") || "";
    if (img.__ytaeThumb === src) return;
    img.__ytaeThumb = src;
    var big = bigThumb(src);
    if (!big) return;
    probeThumb(big, function (ok) {
      if (!ok || img.getAttribute("src") !== src) return; // the tile was reused for another video meanwhile
      img.__ytaeThumb = big;
      img.setAttribute("src", big);
      if (img.getAttribute("srcset")) img.removeAttribute("srcset");
      thumbs.upgraded++;
    });
  }
  function upgradeBg(elx) {
    var bg = elx.style.backgroundImage || "";
    if (elx.__ytaeThumb === bg) return;
    elx.__ytaeThumb = bg;
    var m = /url\(["']?([^"')]+)["']?\)/.exec(bg);
    var big = m && bigThumb(m[1]);
    if (!big) return;
    probeThumb(big, function (ok) {
      if (!ok || elx.style.backgroundImage !== bg) return;
      var nb = 'url("' + big + '")';
      elx.style.backgroundImage = nb;
      elx.__ytaeThumb = elx.style.backgroundImage;
      thumbs.upgraded++;
    });
  }
  function thumbTick() {
    if (!state.sharpThumbs || !document.body) return;
    var imgs = document.getElementsByTagName("img");
    for (var i = 0; i < imgs.length; i++) upgradeImg(imgs[i]);
    var bgs = document.querySelectorAll('[style*="ytimg.com/vi"]');
    for (var j = 0; j < bgs.length; j++) upgradeBg(bgs[j]);
  }

  // ---------- auto level ----------
  // Measures the original audio's loudness and slowly turns quiet videos up and loud ones down, so
  // switching videos doesn't mean reaching for the volume. Reacts faster when it gets louder than
  // when it gets quieter, and adapts quickly for the first seconds of a new video.
  var lvl = { est: null, fast: 12, gainDb: 0 };
  function setLevelDb(c, db) {
    lvl.gainDb = db;
    var g = Math.pow(10, db / 20);
    try {
      if (ctx.state === "running") {
        c.level.gain.cancelScheduledValues(ctx.currentTime);
        c.level.gain.setTargetAtTime(g, ctx.currentTime, 0.8);
      } else c.level.gain.value = g;
    } catch (e) { c.level.gain.value = g; }
  }
  function watchLevel(c) {
    var buf = new Float32Array(c.meter.fftSize);
    c.video.addEventListener("loadstart", function () { lvl.est = null; lvl.fast = 12; });
    var timer = setInterval(function () {
      if (chain !== c) { clearInterval(timer); return; }
      if (!state.enabled || !state.level) { if (lvl.gainDb !== 0) setLevelDb(c, 0); return; }
      var v = c.video;
      if (v.paused || v.ended || v.readyState < 3 || sleep.fading || ad.active) return;
      var vol = v.muted ? 0 : v.volume;
      if (vol < 0.02 || !c.meter.getFloatTimeDomainData) return;
      c.meter.getFloatTimeDomainData(buf);
      var sum = 0;
      for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      var rms = Math.sqrt(sum / buf.length);
      if (rms <= 0) return;
      // The element's own volume is applied before Web Audio; measure the video, not that setting.
      var db = 20 * Math.log(rms) / Math.LN10 - 20 * Math.log(vol) / Math.LN10;
      if (db < LEVEL_GATE_DB) return;
      if (lvl.est === null) lvl.est = db;
      else {
        var alpha = lvl.fast > 0 ? 0.25 : (db > lvl.est ? 0.12 : 0.03);
        lvl.est += alpha * (db - lvl.est);
      }
      if (lvl.fast > 0) lvl.fast--;
      var want = Math.max(LEVEL_MIN_DB, Math.min(LEVEL_MAX_DB, LEVEL_TARGET_DB - lvl.est));
      if (Math.abs(want - lvl.gainDb) >= 0.25) setLevelDb(c, want);
    }, 250);
  }

  // Some TVs decode video in hardware and don't hand its audio to Web Audio. If that happens the
  // player goes silent. Detect it (playing, not muted, exact digital silence for several seconds),
  // remember it, and reload so YouTube plays normally without the enhancer.
  function watchForSilence(c) {
    var buf = new Float32Array(c.analyser.fftSize);
    var silentFor = 0;
    var heardSound = false;
    var lastTime = -1;
    var timer = setInterval(function () {
      if (chain !== c || heardSound) { clearInterval(timer); return; }
      var v = c.video;
      var playing = !v.paused && !v.ended && !v.muted && v.volume > 0 && v.currentTime !== lastTime && v.readyState >= 3;
      lastTime = v.currentTime;
      if (!playing || sleep.fading || ad.active) return; // a muted ad isn't "no sound on this TV"
      if (c.analyser.getFloatTimeDomainData) c.analyser.getFloatTimeDomainData(buf);
      var peak = 0;
      for (var i = 0; i < buf.length; i++) { var a = Math.abs(buf[i]); if (a > peak) peak = a; }
      if (peak > 0) { heardSound = true; return; }
      silentFor += 1;
      if (silentFor >= 8) { // 8 x 1 s of playback with nothing coming through
        clearInterval(timer);
        state.unsupported = true;
        save();
        toast("Audio enhancer isn't supported on this TV", "Turning it off so YouTube plays normally", 4000);
        setTimeout(function () { location.reload(); }, 3000);
      }
    }, 1000);
  }

  function findVideo() {
    var vids = document.getElementsByTagName("video");
    for (var i = 0; i < vids.length; i++) {
      if (vids[i].src || vids[i].currentSrc || vids[i].readyState > 0) return vids[i];
    }
    return vids[0] || null;
  }

  function scan() {
    var v = findVideo();
    if (!v) return;
    watchSpeed(v);
    watchVideoForSleep(v);
    attach(v);
    var id = currentVideoId();
    if (id !== skip.videoId) loadSegments(id);
  }

  // ---------- playback speed ----------
  // YouTube resets the speed to 1x when a new video loads; re-apply ours. If the viewer changes the
  // speed in YouTube's own menu, adopt that instead of fighting it.
  var settingRate = false;
  var pendingReapply = false;
  function applySpeed(v) {
    if (ad.active) return; // the ad skipper owns the speed while an ad plays
    v = v || findVideo();
    if (!v) return;
    if (Math.abs(v.playbackRate - state.speed) < 0.001) return;
    settingRate = true;
    try { v.playbackRate = state.speed; } catch (e) {}
    setTimeout(function () { settingRate = false; }, 0);
  }
  function watchSpeed(v) {
    if (v.__ytaeSpeed) return;
    v.__ytaeSpeed = true;
    v.addEventListener("loadstart", function () { pendingReapply = true; });
    v.addEventListener("playing", function () { pendingReapply = false; applySpeed(v); });
    v.addEventListener("loadedmetadata", function () { applySpeed(v); });
    v.addEventListener("ratechange", function () {
      if (settingRate || ad.active) return;
      if (pendingReapply || v.readyState < 1) { applySpeed(v); return; }
      var r = Math.round(v.playbackRate * 100) / 100;
      if (SPEEDS.indexOf(r) >= 0 && r !== state.speed) {
        state.speed = r;
        save();
        renderMenu();
      }
    });
    applySpeed(v);
  }
  function stepSpeed(dir) {
    var i = SPEEDS.indexOf(state.speed);
    if (i < 0) i = 1;
    i = Math.max(0, Math.min(SPEEDS.length - 1, i + dir));
    state.speed = SPEEDS[i];
    save();
    applySpeed();
  }
  function speedText() {
    return (state.speed === 1 ? "Normal" : state.speed + "\u00d7");
  }

  // ---------- sleep timer ----------
  // At the end it fades the sound out over FADE_SECONDS, pauses the video and dims the screen.
  var sleep = { choice: 0, endsAt: 0, timer: null, warned: false, fading: false, armedVideo: null };

  function sleepText() {
    if (sleep.choice === 0) return "Off";
    if (sleep.choice === "end") return "End of this video";
    var left = Math.max(0, sleep.endsAt - Date.now());
    var m = Math.floor(left / 60000);
    var s = Math.floor((left % 60000) / 1000);
    return sleep.choice + " min \u00b7 " + m + ":" + (s < 10 ? "0" : "") + s + " left";
  }

  function setSleep(choice) {
    clearInterval(sleep.timer);
    cancelFade();
    sleep.choice = choice;
    sleep.warned = false;
    sleep.endsAt = 0;
    sleep.armedVideo = null;
    if (choice === 0) return;
    if (choice === "end") {
      sleep.armedVideo = findVideo();
      return;
    }
    sleep.endsAt = Date.now() + choice * 60000;
    sleep.timer = setInterval(sleepTick, 1000);
  }
  // Exposed for tests: set the timer in seconds.
  function setSleepSeconds(sec) {
    setSleep(0);
    sleep.choice = Math.max(1, Math.round(sec / 60)) || 1;
    sleep.endsAt = Date.now() + sec * 1000;
    sleep.timer = setInterval(sleepTick, 250);
  }

  function sleepTick() {
    var left = sleep.endsAt - Date.now();
    if (!sleep.warned && left <= 60000 && left > FADE_SECONDS * 1000) {
      sleep.warned = true;
      toast("\uD83C\uDF19 Sleep timer: pausing in 1 minute", "Press GUIDE to change it", 5000);
    }
    if (left <= FADE_SECONDS * 1000 && !sleep.fading) startFade();
    if (menuOpen) renderMenu();
  }

  function watchVideoForSleep(v) {
    if (v.__ytaeSleep) return;
    v.__ytaeSleep = true;
    v.addEventListener("ended", function () {
      if (sleep.choice === "end") sleepNow();
    });
    // YouTube autoplays the next video in the same element, so a new load also counts as "video ended".
    v.addEventListener("loadstart", function () {
      if (sleep.choice === "end" && sleep.armedVideo === v && v.__ytaeSeenSrc && v.__ytaeSeenSrc !== (v.currentSrc || v.src)) sleepNow();
    });
    v.addEventListener("playing", function () { v.__ytaeSeenSrc = v.currentSrc || v.src; });
  }

  var fadeTimer = null;
  function startFade() {
    sleep.fading = true;
    var v = findVideo();
    var startVol = v ? v.volume : 1;
    var started = Date.now();
    if (chain && ctx) {
      try {
        chain.fade.gain.cancelScheduledValues(ctx.currentTime);
        chain.fade.gain.setValueAtTime(chain.fade.gain.value, ctx.currentTime);
        chain.fade.gain.linearRampToValueAtTime(0.0001, ctx.currentTime + FADE_SECONDS);
      } catch (e) {}
    } else if (v) {
      // No Web Audio chain (e.g. not supported on this TV): fade the element volume instead.
      fadeTimer = setInterval(function () {
        var t = Math.min(1, (Date.now() - started) / (FADE_SECONDS * 1000));
        try { v.volume = startVol * (1 - t); } catch (e) {}
        if (t >= 1) clearInterval(fadeTimer);
      }, 200);
      v.__ytaeVolBeforeFade = startVol;
    }
    setTimeout(function () { if (sleep.fading) sleepNow(); }, FADE_SECONDS * 1000);
  }

  function cancelFade() {
    if (!sleep.fading) return;
    sleep.fading = false;
    clearInterval(fadeTimer);
    restoreVolume();
  }

  function restoreVolume() {
    if (chain && ctx) setParam(chain.fade.gain, 1);
    var v = findVideo();
    if (v && v.__ytaeVolBeforeFade !== undefined) {
      try { v.volume = v.__ytaeVolBeforeFade; } catch (e) {}
      v.__ytaeVolBeforeFade = undefined;
    }
  }

  var dimEl = null;
  function sleepNow() {
    clearInterval(sleep.timer);
    var v = findVideo();
    if (v && !v.paused) { try { v.pause(); } catch (e) {} }
    sleep.choice = 0;
    sleep.endsAt = 0;
    sleep.fading = false;
    // Put the volume back so it's normal next time; the video is paused so nothing is heard.
    setTimeout(restoreVolume, 300);
    closeMenu();
    if (!dimEl) {
      dimEl = el("div",
        "position:fixed;left:0;top:0;width:100%;height:100%;background:#000;z-index:2147483646;" +
        "color:rgba(255,255,255,.35);font:400 28px/1.4 Roboto,Arial,sans-serif;" +
        "display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center");
      dimEl.appendChild(el("div", "", "\uD83C\uDF19 Sleep timer ended"));
      dimEl.appendChild(el("div", "", "Press any button to wake"));
    }
    if (document.body && dimEl.parentNode !== document.body) document.body.appendChild(dimEl);
  }
  function wakeFromSleep() {
    if (dimEl && dimEl.parentNode) { dimEl.parentNode.removeChild(dimEl); return true; }
    return false;
  }

  // ---------- skip sponsors / intros (SponsorBlock) ----------
  // Segments come from the community-run SponsorBlock database (sponsor.ajay.app). For privacy only the
  // first 4 characters of a SHA-256 hash of the video ID are sent; the matching video is picked here.
  // Each segment is skipped once per video, so going back into it (to watch it) works.
  var skip = { videoId: null, segments: [], done: {} };
  function currentVideoId() {
    var m = /[?&]v=([A-Za-z0-9_-]{11})/.exec(location.hash + "&" + location.search);
    return m ? m[1] : null;
  }
  function hexOf(buf) {
    var b = new Uint8Array(buf), h = "";
    for (var i = 0; i < b.length; i++) h += (b[i] < 16 ? "0" : "") + b[i].toString(16);
    return h;
  }
  function loadSegments(id) {
    skip.videoId = id;
    skip.segments = [];
    skip.done = {};
    if (!id || !state.skip || !window.fetch) return;
    var cats = "categories=" + encodeURIComponent(JSON.stringify(SKIP_CATS)) + "&actionType=skip";
    var urlP;
    if (window.crypto && crypto.subtle && window.TextEncoder) {
      urlP = crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)).then(function (d) {
        return "https://sponsor.ajay.app/api/skipSegments/" + hexOf(d).slice(0, 4) + "?" + cats;
      });
    } else {
      urlP = Promise.resolve("https://sponsor.ajay.app/api/skipSegments?videoID=" + id + "&" + cats);
    }
    urlP.then(function (url) { return fetch(url); })
      .then(function (r) { return r.status === 200 ? r.json() : []; })
      .then(function (data) {
        if (skip.videoId !== id) return; // moved on to another video meanwhile
        var list = Array.isArray(data) ? data : [];
        var segs = [];
        for (var i = 0; i < list.length; i++) {
          var item = list[i];
          var arr = item && item.videoID ? (item.videoID === id ? item.segments : null) : (item && item.segment ? [item] : null);
          if (!arr) continue;
          for (var j = 0; j < arr.length; j++) {
            var sg = arr[j];
            if (!sg || !sg.segment || (sg.actionType && sg.actionType !== "skip")) continue;
            if (SKIP_CATS.indexOf(sg.category) < 0) continue;
            var a = +sg.segment[0], b = +sg.segment[1];
            if (!(b - a >= 1)) continue;
            segs.push({ start: a, end: b, cat: sg.category, id: sg.UUID || (a + "-" + b) });
          }
        }
        segs.sort(function (x, y) { return x.start - y.start; });
        skip.segments = segs;
        if (menuOpen) renderMenu();
      })["catch"](function (e) { log("SponsorBlock: " + e); });
  }
  function spaced(n) { return String(n).split("").join(" "); }
  function skipTick() {
    if (!state.skip || !skip.segments.length || menuOpen || ad.active) return;
    var v = findVideo();
    if (!v || v.paused || !isFinite(v.duration) || currentVideoId() !== skip.videoId) return;
    var t = v.currentTime;
    for (var i = 0; i < skip.segments.length; i++) {
      var sg = skip.segments[i];
      if (skip.done[sg.id] || t < sg.start || t >= sg.end - 0.5) continue;
      skip.done[sg.id] = true;
      var target = Math.min(sg.end, v.duration - 0.5);
      try { v.currentTime = target; } catch (e) {}
      var back = Math.ceil(target - sg.start);
      toast("\u23ed Skipped " + SKIP_NAMES[sg.cat] + " (" + back + " s)", "To watch it, type " + spaced(back) + " to go back", 3500);
      return;
    }
  }
  function skipText() {
    if (!state.skip) return "Off";
    var n = skip.segments.length;
    return "On" + (n ? DOT + n + " in this video" : "");
  }

  // ---------- help screen ----------
  var helpEl = null;
  var helpTimer = null;
  var HELP = [
    ["B / A", "Volume boost up / down"],
    ["C", "Next sound mode"],
    ["D", "Enhancer menu (hold 3 s: try again if not supported)"],
    ["CH \u25b2 / \u25bc", "Speed faster / slower"],
    ["OK", "Back to normal speed (while sped up)"],
    ["1 2 3 \u2026", "Jump back that many seconds (3 0 = 30 s)"],
    ["0, then 1 2 3 \u2026", "Jump forward (0 3 0 = 30 s)"],
    ["GUIDE", "Sleep timer"],
    ["PRE-CH", "Enhancement on / off"]
  ];
  function showHelp(news) {
    if (!document.body) return;
    closeMenu();
    if (toastEl) toastEl.style.opacity = "0";
    if (!helpEl) helpEl = el("div",
      "position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);-webkit-transform:translate(-50%,-50%);" +
      "width:1180px;padding:36px 48px 28px;border-radius:28px;background:rgba(18,18,18,0.96);" +
      "box-shadow:0 20px 60px rgba(0,0,0,.6);color:#fff;font:400 26px/1.35 Roboto,Arial,sans-serif;" +
      "z-index:2147483647;text-align:left");
    clear(helpEl);
    helpEl.appendChild(el("div", "font-size:24px;letter-spacing:.06em;color:#aaa;text-transform:uppercase;margin-bottom:6px",
      "YouTube Audio Enhancer " + VERSION + DOT + "Buttons"));
    if (news) helpEl.appendChild(el("div", "font-size:22px;color:#7fd38a;margin-bottom:10px", NEWS));
    for (var i = 0; i < HELP.length; i++) {
      var row = el("div", "display:flex;padding:9px 0;border-top:1px solid rgba(255,255,255,.08)");
      row.appendChild(el("span", "width:300px;flex:none;font-weight:600", HELP[i][0]));
      row.appendChild(el("span", "color:#ddd", HELP[i][1]));
      helpEl.appendChild(row);
    }
    helpEl.appendChild(el("div", "padding-top:16px;font-size:20px;color:#888",
      "Ad blocking, auto level, sponsor skipping and the rest are in the D menu" + DOT + "Press any button to close"));
    if (helpEl.parentNode !== document.body) document.body.appendChild(helpEl);
    clearTimeout(helpTimer);
    helpTimer = setTimeout(closeHelp, 60000);
  }
  function helpOpen() { return !!(helpEl && helpEl.parentNode); }
  function closeHelp() {
    clearTimeout(helpTimer);
    if (helpEl && helpEl.parentNode) helpEl.parentNode.removeChild(helpEl);
  }

  // ---------- DOM helper ----------
  // YouTube's TV app enforces Trusted Types, which blocks innerHTML with plain strings. Every on-screen
  // element is therefore built with createElement + textContent, never innerHTML.
  function el(tag, css, text) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  // ---------- on-screen indicator ----------
  var toastEl = null;
  var toastTimer = null;
  // toast(mainLine, smallLine?, ms?)
  function toast(main, sub, ms) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = el("div",
        "position:fixed;top:6%;left:50%;transform:translateX(-50%);-webkit-transform:translateX(-50%);" +
        "padding:18px 34px;border-radius:48px;background:rgba(0,0,0,0.82);color:#fff;" +
        "font:500 30px/1.3 Roboto,Arial,sans-serif;z-index:2147483647;pointer-events:none;" +
        "text-align:center;transition:opacity .25s;opacity:0;white-space:nowrap");
    }
    if (toastEl.parentNode !== document.body) document.body.appendChild(toastEl);
    clear(toastEl);
    toastEl.appendChild(el("div", "", main));
    if (sub) toastEl.appendChild(el("div", "opacity:.7;font-size:20px;font-weight:400;margin-top:4px", sub));
    toastEl.style.opacity = "1";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.style.opacity = "0"; }, ms || 2200);
  }

  var DOT = " \u00b7 ";
  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s2 = sec % 60;
    return (h ? h + ":" + (m < 10 ? "0" : "") : "") + m + ":" + (s2 < 10 ? "0" : "") + s2;
  }

  // ---------- jump (number keys) ----------
  // Type a number of seconds and it jumps back that far, e.g. 5, 30, 120. Start with 0 to jump forward
  // (0 3 0 = forward 30 s). It jumps ~1.5 s after the last digit. Only while a video is open, so typing
  // digits elsewhere in YouTube is left alone.
  var JUMP_WAIT_MS = 1500;
  var FWD_WAIT_MS = 3000;
  var entry = { fwd: false, digits: "", timer: null };
  function videoOpen() {
    var v = findVideo();
    return !!(v && isFinite(v.duration) && v.duration > 0 && /watch/.test(location.hash + location.pathname));
  }
  function jump(seconds) {
    var v = findVideo();
    if (!v || !isFinite(v.duration)) return;
    var target = Math.max(0, Math.min(v.duration - 1, v.currentTime + seconds));
    try { v.currentTime = target; } catch (e) {}
    toast((seconds > 0 ? "\u23e9 Forward " : "\u23ea Back ") + Math.abs(seconds) + " s" + DOT + fmtTime(target) + " / " + fmtTime(v.duration),
      "Type seconds to jump back" + DOT + "0 first to jump forward");
  }
  function resetEntry() {
    clearTimeout(entry.timer);
    entry.fwd = false;
    entry.digits = "";
  }
  function commitEntry() {
    var n = parseInt(entry.digits, 10);
    var fwd = entry.fwd;
    resetEntry();
    if (!n) { toast("Jump cancelled"); return; }
    jump(fwd ? n : -n);
  }
  function onDigit(n) {
    if (!entry.fwd && entry.digits === "" && n === 0) {
      entry.fwd = true;
    } else if (entry.digits.length < 5) {
      entry.digits += String(n);
    }
    clearTimeout(entry.timer);
    entry.timer = setTimeout(commitEntry, entry.digits === "" ? FWD_WAIT_MS : JUMP_WAIT_MS);
    toast((entry.fwd ? "\u23e9 Jump forward: " : "\u23ea Jump back: ") + (entry.digits || "_") + " s",
      entry.digits === "" ? "Type the seconds" : "Jumping\u2026 keep typing to add digits");
  }

  function showSpeed() {
    toast("\u23e9 Speed: " + speedText(), "CH \u25b2 faster" + DOT + "CH \u25bc slower" + DOT + "OK = normal");
  }
  function showStatus(ms) {
    if (state.unsupported) { toast("Audio enhancer: not supported on this TV", "Hold D for 3 s to try again", ms); return; }
    var parts = [];
    if (!state.enabled) parts.push("\uD83D\uDD08 Enhancement OFF");
    else parts.push("\uD83D\uDD0A " + modeById(state.mode).name + DOT + Math.round(BOOST_STEPS[state.boostIndex] * 100) + "%");
    if (state.speed !== 1) parts.push(state.speed + "\u00d7");
    if (sleep.choice !== 0) parts.push("\uD83C\uDF19 " + (sleep.choice === "end" ? "end of video" : sleepText().split(DOT)[1]));
    toast(parts.join(DOT), "A/B boost" + DOT + "C mode" + DOT + "D menu & help" + DOT + "CH speed" + DOT + "numbers jump back (s)", ms);
  }

  // ---------- menu ----------
  var menuOpen = false;
  var menuEl = null;
  var menuRow = 0;
  var menuIdleTimer = null;

  var MENU = [
    {
      label: "Volume boost",
      value: function () { return state.unsupported ? "Not supported" : Math.round(BOOST_STEPS[state.boostIndex] * 100) + "%"; },
      change: function (d) {
        state.enabled = true;
        state.boostIndex = Math.max(0, Math.min(BOOST_STEPS.length - 1, state.boostIndex + d));
        save(); applySettings();
      }
    },
    {
      label: "Sound mode",
      value: function () { return state.unsupported ? "Not supported" : modeById(state.mode).name; },
      change: function (d) {
        state.enabled = true;
        state.mode = MODES[(modeIndex() + d + MODES.length) % MODES.length].id;
        save(); applySettings();
      }
    },
    {
      label: "Enhancement",
      value: function () { return state.unsupported ? "Not supported" : (state.enabled ? "On" : "Off"); },
      change: function () { state.enabled = !state.enabled; save(); applySettings(); }
    },
    {
      label: "Auto level",
      value: function () {
        if (state.unsupported) return "Not supported";
        if (!state.level) return "Off";
        if (!state.enabled) return "On (needs Enhancement)";
        return "On" + DOT + (lvl.gainDb >= 0 ? "+" : "") + Math.round(lvl.gainDb) + " dB";
      },
      change: function () { state.level = !state.level; save(); }
    },
    {
      label: "Skip sponsors & intros",
      value: skipText,
      change: function () { state.skip = !state.skip; save(); loadSegments(currentVideoId()); }
    },
    {
      label: "Sharper thumbnails",
      value: function () { return state.sharpThumbs ? "On" + (thumbs.upgraded ? DOT + thumbs.upgraded + " sharpened" : "") : "Off"; },
      change: function () { state.sharpThumbs = !state.sharpThumbs; save(); }
    },
    {
      label: "Block ads",
      value: function () {
        if (!state.adblock) return "Off";
        return "On" + (ads.removed ? DOT + ads.removed + " removed" : "") + (ad.skipped ? DOT + ad.skipped + " skipped" : "");
      },
      change: function () {
        state.adblock = !state.adblock; save();
        toast("Ads " + (state.adblock ? "blocked" : "allowed"), "Takes effect from the next video");
      }
    },
    {
      label: "Playback speed",
      value: speedText,
      change: function (d) { stepSpeed(d); }
    },
    {
      label: "Sleep timer",
      value: sleepText,
      change: function (d) {
        var i = SLEEP_CHOICES.indexOf(sleep.choice);
        if (i < 0) i = 0;
        i = (i + d + SLEEP_CHOICES.length) % SLEEP_CHOICES.length;
        setSleep(SLEEP_CHOICES[i]);
      }
    },
    {
      label: "Help: all buttons",
      value: function () { return "Press OK"; },
      change: function () { menuRow = 0; showHelp(); }
    }
  ];

  function rowOf(label) {
    for (var i = 0; i < MENU.length; i++) if (MENU[i].label === label) return i;
    throw new Error("menu row missing: " + label);
  }
  var ENH_ROW = rowOf("Enhancement");
  var AUDIO_ROWS = rowOf("Auto level") + 1; // boost, mode, enhancement, auto level need the audio chain
  var SPEED_ROW = rowOf("Playback speed");
  var SLEEP_ROW = rowOf("Sleep timer");
  var HELP_ROW = rowOf("Help: all buttons");

  function buildMenu() {
    menuEl = el("div",
      "position:fixed;top:50%;right:4%;transform:translateY(-50%);-webkit-transform:translateY(-50%);" +
      "width:620px;padding:28px 0 20px;border-radius:28px;background:rgba(18,18,18,0.94);" +
      "box-shadow:0 20px 60px rgba(0,0,0,.6);color:#fff;font:400 28px/1.3 Roboto,Arial,sans-serif;" +
      "z-index:2147483647;text-align:left");
  }

  function renderMenu() {
    if (!menuOpen || !menuEl) return;
    clear(menuEl);
    menuEl.appendChild(el("div", "padding:0 36px 16px;font-size:24px;letter-spacing:.06em;color:#aaa;text-transform:uppercase", "Enhancer"));
    for (var i = 0; i < MENU.length; i++) {
      var sel = i === menuRow;
      var row = el("div", "display:flex;justify-content:space-between;align-items:center;padding:16px 36px;" +
        (sel ? "background:#fff;color:#0f0f0f;" : "color:#fff;"));
      row.appendChild(el("span", "font-weight:500", MENU[i].label));
      row.appendChild(el("span", "font-weight:" + (sel ? 600 : 400) + ";" + (sel ? "" : "color:#ccc;"),
        (sel ? "\u25c0\u00a0 " : "") + MENU[i].value() + (sel ? " \u00a0\u25b6" : "")));
      menuEl.appendChild(row);
    }
    menuEl.appendChild(el("div", "padding:18px 36px 0;font-size:20px;color:#888",
      "\u25b2\u25bc choose" + DOT + "\u25c0\u25b6 change" + DOT + "OK normal speed" + DOT + "BACK close"));
    bumpIdle();
  }

  function bumpIdle() {
    clearTimeout(menuIdleTimer);
    menuIdleTimer = setTimeout(closeMenu, 20000);
  }

  function openMenu() {
    if (!document.body) return;
    if (!menuEl) buildMenu();
    if (menuEl.parentNode !== document.body) document.body.appendChild(menuEl);
    menuOpen = true;
    if (toastEl) toastEl.style.opacity = "0";
    renderMenu();
  }
  function closeMenu() {
    menuOpen = false;
    clearTimeout(menuIdleTimer);
    if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl);
  }

  // ---------- remote keys ----------
  var swallowUp = {}; // keys whose keydown we consumed: swallow the matching keyup too
  var blueDownAt = 0;

  function consume(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    swallowUp[e.keyCode] = true;
  }

  function onKeyDown(e) {
    var code = e.keyCode;

    // Any button wakes the screen after the sleep timer, without also acting on YouTube.
    if (dimEl && dimEl.parentNode) {
      consume(e);
      wakeFromSleep();
      return;
    }
    // Any button during the fade-out cancels it (the viewer is still awake).
    if (sleep.fading) {
      cancelFade();
      setSleep(0);
      toast("\uD83C\uDF19 Sleep timer cancelled");
    }

    // Help screen: any button closes it (and does nothing else).
    if (helpOpen()) {
      consume(e);
      if (!e.repeat) closeHelp();
      return;
    }

    // Number keys: type seconds to jump back / forward (only while a video is open).
    if (code >= 48 && code <= 57 && videoOpen()) {
      consume(e);
      if (!e.repeat) onDigit(code - 48);
      return;
    }

    if (menuOpen) {
      if (code === KEY.UP || code === KEY.DOWN || code === KEY.LEFT || code === KEY.RIGHT ||
          code === KEY.ENTER || code === KEY.BACK || code === KEY.ESC || code === KEY.BLUE ||
          code === KEY.RED || code === KEY.GREEN || code === KEY.YELLOW ||
          code === KEY.CH_UP || code === KEY.CH_DOWN || code === KEY.GUIDE || code === KEY.PRE_CH) {
        consume(e);
        if (code === KEY.UP) menuRow = (menuRow - 1 + MENU.length) % MENU.length;
        else if (code === KEY.DOWN) menuRow = (menuRow + 1) % MENU.length;
        else if (code === KEY.LEFT) { if (!(state.unsupported && menuRow < AUDIO_ROWS)) MENU[menuRow].change(-1); }
        else if (code === KEY.RIGHT) { if (!(state.unsupported && menuRow < AUDIO_ROWS)) MENU[menuRow].change(1); }
        else if (code === KEY.GREEN) MENU[0].change(1);
        else if (code === KEY.RED) MENU[0].change(-1);
        else if (code === KEY.YELLOW) MENU[1].change(1);
        else if (code === KEY.CH_UP || code === KEY.CH_DOWN) { stepSpeed(code === KEY.CH_UP ? 1 : -1); menuRow = SPEED_ROW; }
        else if (code === KEY.GUIDE) { if (!e.repeat) { MENU[SLEEP_ROW].change(1); menuRow = SLEEP_ROW; } }
        else if (code === KEY.PRE_CH) { if (!e.repeat && !state.unsupported) { MENU[ENH_ROW].change(1); menuRow = ENH_ROW; } }
        else if (code === KEY.ENTER) {
          if (e.repeat) return;
          // OK on the Help row opens Help; anywhere else it puts playback speed back to Normal (menu stays open).
          if (menuRow === HELP_ROW) { menuRow = 0; showHelp(); return; } // menu reopens at the top
          state.speed = 1; save(); applySpeed(); menuRow = SPEED_ROW;
        }
        else if (!e.repeat) { closeMenu(); return; } // BACK / ESC / BLUE
        renderMenu();
        return;
      }
      return;
    }

    // GUIDE: cycle the sleep timer. PRE-CH: enhancement on / off. (No menu needed.)
    if (code === KEY.GUIDE) {
      consume(e);
      if (!e.repeat) MENU[SLEEP_ROW].change(1);
      toast("\uD83C\uDF19 Sleep timer: " + sleepText(), "Press GUIDE again to change" + DOT + "Off" + DOT + "15-120 min" + DOT + "end of video");
      return;
    }
    if (code === KEY.PRE_CH) {
      consume(e);
      if (!e.repeat && !state.unsupported) MENU[ENH_ROW].change(1);
      showStatus();
      return;
    }

    // OK while a video is sped up (or slowed down) and playing: back to Normal speed.
    // That press is used up; the next OK goes to YouTube as usual. Paused videos are left alone.
    if (code === KEY.ENTER && state.speed !== 1 && videoOpen()) {
      var pv = findVideo();
      if (pv && !pv.paused) {
        consume(e);
        if (!e.repeat) { state.speed = 1; save(); applySpeed(); }
        showSpeed();
        return;
      }
    }

    // CH up / down: playback speed without opening the menu.
    if (code === KEY.CH_UP || code === KEY.CH_DOWN) {
      consume(e);
      if (!e.repeat) stepSpeed(code === KEY.CH_UP ? 1 : -1);
      showSpeed();
      return;
    }

    if (code !== KEY.RED && code !== KEY.GREEN && code !== KEY.YELLOW && code !== KEY.BLUE) return;
    consume(e);

    if (code === KEY.BLUE) {
      if (!blueDownAt) blueDownAt = Date.now();
      // Holding BLUE for 3 s clears the "not supported" flag so it can be tried again.
      if (state.unsupported && Date.now() - blueDownAt > 3000) {
        state.unsupported = false;
        save();
        toast("Trying the audio enhancer again\u2026");
        blueDownAt = 0;
        setTimeout(function () { location.reload(); }, 1200);
      }
      return;
    }
    if (e.repeat) return;

    resume();
    if (!state.unsupported) scan();
    if (state.unsupported) { showStatus(); return; }
    if (code === KEY.GREEN) MENU[0].change(1);
    else if (code === KEY.RED) MENU[0].change(-1);
    else if (code === KEY.YELLOW) MENU[1].change(1);
    showStatus();
  }

  function onKeyUp(e) {
    var code = e.keyCode;
    if (!swallowUp[code]) return;
    swallowUp[code] = false;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    if (code === KEY.BLUE && blueDownAt) {
      var held = Date.now() - blueDownAt;
      blueDownAt = 0;
      if (held < 1500) openMenu();
    }
  }

  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  // Any remote press counts as the user gesture some engines need before audio can start.
  window.addEventListener("keydown", resume, true);

  // ---------- start ----------
  function log(msg) { try { console.log("[YT Audio Enhancer] " + msg); } catch (e) {} }

  function start() {
    scan();
    // YouTube TV swaps players without reloading; keep looking for the video element.
    setInterval(scan, 1500);
    setInterval(skipTick, 250);
    setInterval(adTick, 250);
    setInterval(thumbTick, 1000);
    setTimeout(function () {
      // First start after an update: show the buttons once, with what's new.
      var seen = String(state.helpSeen || "");
      if (seen !== VERSION) {
        state.helpSeen = VERSION; save();
        showHelp(true);
      } else showStatus(4000);
    }, 2500);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  // Exposed for testing and troubleshooting from the remote debugger.
  window.__ytAudioEnhancerDebug = {
    version: VERSION,
    state: function () { return state; },
    chain: function () { return chain; },
    context: function () { return ctx; },
    sleep: function () { return sleep; },
    setSleepSeconds: setSleepSeconds,
    menuOpen: function () { return menuOpen; },
    level: function () { return lvl; },
    skip: function () { return skip; },
    helpOpen: helpOpen,
    ads: function () { return ads; },
    ad: function () { return ad; },
    thumbs: function () { return thumbs; },
    loadSegments: loadSegments
  };
})();

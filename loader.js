/*
 * YouTube TV Audio Enhancer: loader.
 *
 * TizenBrew loads a module's package.json and main file through jsDelivr, which caches GitHub files for up
 * to 12 hours and doesn't reliably clear that cache. So package.json points at this small loader, which
 * never needs to change, and the loader fetches the current userScript.js straight from GitHub
 * (raw.githubusercontent.com caches for 5 minutes). A pushed update reaches the TV at its next start.
 *
 * Order: GitHub (latest) -> the last copy that worked, saved on the TV -> the copy bundled with this release.
 * ES5-style on purpose, like userScript.js.
 */
(function () {
  "use strict";
  if (window.top !== window) return;
  if (!/(^|\.)youtube\.com$/.test(location.hostname)) return;
  if (window.__ytAudioEnhancerLoader) return;
  window.__ytAudioEnhancerLoader = true;

  var LATEST = "https://raw.githubusercontent.com/joelcreatives-cmd/youtube-tv-audio-enhancer/main/userScript.js";
  var BUNDLED = "https://cdn.jsdelivr.net/gh/joelcreatives-cmd/youtube-tv-audio-enhancer@main/dist/userScript-1.6.2.js";
  var SAVED_KEY = "ytAudioEnhancer.code";

  function log(msg) { try { console.log("[YT Audio Enhancer loader] " + msg); } catch (e) {} }

  // YouTube's TV app enforces Trusted Types, so code has to go through a policy before eval.
  var policy = null;
  try {
    if (window.trustedTypes && window.trustedTypes.createPolicy) {
      policy = window.trustedTypes.createPolicy("ytae-loader", { createScript: function (s) { return s; } });
    }
  } catch (e) { log("no Trusted Types policy: " + e); }

  function looksRight(code) {
    return typeof code === "string" && code.length > 1000 && code.indexOf("__ytAudioEnhancerDebug") >= 0;
  }
  function run(code, from) {
    (0, eval)(policy ? policy.createScript(code) : code);
    window.__ytAudioEnhancerLoadedFrom = from;
    log("running script from " + from);
  }
  function get(url) {
    return fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.text();
    }).then(function (code) {
      if (!looksRight(code)) throw new Error("unexpected content");
      return code;
    });
  }
  function fromSaved() {
    var code = null;
    try { code = localStorage.getItem(SAVED_KEY); } catch (e) {}
    return looksRight(code) ? code : null;
  }

  // A 5-minute bucket in the URL so an old cached copy along the way isn't reused.
  get(LATEST + "?t=" + Math.floor(Date.now() / 300000)).then(function (code) {
    try { localStorage.setItem(SAVED_KEY, code); } catch (e) {}
    run(code, "github");
  })["catch"](function (e) {
    log("GitHub failed: " + e);
    var saved = fromSaved();
    if (saved) { run(saved, "saved"); return; }
    get(BUNDLED).then(function (code) { run(code, "bundled"); })["catch"](function (e2) { log("bundled copy failed: " + e2); });
  });
})();

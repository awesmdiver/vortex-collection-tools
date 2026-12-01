'use strict';
// "Your Vortex Bridge is out of date": a pop-up when the tools start. It asks /api/bridge-update/watch
// shortly after the page loads, and keeps asking while Vortex is closed (so it still shows when Vortex
// connects later) and while the Bridge is old (so the banners and the pop-up go away by themselves once
// the new one answers). The server hands the pop-up out once per start of the tools. It never opens over
// another pop-up or a running update, and never just because the Bridge is not connected.
(function () {
  var FIRST_MS = 1500; // lets the page's own start-up pop-ups open first
  var POLL_MS = 10 * 1000;

  // The decisions, with everything it touches passed in (scripts/test-bridge-update.js runs it in node).
  // tick() resolves to false when there is nothing left to watch.
  function createWatch(deps) {
    var open = false; // this page was given the pop-up and has not finished with it
    var visible = false;

    function setVisible(on, info) {
      if (on === visible) return;
      visible = on;
      if (on) deps.show(info); else deps.hide();
    }

    var lastInfo = null;

    function tick() {
      return Promise.resolve(deps.fetchStatus()).then(function (info) {
        if (!info || info.unknown) return true;
        if (info.busy) { if (open) setVisible(false); return true; }
        deps.applyInfo(info);
        var current = info.connected && !info.outdated;
        if (current) { open = false; setVisible(false); return false; }
        if (info.connected) lastInfo = info;
        if (open) {
          // Not connected keeps it open: restarting Vortex is one of the steps it is showing.
          if (deps.otherPopupOpen()) setVisible(false);
          else setVisible(true, lastInfo);
          return true;
        }
        if (!info.connected || !info.popupPending || deps.otherPopupOpen()) return true;
        return Promise.resolve(deps.claim()).then(function (mine) {
          if (!mine) return true;
          open = true;
          if (!deps.otherPopupOpen()) setVisible(true, info);
          return true;
        });
      }).catch(function () { return true; });
    }

    function later() { open = false; setVisible(false); }

    return { tick: tick, later: later };
  }

  if (typeof module !== 'undefined' && module.exports) { module.exports = { createWatch: createWatch }; return; }

  function byId(id) { return document.getElementById(id); }

  function call(method, path) {
    return fetch(path, { method: method }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error(data.error || 'Request failed (' + r.status + ')');
        return data;
      });
    });
  }

  var modal = byId('bridgeUpdateModal');

  function otherPopupOpen() {
    var all = document.querySelectorAll('.modal-overlay, .ucv2-modal-backdrop, .ucv2-fomod-zoom-overlay');
    return Array.prototype.some.call(all, function (el) { return el !== modal && el.getClientRects().length > 0; });
  }

  var watch = createWatch({
    fetchStatus: function () { return call('GET', '/api/bridge-update/watch'); },
    claim: function () { return call('POST', '/api/bridge-update/claim-popup').then(function (d) { return d.show === true; }); },
    applyInfo: function (info) { window.applyBridgeInfo(info); },
    otherPopupOpen: otherPopupOpen,
    show: function (info) {
      window.renderOutdatedBridgeBody(byId('bridgeUpdateBody'), info);
      byId('bridgeUpdateZipPath').textContent = info.zipPath || '';
      byId('bridgeUpdateError').classList.add('hidden');
      modal.classList.remove('hidden');
    },
    hide: function () { modal.classList.add('hidden'); },
  });

  byId('bridgeUpdateLaterBtn').addEventListener('click', function () { watch.later(); });
  byId('bridgeUpdateOpenBtn').addEventListener('click', function () {
    var line = byId('bridgeUpdateError');
    line.classList.add('hidden');
    call('POST', '/api/bridge-update/open-folder').catch(function (e) {
      line.textContent = '⚠️ ' + e.message;
      line.classList.remove('hidden');
    });
  });

  function loop() {
    // A page nobody is looking at asks nothing.
    var asked = document.hidden ? Promise.resolve(true) : watch.tick();
    asked.then(function (more) { if (more) setTimeout(loop, POLL_MS); });
  }
  setTimeout(loop, FIRST_MS);
})();

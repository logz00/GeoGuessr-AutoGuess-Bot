// ==UserScript==
// @name         GeoGuessr Auto-Player v1.4
// @namespace    https://github.com/Logz00
// @version      1.4
// @description  Auto-guesses GeoGuessr rounds and auto-restarts games. Ctrl+Space = guess once. Ctrl+Shift+Space = toggle auto-mode.
// @match        https://www.geoguessr.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

// ===== EARLY INJECTION =====
(function injectEarly() {
    const code = `
    (function(){
        if (window.__ggbotInstalled) return;
        window.__ggbotInstalled = true;
        window.__ggbot = { rounds: [] };

        const origFetch = window.fetch;
        window.fetch = async function(...args) {
            const url = (typeof args[0] === 'string') ? args[0] : (args[0] && args[0].url) || '';
            const resp = await origFetch.apply(this, args);
            try {
                if (/geoguessr\\.com|\\/api\\/v[34]\\/(games|challenges)/i.test(url)) {
                    const clone = resp.clone();
                    const text = await clone.text();
                    if (text.includes('"panoId"')) {
                        const body = JSON.parse(text);
                        window.__ggbot.rounds.push({ url, body, ts: Date.now() });
                        console.log('[GG-bot:early] captured', url);
                    }
                }
            } catch(e) {}
            return resp;
        };

        const _open = XMLHttpRequest.prototype.open;
        const _send = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(method, url) { this._url = url; return _open.apply(this, arguments); };
        XMLHttpRequest.prototype.send = function() {
            this.addEventListener('load', function() {
                try {
                    if (!/geoguessr\\.com|\\/api\\/v[34]\\/(games|challenges)/i.test(this._url || '')) return;
                    if (!this.responseText.includes('"panoId"')) return;
                    const body = JSON.parse(this.responseText);
                    window.__ggbot.rounds.push({ url: this._url, body, ts: Date.now() });
                    console.log('[GG-bot:early] XHR captured', this._url);
                } catch(e) {}
            });
            return _send.apply(this, arguments);
        };

        console.log('[GG-bot:early] hooks installed at', performance.now().toFixed(0), 'ms');
    })();
    `;
    const s = document.createElement('script');
    s.textContent = code;
    (document.head || document.documentElement).appendChild(s);
    s.remove();
})();

// ===== MAIN SCRIPT =====
(function () {
    'use strict';

    const TOGGLE_HOTKEY   = { ctrl: true, shift: true, key: ' ' };
    const ONE_SHOT_HOTKEY = { ctrl: true, key: ' ' };

    const FUZZ_KM = 50;
    const GUESS_DELAY_MIN = 4;
    const GUESS_DELAY_MAX = 9;
    const NEXT_DELAY_MIN = 2.5;
    const NEXT_DELAY_MAX = 4.5;

    let autoMode = false;

    const state = {
        currentLat: null,
        currentLon: null,
        roundsSeen: new Set(),
        currentPanoId: null,
        gameMap: null,
        guessing: false,
        lastProcessedTs: 0,
    };

    setInterval(() => {
        const ggbot = window.__ggbot;
        if (!ggbot || !ggbot.rounds || ggbot.rounds.length === 0) return;
        const newest = ggbot.rounds[ggbot.rounds.length - 1];
        if (newest.ts <= state.lastProcessedTs) return;
        state.lastProcessedTs = newest.ts;
        tryExtractRound(newest.body);
    }, 500);

    function tryExtractRound(data) {
        if (!data || !Array.isArray(data.rounds) || data.rounds.length === 0) return;

        const idx = (typeof data.round === 'number' && data.round > 0)
            ? data.round - 1
            : data.rounds.length - 1;
        const r = data.rounds[Math.min(idx, data.rounds.length - 1)];
        if (!r || typeof r.lat !== 'number' || typeof r.lng !== 'number') return;
        if (!r.panoId) return;

        setTarget(r.lat, r.lng, r.panoId);
    }

    function setTarget(lat, lon, panoId) {
        if (state.currentPanoId === panoId) return;
        state.currentLat = lat;
        state.currentLon = lon;
        state.currentPanoId = panoId;
        log(`captured round target: ${lat.toFixed(4)}, ${lon.toFixed(4)}`);
        if (autoMode) scheduleAutoGuess();
    }

    function hookGoogleMaps() {
        if (!window.google || !window.google.maps || !window.google.maps.Map) return false;
        if (window.google.maps.Map.__hooked) return true;
        const OrigMap = window.google.maps.Map;
        const HookedMap = function (...args) {
            const map = new OrigMap(...args);
            state.gameMap = map;
            return map;
        };
        HookedMap.prototype = OrigMap.prototype;
        Object.setPrototypeOf(HookedMap, OrigMap);
        for (const k of Object.keys(OrigMap)) HookedMap[k] = OrigMap[k];
        HookedMap.__hooked = true;
        window.google.maps.Map = HookedMap;
        log('Google Maps hooked');
        return true;
    }
    const mapsInterval = setInterval(() => {
        if (hookGoogleMaps()) clearInterval(mapsInterval);
    }, 200);

    function fuzzLatLon(lat, lon, maxKm) {
        if (maxKm <= 0) return [lat, lon];
        const distKm = Math.random() * maxKm;
        const bearing = Math.random() * 2 * Math.PI;
        const dlat = (distKm / 111) * Math.cos(bearing);
        const dlon = (distKm / (111 * Math.cos(lat * Math.PI / 180))) * Math.sin(bearing);
        return [lat + dlat, lon + dlon];
    }

    function placePin(lat, lon) {
        const map = state.gameMap;
        if (!map) { log('no map captured yet'); return false; }
        const latLng = new window.google.maps.LatLng(lat, lon);
        window.google.maps.event.trigger(map, 'click', { latLng });
        return true;
    }

    function clickGuessButton() {
        const selectors = ['button[data-qa="perform-guess"]', 'button[data-testid="perform-guess"]'];
        for (const sel of selectors) {
            const btn = document.querySelector(sel);
            if (btn && !btn.disabled) { btn.click(); return true; }
        }
        for (const btn of document.querySelectorAll('button')) {
            const txt = (btn.textContent || '').trim().toLowerCase();
            if ((txt === 'guess' || txt === 'place your pin') && !btn.disabled) {
                btn.click(); return true;
            }
        }
        return false;
    }

    function clickNextButton() {
        // Round result → Next round
        const roundNextSelectors = [
            'button[data-qa="close-round-result"]',
            'button[data-qa="play-again-button"]',
        ];
        for (const sel of roundNextSelectors) {
            const btn = document.querySelector(sel);
            if (btn) { btn.click(); return true; }
        }
        // End-of-game / summary screens
        for (const btn of document.querySelectorAll('button, a')) {
            const txt = (btn.textContent || '').trim().toLowerCase();
            if (
                txt === 'next' ||
                txt === 'next round' ||
                txt === 'play again' ||
                txt === 'view summary' ||
                txt === 'view results' ||
                txt === 'play a new game' ||
                txt === 'try again'
            ) {
                btn.click();
                log(`clicked: "${txt}"`);
                return true;
            }
        }
        return false;
    }

    async function doGuess() {
        if (state.guessing) return;
        if (state.currentLat == null || state.currentLon == null) {
            log('no target lat/lon available'); return;
        }
        state.guessing = true;
        try {
            const [lat, lon] = fuzzLatLon(state.currentLat, state.currentLon, FUZZ_KM);
            log(`placing pin at ${lat.toFixed(4)}, ${lon.toFixed(4)} (fuzz ${FUZZ_KM}km)`);
            if (!placePin(lat, lon)) return;
            await sleep(800);
            if (!clickGuessButton()) { log('could not find guess button'); return; }
            log('guess submitted');
        } finally {
            state.guessing = false;
        }
    }

    function scheduleAutoGuess() {
        const panoId = state.currentPanoId;
        if (state.roundsSeen.has(panoId)) return;
        state.roundsSeen.add(panoId);
        const delay = rand(GUESS_DELAY_MIN, GUESS_DELAY_MAX) * 1000;
        log(`auto-guessing in ${(delay / 1000).toFixed(1)}s`);
        setTimeout(async () => {
            await doGuess();
            // After guessing: keep clicking through round-end, game-summary, and
            // play-again screens until a NEW round is detected (new panoId).
            const startTime = Date.now();
            const poker = setInterval(() => {
                if (!autoMode) { clearInterval(poker); clearInterval(stopWatcher); return; }
                if (Date.now() - startTime > 120_000) { clearInterval(poker); clearInterval(stopWatcher); return; }
                clickNextButton();
            }, (rand(NEXT_DELAY_MIN, NEXT_DELAY_MAX) * 1000) + 1000);

            const stopWatcher = setInterval(() => {
                if (state.currentPanoId && state.currentPanoId !== panoId) {
                    clearInterval(poker);
                    clearInterval(stopWatcher);
                    log('new round detected, stopping next-button poker');
                }
            }, 500);
        }, delay);
    }

    document.addEventListener('keydown', (e) => {
        if (matchHotkey(e, TOGGLE_HOTKEY)) {
            e.preventDefault();
            autoMode = !autoMode;
            log(`auto-mode ${autoMode ? 'ON' : 'OFF'}`);
            updateBadge();
            if (autoMode && state.currentLat != null) scheduleAutoGuess();
        } else if (matchHotkey(e, ONE_SHOT_HOTKEY)) {
            e.preventDefault();
            doGuess();
        }
    });
    function matchHotkey(e, hk) {
        return e.ctrlKey === !!hk.ctrl
            && e.shiftKey === !!hk.shift
            && e.altKey === !!hk.alt
            && e.key.toLowerCase() === hk.key.toLowerCase();
    }

    let badge;
    function updateBadge() {
        if (!badge) {
            badge = document.createElement('div');
            badge.style.cssText = `
                position: fixed; top: 8px; right: 8px; z-index: 999999;
                padding: 6px 12px; border-radius: 6px;
                font-family: monospace; font-size: 12px; font-weight: bold;
                color: white; pointer-events: none;
            `;
            document.body.appendChild(badge);
        }
        badge.textContent = `BOT v1.4 ${autoMode ? 'ON' : 'OFF'}  |  Ctrl+Shift+Space=toggle  Ctrl+Space=guess`;
        badge.style.background = autoMode ? 'rgba(0,150,0,0.85)' : 'rgba(50,50,50,0.85)';
    }
    const badgeInt = setInterval(() => {
        if (document.body) { updateBadge(); clearInterval(badgeInt); }
    }, 100);

    function rand(a, b) { return a + Math.random() * (b - a); }
    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
    function log(...args) { console.log('[GG-bot v1.4]', ...args); }

    log('userscript loaded v1.4');
})();

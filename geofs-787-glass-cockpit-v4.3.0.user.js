// ==UserScript==
// @name         GeoFS 787 Glass Cockpit (PFD + ND/EICAS screens, AUX panel, customization)
// @namespace    geofs-787-native-screens
// @version      4.3.0
// @description  787 glass cockpit with native GeoFS attitude overlay, 180-degree heading arc, AUX panel, configurable V-speeds, MCP-compatible flight directors, ND/EICAS and customization.
// @match        https://www.geo-fs.com/geofs.php*
// @match        https://geo-fs.com/geofs.php*
// @match        https://*.geo-fs.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * HOW IT WORKS
 *  - Each new screen is an aircraft PART (flat quad on the cockpit model) whose texture is a canvas, so
 *    perspective, head movement and occlusion by the yoke come from the GPU, exactly like GeoFS's own screens.
 *  - The altimeter is painted into the model's own PFD canvas by wrapping its renderer.
 *  - The ND + EICAS pictures are drawn once per ~30 ms into an offscreen canvas and shared by all screens.
 *  - The ND / EICAS drawing, navaid scan, runway/airport data, route, fuel link (GeoFS Fuel & Range mod),
 *    FMC thrust-limit link (window.GFSBus) and cockpit glow/dim/halo/zones come from the 777 ND + EICAS add-on.
 *  - SIMULATED (GeoFS has no model): EGT, N2, fuel flow, oil, vibration, duct pressure, cabin altitude/rate,
 *    tank split.
 *
 *  Panel: top-left (collapse with the "-" button).  Ctrl+Alt+C hides/shows it.
 *  Keys: Shift+L glow on/off, Shift+X add exclusion zone, Shift+Z undo zone, Alt+[ / Alt+] ND range.
 */

(function () {
  'use strict';
  if (window.__g787native) return;
  window.__g787native = true;

  /* ================================================================== *
   * CONFIG / SETTINGS
   * ================================================================== */
  const CFG = {
    matcher: /787|dreamliner|b78[789]|b78x/i,
    pfdMatch: /pfd|primary/i,
    forceShow: false,
    storeKey: 'g787-native-v4',
    lookKey: 'g787-look-v4',
    zoneKey: 'g787-zones-v4',
    watchMs: 250,
    preferNativeTemplate: true,
    fallbackModelUrl: 'https://raw.githubusercontent.com/ArjanKw/GeoFS-BlueAngels/refs/heads/main/Scripts/addon/models/glassPanel.gltf',
    texSize: 1024,
    pfd: { horizonX: 0.48, horizonY: 0.41, pxPerDeg: 0.012 },
    altRect: { x: 0.655, y: 0.045, w: 0.385, h: 0.64 },
    backdrop: 'dark',
    altGuide: false
  };

  // t = position along the line from the left PFD part to the right PFD part; kx/kz = size relative to the PFD part.
  // v4: ~7 % smaller than v3 so the glass stays inside the bezel opening (adjust with the Size slider).
  const SLOT_DEFS = {
    eicas:   { label: 'Center-left screen',   content: 'combined', t: 0.32, dz: 0,     kx: 1.44, kz: 0.98, defaultOn: true },
    systems: { label: 'Center-right screen',  content: 'combined', t: 0.72, dz: 0,     kx: 1.37, kz: 0.98, defaultOn: true },
    lower:   { label: 'Lower center (manual)', content: 'combined', t: 0.61, dz: -0.22, kx: 1.40, kz: 0.98, defaultOn: false }
  };

  const RANGES = [10, 20, 40, 80, 160, 320, 640];
  const S = {
    range: 40, auto: false, ndMode: 'hdg', showArpt: true, showSta: true, showWpt: true,
    lineMul: 1.4, tw: 0.8, fuelUnit: 'kg', inset: 10, aspect: 1.45,
    glow: true, glowI: 1.5, glowColor: 'lime', halo: true, dim: 0.45, dimNight: true, dimNow: 0,
    legends: true, sens: 0.03, cut: 0.55, thick: 1.0,
    zr: 0.3, zd: 0.9, zshow: false, zmsg: '',
    force: false, fontName: '', boosted: false, haloOn: false, glowN: 0,
    navCount: 0, navPath: '', painted: 0, pfdMode: 'replace', pfdAspect: 1.0,
    pfdRoute: true, pfdWpt: true,
    flightNo: '', squawk: '', selcal: '', registration: '', departure: '', etaZulu: '', v1: '', vr: '', v2: ''
  };
  const PERSIST = ['range', 'auto', 'ndMode', 'showArpt', 'showSta', 'showWpt', 'lineMul', 'tw', 'fuelUnit', 'inset', 'aspect',
                   'glow', 'glowI', 'glowColor', 'halo', 'dim', 'dimNight', 'legends', 'sens', 'cut', 'thick', 'zr', 'zd', 'pfdMode', 'pfdAspect',
                   'pfdRoute', 'pfdWpt', 'flightNo', 'squawk', 'selcal', 'registration', 'departure', 'etaZulu', 'v1', 'vr', 'v2'];
  try {
    const sv = JSON.parse(localStorage.getItem(CFG.lookKey) || '{}') || {};
    PERSIST.forEach(k => { if (k in sv && typeof sv[k] === typeof S[k]) S[k] = sv[k]; });
  } catch (e) {}
  const saveS = () => { try { const o = {}; PERSIST.forEach(k => { o[k] = S[k]; }); localStorage.setItem(CFG.lookKey, JSON.stringify(o)); } catch (e) {} };

  /* ================================================================== *
   * HELPERS / SAFE GEOFS ACCESS
   * ================================================================== */
  const D2R = Math.PI / 180;
  const num = (n, d = 0) => (typeof n === 'number' && isFinite(n) ? n : d);
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const r4 = v => Math.round(v * 10000) / 10000;
  const log = (...a) => console.log('[G787]', ...a);
  const AC = () => (window.geofs && geofs.aircraft && geofs.aircraft.instance) || null;
  const V = () => (window.geofs && geofs.animation && geofs.animation.values) || {};
  const toRad = a => (window.V3 && V3.toRadians ? V3.toRadians(a.slice()) : a.map(v => v * D2R));
  const angDiff = (a, b) => ((a - b + 540) % 360) - 180;

  const COL = { green: '#00ff3c', white: '#ffffff', magenta: '#ff40ff', cyan: '#33e6ff',
                amber: '#ffb000', orange: '#ff8c1a', red: '#ff2a2a', bg: '#000608', grey: '#9aa3ad', dgrey: '#3a4250' };

  let is787Cache = { t: 0, v: false, ac: null };
  function aircraftIs787() {
    if (CFG.forceShow || S.force) return true;
    const now = Date.now(), ac = AC();
    if (ac === is787Cache.ac && now - is787Cache.t < 200) return is787Cache.v;
    let v = false;
    if (ac) {
      const s = [];
      try { s.push(ac.id, ac.definition && ac.definition.name, ac.definition && ac.definition.id); } catch (e) {}
      try { const r = ac.aircraftRecord || {}; s.push(r.name, r.id, r.fullPath, r.fullName); } catch (e) {}
      v = s.some(x => x != null && CFG.matcher.test(String(x)));
    }
    is787Cache = { t: now, v, ac };
    return v;
  }
  const inCockpit = () => { try { return geofs.camera.currentModeName === 'cockpit'; } catch (e) { return true; } };

  /* ================================================================== *
   * STATE (placement, per-screen content)
   * ================================================================== */
  let state = { v: 4, slots: {}, enabled: {}, content: {}, sizeMul: {}, manualPfd: [], flip: { adiPitch: 1, adiRoll: 1 }, altRect: null };
  try {
    const s = JSON.parse(localStorage.getItem(CFG.storeKey) || 'null');
    if (s && s.v === 4) state = Object.assign(state, s);
  } catch (e) {}
  if (state.altRect) Object.assign(CFG.altRect, state.altRect);
  Object.keys(SLOT_DEFS).forEach(id => { if (!(id in state.enabled)) state.enabled[id] = SLOT_DEFS[id].defaultOn; });
  const save = () => { try { localStorage.setItem(CFG.storeKey, JSON.stringify(state)); } catch (e) {} };

  /* ================================================================== *
   * FONT  (Futura Condensed Medium if installed, else Jost squeezed)
   * ================================================================== */
  const REAL_FONTS = ['Futura Condensed Medium', 'Futura-CondensedMedium', 'Futura Medium Condensed', 'Futura PT Cond Medium', 'Futura PT Condensed', 'Futura Condensed'];
  const JOST = '"Jost","Century Gothic","Avenir Next","Trebuchet MS",sans-serif';
  let FONT = JOST, CONDENSE = 0.82, REALFONT = false;
  let customFont = ''; try { customFont = localStorage.getItem('g787-font') || ''; } catch (e) {}
  function fontInstalled(name) {
    try {
      const c = document.createElement('canvas').getContext('2d'), t = 'mmmmmmmmmmlli1WQ@0123';
      const w = f => { c.font = f; return c.measureText(t).width; };
      return w('40px monospace') !== w('40px "' + name + '", monospace') || w('40px serif') !== w('40px "' + name + '", serif');
    } catch (e) { return false; }
  }
  function pickFont() {
    const hit = (customFont ? [customFont] : []).concat(REAL_FONTS).find(fontInstalled);
    if (hit) { FONT = '"' + hit + '",sans-serif'; CONDENSE = 1; REALFONT = true; S.fontName = hit; }
    else { FONT = JOST; CONDENSE = 0.82; REALFONT = false; S.fontName = 'Jost (fallback)'; }
  }
  function loadFont() {
    try {
      if (document.getElementById('g787-font') || !document.head) return;
      const l = document.createElement('link');
      l.id = 'g787-font'; l.rel = 'stylesheet';
      l.href = 'https://fonts.googleapis.com/css2?family=Jost:wght@400;500;600&display=swap';
      document.head.appendChild(l);
      if (document.fonts && document.fonts.load) { document.fonts.load('500 20px Jost'); document.fonts.load('600 20px Jost'); }
    } catch (e) {}
  }
  function T(g, s, x, y, size, color, align, weight) {
    g.save();
    g.font = (REALFONT ? 400 : (weight || 500)) + ' ' + size + 'px ' + FONT;
    g.fillStyle = color || COL.white; g.textAlign = align || 'left'; g.textBaseline = 'alphabetic';
    g.translate(x, y); g.scale(CONDENSE, 1);
    g.fillText(String(s), 0, 0);
    if (S.tw > 0) {
      g.strokeStyle = g.fillStyle; g.lineJoin = 'round';
      g.lineWidth = S.tw / (g.__b7boost ? S.lineMul : 1);
      g.strokeText(String(s), 0, 0);
    }
    g.restore();
  }
  // multiplies every ctx.lineWidth assignment so all lines get thicker without touching each draw call
  function boostLines(ctx) {
    if (ctx.__b7boost) return;
    try {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ctx), 'lineWidth');
      Object.defineProperty(ctx, 'lineWidth', { get() { return d.get.call(this); }, set(v) { d.set.call(this, v * S.lineMul); }, configurable: true });
      ctx.__b7boost = true; S.boosted = true;
    } catch (e) {}
  }
  function rr(g, x, y, w, h, r) {
    g.beginPath(); g.moveTo(x + r, y); g.lineTo(x + w - r, y); g.quadraticCurveTo(x + w, y, x + w, y + r);
    g.lineTo(x + w, y + h - r); g.quadraticCurveTo(x + w, y + h, x + w - r, y + h); g.lineTo(x + r, y + h);
    g.quadraticCurveTo(x, y + h, x, y + h - r); g.lineTo(x, y + r); g.quadraticCurveTo(x, y, x + r, y); g.closePath();
  }

  /* ================================================================== *
   * GEO MATHS + NAV DATA
   * ================================================================== */
  function distNm(a1, o1, a2, o2) {
    const dLat = (a2 - a1) * D2R, dLon = (o2 - o1) * D2R;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a1 * D2R) * Math.cos(a2 * D2R) * Math.sin(dLon / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.sqrt(h));
  }
  function brg(a1, o1, a2, o2) {
    const dLon = (o2 - o1) * D2R, y = Math.sin(dLon) * Math.cos(a2 * D2R);
    const x = Math.cos(a1 * D2R) * Math.sin(a2 * D2R) - Math.sin(a1 * D2R) * Math.cos(a2 * D2R) * Math.cos(dLon);
    return (Math.atan2(y, x) / D2R + 360) % 360;
  }
  function ll(e) {
    if (!e || typeof e !== 'object') return null;
    let la = e.lat !== undefined ? e.lat : e.latitude, lo = e.lon !== undefined ? e.lon : (e.lng !== undefined ? e.lng : e.longitude);
    if (la === undefined) {
      const a = e.location || e.position || e.coordinates || e.coords || e.latlon;
      if (Array.isArray(a)) { la = a[0]; lo = a[1]; } else if (a && typeof a === 'object') { la = a.lat !== undefined ? a.lat : a.latitude; lo = a.lon !== undefined ? a.lon : (a.lng !== undefined ? a.lng : a.longitude); }
    }
    la = +la; lo = +lo;
    return isFinite(la) && isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && (la !== 0 || lo !== 0) ? [la, lo] : null;
  }
  function navNorm(e, key, p) {
    p = p || ll(e); if (!p) return null;
    const type = String(e.type || e.kind || e.navaidType || e.t || '').toUpperCase().replace(/[\s_]+/g, '-');
    const id = String(e.ident || e.icao || e.id || e.code || e.name || key || '').slice(0, 5).toUpperCase();
    return { lat: p[0], lon: p[1], type, id, name: String(e.name || ''), freq: e.freq || e.frequency };
  }
  const navSrcs = []; let navScanAt = 0;
  function isNavCollection(o, keys) {
    let ok = 0, tested = 0;
    for (let i = 0; i < keys.length && tested < 8; i++) {
      tested++; let e; try { e = o[keys[i]]; } catch (x) { continue; }
      const n = e && typeof e === 'object' && !Array.isArray(e) ? navNorm(e, keys[i]) : null;
      if (n && (n.type || n.id)) ok++;
    }
    return ok >= 5;
  }
  function scanNav() {
    const g = window.geofs; if (!g) return;
    navSrcs.length = 0; S.navPath = ''; S.navCount = 0;
    const direct = g.nav && g.nav.navaids;
    if (direct && typeof direct === 'object') {
      const n = Object.keys(direct).length;
      if (n) { navSrcs.push(direct); S.navCount = n; S.navPath = 'geofs.nav.navaids'; log('navaid source: geofs.nav.navaids (' + n + ' entries)'); return; }
    }
    const seen = new Set(), q = [], KEYRE = /nav|vor|ndb|dme|beacon|radio|ils|fix|station/i;
    const push = (o, p, d) => { try { if (o && typeof o === 'object' && !seen.has(o) && !(typeof Node !== 'undefined' && o instanceof Node)) { seen.add(o); q.push([o, p, d]); } } catch (e) {} };
    push(g.nav, 'geofs.nav', 0); push(g.navaids, 'geofs.navaids', 0);
    Object.keys(g).forEach(k => { if (KEYRE.test(k)) push(g[k], 'geofs.' + k, 0); });
    while (q.length && navSrcs.length < 40) {
      const [o, p, d] = q.shift(); let keys;
      try { keys = Object.keys(o); } catch (e) { continue; }
      if (keys.length >= 15 && isNavCollection(o, keys)) { navSrcs.push(o); S.navCount += keys.length; S.navPath += (S.navPath ? ' + ' : '') + p; continue; }
      if (d < 3) for (const k of keys.slice(0, 300)) { let v; try { v = o[k]; } catch (e) { continue; } if (v && typeof v === 'object') push(v, p + '.' + k, d + 1); }
    }
    if (navSrcs.length) log('navaid source:', S.navPath, '(' + S.navCount + ' entries)');
  }

  const NS = { lat: 0, lon: 0, hdg: 0, trk: 0, turn: 0, gs: 0, tas: 0, t: 0, prev: null, near: [], nearAt: 0, nearKey: '', rw: [], rwAt: 0,
               aps: [], apsAt: 0, leg: 0, planSig: '', wps: [], tuned: [null, null], cab: { alt: 0, t: 0, rate: 0, ldg: 0 } };
  NS.apHdg = () => { const ap = (window.geofs && geofs.autopilot && geofs.autopilot.values) || {}; return num(ap.heading, NS.hdg); };

  function refreshNear() {
    const now = performance.now();
    const key = Math.round(NS.lat * 20) + ',' + Math.round(NS.lon * 20) + ',' + S.range;
    if (now - NS.nearAt < 3000 && key === NS.nearKey) return;
    NS.nearAt = now; NS.nearKey = key;
    if (!navSrcs.length) { if (now - navScanAt > 5000) { navScanAt = now; scanNav(); } NS.near = []; return; }
    const rng = Math.max(S.range * 1.25, 60), dLat = rng / 60, dLon = dLat / Math.max(0.2, Math.cos(NS.lat * D2R)), out = [];
    navSrcs.forEach(c => { for (const k in c) {
      let e; try { e = c[k]; } catch (x) { continue; }
      const p = ll(e); if (!p || Math.abs(p[0] - NS.lat) > dLat || Math.abs(p[1] - NS.lon) > dLon) continue;
      const n = navNorm(e, k, p); n.d = distNm(NS.lat, NS.lon, n.lat, n.lon); out.push(n);
    } });
    out.sort((a, b) => a.d - b.d); NS.near = out.slice(0, 160);
  }
  function refreshRunways() {
    const now = performance.now(); if (now - NS.rwAt < 1000) return; NS.rwAt = now; NS.rw = [];
    const nr = geofs.runways && geofs.runways.nearRunways; if (!nr) return;
    Object.values(nr).forEach(rw => {
      const loc = rw && rw.location; if (!loc || !isFinite(loc[0]) || !isFinite(loc[1])) return;
      let end;
      if (rw.lengthInLla && isFinite(rw.lengthInLla[0])) end = [loc[0] + rw.lengthInLla[0], loc[1] + rw.lengthInLla[1]];
      else { const L = num(rw.length, 3000) / 1852 / 60, hd = num(rw.heading) * D2R; end = [loc[0] + L * Math.cos(hd), loc[1] + L * Math.sin(hd) / Math.cos(loc[0] * D2R)]; }
      NS.rw.push({ a: [loc[0], loc[1]], b: end, id: String(rw.name || rw.id || rw.ident || '') });
    });
  }
  function refreshAirports() {
    const now = performance.now(); if (now - NS.apsAt < 2500) return; NS.apsAt = now; NS.aps = [];
    const list = geofs.mainAirportList; if (!list) return;
    const rng = Math.min(S.range * 1.2, 200), dLat = rng / 60, dLon = dLat / Math.max(0.2, Math.cos(NS.lat * D2R)), out = [];
    for (const k in list) { const e = list[k]; if (!e || !isFinite(e[0]) || Math.abs(e[0] - NS.lat) > dLat || Math.abs(e[1] - NS.lon) > dLon) continue; out.push({ id: k.toUpperCase(), lat: e[0], lon: e[1], d: distNm(NS.lat, NS.lon, e[0], e[1]) }); }
    out.sort((a, b) => a.d - b.d); NS.aps = out.slice(0, 30);
  }
  function tunedNavaid(i) {
    try {
      const N = geofs.nav, U = N && (N.units || N.radios); const u = U && ((U.length >= 3 || !U[0]) ? U[i] : U[i - 1]);
      const nv = u && (u.navaid || u.station || u.selectedNavaid || u.currentNavaid || u.target || u);
      const n = nv && navNorm(nv, '', ll(nv)); if (n) return n;
    } catch (e) {}
    return null;
  }

  function updateNS() {
    const now = performance.now(); if (now - NS.t < 40) return;
    NS.t = now;
    const inst = geofs.aircraft.instance, lla = inst.llaLocation || [0, 0, 0], v = V();
    NS.lat = lla[0]; NS.lon = lla[1]; NS.hdg = num(v.heading360, num(v.heading));
    if (NS.prev && now - NS.prev.t > 200) {
      const d = distNm(NS.prev.lat, NS.prev.lon, NS.lat, NS.lon), s = (now - NS.prev.t) / 1000, gsI = d / s * 3600;
      if (gsI < 2500) {
        NS.gs = NS.gs ? NS.gs * 0.7 + gsI * 0.3 : gsI;
        if (gsI > 15) {
          const nt = brg(NS.prev.lat, NS.prev.lon, NS.lat, NS.lon), nTrk = (NS.trk + angDiff(nt, NS.trk) * 0.4 + 360) % 360;
          NS.turn = NS.turn * 0.8 + (angDiff(nTrk, NS.trk) / s) * 0.2; NS.trk = nTrk;
        }
      }
      NS.prev = { lat: NS.lat, lon: NS.lon, t: now };
    } else if (!NS.prev) { NS.prev = { lat: NS.lat, lon: NS.lon, t: now }; NS.trk = NS.hdg; }
    if (NS.gs < 15) { NS.trk = NS.hdg; NS.turn = 0; }
    NS.tas = num(v.ktas, num(v.kias) * 1.12);

    const alt = num(v.altitude), cab = Math.min(8000, Math.max(0, alt * 0.19));
    if (NS.cab.t) { const s = (now - NS.cab.t) / 1000; if (s > 0.5) { NS.cab.rate = NS.cab.rate * 0.8 + ((cab - NS.cab.alt) / s * 60) * 0.2; NS.cab.alt = cab; NS.cab.t = now; } }
    else { NS.cab.alt = cab; NS.cab.t = now; }
    if (inst.groundContact) NS.cab.ldg = Math.round(alt / 10) * 10;

    refreshNear(); refreshRunways(); if (S.showArpt) refreshAirports();

    const wps = ((geofs.flightPlan && geofs.flightPlan.waypointArray) || []).filter(w => w && isFinite(w.lat) && isFinite(w.lon));
    NS.wps = wps;
    const sig = wps.length + ':' + (wps[0] ? wps[0].lat : '');
    if (sig !== NS.planSig) { NS.planSig = sig; NS.leg = 0; let best = 1e9; wps.forEach((w, i) => { const d = distNm(NS.lat, NS.lon, w.lat, w.lon); if (d < best) { best = d; NS.leg = i; } }); }
    while (NS.leg < wps.length - 1 && distNm(NS.lat, NS.lon, wps[NS.leg].lat, wps[NS.leg].lon) < 1.5) NS.leg++;

    if (S.auto) {
      let m = 0; for (let i = NS.leg; i < wps.length; i++) m = Math.max(m, distNm(NS.lat, NS.lon, wps[i].lat, wps[i].lon));
      const r = wps.length ? (RANGES.find(x => x >= Math.max(10, m * 1.1)) || 640) : 40;
      if (r !== S.range) { S.range = r; NS.nearAt = 0; }
    }
    const vors = NS.near.filter(n => /VOR|TACAN/.test(n.type));
    NS.tuned = [tunedNavaid(1) || vors[0] || null, tunedNavaid(2) || vors[1] || null];
  }

  /* ================================================================== *
   * FUEL / FMC THRUST LIMIT / OVERHEAD MESSAGES (shared bus)
   * ================================================================== */
  let fuelAt = 0, fuelCache = null;
  function fuelData() {
    const now = performance.now(); if (now - fuelAt < 1000) return fuelCache; fuelAt = now;
    try {
      const f = JSON.parse(localStorage.getItem('gfl_fuel2') || 'null'), tg = JSON.parse(localStorage.getItem('gfl_target') || 'null');
      fuelCache = f && isFinite(f.left) && f.cap > 0 ? { left: f.left, cap: f.cap, cruise: num(f.cruise, 16000), speed: num(f.speed, 490), target: tg } : null;
    } catch (e) { fuelCache = null; }
    return fuelCache;
  }
  const kg1000 = lb => (S.fuelUnit === 'lb' ? lb / 1000 : lb * 0.45359237 / 1000).toFixed(1);

  // window.GFSBus.thrust() -> published by the FMC script; window.GFSBus.msgs -> filled by the overhead panel
  const FS = { derate: 0, assumed: null, limitPct: null, flexOn: false, seen: false };
  function scrapeFmc() {
    try {
      if (window.GFSBus && typeof window.GFSBus.thrust === 'function') return;
      const txt = (r, i) => { const c = r && r.children[i]; return c ? c.textContent.trim() : ''; };
      document.querySelectorAll('#geofs-fmc-container .fmcs, .fmc-ov .fmcs').forEach(scr => {
        const ttl = scr.querySelector('.ttl'), dts = scr.querySelectorAll('.dt');
        if (ttl && ttl.textContent.trim().indexOf('THRUST LIM') === 0 && dts.length >= 5) {
          for (let i = 0; i < 3; i++) { const c = dts[1 + i].children[0]; if (c && c.classList.contains('g')) FS.derate = i; }
          const a = parseInt(txt(dts[0], 2), 10); FS.assumed = isNaN(a) ? null : a;
          const pct = parseFloat(txt(dts[4], 0)); if (isFinite(pct)) FS.limitPct = pct;
          FS.flexOn = /FLEX ACTIVE/.test(txt(dts[4], 2)); FS.seen = true;
        } else {
          scr.querySelectorAll('.lb').forEach((lb, i) => {
            if (txt(lb, 0) !== 'THRUST') return;
            const k = ['TO', 'TO-1', 'TO-2'].indexOf(txt(dts[i], 0));
            if (k >= 0) { FS.derate = k; FS.seen = true; }
          });
        }
      });
    } catch (e) {}
  }
  setInterval(scrapeFmc, 500);

  function thrustSel(ground) {
    try {
      const b = window.GFSBus;
      let t = b && typeof b.thrust === 'function' ? b.thrust() : null;
      if (!t && FS.seen) {
        const f1 = Math.sqrt(24 / 26), f2 = Math.sqrt(22 / 26), flexOn = FS.flexOn && !!ground;
        t = { derate: FS.derate, assumed: FS.assumed, flexOn, f1, f2,
              limit: flexOn && FS.limitPct ? FS.limitPct / 100 : [1, f1, f2][FS.derate] || 1,
              flexLimit: FS.assumed !== null && FS.limitPct ? FS.limitPct / 100 : null };
      }
      if (!t) return null;
      return { derate: t.derate | 0, assumed: isFinite(t.assumed) && t.assumed !== null ? t.assumed : null, flexOn: !!t.flexOn, limit: clamp(num(t.limit, 1), 0.5, 1),
               f1: clamp(num(t.f1, Math.sqrt(24 / 26)), 0.5, 1), f2: clamp(num(t.f2, Math.sqrt(22 / 26)), 0.5, 1),
               flexLimit: t.flexLimit == null ? null : clamp(num(t.flexLimit, 1), 0.5, 1) };
    } catch (e) { return null; }
  }
  function busAnnounce(text) {
    const bus = (window.GFSBus = window.GFSBus || {}), m = (bus.msgs = bus.msgs || []);
    const t = String(text).replace(/\s*→\s*/g, ' ').replace('…', '...').trim(), last = m[m.length - 1];
    if (!t || (last && last.text === t && Date.now() - last.t < 1500)) return;
    m.push({ t: Date.now(), text: t }); if (m.length > 20) m.shift();
  }
  try {
    new MutationObserver(muts => muts.forEach(mu => mu.addedNodes.forEach(n => {
      if (n.nodeType === 1 && n.classList && n.classList.contains('oh-popup')) busAnnounce(n.textContent);
    }))).observe(document.body, { childList: true });
  } catch (e) {}
  function recentAnnounces() {
    try {
      const m = (window.GFSBus && window.GFSBus.msgs) || [], now = Date.now(), seen = {}, out = [];
      for (let i = m.length - 1; i >= 0; i--) {
        const a = m[i], txt = String(a.text).slice(0, 26);
        if (now - a.t < 8000 && !seen[txt]) { seen[txt] = 1; out.unshift(txt); }
      }
      return out;
    } catch (e) { return []; }
  }

  /* ================================================================== *
   * ENGINES / GEAR / FLAPS
   * ================================================================== */
  function engines() {
    const inst = geofs.aircraft.instance, v = V();
    const thrL = num(v.smoothThrottleLeft, num(v.smoothThrottle, num(v.throttle)));
    const thrR = num(v.smoothThrottleRight, num(v.smoothThrottle, num(v.throttle)));
    const on = !!v.enginesOn;
    return [0, 1].map(i => {
      const e = (inst.engines || [])[i]; let n1 = NaN;
      if (e && typeof e.rpm === 'number') { const max = num(e.maxRPM, num(e.definition && e.definition.maxRPM, 0)); n1 = max > 0 ? 100 * e.rpm / max : e.rpm; }
      if (!isFinite(n1) || n1 > 130) n1 = on ? 22 + 78 * (i ? thrR : thrL) : 0;
      n1 = clamp(n1, 0, 110); const run = n1 > 2;
      return { n1, n2: run ? 55 + 0.45 * n1 : 0, egt: run ? 380 + n1 / 100 * 520 : 25, ff: run ? (0.35 + n1 / 100 * 2.6) : 0, run,
               oilP: run ? 70 + n1 * 0.2 : 0, oilT: run ? 55 + n1 * 0.55 : 20, vib: run ? 0.1 + n1 * 0.003 : 0 };
    });
  }
  function gearFlaps() {
    const v = V(), inst = geofs.aircraft.instance, ctl = window.controls || {};
    const gear = clamp(num(ctl.gear && ctl.gear.position, num(v.gearPosition, 0)), 0, 1);   // 0 = down, 1 = up
    const fl = ctl.flaps || {}, max = num(fl.maxPosition, num(inst.definition && inst.definition.flapsSteps, 0)) || 1;
    return { gear, flap: clamp(num(v.flapsPosition, num(fl.position, 0)) / max, 0, 1), flapTgt: clamp(num(v.flapsTarget, num(fl.target, num(fl.position, 0))) / max, 0, 1) };
  }

  /* ================================================================== *
   * ND (navigation display)  -- drawn in a virtual pane W x PH (W = 512)
   * ================================================================== */
  function hexagon(g, x, y, s) { g.beginPath(); for (let i = 0; i < 6; i++) { const a = i * Math.PI / 3; g[i ? 'lineTo' : 'moveTo'](x + Math.cos(a) * s, y + Math.sin(a) * s); } g.closePath(); g.stroke(); }
  function navSymbol(g, n, x, y) {
    g.strokeStyle = COL.cyan; g.fillStyle = COL.cyan; g.lineWidth = 2;
    const t = n.type;
    if (/NDB/.test(t)) { g.setLineDash([2, 3]); g.beginPath(); g.arc(x, y, 6, 0, 7); g.stroke(); g.setLineDash([]); g.beginPath(); g.arc(x, y, 1.6, 0, 7); g.fill(); }
    else if (/VORTAC|TACAN/.test(t)) { hexagon(g, x, y, 7); g.beginPath(); for (let i = 0; i < 3; i++) { const a = i * 2 * Math.PI / 3 - Math.PI / 2; g.moveTo(x + Math.cos(a) * 7, y + Math.sin(a) * 7); g.lineTo(x + Math.cos(a) * 12, y + Math.sin(a) * 12); } g.stroke(); }
    else if (/VOR-DME|VORDME|DME-VOR/.test(t)) { hexagon(g, x, y, 6); g.strokeRect(x - 8, y - 8, 16, 16); }
    else if (/VOR/.test(t)) { hexagon(g, x, y, 7); g.beginPath(); g.arc(x, y, 1.6, 0, 7); g.fill(); }
    else if (/DME/.test(t)) { g.strokeRect(x - 5, y - 5, 10, 10); }
    else { g.beginPath(); g.moveTo(x, y - 6); g.lineTo(x + 5, y); g.lineTo(x, y + 6); g.lineTo(x - 5, y); g.closePath(); g.stroke(); }
  }
  function headingBug(g, r) {
    g.save(); g.strokeStyle = COL.magenta; g.lineWidth = 3; g.lineJoin = 'miter';
    g.beginPath(); g.moveTo(-15, -r - 2); g.lineTo(-15, -r - 17); g.lineTo(-6, -r - 17); g.lineTo(-6, -r - 9); g.lineTo(6, -r - 9); g.lineTo(6, -r - 17); g.lineTo(15, -r - 17); g.lineTo(15, -r - 2); g.stroke();
    g.restore();
  }
  function vorPointer(g, cx, cy, rel, len, dbl) {
    g.save(); g.translate(cx, cy); g.rotate(rel * D2R); g.strokeStyle = COL.green; g.lineWidth = 3;
    (dbl ? [-3, 3] : [0]).forEach(o => {
      g.beginPath(); g.moveTo(o, -len * 0.3); g.lineTo(o, -len); g.stroke();
      g.beginPath(); g.moveTo(o, len * 0.32); g.lineTo(o, len * 0.6); g.stroke();
    });
    g.beginPath(); g.moveTo(0, -len - 14); g.lineTo(-8, -len + 2); g.lineTo(8, -len + 2); g.closePath(); g.stroke();
    g.restore();
  }

  // vertical situation display under the map: route altitudes ahead, current altitude, V/S trend, selected altitude
  function drawVert(g, W, y0, h) {
    const v = V(), alt = num(v.altitude), vs = num(v.verticalSpeed !== undefined ? v.verticalSpeed : v.climbrate);
    const x0 = 6, x1 = W - 6, ax = x0 + 52, pw = x1 - ax - 8, range = S.range, ap = (window.geofs && geofs.autopilot) || {};
    const selAlt = ap.on && ap.values ? num(ap.values.altitude, NaN) : NaN;
    let maxAlt = Math.max(10000, alt * 1.15, isNaN(selAlt) ? 0 : selAlt);
    NS.wps.forEach(w => { maxAlt = Math.max(maxAlt, num(w.alt, 0)); });
    maxAlt = Math.ceil(maxAlt / 10000) * 10000;
    const yA = a => y0 + h - 12 - clamp(a / maxAlt, 0, 1) * (h - 24), xD = d => ax + clamp(d / range, 0, 1) * pw;

    g.save();
    g.fillStyle = '#02070a'; g.fillRect(x0, y0, x1 - x0, h);
    g.strokeStyle = COL.dgrey; g.lineWidth = 1.5; g.strokeRect(x0, y0, x1 - x0, h);
    g.beginPath(); g.rect(x0 + 1, y0 + 1, x1 - x0 - 2, h - 2); g.clip();
    g.setLineDash([3, 5]); g.strokeStyle = 'rgba(154,163,173,.5)'; g.lineWidth = 1;
    for (let a = 0; a <= maxAlt; a += (maxAlt > 30000 ? 20000 : 10000)) {
      g.beginPath(); g.moveTo(ax - 4, yA(a)); g.lineTo(x1 - 4, yA(a)); g.stroke();
      T(g, a === 0 ? '0' : String(a / 1000), ax - 8, yA(a) + 4, 12, COL.cyan, 'right');
    }
    g.setLineDash([]);
    for (let d = 0; d <= range; d += range / 4) {      // distance ticks
      g.strokeStyle = COL.dgrey; g.beginPath(); g.moveTo(xD(d), y0 + h - 12); g.lineTo(xD(d), y0 + h - 7); g.stroke();
    }
    // selected altitude
    if (!isNaN(selAlt)) { g.strokeStyle = COL.cyan; g.lineWidth = 1.5; g.setLineDash([6, 4]); g.beginPath(); g.moveTo(ax, yA(selAlt)); g.lineTo(x1 - 4, yA(selAlt)); g.stroke(); g.setLineDash([]); }
    // planned path
    const wps = NS.wps, gsx = NS.gs > 30 ? NS.gs : 250;
    if (wps.length && NS.leg < wps.length) {
      g.strokeStyle = COL.magenta; g.lineWidth = 2.5; g.beginPath(); g.moveTo(ax, yA(alt));
      let cum = 0, px = NS.lat, py = NS.lon, last = alt;
      for (let i = NS.leg; i < wps.length; i++) {
        cum += distNm(px, py, wps[i].lat, wps[i].lon); px = wps[i].lat; py = wps[i].lon;
        const wa = num(wps[i].alt, 0); if (wa > 0) last = wa;
        if (cum > range * 1.02) { g.lineTo(xD(range), yA(last)); break; }
        g.lineTo(xD(cum), yA(last));
        g.save(); g.strokeStyle = COL.magenta; g.fillStyle = '#000'; g.lineWidth = 1.5; g.beginPath(); g.arc(xD(cum), yA(last), 3, 0, 7); g.fill(); g.stroke(); g.restore();
      }
      g.stroke();
    }
    // V/S trend line
    if (NS.gs > 30) {
      const dd = range * 0.35, tmin = dd / gsx * 60, pa = clamp(alt + vs * tmin, 0, maxAlt);
      g.strokeStyle = COL.green; g.lineWidth = 2; g.beginPath(); g.moveTo(ax, yA(alt)); g.lineTo(xD(dd), yA(pa)); g.stroke();
    }
    // own-ship
    g.fillStyle = COL.white; g.beginPath(); g.moveTo(ax + 1, yA(alt)); g.lineTo(ax - 11, yA(alt) - 6); g.lineTo(ax - 7, yA(alt)); g.lineTo(ax - 11, yA(alt) + 6); g.closePath(); g.fill();
    g.restore();
    T(g, 'VERT', x0 + 6, y0 + 15, 13, COL.white);
    T(g, String(Math.round(alt)) + ' FT', x1 - 6, y0 + 15, 13, COL.green, 'right', 600);
  }

  function drawND(g, W, PH) {
    updateNS();
    const PRO = 124, cx = W / 2, cy = PH - PRO - 66, r = Math.max(150, Math.min(400, cy - 92)), range = S.range, ppn = r / range;
    const ref = S.ndMode === 'trk' ? NS.trk : NS.hdg, h = ref * D2R;
    const P = (lat, lon) => {
      const dN = (lat - NS.lat) * 60, dE = (lon - NS.lon) * 60 * Math.cos(NS.lat * D2R);
      return [cx + (dE * Math.cos(h) - dN * Math.sin(h)) * ppn, cy - (dE * Math.sin(h) + dN * Math.cos(h)) * ppn];
    };

    g.strokeStyle = COL.grey; g.lineWidth = 2; g.setLineDash([7, 9]);
    g.beginPath(); g.arc(cx, cy, r * 0.5, Math.PI * 1.08, Math.PI * 1.92); g.stroke(); g.setLineDash([]);
    T(g, String(range / 2), cx - 6, cy - r * 0.5 - 6, 20, COL.white, 'right');

    g.save(); g.beginPath(); g.rect(0, 70, W, cy + 8 - 70); g.clip(); g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.clip();
    g.strokeStyle = COL.white; g.lineWidth = 3;
    NS.rw.forEach(rw => {
      let a = P(rw.a[0], rw.a[1]), b = P(rw.b[0], rw.b[1]);
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (L < 8) { const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2, ux = L ? (b[0] - a[0]) / L : 0, uy = L ? (b[1] - a[1]) / L : -1; a = [mx - ux * 4, my - uy * 4]; b = [mx + ux * 4, my + uy * 4]; }
      g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
      if (range <= 40 && rw.id) T(g, rw.id, a[0] + 6, a[1] - 4, 13, COL.white);
    });
    if (S.showArpt) {
      g.lineWidth = 2;
      NS.aps.forEach((a, i) => {
        if (a.d > range * 1.05) return; const p = P(a.lat, a.lon);
        g.strokeStyle = COL.cyan; g.beginPath(); g.arc(p[0], p[1], 7, 0, 7); g.stroke();
        if (i < 14) T(g, a.id, p[0] + 10, p[1] + 5, 14, COL.cyan);
      });
    }
    if (S.showSta) {
      NS.near.forEach((n, i) => {
        if (n.d > range * 1.05 || /AIRPORT|RNW|FIX|WPT/.test(n.type)) return;
        const p = P(n.lat, n.lon); navSymbol(g, n, p[0], p[1]);
        if (i < 40 && n.id) T(g, n.id, p[0] + 10, p[1] + 5, 14, COL.cyan);
      });
    }
    const wps = NS.wps;
    if (wps.length) {
      g.strokeStyle = COL.magenta; g.lineWidth = 3; g.beginPath(); g.moveTo(cx, cy);
      for (let i = NS.leg; i < wps.length; i++) { const p = P(wps[i].lat, wps[i].lon); g.lineTo(p[0], p[1]); }
      g.stroke();
      if (S.showWpt) for (let i = NS.leg; i < wps.length; i++) {
        const w = wps[i], p = P(w.lat, w.lon);
        g.strokeStyle = i === NS.leg ? COL.magenta : COL.white; g.fillStyle = g.strokeStyle; g.lineWidth = 2;
        g.beginPath(); g.moveTo(p[0], p[1] - 9); g.lineTo(p[0] + 5, p[1]); g.lineTo(p[0], p[1] + 9); g.lineTo(p[0] - 5, p[1]); g.closePath(); if (i === NS.leg) g.fill(); else g.stroke();
        const nm = String(w.ident || w.id || w.name || ''); if (nm && nm !== 'FIX') T(g, nm, p[0] + 10, p[1] - 6, 15, i === NS.leg ? COL.magenta : COL.white, 'left', 600);
      }
    }
    g.restore();

    const trkRel = angDiff(NS.trk, ref);
    g.save(); g.translate(cx, cy); g.rotate(trkRel * D2R);
    g.strokeStyle = COL.white; g.lineWidth = 2; g.beginPath(); g.moveTo(0, -24); g.lineTo(0, -r); g.stroke();
    for (let k = 1; k <= 3; k++) { const y = -r * k / 4; g.beginPath(); g.moveTo(-6, y); g.lineTo(6, y); g.stroke(); }
    g.restore();
    if (Math.abs(NS.turn) > 0.15 && NS.gs > 60) {
      g.save(); g.strokeStyle = COL.green; g.lineWidth = 3; g.setLineDash([9, 7]); g.beginPath(); g.moveTo(cx, cy);
      let x = 0, y = 0; const sp = NS.gs / 3600;
      for (let t = 2; t <= 90; t += 2) { const th = (trkRel + NS.turn * t) * D2R; x += Math.sin(th) * sp * 2; y += Math.cos(th) * sp * 2; g.lineTo(cx + x * ppn, cy - y * ppn); if (Math.hypot(x, y) * ppn > r) break; }
      g.stroke(); g.restore();
    }

    [0, 1].forEach(i => {
      const n = NS.tuned[i]; if (!n) return;
      if (distNm(NS.lat, NS.lon, n.lat, n.lon) > 130) return;
      vorPointer(g, cx, cy, angDiff(brg(NS.lat, NS.lon, n.lat, n.lon), ref), r * 0.42, i === 1);
    });

    g.save(); g.translate(cx, cy); g.strokeStyle = COL.white; g.lineWidth = 2;
    g.beginPath(); g.arc(0, 0, r, -Math.PI * 0.5 - 1.45, -Math.PI * 0.5 + 1.45); g.stroke();
    for (let a = 0; a < 360; a += 5) {
      const rel = angDiff(a, ref); if (Math.abs(rel) > 83) continue;
      const rad = (rel - 90) * D2R, len = a % 10 === 0 ? 16 : 8;
      g.beginPath(); g.moveTo(Math.cos(rad) * r, Math.sin(rad) * r); g.lineTo(Math.cos(rad) * (r - len), Math.sin(rad) * (r - len)); g.stroke();
      if (a % 30 === 0) { g.save(); g.translate(Math.cos(rad) * (r - 36), Math.sin(rad) * (r - 36)); g.rotate(rel * D2R); T(g, String(a / 10), 0, 9, 25, COL.white, 'center'); g.restore(); }
    }
    const brel = angDiff(NS.apHdg(), ref);
    if (Math.abs(brel) < 83) { g.save(); g.rotate(brel * D2R); headingBug(g, r); g.restore(); }
    if (S.ndMode === 'hdg' && Math.abs(trkRel) < 83 && NS.gs > 30) {
      g.save(); g.rotate(trkRel * D2R); g.strokeStyle = COL.green; g.lineWidth = 3;
      g.beginPath(); g.moveTo(0, -r); g.lineTo(-7, -r - 11); g.lineTo(7, -r - 11); g.closePath(); g.stroke(); g.restore();
    }
    g.restore();

    g.strokeStyle = COL.white; g.lineWidth = 3; g.beginPath();
    g.moveTo(cx, cy - 26); g.lineTo(cx - 17, cy + 14); g.lineTo(cx + 17, cy + 14); g.closePath(); g.stroke();
    g.beginPath(); g.moveTo(cx, cy + 14); g.lineTo(cx, cy + 30); g.stroke();

    g.fillStyle = COL.bg; g.strokeStyle = COL.white; g.lineWidth = 2; g.fillRect(cx - 38, 8, 76, 40); g.strokeRect(cx - 38, 8, 76, 40);
    T(g, String(Math.round(ref) % 360).padStart(3, '0'), cx, 41, 34, COL.white, 'center', 600);
    T(g, S.ndMode === 'trk' ? 'TRK' : 'HDG', cx - 46, 40, 28, COL.green, 'right', 600); T(g, 'MAG', cx + 46, 40, 28, COL.green, 'left', 600);
    g.fillStyle = COL.white; g.beginPath(); g.moveTo(cx - 9, 52); g.lineTo(cx + 9, 52); g.lineTo(cx, 64); g.closePath(); g.fill();
    T(g, 'GS', 8, 28, 20, COL.white); T(g, String(Math.round(NS.gs)), 44, 28, 28, COL.white, 'left', 600);
    T(g, 'TAS', 8, 56, 17, COL.white); T(g, String(Math.round(NS.tas)), 44, 56, 24, COL.white, 'left', 600);
    if (wps[NS.leg]) {
      const w = wps[NS.leg], d = distNm(NS.lat, NS.lon, w.lat, w.lon), eta = new Date(Date.now() + (NS.gs > 30 ? d / NS.gs * 3600e3 : 0));
      const hhmm = String(eta.getUTCHours()).padStart(2, '0') + String(eta.getUTCMinutes()).padStart(2, '0');
      T(g, String(w.ident || w.id || w.name || 'WPT'), W - 8, 26, 24, COL.magenta, 'right', 600);
      T(g, hhmm + '.' + Math.floor(eta.getUTCSeconds() / 6) + 'z', W - 8, 52, 24, COL.white, 'right');
      T(g, d.toFixed(1) + 'NM', W - 8, 78, 24, COL.white, 'right');
    }
    let ly = cy - 122; [['ARPT', S.showArpt], ['WPT', S.showWpt], ['STA', S.showSta]].forEach(([s, on]) => { if (on) { T(g, s, 8, ly, 17, COL.cyan); ly += 20; } });
    [[0, 8, 'left', 'VOR L'], [1, W - 8, 'right', 'VOR R']].forEach(([i, x, al, lab]) => {
      const n = NS.tuned[i], d = n ? distNm(NS.lat, NS.lon, n.lat, n.lon) : 999, hasDme = n && /DME|VORTAC|TACAN/.test(n.type);
      T(g, lab, x, cy + 16, 22, COL.green, al, 600);
      T(g, n && d <= 130 ? n.id : '---', x, cy + 38, 22, COL.green, al, 600);
      T(g, 'DME ' + (n && hasDme && d <= 130 ? d.toFixed(1) : '---'), x, cy + 60, 22, COL.green, al, 600);
    });

    drawVert(g, W, PH - PRO + 6, PRO - 12);
  }

  /* ================================================================== *
   * EICAS  -- virtual pane W x PH (W = 512); extra height is spread between the groups
   * ================================================================== */
  function gaugeArc(g, cx, cy, r, val, max, red, fmt, marks) {
    const a0 = 135 * D2R, sw = 270 * D2R;
    const fillTo = a0 + sw * clamp(val / max, 0, 1);
    if (fillTo > a0 + 0.01) { g.fillStyle = '#5b5f64'; g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, r - 1, a0, fillTo); g.closePath(); g.fill(); }
    g.lineWidth = 3; g.strokeStyle = COL.white; g.beginPath(); g.arc(cx, cy, r, a0, a0 + sw); g.stroke();
    g.strokeStyle = COL.red; g.lineWidth = 6; g.beginPath(); g.arc(cx, cy, r, a0 + sw * red / max, a0 + sw); g.stroke();
    if (marks) {
      let lane = 0;
      marks.slice().sort((p, q) => q.v - p.v).forEach(m => {
        const a = a0 + sw * clamp(m.v / max, 0, 1), c = Math.cos(a), sn = Math.sin(a), col = m.on ? COL.green : (m.col || COL.white);
        g.strokeStyle = col; g.lineWidth = m.on ? 3 : 2; g.beginPath();
        if (m.inner) { g.moveTo(cx + c * (r - 11), cy + sn * (r - 11)); g.lineTo(cx + c * (r - 3), cy + sn * (r - 3)); g.stroke();
                       T(g, m.l, cx + c * (r - 3) - 16, cy + sn * (r - 3) + 12, 10, col, 'center', 700); }
        else { g.moveTo(cx + c * (r + 3), cy + sn * (r + 3)); g.lineTo(cx + c * (r + 10), cy + sn * (r + 10)); g.stroke();
               const lr = r + 16 + (lane++ % 2) * 9;
               T(g, m.l, cx + c * lr, cy + sn * lr + 4, 10, col, 'center', 700); }
      });
    }
    const na = a0 + sw * clamp(val / max, 0, 1);
    g.strokeStyle = val > red ? COL.red : COL.white; g.lineWidth = 4;
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(na) * (r - 2), cy + Math.sin(na) * (r - 2)); g.stroke();
    g.fillStyle = '#000'; g.strokeStyle = COL.white; g.lineWidth = 2;
    g.fillRect(cx - 6, cy - r * 0.56, r * 1.12, 28); g.strokeRect(cx - 6, cy - r * 0.56, r * 1.12, 28);
    T(g, fmt(val), cx - 6 + r * 1.12 - 5, cy - r * 0.56 + 22, 23, val > red ? COL.red : COL.white, 'right', 600);
  }

  function drawEICAS(g, W, PH) {
    const e = engines(), s = gearFlaps(), v = V(), ctl = window.controls || {}, inst = geofs.aircraft.instance, fu = fuelData();
    updateNS();
    const dy = Math.max(0, PH - 512);
    const alt = num(v.altitude), vs = num(v.verticalSpeed !== undefined ? v.verticalSpeed : v.climbrate), ground = !!inst.groundContact;

    // ---- top group: TAT, thrust mode, N1, EGT, CAS messages
    const sat = alt < 36089 ? 15 - 1.98 * alt / 1000 : -56.5, mach = clamp(NS.tas / (38.97 * Math.sqrt(sat + 273.15)), 0, 2);
    const tat = (sat + 273.15) * (1 + 0.19 * mach * mach) - 273.15;
    T(g, 'TAT', 8, 24, 19, COL.cyan); T(g, (tat >= 0 ? '+' : '') + Math.round(tat) + 'c', 52, 24, 21, COL.green, 'left', 600);
    let mode = ground ? ['TO', 104.5] : (vs > 500 ? ['CLB', 96.0] : ['CRZ', 92.0]);
    const th = thrustSel(ground);
    if (th && mode[0] !== 'CRZ') {
      const dto = ground && th.flexOn && th.assumed !== null;
      mode = [(dto ? 'D-' : '') + mode[0] + (th.derate > 0 ? '-' + th.derate : ''), mode[1] * th.limit];
      if (dto) T(g, th.assumed + 'c', 198, 24, 21, COL.green, 'left', 600);
    }
    T(g, mode[0], 156, 24, 22, COL.green, 'center', 600);

    const f1 = th ? th.f1 : Math.sqrt(24 / 26), f2 = th ? th.f2 : Math.sqrt(22 / 26);
    const dFac = th ? [1, f1, f2][clamp(th.derate, 0, 2)] : 1;
    const act = ground ? (th && th.flexOn && th.assumed !== null ? 'D' : ['TO', '1', '2'][th ? th.derate : 0] || 'TO') : (vs > 500 ? 'CL' : '');
    const marks = [
      { v: 104.5, l: 'TO', k: 'TO' }, { v: 104.5 * f1, l: 'D1', k: '1' }, { v: 104.5 * f2, l: 'D2', k: '2' },
      { v: 96.0 * dFac, l: 'CLB', k: 'CL', inner: true, col: COL.cyan }];
    if (th && th.assumed !== null && th.flexLimit) marks.push({ v: 104.5 * th.flexLimit, l: 'D', k: 'D', col: COL.amber });
    marks.forEach(m => { m.on = m.k === act; });
    [92, 222].forEach((x, i) => {
      T(g, mode[1].toFixed(1), x + 10, 40, 21, COL.green, 'center', 600);
      gaugeArc(g, x, 100, 46, e[i].n1, 110, 104, n => n.toFixed(1), marks);
      gaugeArc(g, x, 202, 46, e[i].egt, 1000, 930, n => String(Math.round(n)));
    });
    T(g, 'N1', 157, 156, 20, COL.cyan, 'center'); T(g, 'EGT', 157, 258, 20, COL.cyan, 'center');

    const msgs = [];
    if (fu && fu.left <= 0) { msgs.push(['FUEL PRESS ENG L+R', 'a']); msgs.push(['ENG SHUTDOWN', 'r']); }
    else if (fu && fu.left < fu.cap * 0.1) msgs.push(['FUEL QTY LOW', 'a']);
    if (s.gear > 0.01 && s.gear < 0.99 && !ground) msgs.push(['GEAR DISAGREE', 'a']);
    if (ctl.parkingBrake || v.parkingBrake) msgs.push(['PARKING BRAKE', 'a']);
    if (ctl.airbrakes && ctl.airbrakes.position > 0.05) msgs.push(['SPEEDBRAKES EXTENDED', 'a']);
    if (!e[0].run && !e[1].run && v.enginesOn === false && !(fu && fu.left <= 0)) msgs.push(['ENG SHUTDOWN', 'a']);
    if (!fu) msgs.push(['FUEL DATA NO MOD', 'a']);
    const room = Math.max(0, 8 - msgs.length);
    if (room) recentAnnounces().slice(-room).forEach(t => msgs.push([t, 'm']));
    msgs.slice(0, 8).forEach((m, i) => T(g, m[0], 300, 44 + i * 25, 21, m[1] === 'r' ? COL.red : m[1] === 'm' ? COL.white : COL.amber, 'left'));
    T(g, 'PG 1', 504, 214, 15, COL.white, 'right');

    // ---- middle group: N2 / FF / oil / vibration, GEAR, FLAPS
    g.save(); g.translate(0, dy * 0.45);
    const rows = [['N2', i => e[i].n2.toFixed(1), 282], ['FF', i => e[i].ff.toFixed(2), 304], ['OIL PRESS', i => String(Math.round(e[i].oilP)), 326],
                  ['OIL TEMP', i => String(Math.round(e[i].oilT)), 346], ['OIL QTY', i => (e[i].run ? '18' : '0'), 366], ['VIB', i => e[i].vib.toFixed(1), 388]];
    rows.forEach(([lab, f, y]) => {
      T(g, lab, 157, y, 17, COL.cyan, 'center');
      T(g, f(0), 106, y, 21, e[0].run || lab === 'VIB' ? COL.white : COL.amber, 'right', 600);
      T(g, f(1), 208, y, 21, e[1].run || lab === 'VIB' ? COL.white : COL.amber, 'left', 600);
    });
    const down = s.gear <= 0.01, transit = s.gear > 0.01 && s.gear < 0.99;
    if (down) { g.strokeStyle = COL.green; g.lineWidth = 2; g.strokeRect(330, 226, 64, 28); T(g, 'DOWN', 362, 248, 22, COL.green, 'center', 600); }
    else if (transit) { g.strokeStyle = COL.red; g.lineWidth = 2; g.strokeRect(330, 226, 64, 28); T(g, 'TRANSIT', 362, 247, 18, COL.red, 'center', 600); }
    T(g, 'GEAR', 362, 276, 18, COL.white, 'center');
    const para = (x, y) => { g.beginPath(); g.moveTo(x + 5, y); g.lineTo(x + 19, y); g.lineTo(x + 14, y + 16); g.lineTo(x, y + 16); g.closePath(); g.fill(); };
    if (down || transit) { g.fillStyle = down ? COL.orange : COL.red; para(304, 288); para(396, 288); }
    const deg = [0, 1, 5, 15, 20, 25, 30], near = f => deg.reduce((a, b) => (Math.abs(b - f * 30) < Math.abs(a - f * 30) ? b : a));
    const bx = [332, 382], top = 288, hgt = 76;
    g.strokeStyle = COL.white; g.lineWidth = 2; bx.forEach(x => g.strokeRect(x, top, 14, hgt));
    g.fillStyle = COL.green; g.globalAlpha = 0.55; bx.forEach(x => g.fillRect(x + 2, top + 2, 10, (hgt - 4) * s.flap)); g.globalAlpha = 1;
    g.fillStyle = COL.magenta; bx.forEach((x, k) => { const y = top + (hgt - 4) * s.flapTgt; g.beginPath(); g.moveTo(k ? x + 14 : x, y); g.lineTo(k ? x + 24 : x - 10, y - 5); g.lineTo(k ? x + 24 : x - 10, y + 5); g.closePath(); g.fill(); });
    g.save(); g.translate(364, top + hgt / 2); g.rotate(-Math.PI / 2); T(g, 'FLAPS', 0, 5, 17, COL.cyan, 'center'); g.restore();
    T(g, String(near(s.flapTgt)), 416, top + hgt - 6, 28, Math.abs(s.flap - s.flapTgt) > 0.01 ? COL.magenta : COL.green, 'left', 600);
    g.restore();

    // ---- bottom group: cabin pressure + fuel
    g.save(); g.translate(0, dy * 0.9);
    const cab = NS.cab, pr = h => Math.pow(1 - 6.8756e-6 * h, 5.2559), dp = Math.max(0, (pr(cab.alt) - pr(alt)) * 14.696);
    const duct = e.map(x => (x.run ? 30 : 0));
    T(g, String(duct[0]), 78, 430, 20, duct[0] ? COL.white : COL.amber, 'right', 600); T(g, 'DUCT PRESS', 150, 430, 17, COL.cyan, 'center'); T(g, String(duct[1]), 222, 430, 20, duct[1] ? COL.white : COL.amber, 'left', 600);
    T(g, 'CAB ALT', 8, 458, 15, COL.cyan); T(g, String(Math.round(cab.alt / 10) * 10), 112, 458, 20, COL.white, 'right', 600);
    T(g, 'RATE', 124, 458, 15, COL.cyan); T(g, String(Math.round(cab.rate / 10) * 10), 204, 458, 20, COL.white, 'right', 600);
    T(g, 'LDG ALT', 8, 486, 15, COL.cyan); T(g, String(cab.ldg), 112, 486, 20, COL.white, 'right', 600);
    T(g, 'ΔP', 124, 486, 15, COL.cyan); T(g, dp.toFixed(1), 204, 486, 20, COL.white, 'right', 600);
    T(g, 'AUTO', 8, 506, 12, COL.green);
    [['FWD', 228], ['AFT', 272]].forEach(([lab, x]) => {
      T(g, lab, x, 446, 13, COL.cyan, 'center');
      g.strokeStyle = COL.white; g.lineWidth = 2; g.beginPath(); g.arc(x, 476, 13, Math.PI, 0); g.stroke();
      const ang = Math.PI * (1 - clamp(0.2 + dp / 12, 0, 1)); g.beginPath(); g.moveTo(x, 476); g.lineTo(x + Math.cos(ang) * 11, 476 - Math.sin(ang) * 11); g.stroke();
      T(g, 'OP', x - 13, 494, 10, COL.white, 'center'); T(g, 'CL', x + 13, 494, 10, COL.white, 'center');
    });
    g.strokeStyle = COL.cyan; g.lineWidth = 2; g.strokeRect(300, 396, 206, 40);
    g.fillStyle = COL.bg; g.fillRect(360, 390, 86, 12); T(g, 'FUEL QTY', 403, 404, 16, COL.cyan, 'center');
    let L = '--.-', C = '--.-', R = '--.-', tot = '--.-', rem = '--.-';
    if (fu) {
      const main = 0.28 * fu.cap, c = Math.max(0, fu.left - 2 * main), m = Math.min(main, (fu.left - c) / 2);
      L = kg1000(m); C = kg1000(c); R = kg1000(m); tot = kg1000(fu.left);
      if (fu.target && isFinite(fu.target[0])) {
        const d = distNm(NS.lat, NS.lon, fu.target[0], fu.target[1]), gsx = NS.gs > 100 ? NS.gs : fu.speed;
        rem = kg1000(Math.max(0, fu.left - d / gsx * fu.cruise));
      }
    }
    const low = fu && fu.left < fu.cap * 0.1;
    [[L, 330], [C, 403], [R, 476]].forEach(([t2, x]) => T(g, t2, x, 428, 24, low ? COL.amber : COL.white, 'center', 600));
    T(g, 'TOTAL FUEL', 300, 462, 15, COL.white); T(g, tot, 440, 464, 27, low ? COL.amber : COL.green, 'right', 600);
    T(g, S.fuelUnit === 'lb' ? 'LBS X' : 'KGS X', 448, 454, 12, COL.cyan); T(g, '1000', 448, 468, 12, COL.cyan);
    T(g, 'TO REMAIN', 300, 494, 15, COL.cyan); T(g, rem, 440, 496, 25, COL.magenta, 'right', 600);
    g.restore();
  }

  /* ================================================================== *
   * SCREEN COMPOSITION  (bezel inset, glass, ND | EICAS)
   * ================================================================== */
  function pane(g, x, y, pw, ph, kind) {
    const s = pw / 512, PH = ph / s;
    g.save(); g.beginPath(); g.rect(x, y, pw, ph); g.clip();
    g.translate(x, y); g.scale(s, s);
    if (kind === 'nd') drawND(g, 512, PH); else drawEICAS(g, 512, PH);
    g.restore();
  }
  function drawScreen(g, LW, LH, content) {
    g.fillStyle = '#000'; g.fillRect(0, 0, LW, LH);
    const ins = S.inset, x0 = ins, y0 = ins, w = LW - 2 * ins, h = LH - 2 * ins;
    g.save(); rr(g, x0, y0, w, h, 10); g.clip();
    g.fillStyle = COL.bg; g.fillRect(x0, y0, w, h);
    if (content === 'nd' || content === 'eicas') {
      const pw = Math.min(w, h); pane(g, x0 + (w - pw) / 2, y0, pw, h, content);
    } else {
      const hw = w / 2;
      pane(g, x0, y0, hw, h, 'nd'); pane(g, x0 + hw, y0, hw, h, 'eicas');
      g.strokeStyle = '#1b2227'; g.lineWidth = 2; g.beginPath(); g.moveTo(x0 + hw, y0); g.lineTo(x0 + hw, y0 + h); g.stroke();
    }
    const gr = g.createLinearGradient(x0, y0, x0 + w, y0 + h);
    gr.addColorStop(0, 'rgba(255,255,255,0.05)'); gr.addColorStop(0.45, 'rgba(255,255,255,0)'); gr.addColorStop(1, 'rgba(255,255,255,0.02)');
    g.fillStyle = gr; g.fillRect(x0, y0, w, h);
    g.restore();
    g.strokeStyle = 'rgba(110,120,130,.45)'; g.lineWidth = 1.5; rr(g, x0, y0, w, h, 10); g.stroke();
  }

  const shots = {};
  function offscreen(key, w, h, LW, LH, fn) {
    let s = shots[key];
    if (!s || s.c.width !== w || s.c.height !== h) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      s = shots[key] = { c, x: c.getContext('2d'), t: 0 }; boostLines(s.x);
    }
    const now = performance.now();
    if (now - s.t > 30) {
      s.t = now;
      s.x.save(); s.x.setTransform(w / LW, 0, 0, h / LH, 0, 0);
      try { fn(s.x); S.painted++; }
      catch (e) { if (!S.err) { S.err = 1; console.error('[G787] draw failed', e); } s.c.width = w; boostLines(s.x); }
      s.x.restore();
    }
    return s.c;
  }
  function shot(content, w, h) {
    const LW = Math.round(512 * S.aspect), LH = 512;
    return offscreen('s:' + content, w, h, LW, LH, g => drawScreen(g, LW, LH, content));
  }

  /* ================================================================== *
   * (A) ALTIMETER: painted into the model's own PFD canvas
   * ================================================================== */
  const text = (x, s, px, py, size, color, align) => T(x, s, px, py, size, color, align, 600);
  const ALT_W = 220, ALT_H = 300;
  function altData() {
    const v = V(), ap = (window.geofs && geofs.autopilot) || {};
    return { alt: num(v.altitude), agl: num(v.haglFeet), vs: num(v.verticalSpeed),
             pitch: num(v.atilt), roll: num(v.aroll), selAlt: ap.on && ap.values ? num(ap.values.altitude, NaN) : NaN };
  }
  function drawAltLayer(x, w, h, d) {
    x.clearRect(0, 0, w, h);
    const topH = 18, botH = 18, tx0 = 2, tx1 = 126, ty0 = topH, ty1 = h - botH;
    const tapeH = ty1 - ty0, mid = ty0 + tapeH / 2, win = 600, ppf = tapeH / win;

    x.fillStyle = 'rgba(15,30,60,0.38)'; x.fillRect(tx0, ty0, tx1 - tx0, tapeH);
    x.save();
    x.beginPath(); x.rect(tx0, ty0, tx1 - tx0, tapeH); x.clip();
    const lo = Math.floor((d.alt - win / 2) / 20) * 20;
    for (let t = lo; t <= d.alt + win / 2 + 20; t += 20) {
      const y = mid - (t - d.alt) * ppf;
      if (t % 100 === 0) {
        x.strokeStyle = COL.white; x.lineWidth = 1.5;
        x.beginPath(); x.moveTo(tx0, y); x.lineTo(tx0 + 9, y); x.stroke();
        text(x, String(t), tx0 + 12, y + 4, 13, COL.white, 'left');
      } else {
        x.strokeStyle = COL.white; x.lineWidth = 1;
        x.beginPath(); x.arc(tx0 + 4, y, 1.8, 0, Math.PI * 2); x.stroke();
      }
    }
    if (!isNaN(d.selAlt)) {
      const by = mid - (d.selAlt - d.alt) * ppf;
      if (by > ty0 && by < ty1) {
        x.fillStyle = COL.magenta;
        x.beginPath(); x.moveTo(tx1, by); x.lineTo(tx1 - 12, by - 6); x.lineTo(tx1 - 12, by + 6); x.fill();
      }
    }
    x.restore();
    x.strokeStyle = COL.white; x.lineWidth = 1.5; x.strokeRect(tx0, ty0, tx1 - tx0, tapeH);

    const bx = 18, bw = 104, bh = 30, by0 = mid - bh / 2;
    x.fillStyle = '#000'; x.fillRect(bx, by0, bw, bh);
    x.strokeStyle = COL.white; x.lineWidth = 1.5; x.strokeRect(bx, by0, bw, bh);
    const a = Math.abs(d.alt);
    text(x, (d.alt < 0 ? '-' : '') + String(Math.floor(a / 100)).padStart(3, '0'), bx + 5, mid + 9, 27, COL.white, 'left');
    const v100 = a % 100, base = Math.floor(v100 / 20) * 20, frac = (v100 % 20) / 20, lh = 20;
    x.save();
    x.beginPath(); x.rect(bx + 58, by0 + 1, bw - 59, bh - 2); x.clip();
    for (let k = -1; k <= 2; k++) {
      const val = (((base + k * 20) % 100) + 100) % 100;
      text(x, String(val).padStart(2, '0'), bx + bw - 5, mid + 7 + (k - frac) * lh, 18, COL.white, 'right');
    }
    x.restore();
    x.fillStyle = COL.white;
    x.beginPath(); x.moveTo(bx + bw, mid); x.lineTo(bx + bw + 7, mid - 5); x.lineTo(bx + bw + 7, mid + 5); x.fill();

    x.fillStyle = '#000'; x.fillRect(tx0, 0, tx1 - tx0, topH - 2);
    x.strokeStyle = COL.dgrey; x.lineWidth = 1; x.strokeRect(tx0, 0, tx1 - tx0, topH - 2);
    text(x, isNaN(d.selAlt) ? '-----' : String(Math.round(d.selAlt)), tx1 - 4, 14, 15, isNaN(d.selAlt) ? COL.dgrey : COL.magenta, 'right');
    x.fillStyle = '#000'; x.fillRect(tx0, ty1 + 2, tx1 - tx0, botH - 2);
    if (d.agl < 2500) text(x, 'RA ' + Math.round(d.agl), tx0 + 4, h - 5, 13, d.agl < 200 ? COL.amber : COL.green, 'left');

    const vx0 = 150, vx1 = w - 2, vmid = mid, half = tapeH / 2 - 6;
    x.fillStyle = 'rgba(15,30,60,0.38)'; x.fillRect(vx0, ty0, vx1 - vx0, tapeH);
    x.strokeStyle = COL.white; x.lineWidth = 1.5; x.strokeRect(vx0, ty0, vx1 - vx0, tapeH);
    const vpos = vsv => {
      const s = Math.sign(vsv), m = Math.abs(vsv);
      const f = m <= 1000 ? m / 1000 * 0.5 : m <= 2000 ? 0.5 + (m - 1000) / 1000 * 0.35 : 0.85 + Math.min(1, (m - 2000) / 4000) * 0.15;
      return vmid - s * f * half;
    };
    [[-2000, '2'], [-1000, '1'], [0, ''], [1000, '1'], [2000, '2']].forEach(([val, lab]) => {
      const y = vpos(val);
      x.strokeStyle = COL.white; x.lineWidth = 1.2;
      x.beginPath(); x.moveTo(vx0, y); x.lineTo(vx0 + 7, y); x.stroke();
      if (lab) text(x, lab, vx0 + 11, y + 4, 12, COL.white, 'left');
    });
    const py = vpos(d.vs);
    x.strokeStyle = Math.abs(d.vs) > 3000 ? COL.amber : COL.white; x.lineWidth = 2.5;
    x.beginPath(); x.moveTo(vx1, vmid); x.lineTo(vx0 + 5, py); x.stroke();
    if (Math.abs(d.vs) >= 400) text(x, String(Math.round(Math.abs(d.vs) / 50) * 50), vx1 - 3, clamp(py + (d.vs > 0 ? -8 : 14), ty0 + 12, ty1 - 4), 12, COL.white, 'right');
  }

  let altCanvas = null;
  function getAltCanvas() {
    if (altCanvas) return altCanvas;
    const c = document.createElement('canvas');
    c.width = ALT_W * 2; c.height = ALT_H * 2;
    const x = c.getContext('2d'); x.scale(2, 2);
    return (altCanvas = { c, x });
  }
  function paintBackdrop(ctx, W, H, rx, ry, rw, rh, d) {
    if (CFG.backdrop === 'dark') {
      let col = '#000000';
      try { const p = ctx.getImageData(Math.max(0, W - 3), 3, 1, 1).data; col = 'rgb(' + p[0] + ',' + p[1] + ',' + p[2] + ')'; } catch (e) {}
      ctx.fillStyle = col; ctx.fillRect(rx, ry, rw, rh);
      return;
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(rx, ry, rw, rh); ctx.clip();
    ctx.translate(CFG.pfd.horizonX * W, CFG.pfd.horizonY * H);
    ctx.rotate(-d.roll * D2R * state.flip.adiRoll);
    ctx.translate(0, d.pitch * CFG.pfd.pxPerDeg * H * state.flip.adiPitch);
    ctx.fillStyle = '#1479d8'; ctx.fillRect(-4000, -4000, 8000, 4000);
    ctx.fillStyle = '#85601f'; ctx.fillRect(-4000, 0, 8000, 4000);
    ctx.restore();
  }
  function paintAltimeter(renderer) {
    const api = renderer && renderer.canvasAPI;
    if (!api || !api.canvas || !api.context) return;
    const ctx = api.context, W = api.canvas.width, H = api.canvas.height, R = CFG.altRect, d = altData();
    const rx = Math.round(R.x * W), ry = Math.round(R.y * H), rw = Math.round(R.w * W), rh = Math.round(R.h * H);
    const alt = getAltCanvas();
    drawAltLayer(alt.x, ALT_W, ALT_H, d);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    paintBackdrop(ctx, W, H, rx, ry, rw, rh, d);
    ctx.drawImage(alt.c, rx, ry, rw, rh);
    if (CFG.altGuide) { ctx.strokeStyle = '#ff0000'; ctx.lineWidth = 2; ctx.strokeRect(rx, ry, rw, rh); }
    ctx.restore();
  }

  /* ================================================================== *
   * 787 PFD  -- replaces the model's own PFD picture (mode "replace")
   * Layout follows the Boeing glass PFD: attitude fills the whole screen, speed tape left,
   * altitude tape + vertical speed right, bank scale and pitch ladder in the middle,
   * round heading rose at the bottom, FMA across the top.
   * ================================================================== */
  const PFD_VMO = 330;
  const pfdTrend = { k: 0, t: 0, v: 0 };
  const pfdMcpButton = id => {
    const el = document.getElementById(id);
    return !!(el && el.classList.contains('on'));
  };
  function pfdData() {
    const v = V(), ap = (window.geofs && geofs.autopilot) || {}, av = ap.values || {}, modes = ap.modes || {};
    const kias = num(v.kias), now = performance.now();
    if (now - pfdTrend.t > 200) {
      if (pfdTrend.t) { const dt = (now - pfdTrend.t) / 1000; pfdTrend.v = pfdTrend.v * 0.85 + ((kias - pfdTrend.k) / dt) * 0.15; }
      pfdTrend.k = kias; pfdTrend.t = now;
    }
    const on = !!ap.on;
    const fdSwitches = ['fd-L', 'fd-R'].map(id => document.getElementById(id)).filter(Boolean);
    const fdEnabled = fdSwitches.length ? fdSwitches.some(el => !el.classList.contains('off')) : true;
    const lnav = pfdMcpButton('btn-lnav') || pfdMcpButton('btn-nav') || !!modes.lnav;
    const flch = pfdMcpButton('btn-flch') || pfdMcpButton('btn-lvlchg');
    const vnav = pfdMcpButton('btn-vnav') || !!modes.vnav;
    const headingMode = !!(modes.heading || modes.targetHeading || pfdMcpButton('btn-hdgsel') || pfdMcpButton('btn-hdghold'));
    const altitudeMode = !!(modes.altitude || pfdMcpButton('btn-althld'));
    const verticalSpeedMode = !!(modes.verticalSpeed || pfdMcpButton('btn-vs'));
    const speedMode = !!(modes.speed || pfdMcpButton('btn-speed') ||
      (window.geofs && geofs.autothrottle && geofs.autothrottle.on));
    const hdg = ((num(v.heading360, num(v.heading)) % 360) + 360) % 360;
    return {
      kias, mach: num(v.mach), alt: num(v.altitude), agl: num(v.haglFeet), vs: num(v.verticalSpeed),
      pitch: num(v.atilt), roll: num(v.aroll), hdg,
      gs: num(v.groundSpeedKnt), tas: num(v.ktas, kias), trend: clamp(pfdTrend.v * 10, -60, 60), on,
      selSpd: num(av.speed, NaN), selAlt: num(av.altitude, NaN),
      selHdg: num(av.heading, num(av.targetHeading, NaN)),
      selVs: num(av.verticalSpeed, num(av.climbRate, NaN)),
      fdEnabled, lnav, flch, vnav, headingMode, altitudeMode, verticalSpeedMode, speedMode,
      nav: lnav || /nav/i.test(String(ap.mode || ap.navMode || ''))
    };
  }

  function drawFlightDirector(g, LW, LH, d, u, cx, cy, MAG) {
    if (!d.fdEnabled) return;
    let rollError = 0, pitchTarget = 0, hasRoll = false, hasPitch = false;

    if (d.lnav && NS.wps && NS.wps.length && NS.leg < NS.wps.length) {
      const wp = NS.wps[NS.leg];
      if (wp && isFinite(wp.lat) && isFinite(wp.lon)) {
        const target = brg(NS.lat, NS.lon, wp.lat, wp.lon);
        rollError = angDiff(target, d.hdg);
        hasRoll = true;
      }
    } else if (d.headingMode && isFinite(d.selHdg)) {
      rollError = angDiff(d.selHdg, d.hdg);
      hasRoll = true;
    }

    if (d.verticalSpeedMode && isFinite(d.selVs)) {
      pitchTarget = clamp((d.selVs - d.vs) / 450, -8, 8);
      hasPitch = true;
    } else if (d.flch && isFinite(d.selSpd)) {
      // FLCH guidance: lower the nose when below selected speed; raise it when above.
      pitchTarget = clamp((d.kias - d.selSpd) * 0.18, -8, 8);
      hasPitch = true;
    } else if ((d.altitudeMode || d.vnav) && isFinite(d.selAlt)) {
      pitchTarget = clamp((d.selAlt - d.alt) / 350, -7, 7) - clamp(d.vs / 1200, -2, 2);
      hasPitch = true;
    } else if (d.speedMode && isFinite(d.selSpd) && !d.altitudeMode && !d.verticalSpeedMode) {
      pitchTarget = clamp((d.kias - d.selSpd) * 0.18, -8, 8);
      hasPitch = true;
    }

    if (!hasRoll && !hasPitch) return;
    const targetBank = hasRoll ? clamp(rollError * 0.65, -25, 25) : d.roll;
    const x = cx + clamp((targetBank - d.roll) * 2.8, -82, 82) * u;
    const y = cy - clamp(pitchTarget - d.pitch, -10, 10) * 7 * u;

    g.save();
    g.beginPath(); g.rect(cx - LW * 0.17, LH * 0.09, LW * 0.34, LH * 0.50); g.clip();
    g.strokeStyle = MAG; g.lineWidth = 5 * u; g.lineCap = 'square';
    if (hasPitch) { g.beginPath(); g.moveTo(x - 118 * u, y); g.lineTo(x + 118 * u, y); g.stroke(); }
    if (hasRoll) { g.beginPath(); g.moveTo(x, y - 70 * u); g.lineTo(x, y + 70 * u); g.stroke(); }
    g.restore();
  }

  function drawHeadingStrip(g, LW, LH, d, u, WHITE, MAG, CYN, GRN) {
    const x0 = LW * 0.225, y0 = LH * 0.715, w = LW * 0.755, h = LH * 0.275;
    const cx = x0 + w / 2, cy = y0 + h * 0.91, radius = h * 0.82;
    const px = rel => cx + Math.sin(rel * D2R) * radius;
    const py = rel => cy - Math.cos(rel * D2R) * radius;
    g.save();
    g.fillStyle = '#020304'; g.fillRect(x0, y0, w, h);
    g.strokeStyle = '#69737d'; g.lineWidth = 2 * u; g.strokeRect(x0, y0, w, h);
    T(g, 'HDG ' + String(Math.round(d.hdg) % 360).padStart(3, '0') + '°', cx, y0 + 24 * u, 23 * u, CYN, 'center', 700);
    T(g, 'SEL HDG ' + (isFinite(d.selHdg) ? String(Math.round(d.selHdg) % 360).padStart(3, '0') : '---'), x0 + 12 * u, y0 + h - 7 * u, 17 * u, MAG, 'left', 700);

    g.strokeStyle = WHITE; g.lineWidth = 2 * u; g.beginPath(); g.arc(cx, cy, radius, Math.PI, Math.PI * 2); g.stroke();
    for (let rel = -90; rel <= 90; rel += 5) {
      const major = rel % 10 === 0, x1 = px(rel), y1 = py(rel), x2 = cx + Math.sin(rel * D2R) * (radius - (major ? 15 : 8) * u), y2 = cy - Math.cos(rel * D2R) * (radius - (major ? 15 : 8) * u);
      g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
      if (major) T(g, String((Math.round(d.hdg + rel) + 360) % 360).padStart(3, '0'), cx + Math.sin(rel * D2R) * (radius - 34 * u), cy - Math.cos(rel * D2R) * (radius - 34 * u) + 5 * u, 13 * u, WHITE, 'center', 600);
    }

    // Selected-heading bug: black triangle with a white outline on the 180-degree arc.
    if (isFinite(d.selHdg)) {
      const rel = clamp(angDiff(d.selHdg, d.hdg), -90, 90), x = px(rel), y = py(rel);
      g.fillStyle = '#000'; g.strokeStyle = WHITE; g.lineWidth = 2.5 * u;
      g.beginPath(); g.moveTo(x, y + 3 * u); g.lineTo(x - 8 * u, y - 12 * u); g.lineTo(x + 8 * u, y - 12 * u); g.closePath(); g.fill(); g.stroke();
    }

    // Track marker and flight-plan radials are relative to the aircraft's current heading.
    const tr = angDiff(NS.trk, d.hdg);
    if (Math.abs(tr) <= 90) {
      const x = px(tr), y = py(tr);
      g.strokeStyle = GRN; g.lineWidth = 3 * u; g.beginPath(); g.moveTo(x, y + 3 * u); g.lineTo(x - 8 * u, y - 12 * u); g.lineTo(x + 8 * u, y - 12 * u); g.closePath(); g.stroke();
    }
    if (S.pfdRoute && NS.wps && NS.wps.length) {
      for (let i = NS.leg; i < NS.wps.length; i++) {
        const wp = NS.wps[i]; if (!wp || !isFinite(wp.lat) || !isFinite(wp.lon)) continue;
        const rel = angDiff(brg(NS.lat, NS.lon, wp.lat, wp.lon), d.hdg);
        if (Math.abs(rel) > 90) continue;
        const x = px(rel), y = py(rel);
        g.strokeStyle = i === NS.leg ? MAG : WHITE; g.lineWidth = 2 * u;
        g.beginPath(); g.arc(x, y, i === NS.leg ? 6 * u : 4 * u, 0, Math.PI * 2); g.stroke();
      }
    }
    // Own-aircraft position is fixed at the centre of the heading arc.
    g.fillStyle = '#000'; g.strokeStyle = WHITE; g.lineWidth = 3 * u;
    g.beginPath(); g.moveTo(cx, cy - 1 * u); g.lineTo(cx - 12 * u, cy + 24 * u); g.lineTo(cx + 12 * u, cy + 24 * u); g.closePath(); g.fill(); g.stroke();

    const wp = NS.wps && NS.wps[NS.leg];
    if (wp) {
      const ident = String(wp.ident || wp.id || wp.name || 'WPT').slice(0, 8);
      const dist = distNm(NS.lat, NS.lon, wp.lat, wp.lon);
      const gs = Math.max(1, NS.gs), eta = new Date(Date.now() + dist / gs * 3600000);
      const etaText = eta.getUTCHours().toString().padStart(2, '0') + ':' + eta.getUTCMinutes().toString().padStart(2, '0') + 'Z';
      T(g, ident, x0 + w - 12 * u, y0 + 21 * u, 18 * u, MAG, 'right', 700);
      T(g, etaText + '  ' + dist.toFixed(1) + 'NM', x0 + w - 12 * u, y0 + 42 * u, 15 * u, WHITE, 'right', 600);
    }
    g.restore();
  }
  const engineClock = { running: false, startedAt: 0, carried: 0 };
  function engineRunning() {
    const v = V(), keys = Object.keys(v || {});
    return keys.some(k => /(?:engine.*(?:rpm|n1|n2)|(?:n1|n2).*engine|engineRpm)/i.test(k) && num(v[k]) > 5);
  }
  function elapsedEngineTime() {
    const on = engineRunning(), now = Date.now();
    if (on && !engineClock.running) { engineClock.running = true; engineClock.startedAt = now; }
    if (!on && engineClock.running) { engineClock.carried = 0; engineClock.running = false; engineClock.startedAt = 0; }
    return engineClock.running ? Math.max(0, Math.floor((now - engineClock.startedAt) / 1000)) : engineClock.carried;
  }
  function drawFlightInfo(g, LW, LH, u) {
    const x = LW * 0.012, y = LH * 0.055, w = LW * 0.195, h = LH * 0.56;
    g.save(); g.fillStyle = '#05080b'; g.fillRect(x, y, w, h); g.strokeStyle = '#66717b'; g.lineWidth = 2 * u; g.strokeRect(x, y, w, h);
    const blue = '#33dfff', white = '#f4f7fa';
    const rows = [
      ['FLT', S.flightNo || '---'], ['MIC', 'FLT'], ['XPDR', String(S.squawk || '----').slice(0,4)],
      ['SELCAL', S.selcal || '------'], ['REG', String(S.registration || '---').slice(0,13)]
    ];
    rows.forEach((r, i) => {
      const yy = y + (26 + i * 48) * u;
      T(g, r[0], x + 10 * u, yy, 17 * u, blue, 'left', 700);
      T(g, r[1], x + 80 * u, yy, 18 * u, white, 'left', 600);
    });
    const aoa = num(V().angleOfAttack, num(V().aoa, num(V().alpha, NaN)));
    if (isFinite(aoa)) {
      const gy = y + h - 62 * u, gx = x + w * 0.5;
      T(g, 'AOA', gx, gy - 19 * u, 15 * u, blue, 'center', 700);
      g.strokeStyle = white; g.lineWidth = 2 * u; g.beginPath(); g.moveTo(gx - 34 * u, gy); g.lineTo(gx + 34 * u, gy); g.stroke();
      const p = gx + clamp(aoa, -15, 15) / 15 * 30 * u;
      g.fillStyle = '#000'; g.strokeStyle = '#ffe34d'; g.beginPath(); g.arc(p, gy, 6 * u, 0, Math.PI * 2); g.fill(); g.stroke();
      T(g, aoa.toFixed(1) + '°', gx, gy + 24 * u, 15 * u, white, 'center', 600);
    }
    const stripY = LH * 0.625, stripH = LH * 0.075;
    g.fillStyle = '#05080b'; g.fillRect(x, stripY, w, stripH); g.strokeStyle = '#66717b'; g.strokeRect(x, stripY, w, stripH);
    const now = new Date(), utc = now.getUTCHours().toString().padStart(2,'0') + ':' + now.getUTCMinutes().toString().padStart(2,'0') + ':' + now.getUTCSeconds().toString().padStart(2,'0') + 'Z';
    const date = now.getUTCDate().toString().padStart(2,'0') + ' ' + ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'][now.getUTCMonth()] + ' ' + String(now.getUTCFullYear()).slice(-2);
    const sec = elapsedEngineTime(), elapsed = [Math.floor(sec/3600), Math.floor(sec%3600/60), sec%60].map(n=>String(n).padStart(2,'0')).join(':');
    T(g, 'UTC ' + utc, x + 7*u, stripY + 22*u, 14*u, blue, 'left', 700);
    T(g, date + '   ELAPSED ' + elapsed, x + 7*u, stripY + 48*u, 13*u, white, 'left', 600);
    g.restore();
  }
  function drawPFD(g, LW, LH) {
    try { updateNS(); } catch (e) {}
    const d = pfdData(), u = LH / 1000, cx = LW * 0.475, cy = LH * 0.37, ppd = LH * 0.0108;
    const WHITE = '#f4f7fa', MAG = '#ff4fe0', GRN = '#2dff5e', CYN = '#33e6ff', AMB = '#ffb000';
    // GeoFS has already rendered its native attitude indicator underneath this transparent overlay.
    // Keep the native pitch ladder, horizon, bank scale, aircraft symbol and G/S-LOC cues intact.
    drawFlightDirector(g, LW, LH, d, u, cx, cy, MAG);
    if (d.fdEnabled) T(g, 'FLT DIR', cx, LH * 0.115, LH * 0.032, GRN, 'center', 700);

    // ---- common tape geometry
    const tY0 = LH * 0.15, tY1 = LH * 0.60, tH = tY1 - tY0, mid = (tY0 + tY1) / 2;
    const panelBg = 'rgba(6,10,16,.30)';

    // ---- SPEED TAPE
    const sL = LW * 0.265, sR = LW * 0.405, win = 80, ppk = tH / win;
    g.fillStyle = panelBg; g.fillRect(sL, tY0, sR - sL, tH);
    g.save(); g.beginPath(); g.rect(sL, tY0, sR - sL, tH); g.clip();
    for (let v = Math.floor((d.kias - win / 2) / 10) * 10; v <= d.kias + win / 2 + 10; v += 10) {
      if (v < 30) continue;
      const y = mid - (v - d.kias) * ppk;
      g.strokeStyle = WHITE; g.lineWidth = 2.5 * u; g.beginPath(); g.moveTo(sR, y); g.lineTo(sR - 20 * u, y); g.stroke();
      if (v % 20 === 0) T(g, String(v), sR - 30 * u, y + 12 * u, 34 * u, WHITE, 'right', 600);
    }
    const yVmo = mid - (PFD_VMO - d.kias) * ppk;           // red max-speed bar
    if (yVmo > tY0) { g.fillStyle = '#ff2a2a'; g.fillRect(sR - 12 * u, tY0, 12 * u, Math.min(yVmo, tY1) - tY0); }
    if (!isNaN(d.selSpd)) {                                // selected speed bug
      const y = clamp(mid - (d.selSpd - d.kias) * ppk, tY0 + 6 * u, tY1 - 6 * u);
      g.strokeStyle = MAG; g.lineWidth = 3 * u; g.beginPath(); g.moveTo(sR - 2 * u, y); g.lineTo(sR - 20 * u, y - 11 * u); g.lineTo(sR - 20 * u, y + 11 * u); g.closePath(); g.stroke();
    }
    if (Math.abs(d.trend) > 1.5) {                         // speed trend vector (10 s)
      const ty = mid - d.trend * ppk; g.strokeStyle = GRN; g.lineWidth = 3 * u;
      g.beginPath(); g.moveTo(sR - 6 * u, mid); g.lineTo(sR - 6 * u, ty); g.stroke();
      const dir = d.trend > 0 ? 1 : -1; g.beginPath(); g.moveTo(sR - 6 * u, ty); g.lineTo(sR - 14 * u, ty + dir * 12 * u); g.moveTo(sR - 6 * u, ty); g.lineTo(sR + 2 * u, ty + dir * 12 * u); g.stroke();
    }
    g.restore();
    // Configurable V1 / VR / V2 reference markers.
    [[S.v1, 'V1'], [S.vr, 'VR'], [S.v2, 'V2']].forEach(([raw, label]) => {
      const value = Number(raw);
      if (!isFinite(value) || value <= 0) return;
      const yy = mid - (value - d.kias) * ppk;
      if (yy < tY0 + 8 * u || yy > tY1 - 4 * u) return;
      T(g, label + ' ' + Math.round(value), sL + 5 * u, yy - 3 * u, 15 * u, GRN, 'left', 700);
    });
    g.strokeStyle = WHITE; g.lineWidth = 2.5 * u; g.strokeRect(sL, tY0, sR - sL, tH);
    const bh = LH * 0.07;
    g.fillStyle = '#000'; g.fillRect(sL, mid - bh / 2, sR - sL - 22 * u, bh); g.strokeRect(sL, mid - bh / 2, sR - sL - 22 * u, bh);
    g.fillStyle = WHITE; g.beginPath(); g.moveTo(sR - 22 * u, mid - 11 * u); g.lineTo(sR, mid); g.lineTo(sR - 22 * u, mid + 11 * u); g.closePath(); g.fill();
    T(g, String(Math.round(d.kias)).padStart(3, '0'), sR - 32 * u, mid + 22 * u, 58 * u, WHITE, 'right', 700);
    g.fillStyle = '#000'; g.fillRect(sL, tY0 - LH * 0.06, sR - sL, LH * 0.054); g.strokeRect(sL, tY0 - LH * 0.06, sR - sL, LH * 0.054);
    T(g, isNaN(d.selSpd) ? '---' : String(Math.round(d.selSpd)), sR - 10 * u, tY0 - LH * 0.06 + LH * 0.042, LH * 0.042, isNaN(d.selSpd) ? '#6a727a' : MAG, 'right', 700);
    g.fillStyle = '#000'; g.fillRect(sL, tY1 + LH * 0.012, sR - sL + LW * 0.04, LH * 0.075); g.strokeRect(sL, tY1 + LH * 0.012, sR - sL + LW * 0.04, LH * 0.075);
    T(g, 'GS ' + Math.round(d.gs) + 'KT', sL + 8 * u, tY1 + LH * 0.012 + LH * 0.031, LH * 0.028, WHITE);
    T(g, 'TAS ' + Math.round(d.tas) + 'KT', sL + 8 * u, tY1 + LH * 0.012 + LH * 0.065, LH * 0.028, WHITE);
    if (d.mach >= 0.4) T(g, 'M ' + d.mach.toFixed(3).replace(/^0/, ''), sR, tY1 + LH * 0.135, LH * 0.036, WHITE, 'right', 600);

    // ---- ALTITUDE TAPE
    const aL = LW * 0.695, aR = LW * 0.835, awin = 500, appf = tH / awin;
    g.fillStyle = panelBg; g.fillRect(aL, tY0, aR - aL, tH);
    g.save(); g.beginPath(); g.rect(aL, tY0, aR - aL, tH); g.clip();
    for (let t = Math.floor((d.alt - awin / 2) / 20) * 20; t <= d.alt + awin / 2 + 20; t += 20) {
      const y = mid - (t - d.alt) * appf;
      g.strokeStyle = WHITE;
      if (t % 100 === 0) {
        g.lineWidth = 2.5 * u; g.beginPath(); g.moveTo(aL, y); g.lineTo(aL + 20 * u, y); g.stroke();
        T(g, String(t), aL + 28 * u, y + 11 * u, 32 * u, WHITE, 'left', 600);
      } else { g.lineWidth = 2 * u; g.beginPath(); g.moveTo(aL, y); g.lineTo(aL + 9 * u, y); g.stroke(); }
    }
    if (!isNaN(d.selAlt)) {
      const y = clamp(mid - (d.selAlt - d.alt) * appf, tY0 + 6 * u, tY1 - 6 * u);
      g.strokeStyle = MAG; g.lineWidth = 3 * u; g.beginPath(); g.moveTo(aL + 2 * u, y); g.lineTo(aL + 20 * u, y - 11 * u); g.lineTo(aL + 20 * u, y + 11 * u); g.closePath(); g.stroke();
    }
    g.restore();
    g.strokeStyle = WHITE; g.lineWidth = 2.5 * u; g.strokeRect(aL, tY0, aR - aL, tH);
    const bx = aL - LW * 0.012, bw = (aR - aL) * 0.9, abh = LH * 0.078, ab0 = mid - abh / 2;
    g.fillStyle = '#000'; g.fillRect(bx, ab0, bw, abh); g.strokeRect(bx, ab0, bw, abh);
    const aa = Math.abs(d.alt);
    T(g, (d.alt < 0 ? '-' : '') + String(Math.floor(aa / 100)).padStart(3, '0'), bx + 10 * u, mid + 24 * u, 62 * u, WHITE, 'left', 700);
    const v100 = aa % 100, base = Math.floor(v100 / 20) * 20, frac = (v100 % 20) / 20, lh = LH * 0.05;
    g.save(); g.beginPath(); g.rect(bx + bw * 0.58, ab0 + 2 * u, bw * 0.42 - 3 * u, abh - 4 * u); g.clip();
    for (let k = -1; k <= 2; k++) {
      const val = (((base + k * 20) % 100) + 100) % 100;
      T(g, String(val).padStart(2, '0'), bx + bw - 8 * u, mid + 17 * u + (k - frac) * lh, 46 * u, WHITE, 'right', 700);
    }
    g.restore();
    g.fillStyle = WHITE; g.beginPath(); g.moveTo(bx, mid - 11 * u); g.lineTo(bx - 20 * u, mid); g.lineTo(bx, mid + 11 * u); g.closePath(); g.fill();
    g.fillStyle = '#000'; g.fillRect(aL, tY0 - LH * 0.06, aR - aL, LH * 0.054); g.strokeRect(aL, tY0 - LH * 0.06, aR - aL, LH * 0.054);
    T(g, isNaN(d.selAlt) ? '-----' : String(Math.round(d.selAlt)), aR - 10 * u, tY0 - LH * 0.06 + LH * 0.042, LH * 0.042, isNaN(d.selAlt) ? '#6a727a' : MAG, 'right', 700);
    if (d.agl < 2500) {
      g.fillStyle = '#000'; g.fillRect(aL, tY1 + LH * 0.025, LW * 0.105, LH * 0.045);
      T(g, 'RA ' + Math.round(d.agl), aL + 5 * u, tY1 + LH * 0.058, LH * 0.032, WHITE, 'left', 700);
    }
    T(g, 'STD', aR, tY1 + LH * 0.05, LH * 0.036, CYN, 'right', 600);

    // ---- VERTICAL SPEED
    const vL = aR, vR = LW * 0.955, half = tH / 2 - 10 * u;
    g.fillStyle = panelBg; g.fillRect(vL, tY0 + tH * 0.08, vR - vL, tH * 0.84);
    g.strokeStyle = WHITE; g.lineWidth = 2.5 * u; g.strokeRect(vL, tY0 + tH * 0.08, vR - vL, tH * 0.84);
    const vpos = vs => {
      const s = Math.sign(vs), m = Math.abs(vs);
      const f = m <= 1000 ? m / 1000 * 0.5 : m <= 2000 ? 0.5 + (m - 1000) / 1000 * 0.35 : 0.85 + Math.min(1, (m - 2000) / 4000) * 0.15;
      return mid - s * f * half * 0.84;
    };
    [[-2000, '2'], [-1000, '1'], [0, ''], [1000, '1'], [2000, '2']].forEach(([val, lab]) => {
      const y = vpos(val); g.strokeStyle = WHITE; g.lineWidth = 2.5 * u; g.beginPath(); g.moveTo(vL, y); g.lineTo(vL + 14 * u, y); g.stroke();
      if (lab) T(g, lab, vL + 24 * u, y + 11 * u, 30 * u, WHITE, 'left', 600);
    });
    const vy = vpos(d.vs);
    g.strokeStyle = Math.abs(d.vs) > 3000 ? AMB : WHITE; g.lineWidth = 4 * u; g.beginPath(); g.moveTo(vR, mid); g.lineTo(vL + 6 * u, vy); g.stroke();
    if (Math.abs(d.vs) >= 400) T(g, String(Math.round(Math.abs(d.vs) / 50) * 50), vR - 4 * u, clamp(vy + (d.vs > 0 ? -12 * u : 34 * u), tY0 + 30 * u, tY1 - 6 * u), 28 * u, Math.abs(d.vs) > 3000 ? AMB : WHITE, 'right', 600);

    // ---- lower instrument row: flight information + black heading strip
    drawFlightInfo(g, LW, LH, u);
    drawHeadingStrip(g, LW, LH, d, u, WHITE, MAG, CYN, GRN);

    // ---- FMA (autoflight mode annunciation)
    const fw = LW * 0.17, fx0 = cx - fw * 1.5, fy0 = LH * 0.004, fh = LH * 0.048;
    g.fillStyle = 'rgba(0,0,0,.6)'; g.fillRect(fx0, fy0, fw * 3, fh);
    g.strokeStyle = WHITE; g.lineWidth = 2 * u; g.strokeRect(fx0, fy0, fw * 3, fh);
    g.beginPath(); g.moveTo(fx0 + fw, fy0); g.lineTo(fx0 + fw, fy0 + fh); g.moveTo(fx0 + 2 * fw, fy0); g.lineTo(fx0 + 2 * fw, fy0 + fh); g.stroke();
    const pitchMode = d.verticalSpeedMode ? 'V/S' : d.flch ? 'FLCH' : d.vnav ? 'VNAV' : d.altitudeMode ? 'ALT' : '';
    [d.speedMode ? 'SPD' : '', d.lnav ? 'LNAV' : d.headingMode ? 'HDG SEL' : '', pitchMode].forEach((m, i) => {
      if (m) T(g, m, fx0 + fw * (i + 0.5), fy0 + fh * 0.72, LH * 0.032, GRN, 'center', 700);
    });
  }

  const pfdWarned = { v: 0 };
  function paintPFD(renderer) {
    const api = renderer && renderer.canvasAPI;
    if (!api || !api.canvas || !api.context) return false;
    const ctx = api.context, W = api.canvas.width, H = api.canvas.height;
    const LW = Math.round(1000 * S.pfdAspect), LH = 1000;
    const img = offscreen('pfd', W, H, LW, LH, g => drawPFD(g, LW, LH));
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(img, 0, 0); ctx.restore();
    return true;
  }

  const rendererNameOf = part => {
    try { return (part.renderer && part.renderer.name) || (part.rendererInstance && part.rendererInstance.definition && part.rendererInstance.definition.name) || null; } catch (e) { return null; }
  };
  function pfdParts(ac) {
    const out = [];
    const parts = (ac && ac.parts) || {};
    for (const name of Object.keys(parts)) {
      const part = parts[name];
      if (!part || name.indexOf('g787') === 0) continue;
      const rn = rendererNameOf(part);
      if (!rn) continue;
      if (CFG.pfdMatch.test(name) || CFG.pfdMatch.test(rn) || CFG.pfdMatch.test(String(part.include || '')) || state.manualPfd.indexOf(name) >= 0) out.push([name, part]);
    }
    return out;
  }
  const hooked = {};
  function hookPfdRenderers(ac) {
    const reg = window.instruments && window.instruments.renderers;
    if (!reg) return 0;
    let n = 0;
    for (const pair of pfdParts(ac)) {
      const part = pair[1], rn = rendererNameOf(part), orig = reg[rn];
      if (typeof orig !== 'function') continue;
      if (orig.__g787) { hooked[rn] = true; n++; continue; }
      const wrapper = function (r) {
        const is = aircraftIs787();
        const res = orig.apply(this, arguments);
        if (is && S.pfdMode === 'replace') { try { paintPFD(r); } catch (e) { if (!S.perr) { S.perr = 1; console.error('[G787] PFD overlay failed', e); } } }
        if (is && S.pfdMode === 'altimeter') { try { paintAltimeter(r); } catch (e) {} }
        return res;
      };
      wrapper.__g787 = true; wrapper.__orig = orig;
      reg[rn] = wrapper;
      const inst = part.rendererInstance;
      if (inst) for (const k of Object.keys(inst)) if (inst[k] === orig) inst[k] = wrapper;
      hooked[rn] = true; n++;
    }
    return n;
  }

  /* ================================================================== *
   * (B) NEW SCREENS: real glass-panel parts
   * ================================================================== */
  const slots = Object.keys(SLOT_DEFS).map(id => ({
    id, def: SLOT_DEFS[id], partName: 'g787Screen_' + id, includeKey: 'g787-include-' + id, rendererName: 'g787Renderer_' + id, cfg: null
  }));
  const contentOf = s => state.content[s.id] || s.def.content;

  function ensureRenderer(s) {
    window.instruments = window.instruments || {};
    window.instruments.renderers = window.instruments.renderers || {};
    if (window.instruments.renderers[s.rendererName]) return;
    window.instruments.renderers[s.rendererName] = function (r) {
      const api = r.canvasAPI, cv = api.canvas, cx = api.context;
      if (!aircraftIs787()) return;
      api.clear('#000000');
      cx.save(); cx.setTransform(1, 0, 0, 1, 0, 0);
      cx.drawImage(shot(contentOf(s), cv.width, cv.height), 0, 0);
      cx.restore();
    };
  }
  function findTemplate(ac) {
    const inc = (window.geofs && geofs.includes) || {};
    for (const pair of pfdParts(ac)) {
      const key = pair[1].include || (pair[1].definition && pair[1].definition.include);
      if (key && inc[key]) return inc[key];
    }
    return null;
  }
  function ensureInclude(s, ac) {
    window.geofs.includes = window.geofs.includes || {};
    if (geofs.includes[s.includeKey]) return;
    const tpl = CFG.preferNativeTemplate ? findTemplate(ac) : null;
    let item;
    if (tpl) item = JSON.parse(JSON.stringify(Array.isArray(tpl) ? tpl[0] : tpl));
    else item = {
      model: { url: CFG.fallbackModelUrl, shader: { name: 'generic', textures: { diffuse: '' } }, translucent: false, opaque: true },
      safeTransparency: false, shadows: 'SHADOWS_NONE'
    };
    item.renderer = Object.assign({}, item.renderer, { name: s.rendererName, width: CFG.texSize, height: CFG.texSize, enableTransparency: false, images: {} });
    item.animations = [{ type: 'render', value: 'geofsTime' }];
    if (item.model && item.model.url) item.model.url += (item.model.url.indexOf('?') < 0 ? '?' : '&') + 'g787=' + s.id;
    geofs.includes[s.includeKey] = [item];
    s.usedTemplate = !!tpl;
  }
  function bootstrap(ac, s) {
    const pf = pfdParts(ac).filter(p => p[1].position && p[1].position.length >= 3);
    if (!pf.length) return null;
    pf.sort((a, b) => a[1].position[0] - b[1].position[0]);
    const Lp = pf[0][1], Rp = pf[pf.length - 1][1];
    const pL = Lp.position;
    const sameParent = pf.length > 1 && Rp.parent === Lp.parent;
    const pR = sameParent ? Rp.position : [pL[0] + 0.9, pL[1], pL[2]];
    const pos = [0, 1, 2].map(i => pL[i] + s.def.t * (pR[i] - pL[i]));
    const D = Math.hypot(pR[0] - pL[0], pR[1] - pL[1], pR[2] - pL[2]);
    pos[2] += s.def.dz * D;
    const rot = (Lp.rotation || [0, 0, 0]).map(r => r / D2R);
    const sc = Lp.scale || [1, 1, 1];
    return { parent: Lp.parent || 'root', position: pos.map(r4), rotation: rot.map(r4), scale: [r4(sc[0] * s.def.kx), r4(sc[1]), r4(sc[2] * s.def.kz)] };
  }
  function effScale(s, c) { const m = state.sizeMul[s.id] || 1; return [c.scale[0] * m, c.scale[1], c.scale[2] * m]; }
  function removePart(ac, name) {
    const part = ac.parts && ac.parts[name];
    if (!part) return;
    try {
      const parent = part.object3d.getParent();
      if (parent && parent._children) { const i = parent._children.indexOf(part.object3d); if (i >= 0) parent._children.splice(i, 1); }
      part.object3d.destroy();
      if (part.rendererInstance && part.rendererInstance.destroy) part.rendererInstance.destroy();
      if (part['3dmodel'] && part['3dmodel'].destroy) part['3dmodel'].destroy();
    } catch (e) {}
    delete ac.parts[name];
  }
  function ensureScreen(ac, s) {
    if (!state.enabled[s.id]) { if (ac.parts[s.partName]) removePart(ac, s.partName); return false; }
    let cfg = state.slots[s.id];
    if (cfg && cfg.parent !== 'root' && !ac.parts[cfg.parent]) cfg = null;
    if (!cfg) cfg = bootstrap(ac, s);
    if (!cfg) return false;
    s.cfg = cfg;
    ensureRenderer(s); ensureInclude(s, ac);
    if (!ac.parts[s.partName]) {
      ac.addParts([{ name: s.partName, include: s.includeKey, parent: cfg.parent, position: cfg.position.slice(), rotation: cfg.rotation.slice(), scale: effScale(s, cfg), shadows: 'SHADOWS_NONE' }]);
    }
    return !!ac.parts[s.partName];
  }
  function applyTransform(ac, s) {
    const part = ac.parts[s.partName];
    if (!part || !part.object3d) return false;
    const o = part.object3d, c = s.cfg, sc = effScale(s, c);
    try {
      part.position = c.position.slice(); o.setInitialPosition(part.position);
      part.rotation = toRad(c.rotation); o.setInitialRotation(part.rotation);
      part.scale = sc.slice(); part.originalScale = sc.slice(); o.setInitialScale(part.scale); o.setScale(part.scale);
      if (typeof ac.placePart === 'function') ac.placePart(part);
      return true;
    } catch (e) { removePart(ac, s.partName); return false; }
  }

  let lastAc = null;
  function tick() {
    const ac = AC();
    if (!ac || !ac.parts) return;
    if (ac !== lastAc) { lastAc = ac; }
    if (!aircraftIs787()) return;
    hookPfdRenderers(ac);
    if (inCockpit()) slots.forEach(s => { try { ensureScreen(ac, s); } catch (e) {} });
  }

  /* ================================================================== *
   * COCKPIT GLOW / DIM / HALO / EXCLUSION ZONES  (from the 777 add-on)
   * ================================================================== */
  const GLSL_COMMON =
    'vec3 b7Tint(vec3 d, float lum) {\n' +
    '  float mx = max(d.r, max(d.g, d.b)), sat = mx - min(d.r, min(d.g, d.b));\n' +
    '  vec3 core = mix(u_c, vec3(1.0, 1.0, 0.82), 0.5);\n' +
    '  vec3 col = mix(u_c, core, smoothstep(0.65, 1.0, lum));\n' +
    '  return mix(col, d / max(mx, 0.001), smoothstep(0.3, 0.6, sat) * 0.7);\n' +
    '}\n';
  const GLSL_ALL = GLSL_COMMON +
    'void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {\n' +
    '  float lum = dot(material.diffuse, vec3(0.3, 0.59, 0.11));\n' +
    '  float m = smoothstep(u_t, u_t + 0.20, lum);\n' +
    '  material.emissive += b7Tint(material.diffuse, lum) * (0.35 + 0.45 * lum) * m * u_i;\n' +
    '  material.diffuse *= (1.0 - u_d);\n' +
    '  material.specular *= (1.0 - u_d);\n' +
    '}';
  const GLSL_EDGE = GLSL_COMMON +
    'void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {\n' +
    '  float lum0 = dot(material.diffuse, vec3(0.3, 0.59, 0.11));\n' +
    '  float fw = fwidth(lum0);\n' +
    '  float lum = clamp(lum0 + u_w * fw * 3.0, 0.0, 1.0);\n' +
    '  float detail = smoothstep(u_e, u_e * 4.0, fw);\n' +
    '  float m = smoothstep(u_t, u_t + 0.20, lum) * mix(u_f, 1.0, max(detail, smoothstep(0.86, 0.97, lum)));\n' +
    '  material.emissive += b7Tint(material.diffuse, lum) * (0.35 + 0.45 * lum) * m * u_i;\n' +
    '  material.diffuse *= (1.0 - u_d);\n' +
    '  material.specular *= (1.0 - u_d);\n' +
    '}';
  const GLOW = { lime: [0.70, 1.0, 0.12], amber: [1.0, 0.5, 0.1], green: [0.4, 1.0, 0.5], white: [1.0, 0.95, 0.85] };
  const ZMAX = 16;
  let ZN = [];
  try { ZN = (JSON.parse(localStorage.getItem(CFG.zoneKey) || '[]') || []).filter(z => Array.isArray(z) && z.length === 4 && z.every(isFinite)).slice(0, ZMAX); } catch (e) { ZN = []; }
  const saveZones = () => { try { localStorage.setItem(CFG.zoneKey, JSON.stringify(ZN)); } catch (e) {} };
  const GLSL_ZONES =
    'float b7Zone(vec3 p, vec4 z) {\n  if (z.w <= 0.0) return 0.0;\n  return 1.0 - smoothstep(z.w * 0.85, z.w, distance(p, z.xyz));\n}\n' +
    'float b7Excl(vec3 pEC) {\n  vec3 p = (u_e2l * vec4(pEC, 1.0)).xyz;\n  float k = 0.0;\n' +
    Array.from({ length: ZMAX }, (_, i) => '  k = max(k, b7Zone(p, u_z' + i + '));\n').join('') + '  return k;\n}\n';
  const zonify = g => g.replace(GLSL_COMMON, GLSL_COMMON + GLSL_ZONES)
    .replace('  material.emissive += ', '  float ex = b7Excl(fsInput.attributes.positionEC), keep = 1.0 - ex;\n  material.emissive += ')
    .replace('* m * u_i;', '* m * u_i * keep;')
    .replace('(1.0 - u_d);\n  material.specular *= (1.0 - u_d);', '(1.0 - u_d * keep);\n  material.specular *= (1.0 - u_d * keep);')
    .replace(/\}\s*$/, '  material.emissive += vec3(1.0, 0.0, 0.8) * ex * 0.4 * u_zs;\n}');
  let glowList = [], glowNames = null;
  function derivSupported() { try { const c = geofs.api.viewer.scene.context; return !!(c.webgl2 || c.standardDerivatives); } catch (e) { return false; } }
  function cockpitModels() {
    const inst = geofs.aircraft.instance, out = [];
    Object.keys(inst.parts || {}).forEach(k => {
      const p = inst.parts[k], m = p && p['3dmodel'] && p['3dmodel']._model;
      if (!m || !('customShader' in m)) return;
      const hit = glowNames ? glowNames.indexOf(k) !== -1 : (/cockpit|interior|ovhd|overhead|pedestal|panel|mcp|glare|ovh|roof|dash|instrument|console|flight.?deck|fcu|autopilot|cdu|quadrant/i.test(k) && !/glass|screen|pfd|nd|ecam|g787/i.test(k));
      if (hit) out.push({ name: k, m });
    });
    return out;
  }
  function sunUp() {
    try {
      const v = geofs.api.viewer, jd = v.clock.currentTime;
      const mtx = Cesium.Transforms.computeIcrfToFixedMatrix(jd) || Cesium.Transforms.computeTemeToPseudoFixedMatrix(jd);
      const sun = Cesium.Matrix3.multiplyByVector(mtx, Cesium.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(jd), new Cesium.Cartesian3());
      return Cesium.Cartesian3.dot(Cesium.Cartesian3.normalize(sun, sun), Cesium.Cartesian3.normalize(v.camera.positionWC, new Cesium.Cartesian3()));
    } catch (e) { return null; }
  }
  function cockpitDim() {
    let d = S.dim;
    if (S.dimNight) { const el = sunUp(); if (el !== null) d *= clamp((0.1 - el) / 0.25, 0, 1); }
    S.dimNow = d;
    return d;
  }
  function applyGlow() {
    if (!window.Cesium || !Cesium.CustomShader) return 0;
    const edge = S.legends && derivSupported(), zon = ZN.length > 0, dimNow = cockpitDim();
    const key = (edge ? 'edge' : 'all') + (zon ? 'Z' : '') + '6';
    let n = 0;
    glowList = [];
    cockpitModels().forEach(({ m }) => {
      glowList.push(m);
      try {
        if ((S.glow || dimNow > 0.001) && aircraftIs787()) {
          if (!m.__b787shader || m.__b787key !== key) {
            const U = Cesium.UniformType;
            const uni = { u_i: { type: U.FLOAT, value: S.glowI }, u_t: { type: U.FLOAT, value: S.cut }, u_e: { type: U.FLOAT, value: S.sens },
                          u_f: { type: U.FLOAT, value: 0.0 }, u_w: { type: U.FLOAT, value: S.thick }, u_d: { type: U.FLOAT, value: dimNow }, u_c: { type: U.VEC3, value: new Cesium.Cartesian3(...GLOW[S.glowColor]) } };
            if (zon) {
              uni.u_zs = { type: U.FLOAT, value: 0 };
              uni.u_e2l = { type: U.MAT4, value: Cesium.Matrix4.clone(Cesium.Matrix4.IDENTITY) };
              for (let i = 0; i < ZMAX; i++) uni['u_z' + i] = { type: U.VEC4, value: new Cesium.Cartesian4(1e6, 1e6, 1e6, 0) };
            }
            const txt = edge ? GLSL_EDGE : GLSL_ALL;
            m.__b787shader = new Cesium.CustomShader({ uniforms: uni, fragmentShaderText: zon ? zonify(txt) : txt });
            m.__b787key = key;
          }
          const sh = m.__b787shader;
          sh.setUniform('u_i', S.glow ? S.glowI : 0); sh.setUniform('u_d', dimNow); sh.setUniform('u_e', S.sens); sh.setUniform('u_t', S.cut); sh.setUniform('u_w', S.thick);
          sh.setUniform('u_c', new Cesium.Cartesian3(...(GLOW[S.glowColor] || GLOW.lime)));
          if (zon) {
            sh.setUniform('u_zs', S.zshow ? 1 : 0);
            for (let i = 0; i < ZMAX; i++) { const z = ZN[i] || [1e6, 1e6, 1e6, 0]; sh.setUniform('u_z' + i, new Cesium.Cartesian4(z[0], z[1], z[2], z[3])); }
          }
          if (m.customShader !== sh) m.customShader = sh;
          n++;
        } else if (m.__b787shader && m.customShader === m.__b787shader) m.customShader = undefined;
      } catch (e) { if (!S.gerr) { S.gerr = 1; console.error('[G787] glow failed', e); } }
    });
    S.glowN = n;
    return n;
  }
  let zonesHooked = false;
  function hookZones() {
    if (zonesHooked) return;
    try {
      const v = geofs.api.viewer, inv = new Cesium.Matrix4(), e2l = new Cesium.Matrix4();
      v.scene.preRender.addEventListener(() => {
        if (!ZN.length) return;
        glowList.forEach(m => {
          const sh = m.__b787shader;
          if (!sh || !m.__b787key || m.__b787key.indexOf('Z') < 0) return;
          Cesium.Matrix4.inverse(m.modelMatrix, inv); Cesium.Matrix4.multiply(inv, v.camera.inverseViewMatrix, e2l); sh.setUniform('u_e2l', e2l);
        });
      });
      zonesHooked = true;
    } catch (e) {}
  }
  function crosshairLocal(m) {
    const v = geofs.api.viewer, sc = v.scene, cam = v.camera;
    let w = null, hit = false;
    try { if (sc.pickPositionSupported) { const cv = sc.canvas; w = sc.pickPosition(new Cesium.Cartesian2(cv.clientWidth / 2, cv.clientHeight / 2)); hit = !!w; } } catch (e) { w = null; }
    if (hit && Cesium.Cartesian3.distance(w, cam.positionWC) > 4) return { far: true };
    if (!w) w = Cesium.Cartesian3.add(cam.positionWC, Cesium.Cartesian3.multiplyByScalar(cam.directionWC, S.zd, new Cesium.Cartesian3()), new Cesium.Cartesian3());
    return { p: Cesium.Matrix4.multiplyByPoint(Cesium.Matrix4.inverse(m.modelMatrix, new Cesium.Matrix4()), w, new Cesium.Cartesian3()), hit };
  }
  function zoneUi() { try { if (panel) panel.querySelector('#g7zs').checked = !!S.zshow; } catch (e) {} }
  function addZone() {
    const m = glowList[0];
    if (!m) { S.zmsg = 'no cockpit model'; return null; }
    if (ZN.length >= ZMAX) { S.zmsg = 'max ' + ZMAX + ' zones'; return null; }
    const c = crosshairLocal(m);
    if (c.far) { S.zmsg = 'aim at the seat / headset (centre of screen)'; return null; }
    const sc = Cesium.Matrix4.getScale(m.modelMatrix, new Cesium.Cartesian3()).x || 1;
    ZN.push([c.p.x, c.p.y, c.p.z, S.zr / sc]);
    saveZones(); S.zshow = true; zoneUi(); S.zmsg = 'added #' + ZN.length + (c.hit ? '' : ' (no depth pick: placed ' + S.zd + ' m ahead)');
    applyGlow(); status();
    return ZN[ZN.length - 1];
  }
  function scaleLast(f) {
    const z = ZN[ZN.length - 1];
    if (!z) { S.zmsg = 'no zone yet'; status(); return; }
    z[3] *= f; saveZones(); S.zshow = true; zoneUi(); S.zmsg = 'zone #' + ZN.length + ' radius ' + z[3].toFixed(2); applyGlow(); status();
  }
  function undoZone() { ZN.pop(); saveZones(); S.zmsg = 'removed, ' + ZN.length + ' left'; applyGlow(); status(); }
  function clearZones() { ZN.length = 0; saveZones(); S.zshow = false; zoneUi(); S.zmsg = 'cleared'; applyGlow(); status(); }

  let haloPrev = null;
  function haloTune() {
    try { const b = geofs.api.viewer.scene.postProcessStages.bloom; if (b && S.haloOn) Object.assign(b.uniforms, { sigma: 3.0 + S.thick * 1.5, delta: 1.0 + S.thick * 0.4 }); } catch (e) {}
  }
  function updateHalo() {
    try {
      const b = geofs.api.viewer.scene.postProcessStages.bloom;
      if (!b) return;
      const mode = geofs.camera && geofs.camera.currentModeName, cockpit = !mode || /cockpit/i.test(mode), el = sunUp();
      const want = S.halo && S.glow && aircraftIs787() && cockpit && el !== null && el < 0.05;
      if (want && !S.haloOn) {
        haloPrev = { en: b.enabled, u: Object.assign({}, b.uniforms) };
        Object.assign(b.uniforms, { contrast: 128, brightness: -0.28, delta: 1.0 + S.thick * 0.4, sigma: 3.0 + S.thick * 1.5, stepSize: 1.2, glowOnly: false });
        b.enabled = true; S.haloOn = true;
      } else if (!want && S.haloOn) {
        if (haloPrev) { Object.assign(b.uniforms, haloPrev.u); b.enabled = haloPrev.en; }
        S.haloOn = false;
      }
    } catch (e) {}
  }

  /* ================================================================== *
   * CUSTOMIZATION PANEL
   * ================================================================== */
  let panel = null, curSlot = slots[0];
  const pq = s => panel && panel.querySelector(s);

  function stepRange(d) {
    const i = RANGES.indexOf(S.range), j = clamp((i < 0 ? 2 : i) + d, 0, RANGES.length - 1);
    S.auto = false; S.range = RANGES[j]; NS.nearAt = 0; saveS(); syncPanel();
  }
  function setOpts(o) {
    o = o || {};
    if (o.range !== undefined) { if (o.range === 'auto' || !o.range) S.auto = true; else { S.auto = false; S.range = +o.range; } NS.nearAt = 0; }
    if (o.arpt !== undefined) S.showArpt = !!o.arpt;
    if (o.sta !== undefined) S.showSta = !!o.sta;
    if (o.wpt !== undefined) S.showWpt = !!o.wpt;
    if (o.mode) S.ndMode = o.mode === 'trk' ? 'trk' : 'hdg';
    saveS(); syncPanel();
  }
  function altNudge(which, dir) {
    const step = Number(pq('#g7step').value) || 0.005;
    if (!{ x: 1, y: 1, w: 1, h: 1 }[which]) return;
    CFG.altRect[which] = r4(clamp(CFG.altRect[which] + dir * step, 0, 1));
    state.altRect = Object.assign({}, CFG.altRect); save(); syncPanel();
  }
  function nudge(key, dir) {
    if (key[0] === 'a') return altNudge(key[1], dir);
    const ac = AC(); if (!ac || !curSlot.cfg) return;
    const step = Number(pq('#g7step').value), rstep = step * 100;
    const c = JSON.parse(JSON.stringify(curSlot.cfg));
    if (key[0] === 'p') c.position[+key[1]] = r4(c.position[+key[1]] + dir * step);
    if (key[0] === 'r') c.rotation[+key[1]] = r4(c.rotation[+key[1]] + dir * rstep);
    if (key[0] === 's') c.scale[+key[1]] = r4(c.scale[+key[1]] * (1 + dir * step * 10));
    curSlot.cfg = c; state.slots[curSlot.id] = c; save();
    applyTransform(ac, curSlot); syncPanel();
  }

  function status() {
    const el = pq('#g7st'); if (!el) return;
    const ac = AC();
    const att = slots.filter(s => ac && ac.parts && ac.parts[s.partName]).length;
    el.textContent = (aircraftIs787() ? '787 detected' : 'not a 787 (use Force)') + ' | screens ' + att + '/' + slots.filter(s => state.enabled[s.id]).length +
      ' | PFD hooks ' + Object.keys(hooked).length + ' | frames ' + S.painted + ' | range ' + (S.auto ? 'AUTO ' : '') + S.range +
      ' | navaids: ' + (S.navCount ? S.navCount + ' (' + S.navPath + ')' : 'not found') + ' | fuel mod: ' + (fuelData() ? 'ok' : 'not found') +
      ' | glow: ' + S.glowColor + ' on ' + S.glowN + ' part(s)' + (S.legends && derivSupported() ? ' legends only' : ' all bright') + (S.haloOn ? ' + halo' : '') +
      ' | dim ' + Math.round(S.dimNow * 100) + '% | zones ' + ZN.length + (S.zmsg ? ' (' + S.zmsg + ')' : '') + ' | font: ' + S.fontName;
  }
  function syncPanel() {
    if (!panel) return;
    const c = curSlot.cfg;
    pq('#g7info').textContent = c ? 'parent ' + c.parent + '\npos ' + c.position.join(', ') + '\nrot ' + c.rotation.join(', ') + '\nscale ' + c.scale.join(', ')
      : 'No transform yet (get into a 787 cockpit with PFD parts, or use g787.place())';
    pq('#g7en').checked = !!state.enabled[curSlot.id];
    pq('#g7cont').value = contentOf(curSlot);
    pq('#g7size').value = state.sizeMul[curSlot.id] || 1;
    const ar = CFG.altRect;
    pq('#g7alt').textContent = 'altimeter area  x ' + ar.x + '  y ' + ar.y + '  w ' + ar.w + '  h ' + ar.h;
    pq('#g7arpt').checked = S.showArpt; pq('#g7sta').checked = S.showSta; pq('#g7wpt').checked = S.showWpt;
    pq('#g7mode').value = S.ndMode;
  }

  const sld = (id, label, min, max, step, title) => '<label class="g7r">' + label + '<input type="range" id="' + id + '" min="' + min + '" max="' + max + '" step="' + step + '"' + (title ? ' title="' + title + '"' : '') + '></label>';
  const chk = (id, label, title) => '<label class="g7c"' + (title ? ' title="' + title + '"' : '') + '><input type="checkbox" id="' + id + '"> ' + label + '</label>';
  const nb = (label, key, dir) => '<button data-k="' + key + '" data-d="' + dir + '">' + label + '</button>';

  function buildPanel() {
    if (panel || !document.body) return;
    const st = document.createElement('style');
    st.textContent =
      '#g787panel{position:fixed;left:8px;top:8px;z-index:99999;width:268px;max-height:92vh;overflow:auto;background:rgba(10,14,18,.92);color:#dfe6ec;' +
      'font:11.5px/1.35 system-ui,Segoe UI,Arial,sans-serif;border:1px solid #2c3640;border-radius:8px;box-shadow:0 8px 28px rgba(0,0,0,.6);user-select:none}' +
      '#g787panel .g7h{display:flex;justify-content:space-between;align-items:center;padding:7px 10px;background:#161d24;border-bottom:1px solid #2c3640;border-radius:8px 8px 0 0;cursor:move;font-weight:700;letter-spacing:.08em}' +
      '#g787panel .g7h a{cursor:pointer;padding:0 6px;font-size:15px}' +
      '#g787panel #g7body{padding:6px 10px 10px}' +
      '#g787panel #g7st{color:#8fe3a0;font:10px/1.35 ui-monospace,Consolas,monospace;margin:2px 0 6px;word-break:break-word}' +
      '#g787panel details{border-top:1px solid #222c35;padding:4px 0}' +
      '#g787panel summary{cursor:pointer;font-weight:700;color:#7fd3ff;padding:2px 0;letter-spacing:.05em}' +
      '#g787panel .g7r{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:2px 0}' +
      '#g787panel .g7r input[type=range]{width:120px}' +
      '#g787panel .g7c{display:inline-block;margin:2px 8px 2px 0}' +
      '#g787panel select,#g787panel input[type=text]{background:#0b1015;color:#dfe6ec;border:1px solid #33414d;border-radius:4px;padding:1px 3px;font:inherit}' +
      '#g787panel button{background:#202a33;color:#dfe6ec;border:1px solid #3a4856;border-radius:4px;padding:2px 7px;margin:1px;cursor:pointer;font:inherit}' +
      '#g787panel button:hover{background:#2b3844}' +
      '#g787panel pre{margin:4px 0;color:#aab7c4;white-space:pre-wrap;font:10px/1.3 ui-monospace,Consolas,monospace}' +
      '#g787panel .g7n{color:#8da0b2;margin:5px 0 1px}';
    document.head.appendChild(st);

    panel = document.createElement('div');
    panel.id = 'g787panel';
    panel.innerHTML =
      '<div class="g7h" id="g7drag"><span>787 GLASS</span><span><a id="g7min" title="collapse">–</a></span></div>' +
      '<div id="g7body"><div id="g7st"></div>' +

      '<details open><summary>Displays</summary>' +
        '<div class="g7r">Screen <select id="g7slot"></select> ' + chk('g7en', 'on') + '</div>' +
        '<div class="g7r">Shows <select id="g7cont"><option value="combined">ND + EICAS</option><option value="nd">ND only</option><option value="eicas">EICAS only</option></select></div>' +
        '<div class="g7r">ND up <select id="g7mode"><option value="hdg">HDG</option><option value="trk">TRK</option></select> ' +
        '<span><button id="g7rm">RNG−</button><button id="g7rp">RNG+</button><button id="g7ra">AUTO</button></span></div>' +
        '<div>' + chk('g7arpt', 'ARPT') + chk('g7sta', 'STA') + chk('g7wpt', 'WPT') + '</div>' +
        '<div class="g7r">Fuel units <button id="g7fu"></button></div>' +
        '<div class="g7n">Pilot displays (PFD)</div>' +
        '<div class="g7r">PFD <select id="g7pfd"><option value="replace">787 PFD (replace)</option><option value="altimeter">Original + new altimeter</option><option value="off">Original only</option></select></div>' +
        sld('g7pasp', 'PFD aspect', 0.7, 2.0, 0.01, 'width/height of the PFD glass; adjust until circles look round') +
        '<div>' + chk('g7pfdroute', 'PFD flight-path cue') + chk('g7pfdwpt', 'PFD waypoints') + '</div>' +
        '<div class="g7n">Flight information shown in the grey PFD panel</div>' +
        '<div class="g7r">Flight no. <input type="text" id="g7flno" maxlength="18" style="width:145px"></div>' +
        '<div class="g7r">Squawk <input type="text" id="g7squawk" maxlength="4" style="width:100px"></div>' +
        '<div class="g7r">SELCAL <input type="text" id="g7selcal" maxlength="6" style="width:100px"></div>' +
        '<div class="g7r">V-speeds <span>V1 <input type="text" id="g7v1" maxlength="3" style="width:35px"> VR <input type="text" id="g7vr" maxlength="3" style="width:35px"> V2 <input type="text" id="g7v2" maxlength="3" style="width:35px"></span></div>' +
        '<div class="g7r">Registration <input type="text" id="g7reg" maxlength="13" style="width:145px"></div>' +
        '<div class="g7r">Departure <input type="text" id="g7dep" maxlength="12" style="width:100px"></div>' +
        '<div class="g7r">ETA Zulu <input type="text" id="g7eta" maxlength="8" placeholder="HH:MMZ" style="width:100px"></div>' +
      '</details>' +

      '<details><summary>Look</summary>' +
        sld('g7lw', 'Screen lines', 1, 3, 0.1) + sld('g7tw', 'Text weight', 0, 2, 0.1) +
        '<div class="g7r">Font <input type="text" id="g7font" placeholder="e.g. Futura Condensed" style="width:130px"></div>' +
        '<div class="g7n">Fit / bezel</div>' +
        sld('g7ins', 'Bezel inset', 0, 40, 1, 'dark border drawn inside the glass') + sld('g7asp', 'Screen aspect', 1.0, 2.2, 0.01, 'width/height of the glass; match the real slot') +
      '</details>' +

      '<details><summary>Cockpit glow</summary>' +
        '<div class="g7r">' + chk('g7glow', 'Panel glow') + '<input type="range" id="g7gi" min="0" max="3" step="0.1" style="width:90px"></div>' +
        chk('g7halo', 'Halo (night, cockpit view)') +
        '<div class="g7r">Cockpit dim <input type="range" id="g7dim" min="0" max="0.9" step="0.05" style="width:80px"> ' + chk('g7dimn', 'night') + '</div>' +
        '<div class="g7r">Colour <select id="g7gc"><option value="lime">lime</option><option value="amber">amber</option><option value="green">green</option><option value="white">white</option></select></div>' +
        sld('g7th', 'Legend thickness', 0, 3, 0.1) + sld('g7cut', 'Surface cutoff', 0.3, 0.9, 0.025, 'raise if knobs still glow, lower if thin legends are missing') +
        '<div class="g7r">' + chk('g7leg', 'Legends only') + '<input type="range" id="g7se" min="0.005" max="0.12" step="0.005" style="width:90px" title="legend sensitivity"></div>' +
        chk('g7force', 'Force on any aircraft') +
      '</details>' +

      '<details><summary>Exclude seats / headsets</summary>' +
        '<div class="g7n">Aim the screen centre at one, then:</div>' +
        '<button id="g7za">Add</button><button id="g7zu">Undo</button><button id="g7zc">Clear</button> ' + chk('g7zs', 'show') +
        sld('g7zr', 'Zone size (m)', 0.1, 2, 0.05) + sld('g7zd', 'Pick distance (m)', 0.3, 3, 0.05) +
        '<button id="g7zb">Bigger</button><button id="g7zm">Smaller</button>' +
      '</details>' +

      '<details><summary>Placement</summary>' +
        '<div class="g7r">Step <select id="g7step"><option value="0.001">fine</option><option value="0.005" selected>medium</option><option value="0.02">coarse</option></select></div>' +
        sld('g7size', 'Size (this screen)', 0.8, 1.15, 0.005, 'shrink if the glass sticks out of the slot') +
        '<div class="g7n">Move (parent frame: x right, y forward, z up)</div>' +
        nb('X−', 'p0', -1) + nb('X+', 'p0', 1) + nb('Y−', 'p1', -1) + nb('Y+', 'p1', 1) + nb('Z−', 'p2', -1) + nb('Z+', 'p2', 1) +
        '<div class="g7n">Rotate (degrees)</div>' +
        nb('R0−', 'r0', -1) + nb('R0+', 'r0', 1) + nb('R1−', 'r1', -1) + nb('R1+', 'r1', 1) + nb('R2−', 'r2', -1) + nb('R2+', 'r2', 1) +
        '<div class="g7n">Stretch</div>' + nb('W−', 's0', -1) + nb('W+', 's0', 1) + nb('H−', 's2', -1) + nb('H+', 's2', 1) +
        '<div class="g7n">Altimeter area on the PFD (red outline)</div>' +
        nb('X−', 'ax', -1) + nb('X+', 'ax', 1) + nb('Y−', 'ay', -1) + nb('Y+', 'ay', 1) + nb('W−', 'aw', -1) + nb('W+', 'aw', 1) + nb('H−', 'ah', -1) + nb('H+', 'ah', 1) +
        '<div id="g7alt" class="g7n"></div><pre id="g7info"></pre>' +
        '<button id="g7reset">Reset this screen</button><button id="g7rebuild">Rebuild</button>' +
      '</details>' +

      '<details><summary>Tools</summary><button id="g7diag">Diag</button><button id="g7scan">Scan parts</button><button id="g7hide">Hide panel</button></details>' +
      '</div>';
    document.body.appendChild(panel);

    const sel = pq('#g7slot');
    slots.forEach(s => { const o = document.createElement('option'); o.value = s.id; o.textContent = s.def.label; sel.appendChild(o); });
    sel.onchange = () => { curSlot = slots.find(s => s.id === sel.value); syncPanel(); };

    // collapse + drag
    const body = pq('#g7body'); let coll = false; try { coll = localStorage.getItem('g787-collapsed') === '1'; } catch (e) {}
    const setColl = c => { body.style.display = c ? 'none' : ''; pq('#g7min').textContent = c ? '+' : '–'; try { localStorage.setItem('g787-collapsed', c ? '1' : '0'); } catch (e) {} };
    setColl(coll);
    pq('#g7min').onclick = () => setColl(body.style.display !== 'none');
    let drag = null;
    pq('#g7drag').addEventListener('mousedown', e => { if (e.target.id === 'g7min') return; const r = panel.getBoundingClientRect(); drag = [e.clientX - r.left, e.clientY - r.top]; e.preventDefault(); });
    window.addEventListener('mouseup', () => { drag = null; });
    window.addEventListener('mousemove', e => { if (drag) { panel.style.left = (e.clientX - drag[0]) + 'px'; panel.style.top = (e.clientY - drag[1]) + 'px'; } });
    ['keydown', 'keyup', 'wheel'].forEach(t => panel.addEventListener(t, e => e.stopPropagation()));

    // values
    pq('#g7lw').value = S.lineMul; pq('#g7tw').value = S.tw; pq('#g7ins').value = S.inset; pq('#g7asp').value = S.aspect;
    pq('#g7glow').checked = S.glow; pq('#g7gi').value = S.glowI; pq('#g7halo').checked = S.halo; pq('#g7dim').value = S.dim; pq('#g7dimn').checked = S.dimNight;
    pq('#g7gc').value = S.glowColor; pq('#g7th').value = S.thick; pq('#g7cut').value = S.cut; pq('#g7leg').checked = S.legends; pq('#g7se').value = S.sens;
    pq('#g7zr').value = S.zr; pq('#g7zd').value = S.zd; pq('#g7force').checked = S.force; pq('#g7fu').textContent = S.fuelUnit.toUpperCase(); pq('#g7font').value = customFont; pq('#g7pfd').value = S.pfdMode; pq('#g7pasp').value = S.pfdAspect;
    pq('#g7pfdroute').checked = S.pfdRoute; pq('#g7pfdwpt').checked = S.pfdWpt;
    pq('#g7flno').value = S.flightNo; pq('#g7squawk').value = S.squawk; pq('#g7selcal').value = S.selcal; pq('#g7v1').value = S.v1; pq('#g7vr').value = S.vr; pq('#g7v2').value = S.v2; pq('#g7reg').value = S.registration;
    pq('#g7dep').value = S.departure; pq('#g7eta').value = S.etaZulu;

    // handlers
    const on = (id, ev, fn) => { pq(id).addEventListener(ev, fn); };
    on('#g7en', 'change', e => { state.enabled[curSlot.id] = e.target.checked; save(); tick(); });
    on('#g7cont', 'change', e => { state.content[curSlot.id] = e.target.value; save(); });
    on('#g7mode', 'change', e => { S.ndMode = e.target.value; saveS(); });
    on('#g7rm', 'click', () => stepRange(-1)); on('#g7rp', 'click', () => stepRange(1));
    on('#g7ra', 'click', () => { S.auto = !S.auto; NS.nearAt = 0; saveS(); });
    on('#g7arpt', 'change', e => { S.showArpt = e.target.checked; saveS(); });
    on('#g7sta', 'change', e => { S.showSta = e.target.checked; saveS(); });
    on('#g7wpt', 'change', e => { S.showWpt = e.target.checked; saveS(); });
    on('#g7fu', 'click', e => { S.fuelUnit = S.fuelUnit === 'kg' ? 'lb' : 'kg'; e.target.textContent = S.fuelUnit.toUpperCase(); saveS(); });
    on('#g7pfd', 'change', e => { S.pfdMode = e.target.value; saveS(); });
    on('#g7pasp', 'input', e => { S.pfdAspect = parseFloat(e.target.value); saveS(); });
    on('#g7pfdroute', 'change', e => { S.pfdRoute = e.target.checked; saveS(); });
    on('#g7pfdwpt', 'change', e => { S.pfdWpt = e.target.checked; saveS(); });
    on('#g7flno', 'change', e => { S.flightNo = e.target.value.trim(); saveS(); });
    on('#g7squawk', 'change', e => { S.squawk = e.target.value.replace(/\D/g, '').slice(0,4); saveS(); });
    on('#g7selcal', 'change', e => { S.selcal = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0,6); saveS(); });
    on('#g7v1', 'change', e => { S.v1 = e.target.value.replace(/\D/g, '').slice(0,3); saveS(); });
    on('#g7vr', 'change', e => { S.vr = e.target.value.replace(/\D/g, '').slice(0,3); saveS(); });
    on('#g7v2', 'change', e => { S.v2 = e.target.value.replace(/\D/g, '').slice(0,3); saveS(); });
    on('#g7reg', 'change', e => { S.registration = e.target.value.trim(); saveS(); });
    on('#g7dep', 'change', e => { S.departure = e.target.value.trim().toUpperCase(); saveS(); });
    on('#g7eta', 'change', e => { S.etaZulu = e.target.value.trim().toUpperCase(); saveS(); });
    on('#g7lw', 'input', e => { S.lineMul = parseFloat(e.target.value); saveS(); });
    on('#g7tw', 'input', e => { S.tw = parseFloat(e.target.value); saveS(); });
    on('#g7font', 'change', e => { customFont = e.target.value.trim(); try { localStorage.setItem('g787-font', customFont); } catch (x) {} pickFont(); status(); });
    on('#g7ins', 'input', e => { S.inset = parseFloat(e.target.value); saveS(); });
    on('#g7asp', 'input', e => { S.aspect = parseFloat(e.target.value); saveS(); });
    on('#g7glow', 'change', e => { S.glow = e.target.checked; saveS(); applyGlow(); });
    on('#g7gi', 'input', e => { S.glowI = parseFloat(e.target.value); saveS(); applyGlow(); });
    on('#g7halo', 'change', e => { S.halo = e.target.checked; saveS(); updateHalo(); });
    on('#g7dim', 'input', e => { S.dim = parseFloat(e.target.value); saveS(); applyGlow(); });
    on('#g7dimn', 'change', e => { S.dimNight = e.target.checked; saveS(); applyGlow(); });
    on('#g7gc', 'change', e => { S.glowColor = e.target.value; saveS(); applyGlow(); });
    on('#g7th', 'input', e => { S.thick = parseFloat(e.target.value); saveS(); applyGlow(); haloTune(); });
    on('#g7cut', 'input', e => { S.cut = parseFloat(e.target.value); saveS(); applyGlow(); });
    on('#g7leg', 'change', e => { S.legends = e.target.checked; saveS(); applyGlow(); });
    on('#g7se', 'input', e => { S.sens = parseFloat(e.target.value); saveS(); applyGlow(); });
    on('#g7force', 'change', e => { S.force = e.target.checked; applyGlow(); tick(); });
    on('#g7za', 'click', addZone); on('#g7zu', 'click', undoZone); on('#g7zc', 'click', clearZones);
    on('#g7zr', 'input', e => { S.zr = parseFloat(e.target.value); saveS(); });
    on('#g7zd', 'input', e => { S.zd = parseFloat(e.target.value); saveS(); });
    on('#g7zb', 'click', () => scaleLast(1.25)); on('#g7zm', 'click', () => scaleLast(0.8));
    on('#g7zs', 'change', e => { S.zshow = e.target.checked; applyGlow(); });
    on('#g7size', 'input', e => { state.sizeMul[curSlot.id] = parseFloat(e.target.value); save(); const ac = AC(); if (ac && curSlot.cfg) applyTransform(ac, curSlot); });
    panel.addEventListener('click', e => {
      const k = e.target.getAttribute && e.target.getAttribute('data-k');
      if (k) nudge(k, Number(e.target.getAttribute('data-d')));
    });
    on('#g7reset', 'click', () => { delete state.slots[curSlot.id]; delete state.sizeMul[curSlot.id]; const ac = AC(); if (ac) removePart(ac, curSlot.partName); curSlot.cfg = null; save(); tick(); syncPanel(); });
    on('#g7rebuild', 'click', () => api.rebuild());
    on('#g7diag', 'click', diag);
    on('#g7scan', 'click', () => api.scan());
    on('#g7hide', 'click', () => { panel.style.display = 'none'; });
    CFG.altGuide = false;
    syncPanel(); status();
  }
  const togglePanel = () => { if (!panel) buildPanel(); else panel.style.display = panel.style.display === 'none' ? '' : 'none'; };

  window.addEventListener('keydown', e => {
    if (e.ctrlKey && e.altKey && e.code === 'KeyC') { togglePanel(); return; }
    if (/INPUT|TEXTAREA|SELECT/.test((e.target || {}).tagName || '')) return;
    if (e.shiftKey && e.key.toLowerCase() === 'l') { S.glow = !S.glow; saveS(); applyGlow(); }
    else if (e.shiftKey && e.key.toLowerCase() === 'x') addZone();
    else if (e.shiftKey && e.key.toLowerCase() === 'z') undoZone();
    else if (e.altKey && (e.key === '[' || e.key === ']')) { stepRange(e.key === ']' ? 1 : -1); e.preventDefault(); }
  });

  function diag() {
    const ac = AC(); if (!ac) return;
    const rows = [];
    Object.keys(ac.parts || {}).forEach(n => {
      const p = ac.parts[n]; if (!p) return;
      const rn = rendererNameOf(p);
      if (rn || p.rendererInstance || p.canvasAPI) rows.push({ part: n, renderer: rn || '', hasCanvas: !!p.canvasAPI });
    });
    console.table(rows);
    log('renderers:', window.instruments && Object.keys(instruments.renderers || {}));
    log('settings', JSON.stringify(S), 'geofs.version', geofs.version, 'is787', aircraftIs787());
    log('near navaids:', NS.near.slice(0, 8), 'runways:', NS.rw.length, 'tuned:', NS.tuned);
    return rows;
  }

  /* ================================================================== *
   * BOOT + CONSOLE API
   * ================================================================== */
  let started = false, tries = 0;
  const boot = setInterval(() => {
    tries++;
    if (document.body && window.geofs && geofs.aircraft && geofs.aircraft.instance && window.instruments) {
      if (!started) {
        started = true; loadFont(); pickFont(); buildPanel(); tick(); setInterval(tick, CFG.watchMs);
        setInterval(() => { try { loadFont(); if (!REALFONT) pickFont(); applyGlow(); hookZones(); updateHalo(); status(); } catch (e) {} }, 500);
        log('v4.3.0 loaded');
      }
      clearInterval(boot);
    }
    if (tries > 7200) clearInterval(boot);
  }, 500);

  const api = window.g787 = {
    scan() {
      const ac = AC(); if (!ac) return null;
      const rows = Object.keys(ac.parts).map(n => {
        const p = ac.parts[n];
        return { name: n, parent: p.parent, renderer: rendererNameOf(p) || '', include: String(p.include || ''),
                 pos: p.position && p.position.map(r4).join(','), rot: p.rotation && p.rotation.map(v => r4(v / D2R)).join(','), scale: p.scale && p.scale.map(r4).join(',') };
      }).filter(r => r.renderer || /pfd|glass|screen|panel|display|eicas|mfd|cockpit|hud/i.test(r.name + r.include));
      console.table(rows);
      return rows;
    },
    status() {
      const ac = AC();
      return { is787: aircraftIs787(), cockpit: inCockpit(), pfdParts: ac ? pfdParts(ac).map(p => p[0]) : [], hookedRenderers: Object.keys(hooked),
               screens: slots.map(s => ({ id: s.id, enabled: !!state.enabled[s.id], content: contentOf(s), attached: !!(ac && ac.parts[s.partName]), usedNativeTemplate: !!s.usedTemplate })) };
    },
    open: togglePanel, diag,
    set: setOpts, stepRange, getRange: () => (S.auto ? 'auto' : S.range), setRange: r => setOpts({ range: r }),
    setPfd(mode) { S.pfdMode = mode; saveS(); syncPanel(); },
    setContent(id, what) { state.content[id] = what; save(); syncPanel(); },
    setFont(n, c) { customFont = n || ''; try { localStorage.setItem('g787-font', customFont); } catch (e) {} pickFont(); if (c) CONDENSE = c; return S.fontName; },
    usePfd(partName) { if (state.manualPfd.indexOf(partName) < 0) state.manualPfd.push(partName); save(); tick(); },
    place(id, position, rotation, scale, parent) {
      state.slots[id] = { parent: parent || 'root', position, rotation: rotation || [0, 0, 0], scale: scale || [1, 1, 1] };
      state.enabled[id] = true; save();
      const ac = AC(), s = slots.find(x => x.id === id); if (ac && s) { removePart(ac, s.partName); tick(); }
    },
    rebuild() { const ac = AC(); if (!ac) return; slots.forEach(s => removePart(ac, s.partName)); Object.keys(geofs.includes).filter(k => k.indexOf('g787-') === 0).forEach(k => delete geofs.includes[k]); tick(); },
    rescanNav() { navScanAt = 0; scanNav(); return S.navPath; },
    glowParts(a) { glowNames = a; applyGlow(); },
    parts() { const inst = AC(); const r = Object.keys(inst.parts || {}).filter(k => { const p = inst.parts[k]; return p && p['3dmodel'] && p['3dmodel']._model; }); const g = cockpitModels().map(x => x.name); console.table(r.map(k => ({ part: k, glowing: g.indexOf(k) !== -1 }))); return r; },
    zoneAdd: addZone, zoneScale: scaleLast, zoneUndo: undoZone, zoneClear: clearZones, zones: () => ZN.map(z => z.slice()),
    force(v) { S.force = !!v; },
    export() { const s = JSON.stringify({ state, look: PERSIST.reduce((o, k) => (o[k] = S[k], o), {}) }); console.log(s); return s; },
    import(s) { const o = JSON.parse(s); if (o.state) state = Object.assign(state, o.state); if (o.look) Object.assign(S, o.look); save(); saveS(); this.rebuild(); },
    resetAll() { state.slots = {}; state.sizeMul = {}; save(); this.rebuild(); },
    _t: { slots, state: () => state, S, NS, CFG, drawScreen, drawND, drawEICAS }
  };
})();

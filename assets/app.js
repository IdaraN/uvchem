/* UV-Chem Sensor Network - website logic.
   Talks to the instruments three ways, all through the same command text the firmware understands:
     cloud      MQTT over secure WebSocket to the cloud broker (EMQX Cloud) (topics <prefix>/<device id>/...)
     Bluetooth  Web Bluetooth, same service as the old dashboard
     USB        Web Serial, the "D,..." and "# ..." lines                                              */
(() => {
"use strict";
const SITE_VERSION = "20261202b";      // must match the ?v= in index.html; shown at the bottom of the left column

const CFG = Object.assign({ broker: "", wsPort: 8084, wsPath: "/mqtt", topicPrefix: "uvchem",
  thingspeak: { channel: "", readKey: "" }, siteName: "UV-Chem Sensor Network", labName: "" }, window.UVCHEM_CONFIG || {});
const P = CFG.topicPrefix;
const BLE_SVC = "a5f0c0de-0001-4a6b-9c3e-1f2e3d4c5b6a", BLE_DATA = "a5f0c0de-0002-4a6b-9c3e-1f2e3d4c5b6a",
      BLE_CMD = "a5f0c0de-0003-4a6b-9c3e-1f2e3d4c5b6a", BLE_STATUS = "a5f0c0de-0004-4a6b-9c3e-1f2e3d4c5b6a";
const ADC_FS = 2.048;                      // volts, ADS1220 full scale
const MAX_POINTS = 20 * 60 * 12;           // 12 min at 20 samples per second
const LS = {                               // localStorage, guarded (private windows can throw)
  get(k, d) { try { const v = localStorage.getItem("uvchem." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("uvchem." + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem("uvchem." + k); } catch {} }
};
const SS = {
  get(k) { try { return JSON.parse(sessionStorage.getItem("uvchem." + k)); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem("uvchem." + k, JSON.stringify(v)); } catch {} },
  del(k) { try { sessionStorage.removeItem("uvchem." + k); } catch {} }
};
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

document.title = CFG.siteName;
$$(".site-name").forEach(e => e.textContent = CFG.siteName);

// ===================================================================== number formatting
const PREFIX = [[1e-15, "f"], [1e-12, "p"], [1e-9, "n"], [1e-6, "µ"], [1e-3, "m"], [1, ""], [1e3, "k"], [1e6, "M"], [1e9, "G"], [1e12, "T"]];
function si(v, unit, digits = 4) {                     // 0.0000000026541 A -> ["2.654", "nA"]
  if (v == null || !isFinite(v)) return ["—", unit];
  const a = Math.abs(v);
  let p = PREFIX[0];
  for (const q of PREFIX) if (a >= q[0] * 0.9995) p = q;
  if (a === 0) p = [1e-12, "p"];
  const x = v / p[0];
  const d = Math.max(0, digits - 1 - Math.floor(Math.log10(Math.max(Math.abs(x), 1e-9))));
  return [x.toFixed(Math.min(d, 6)), p[1] + unit];
}
const siStr = (v, unit, digits) => si(v, unit, digits).join(" ");
const volts = (v, dp = 3) => v == null || !isFinite(v) ? "—" : `${v.toFixed(dp)} V`;
const minus = s => s.replace(/^-/, "−");

// ===================================================================== state
const devices = new Map();                // id -> device record
let current = null;                       // selected device id
let transport = null;                     // "cloud" | "ble" | "usb"
function dev(id) {
  if (!devices.has(id)) devices.set(id, { id, online: false, state: {}, wifi: null, ota: null, samples: [], seen: 0, log: [], tOff: null });
  return devices.get(id);
}

// ===================================================================== views and routing
const VIEWS = ["live", "history", "recordings", "control", "network", "firmware", "console"];
function route() {
  let v = location.hash.slice(1);
  if (!VIEWS.includes(v)) v = "live";
  $$(".view").forEach(s => s.hidden = s.dataset.view !== v);
  $$(".nav a").forEach(a => { if (a.dataset.view === v) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
  if (v === "history") loadHistory();
  if (v === "firmware") loadManifest();
  if (v === "recordings") { recRequestList(); renderRecordings(); }
  if (v === "console") { renderLog(true); }
  requestAnimationFrame(() => { drawLive(); drawHist(); });
}
window.addEventListener("hashchange", route);

// ===================================================================== toast and confirm
let toastT = 0;
function toast(msg, ms = 3200) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, ms);
}
function confirmBox(text, yes = "Continue") {
  const d = $("#confirmDlg");
  if (!d.showModal) return Promise.resolve(window.confirm(text));
  $("#confirmText").textContent = text; $("#confirmYes").textContent = yes;
  d.returnValue = ""; d.showModal();
  return new Promise(res => d.addEventListener("close", () => res(d.returnValue === "yes"), { once: true }));
}

// ===================================================================== cloud link (MQTT)
let client = null, liveTimer = 0;
function signedIn(on) { $("#signin").hidden = on; $("#app").hidden = !on; if (on) route(); else drawArt(); }

function cloudConnect(host, user, pass, remember) {
  const err = $("#signinError"), btn = $("#signinBtn");
  err.hidden = true; btn.classList.add("is-busy"); btn.disabled = true;
  const url = `wss://${host}:${CFG.wsPort}${CFG.wsPath}`;
  let first = true;
  const c = mqtt.connect(url, {
    username: user, password: pass, clientId: "web-" + Math.random().toString(16).slice(2, 10),
    clean: true, reconnectPeriod: 4000, connectTimeout: 12000, keepalive: 30
  });
  const fail = msg => {
    btn.classList.remove("is-busy"); btn.disabled = false;
    err.textContent = msg; err.hidden = false; c.end(true);
  };
  c.on("connect", () => {
    if (first) {
      first = false; client = c; transport = "cloud";
      btn.classList.remove("is-busy"); btn.disabled = false;
      LS.set("host", host); LS.set("user", user);
      if (remember) LS.set("pass", pass); else { LS.del("pass"); SS.set("pass", pass); }
      signedIn(true);
    }
    c.subscribe([`${P}/+/online`, `${P}/+/state`, `${P}/+/wifi`, `${P}/+/ota`, `${P}/+/data`, `${P}/+/fill`, `${P}/+/log`, `${P}/+/recl`, `${P}/+/recd`], { qos: 0 });
    setLink("Cloud connected", true);
    sendLive();
  });
  c.on("reconnect", () => setLink("Reconnecting", false));
  c.on("offline", () => setLink("Offline, retrying", false));
  c.on("error", e => {
    const m = String(e && e.message || e);
    if (first) {
      if (/auth|Bad user|5|not authori/i.test(m) && /Connection refused/i.test(m)) fail("The broker refused this username or password.");
      else fail("Could not reach the broker. Check the broker address and your internet connection.");
    } else setLink("Link error", false);
  });
  c.on("close", () => { if (first && !c.connected) { /* handled by error/timeout */ } });
  setTimeout(() => { if (first) fail("No answer from the broker after 12 s. Check the broker address."); }, 13000);
  c.on("message", onMessage);
}
function setLink(text, ok) { const l = $("#linkState"); l.textContent = text; l.classList.toggle("ok", ok); }

// ---- presence --------------------------------------------------------------------------------------
// Two facts decide "online":
//   1. the broker's own flag (topic online: "1" when the board connects, "0" = its last will, published by
//      the broker when the board vanishes ~22 s after a power cut or crash);
//   2. something FRESH heard from it. Retained messages are the broker's stored copies, possibly from hours
//      ago, so they never count as a sign of life.
// The selected instrument is being pinged, so it talks every few seconds: 20 s of silence = offline.
// Others only report once a minute: 150 s.
const pageStart = Date.now();
function presence(d) {
  if (transport !== "cloud") return d.online ? "online" : "offline";
  if (!d.brokerOnline) return "offline";
  const now = Date.now(), watched = d.id === current && d.pingedAt && now - d.pingedAt > 8000;
  if (!d.lastLive) return now - Math.max(pageStart, d.pingedAt || 0) < (d.id === current ? 20000 : 150000) ? "checking" : "offline";
  return now - d.lastLive < (watched ? 20000 : 150000) ? "online" : "offline";
}
function updatePresence(d) {
  const p = presence(d), was = d.online;
  d.online = p === "online"; d.checking = p === "checking";
  if (was && !d.online && !d.checking) addLog(d, d.brokerOnline ? "— no data from the instrument for 20 s: shown as OFFLINE (Wi-Fi or power?)"
                                                               : "— instrument went OFFLINE: the broker lost its connection (Wi-Fi, power or a restart)");
  if (!was && d.online && d.everOnline) addLog(d, "— instrument back online");
  if (d.online) d.everOnline = true;
}

function onMessage(topic, buf, packet) {
  lastMsgAt = Date.now();
  const parts = topic.split("/");
  if (parts.length !== 3 || parts[0] !== P) return;
  const d = dev(parts[1]), leaf = parts[2], s = buf.toString();
  const stored = !!(packet && packet.retain);        // a copy kept by the broker, not proof the board is alive
  if (!stored) { d.lastLive = Date.now(); d.seen = d.lastLive; }
  else if (!d.seen) d.seen = 0;
  if (leaf === "online") d.brokerOnline = s === "1";
  else if (leaf === "state") {
    try {
      const st = JSON.parse(s), prev = d.state;
      if (!stored && prev && prev.up != null && st.up != null && st.up + 5 < prev.up)
        addLog(d, `— instrument RESTARTED (reason: ${st.rr || "unknown"}) after ${uptime(prev.up)}`);
      if (!stored && prev && prev.wdrop != null && st.wdrop > prev.wdrop) addLog(d, `— instrument lost Wi-Fi (${st.wdrop}× since power-up)`);
      d.state = st;
      if (!stored) d.sessEnd = st.sess && st.rem > 0 ? Date.now() + st.rem * 1000 : null;
      if (st.crash && d.crashShown !== st.crash) { d.crashShown = st.crash; addLog(d, "# " + st.crash); }
      if (stored && st.up != null) d.storedAge = st.up;      // only for display: how long it had run when last heard
    } catch {}
  }
  else if (leaf === "wifi") { try { d.wifi = JSON.parse(s); } catch {} }
  else if (leaf === "ota") { try { d.ota = JSON.parse(s); } catch {} }
  else if (leaf === "data") { try { addBatch(d, JSON.parse(s).s); } catch {} updatePresence(d); return; }
  else if (leaf === "fill") { try { const m = JSON.parse(s); addFill(d, m.s || [], m.done); } catch {} return; }
  else if (leaf === "recd") { recChunk(d, buf); return; }
  else if (leaf === "recl") { try { d.recList = JSON.parse(s); d.recListAt = Date.now(); } catch {} renderRecordings(); return; }
  else if (leaf === "log") { addLog(d, s); if (!stored) parseStatusLine(d, s); }
  updatePresence(d);
  if (!current && (d.online || d.checking)) select(d.id);
  scheduleRender();
}
function addBatch(d, rows) {
  if (!Array.isArray(rows) || !rows.length) return;
  const last = rows[rows.length - 1][0], now = Date.now();
  // Device milliseconds -> wall clock. The samples carry the board's own clock, so a batch that arrives late
  // (Wi-Fi retry, busy network) still belongs where it was measured. tOff therefore follows the FASTEST arrival
  // seen (the true offset plus the smallest delay) and only creeps up slowly for clock drift. The old rule
  // re-anchored on any batch more than 3 s late, which shifted every later point and left a gap in the chart.
  const off = now - last;
  // A faster path pulls tOff down, but by at most 15 ms per batch: a sudden jump moved every later point
  // back in time, so the trace folded over itself or broke. Points still "ahead" of the wall clock are handled
  // by drawing the chart's right edge at the newest point (drawLive).
  const restarted = d.lastMs != null && last < d.lastMs - 5000;
  if (d.tOff == null || restarted || Math.abs(off - d.tOff) > 60000) { d.tOff = off; d.holes = []; d.lastMs = null; }
  else if (off < d.tOff) d.tOff -= Math.min(d.tOff - off, 15);
  else d.tOff += Math.min(off - d.tOff, 2);                                  // drift: at most 2 ms per batch
  // a hole since the previous batch (link stalled, or the board skipped sending while the link was backed up):
  // remember it and ask the board for the missing samples
  const first = rows[0][0];
  if (d.lastMs != null && first - d.lastMs > 600 && first - d.lastMs < 600000) addHole(d, d.lastMs, first);
  for (const [ms, pA, r] of rows) pushSample(d, ms + d.tOff, pA, r);
  d.lastMs = last; d.lastData = now;
  d.state.pA = rows[rows.length - 1][1]; d.state.r = rows[rows.length - 1][2];
  if (d.id === current) scheduleRender();
}
// The board keeps its last 10 minutes of samples; "fill <from> <to>" (board milliseconds) sends a hole's samples
// back on the topic "fill", and they are merged into the chart where they belong.
// Holes are kept in a list (board milliseconds) and asked for one at a time; a hole whose reply never comes
// is asked for again (up to 4 times), so a lost reply no longer leaves a permanent gap.
function addHole(d, from, to) {
  d.holes = d.holes || [];
  for (let a = Math.max(from, to - 600000); a < to; a += 150000)   // the board sends at most 2.5 min per request
    d.holes.push({ from: a, to: Math.min(a + 150000, to), tries: 0 });
  nextFill(d);
}
function nextFill(d) {
  if (transport !== "cloud" || !client || !client.connected || paused || !d.holes || !d.holes.length) return;
  if (d.fillUntil && Date.now() < d.fillUntil) return;                  // one request at a time
  const h = d.holes[0];
  if (h.tries >= 4 || h.to < (d.lastMs || 0) - 590000) { d.holes.shift(); return nextFill(d); }   // gone from the board
  h.tries++; d.fillUntil = Date.now() + 8000; d.fillHole = h;
  client.publish(`${P}/${d.id}/cmd`, `fill ${h.from} ${h.to}`, { qos: 1 });
}
setInterval(() => { for (const d of devices.values()) nextFill(d); }, 2000);
function addFill(d, rows, done) {
  const h = d.fillHole;
  if (done != null && h && done === h.to && !rows.length) { d.holes = (d.holes || []).filter(x => x !== h); d.fillHole = null; d.fillUntil = 0; return; }
  if (!Array.isArray(rows) || !rows.length || d.tOff == null || paused) return;
  const add = rows.map(([ms, pA, r]) => [ms + d.tOff, pA, r]);
  const out = [], a = d.samples; let i = 0, j = 0;
  while (i < a.length || j < add.length) {              // merge two time-sorted lists, dropping duplicates
    const next = j >= add.length || (i < a.length && a[i][0] <= add[j][0]) ? a[i++] : add[j++];
    if (!out.length || next[0] - out[out.length - 1][0] > 20) out.push(next);
  }
  d.samples = out.length > MAX_POINTS ? out.slice(out.length - MAX_POINTS) : out;
  const lastRow = rows[rows.length - 1][0];
  if (h && (done === h.to || lastRow >= h.to - 120)) {                        // this hole is complete
    d.holes = (d.holes || []).filter(x => x !== h); d.fillHole = null; d.fillUntil = 0;
  } else d.fillUntil = Date.now() + 3000;                  // more pieces on the way
}
function pushSample(d, t, pA, r) {
  if (paused && d.id === current) return;
  d.samples.push([t, pA, r]);
  if (d.samples.length > MAX_POINTS) d.samples.splice(0, d.samples.length - MAX_POINTS);
}

// tell the selected instrument someone is watching, so it streams every sample (it stops 60 s after the last ping)
function sendLive() {
  clearTimeout(liveTimer);
  if (transport === "cloud" && client && client.connected && current && !document.hidden) {
    const d = dev(current); if (!d.pingedAt || Date.now() - d.lastPing > 30000) d.pingedAt = Date.now();
    d.lastPing = Date.now(); client.publish(`${P}/${current}/live`, "1");
    // the instrument has no clock of its own: give it ours now and then, so recordings and history get real times
    if (!d.timeSentAt || Date.now() - d.timeSentAt > 600000) { d.timeSentAt = Date.now(); client.publish(`${P}/${current}/cmd`, `time ${Date.now()}`, { qos: 1 }); }
  }
  liveTimer = setTimeout(sendLive, 20000);
}
// Link watchdog. A laptop waking from sleep or a Wi-Fi change can leave the WebSocket open but dead for up to
// a minute. While an instrument is online and watched it sends something at least every 5 s, so silence for
// 15 s means the link is stale: reconnect at once instead of waiting for the keep-alive.
let lastMsgAt = Date.now();
function linkCheck(force) {
  if (transport !== "cloud" || !client) return;
  const d = current && devices.get(current);
  const quiet = Date.now() - lastMsgAt;
  if (force && quiet > 8000 || (client.connected && d && d.online && !document.hidden && quiet > 15000)) {
    setLink("Reconnecting", false); lastMsgAt = Date.now();
    try { client.reconnect(); } catch {}
  }
}
setInterval(() => linkCheck(false), 5000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { linkCheck(true); sendLive(); scheduleRender(); } });
window.addEventListener("online", () => linkCheck(true));

// ===================================================================== sending commands (any transport)
async function send(cmd) {
  cmd = cmd.trim(); if (!cmd) return false;
  const d = current && dev(current);
  if (d) addLog(d, "> " + cmd, true);
  try {
    if (transport === "cloud") {
      if (!client || !client.connected) throw new Error("The cloud link is down; the command was not sent.");
      if (!current) throw new Error("Pick an instrument first.");
      if (d && !d.online) toast("This instrument is offline; it will not receive the command.");
      client.publish(`${P}/${current}/cmd`, cmd, { qos: 1 });
    } else if (transport === "ble") await bleSend(cmd);
    else if (transport === "usb") await usbSend(cmd);
    else throw new Error("Not connected.");
    return true;
  } catch (e) { toast(e.message || String(e)); return false; }
}

// ===================================================================== Bluetooth
let ble = null;
async function bleConnect() {
  if (!navigator.bluetooth) { toast("This browser has no Bluetooth access. Use Chrome or Edge on a computer or Android."); return; }
  try {
    const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [BLE_SVC] }] });
    const server = await device.gatt.connect();
    const svc = await server.getPrimaryService(BLE_SVC);
    const data = await svc.getCharacteristic(BLE_DATA), cmd = await svc.getCharacteristic(BLE_CMD), st = await svc.getCharacteristic(BLE_STATUS);
    ble = { device, cmd };
    startLocal("ble", device.name || "Bluetooth instrument");
    const d = dev("local");
    data.addEventListener("characteristicvaluechanged", e => {
      const v = e.target.value; if (v.byteLength < 13) return;
      const ms = v.getUint32(0, true), pA = v.getFloat32(8, true), r = v.getUint8(12);
      if (d.tOff == null) d.tOff = Date.now() - ms;
      pushSample(d, ms + d.tOff, pA, r); d.state.pA = pA; d.state.r = r; d.seen = Date.now(); scheduleRender();
    });
    st.addEventListener("characteristicvaluechanged", e => localLine(new TextDecoder().decode(e.target.value)));
    await data.startNotifications(); await st.startNotifications();
    device.addEventListener("gattserverdisconnected", () => { dev("local").online = false; setLink("Bluetooth disconnected", false); scheduleRender(); });
    setLink("Bluetooth connected", true);
    await send("s");
  } catch (e) { if (e.name !== "NotFoundError") toast("Bluetooth: " + e.message); }
}
async function bleSend(cmd) {               // 20 bytes per write; every piece but the last starts with "~"
  if (!ble || !ble.device.gatt.connected) throw new Error("Bluetooth is not connected.");
  const enc = new TextEncoder(), bytes = enc.encode(cmd);
  const pieces = [];
  let i = 0;
  while (bytes.length - i > 20) { pieces.push(new Uint8Array([126, ...bytes.slice(i, i + 19)])); i += 19; }
  pieces.push(bytes.slice(i));
  for (const p of pieces) {
    if (ble.cmd.writeValueWithResponse) await ble.cmd.writeValueWithResponse(p); else await ble.cmd.writeValue(p);
  }
}

// ===================================================================== USB
let usb = null;
async function usbConnect() {
  if (!navigator.serial) { toast("This browser has no USB serial access. Use Chrome or Edge on a computer."); return; }
  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    const writer = port.writable.getWriter();
    usb = { port, writer };
    startLocal("usb", "USB instrument");
    setLink("USB connected", true);
    readSerial(port);
    await send("s");
  } catch (e) { if (e.name !== "NotFoundError") toast("USB: " + e.message); }
}
async function readSerial(port) {
  const dec = new TextDecoder(); let buf = "";
  const d = dev("local");
  while (port.readable) {
    const reader = port.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let k;
        while ((k = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, k).replace(/\r$/, ""); buf = buf.slice(k + 1);
          if (line.startsWith("D,")) {
            const f = line.split(","); const ms = +f[1], pA = +f[3], r = +f[4];
            if (d.tOff == null) d.tOff = Date.now() - ms;
            pushSample(d, ms + d.tOff, pA, r); d.state.pA = pA; d.state.r = r; d.seen = Date.now(); scheduleRender();
          } else if (line.startsWith("#")) localLine(line);
        }
      }
    } catch { /* port lost */ } finally { reader.releaseLock(); }
    break;
  }
  d.online = false; setLink("USB disconnected", false); scheduleRender();
}
async function usbSend(cmd) {
  if (!usb) throw new Error("USB is not connected.");
  await usb.writer.write(new TextEncoder().encode(cmd + "\n"));
}

function startLocal(kind, name) {
  transport = kind;
  const d = dev("local"); d.online = true; d.name = name; d.seen = Date.now();
  current = "local";
  signedIn(true);
  $("#signOut").textContent = "Disconnect";
  $$('.nav a[data-view="history"], .nav a[data-view="network"], .nav a[data-view="firmware"]').forEach(a => a.hidden = false);
  scheduleRender();
}
// local links only carry "# ..." text, so rebuild the state the cloud link would have sent
function localLine(line) {
  const d = dev("local");
  addLog(d, line);
  parseStatusLine(d, line);
}
// The board's "# ..." lines arrive the moment something changes (the same lines the Serial Monitor shows), while
// the full state message comes every few seconds. Reading the lines updates the page straight away.
function parseStatusLine(d, line) {
  const s = d.state; let m;
  if ((m = line.match(/^# AUX Va=(\S+) VREF=(\S+) bias=(\S+)(?:.*\btarget=(\S+))?/))) {
    s.va = parseFloat(m[1]); s.vref = parseFloat(m[2]); s.bias = parseFloat(m[3]); if (m[4]) s.tgt = parseFloat(m[4]);
    for (const k of ["va", "vref", "bias"]) if (isNaN(s[k])) s[k] = null;
    s.dac = m[4] ? 1 : s.dac;
  } else if ((m = line.match(/^# LED on=(\d) mA=([\d.]+)(?: set=([\d.]+) max=([\d.]+))?/))) {
    s.led = +m[1]; if (m[3]) { s.ledmA = +m[3]; s.ledmax = +m[4]; } else if (+m[2]) s.ledmA = +m[2];
  }
  else if ((m = line.match(/^# RANGES (.+)/))) s.ranges = m[1].split(",").map(Number);
  else if ((m = line.match(/^# MEASUREMENT (?:started|resumed after a restart): (?:(\d+) min|until stopped)/))) {
    s.sess = 1; s.rem = m[1] ? +m[1] * 60 : -1; d.sessEnd = m[1] ? Date.now() + +m[1] * 60000 : null;
  }
  else if (/^# MEASUREMENT stopped/.test(line)) { s.sess = 0; s.rem = 0; d.sessEnd = null; }
  else if ((m = line.match(/^# ADS1220 (OK|SPI FAILED) range=(\d+) auto=(\d) acq=(\d) .*avg=(\d+)/))) {
    s.adc = m[1] === "OK" ? 1 : 0; s.r = +m[2]; s.auto = +m[3]; s.acq = +m[4]; s.navg = +m[5];
  }
  else if ((m = line.match(/^# BIAS locked: \S+ V \(target (\S+) V/))) { s.lock = 1; s.tgt = parseFloat(m[1]); s.dac = 1; }
  else if ((m = line.match(/^# BIAS target (\S+) V/))) { s.tgt = parseFloat(m[1]); s.lock = /locked/.test(line) ? 1 : 0; s.dac = 1; }
  else if ((m = line.match(/^# UV-Chem picoammeter firmware (\S+), device (\S+)/))) { s.fw = m[1]; d.name = m[2]; }
  else if (/^# (ZERO ALL:|CAL zero:)/.test(line)) s.zero = 1;
  else if (/^# (ZERO ALL done|ZERO ALL stopped|CAL zero done|CAL zero REFUSED|ZERO ALL cancelled)/.test(line)) s.zero = 0;
  else if (/^# BN bias null/.test(line)) s.bn = 1;
  else if (/^# BN (done|stopped)/.test(line)) s.bn = 0;
  else if ((m = line.match(/offset ([-\d.]+) mV/)) && /^# (BN done|BIAS target|BIAS offset)/.test(line)) s.boff = parseFloat(m[1]);
  scheduleRender();
}

// ===================================================================== log
const LOG_MAX = 1500;
function addLog(d, text, mine = false) {
  d.log.push({ t: new Date(), text, mine });
  if (d.log.length > LOG_MAX) d.log.splice(0, d.log.length - LOG_MAX);
  if (d.id === current && !$('.view[data-view="console"]').hidden) renderLog(false, d.log[d.log.length - 1]);
}
function logHtml(e) {
  if (!$("#logAux").checked && /^# AUX /.test(e.text)) return "";
  const cls = e.mine ? "l-cmd" : /WARNING|LIMIT|REFUSED|FAILED|failed|refused|lost/.test(e.text) ? "l-bad"
    : /^# AUX /.test(e.text) ? "l-aux" : /cancelled|stopped|could not|not connected/.test(e.text) ? "l-warn" : "";
  const ts = e.t.toLocaleTimeString([], { hour12: false });
  return `<span class="l-time">${ts}</span>  <span class="${cls}">${esc(e.text)}</span>\n`;
}
function renderLog(all, one) {
  const el = $("#log"), d = current && devices.get(current);
  const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  if (all || !one) el.innerHTML = d ? d.log.map(logHtml).join("") : "";
  else el.insertAdjacentHTML("beforeend", logHtml(one));
  if (all || atEnd) el.scrollTop = el.scrollHeight;
}

// ===================================================================== rendering
// Only touch the page when something actually changed: rewriting a list 2-5 times a second while
// someone is clicking a button in it swallows the click (the button is replaced mid-click).
function setHTML(el, html) { if (el._html !== html) { el._html = html; el.innerHTML = html; } }
let renderQueued = false, lastRender = 0;
const RENDER_MIN_MS = 200;                     // at most 5 page updates a second; the chart has its own timer
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  const wait = Math.max(0, RENDER_MIN_MS - (performance.now() - lastRender));
  setTimeout(() => requestAnimationFrame(render), wait);
}
function select(id) {
  current = id; LS.set("device", id);
  const d = dev(id); d.tOff = null;
  renderLog(true); sendLive(); scheduleRender();
}

function render() {
  renderQueued = false; lastRender = performance.now();
  renderDevices();
  const d = current ? devices.get(current) : null;
  const s = d ? d.state : {};
  // header
  $("#devName").textContent = d ? (d.name || d.id) : "No instrument selected";
  const meta = [];
  if (d) {
    if (s.fw) meta.push(`firmware ${s.fw}`);
    if (s.up != null && d.online) meta.push(`running ${uptime(s.up)}`);
    if (d.online && (s.wdrop || s.mdrop)) meta.push(`link dropped ${(s.wdrop || 0) + (s.mdrop || 0)}× since start`);
    if (d.online && s.rr && /BROWN|CRASH|WATCHDOG/.test(s.rr)) meta.push(`last restart: ${s.rr.toLowerCase()}`);
    if (d.online && s.crash) meta.push(s.crash.replace(/^CRASH REPORT: /, "crash: "));
    if (!d.online && !d.checking && d.seen) meta.push(`last heard ${ago(d.seen)}`);
  }
  $("#devMeta").textContent = meta.join(", ");
  const flags = [];
  if (d) {
    flags.push(d.online ? `<span class="flag ok"><span class="dot on"></span>Online</span>` : d.checking ? `<span class="flag">Checking…</span>` : `<span class="flag bad">Offline</span>`);
    if (transport === "cloud" && s.ssid) flags.push(`<span class="flag">${esc(s.ssid)}${s.rssi != null ? `, ${s.rssi} dBm` : ""}</span>`);
    if (transport === "ble") flags.push(`<span class="flag">Bluetooth</span>`);
    if (transport === "usb") flags.push(`<span class="flag">USB</span>`);
    if (d.online && s.sess === 0) flags.push(`<span class="flag">Idle</span>`);
    if (d.online && s.sess === 1) flags.push(`<span class="flag uv">Measuring${sessLeft(d) ? `, ${sessLeft(d)} left` : ""}</span>`);
    if (s.zero) flags.push(`<span class="flag warn">Zeroing</span>`);
    if (s.bn) flags.push(`<span class="flag warn">Nulling bias</span>`);
    if (s.led) flags.push(`<span class="flag uv">UV LED on${s.ledmA != null ? `, ${s.ledmA.toFixed(1)} mA` : ""}</span>`);
    if (s.adc === 0) flags.push(`<span class="flag bad">ADC not answering</span>`);
    if (d.ota && d.ota.probation) flags.push(`<span class="flag warn">New firmware on trial</span>`);
  }
  setHTML($("#devFlags"), flags.join(""));

  renderLive(d, s);
  renderSession(d, s); renderControl(d, s); renderRecordings();
  renderNetwork(d);
  renderFirmware(d, s);
  drawLive();
}

function renderDevices() {
  const ul = $("#deviceList");
  const list = [...devices.values()].filter(d => d.id !== "local" || transport !== "cloud").sort((a, b) => (b.online - a.online) || a.id.localeCompare(b.id));
  $("#deviceEmpty").hidden = list.length > 0;
  const val = d => d.online ? (d.state.pA != null ? minus(siStr(d.state.pA * 1e-12, "A", 4)) : "online") : d.checking ? "checking…" : "offline";
  setHTML(ul, list.map(d => `<li><button type="button" data-dev="${esc(d.id)}" aria-pressed="${d.id === current}">
      <span class="dot${d.online ? " on" : ""}"></span><span class="d-name">${esc(d.name || d.id)}</span><span class="d-val"></span></button></li>`).join(""));
  $$(".d-val", ul).forEach((el, i) => { const v = val(list[i]); if (el.textContent !== v) el.textContent = v; });
}

function rangeLabel(rf) { return minus(siStr(rf, "Ω", 3)).replace(/\.0+ /, " "); }
function fsLabel(rf) { return "±" + siStr(ADC_FS / rf, "A", 3); }

function renderLive(d, s) {
  const pA = s.pA, el = $(".readout");
  if (pA != null && isFinite(pA)) {
    const [v, u] = si(pA * 1e-12, "A", 5);
    $("#rdValue").textContent = minus(v); $("#rdUnit").textContent = u;
  } else { $("#rdValue").textContent = "—"; $("#rdUnit").textContent = ""; }
  el.classList.toggle("stale", !d || !d.online || s.sess === 0);
  let sub = !d ? "Pick an instrument on the left." : d.checking ? "Checking whether the instrument is on…" : !d.online ? "Instrument offline. The last reading it sent is shown."
    : s.sess === 0 ? "Idle. This is the last reading of the previous measurement."
    : s.zero ? "Zeroing: the input relay is open." : s.acq === 0 ? "Acquisition is stopped (a1 to restart)."
    : transport === "cloud" && !d.samples.length ? "Waiting for the live stream (starts within a few seconds)." : "Sensor current, filtered.";
  $("#rdSub").textContent = sub;

  // range ladder: one rung per feedback resistor, the active one filled with |I| / full scale
  const rs = s.ranges || [];
  const lad = $("#ladder");
  if (!rs.length) setHTML(lad, `<p class="ladder-cap">Ranges appear when the instrument reports in.</p>`);
  else {
    const frac = pA != null ? Math.min(1, Math.abs(pA * 1e-12) * rs[s.r] / ADC_FS) : 0;
    setHTML(lad, `<p class="ladder-cap">${s.auto ? "Auto-range" : "Fixed range"}</p>` + rs.map((rf, i) =>
      `<div class="rung${i === s.r ? " on" : ""}"><span class="rung-r">${rangeLabel(rf)}</span>
       <span class="rung-bar"><i style="width:${i === s.r ? (frac * 100).toFixed(1) : 0}%"></i></span><span>${fsLabel(rf)}</span></div>`).join(""));
  }

  $("#fBias").textContent = s.bias != null ? `${volts(s.bias)}${s.dac ? (s.lock ? " held" : " settling") : ""}` : "—";
  $("#fVa").textContent = s.va != null || s.vref != null ? `${volts(s.va, 3)} / ${volts(s.vref, 3)}` : "—";
  const R = resistance(s.bias, pA);
  $("#fRes").textContent = R != null ? siStr(R, "Ω", 4) : "—";
  $("#fLed").textContent = s.led == null ? "—" : s.led ? `On, ${s.ledmA ? s.ledmA.toFixed(1) : "?"} mA` : "Off";
  $("#fAvg").textContent = s.navg ? `${s.navg} samples, ${(s.navg / 20).toFixed(2)} s` : "—";

  const n = d ? d.samples.length : 0;
  $("#chartNote").textContent = paused ? "Paused. New samples are not recorded." :
    n ? `${n.toLocaleString()} samples in memory. Resistance is bias ÷ current, using the latest bias reading.` : "";
}
function resistance(bias, pA) {
  if (bias == null || pA == null || !isFinite(bias) || !isFinite(pA) || Math.abs(pA) < 1e-3 || Math.abs(bias) < 1e-3) return null;
  return Math.abs(bias / (pA * 1e-12));          // magnitude: the sign only says which way the current flows
}

// time left in the running measurement, from the end time the instrument reported
function sessLeft(d) {
  if (!d || !d.sessEnd) return "";
  const m = Math.max(0, Math.ceil((d.sessEnd - Date.now()) / 60000));
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min` : `${m} min`;
}
// the LED schedule of the running measurement, in clock times
function ledPlan(s) {
  if (!(s.sled > 0) || (!s.sledat && !s.sledfor) || s.sel == null) return "";
  const t0 = Date.now() - s.sel * 1000, hm = m => new Date(t0 + m * 60000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return ` (scheduled on at ${hm(s.sledat || 0)}${s.sledfor ? `, off at ${hm((s.sledat || 0) + s.sledfor)}` : ""})`;
}
function renderSession(d, s) {
  const on = s.sess === 1, known = s.sess != null;
  const end = d && d.sessEnd ? new Date(d.sessEnd).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  setHTML($("#cSessState"), !known ? "Waiting for the instrument (measurements need firmware 10.3.0 or newer)." :
    on ? (d.sessEnd ? `<b>Measuring</b>, ${sessLeft(d)} left (ends about ${end})` : s.rem === -1 ? `<b>Measuring</b> until you stop it` : `<b>Measuring</b>`) +
         `${s.tgt != null ? `, bias ${s.tgt.toFixed(3)} V` : ""}, UV LED ${s.led ? `on at ${(s.ledmA || 0).toFixed(2)} mA` : "off"}${ledPlan(s)}.`
       : `<b>Idle.</b> Choose a length and start.`);
  $("#sessStartBtn").textContent = on ? "Restart with this length" : "Start measurement";
  $("#sessStopBtn").disabled = !on;
  if (s.iclk != null && document.activeElement !== $("#idleClk")) $("#idleClk").checked = s.iclk < 240;
  const lmA = $("#sessLedmA"); if (s.ledmA && !lmA.value) lmA.placeholder = s.ledmA.toFixed(2);
  const bi = $("#sessBias"); if (s.tgt != null && document.activeElement !== bi) bi.placeholder = `now ${s.tgt.toFixed(3)}`;
  $("#idleNote").hidden = !(known && !on && d && d.online);
}
function renderControl(d, s) {
  setHTML($("#cBiasState"), s.dac === 0 ? "No bias DAC found on the instrument." :
    s.tgt != null ? `Target <b>${volts(s.tgt)}</b>, measured <b>${volts(s.bias)}</b>, ${s.lock ? "held" : "settling"}${s.boff != null && s.boff !== 0 ? `. Offset correction ${minus(s.boff.toFixed(1))} mV.` : "."}` : "—");
  setHTML($("#cLedState"), s.led == null ? "—" : s.led ? `<b>On</b>, ${s.ledmA != null ? s.ledmA.toFixed(2) : "?"} mA`
    : `<b>Off</b>${s.ledmA != null ? `, set to ${s.ledmA.toFixed(2)} mA` : ""}`);
  $("#ledLimit").textContent = s.ledmax ? `Current (mA, up to ${s.ledmax.toFixed(1)})` : "Current (mA)";
  if (s.ledmax) $("#ledIn").max = s.ledmax;
  const rs = s.ranges || [];
  setHTML($("#cRangeState"), rs.length ? `<b>${rangeLabel(rs[s.r])}</b> feedback, full scale ${fsLabel(rs[s.r])}, ${s.auto ? "auto-range on" : "fixed"}` : "—");
  const rb = $("#rangeBtns");
  const key = rs.join(",") + "|" + s.r + s.auto;
  if (rb.dataset.key !== key) {
    rb.dataset.key = key;
    rb.innerHTML = rs.map((rf, i) => `<button type="button" class="btn${i === s.r && !s.auto ? " is-on" : ""}" data-cmd="r${i}" title="Full scale ${fsLabel(rf)}">${rangeLabel(rf)}</button>`).join("");
  }
  $("#cZeroState").textContent = s.zero ? "Zeroing now." : "Run with the sensor dark, or with nothing connected.";
  const ai = $("#avgIn"); if (s.navg && document.activeElement !== ai && !ai.value) ai.placeholder = s.navg;
}

function bars(rssi) { const n = rssi == null ? 0 : rssi > -55 ? 4 : rssi > -65 ? 3 : rssi > -75 ? 2 : 1; return `<span class="bars" data-n="${n}" aria-label="${rssi == null ? "not in range" : rssi + " dBm"}"><i></i><i></i><i></i><i></i></span>`; }
function renderNetwork(d) {
  const w = d && d.wifi;
  if (transport !== "cloud") {
    setHTML($("#netNow"), `<span class="sub">Over Bluetooth or USB the network list is printed in the console. Saving a network below still works.</span>`);
    setHTML($("#savedList"), `<li class="empty">Send <code>wifi</code> to list saved networks.</li>`);
    setHTML($("#scanList"), `<li class="empty">Send <code>wifi scan</code>, then <code>wifi</code>.</li>`);
    return;
  }
  if (!w) {
    setHTML($("#netNow"), `<span class="sub">${d ? "Waiting for the instrument's network report." : "Pick an instrument."}</span>`);
    setHTML($("#savedList"), ""); setHTML($("#scanList"), ""); return;
  }
  setHTML($("#netNow"), w.cur
    ? `<span class="big">${esc(w.cur)}</span><span class="sub">${w.rssi} dBm, ${esc(w.ip)}</span>`
    : `<span class="big">Not connected</span><span class="sub">Looking for a saved network</span>`);
  setHTML($("#savedList"), w.saved.length ? w.saved.map(n => `<li>${bars(n.rssi)}
      <span><span class="n-name">${esc(n.ssid)}</span><br><span class="n-sub">${n.ssid === w.cur ? "Connected" : n.rssi == null ? "Not in range" : "In range"}${n.eap ? ", university login" : ""}</span></span>
      <span class="n-act">${n.ssid !== w.cur ? `<button class="btn btn-quiet" data-wuse="${esc(n.ssid)}" ${n.rssi == null ? "disabled" : ""}>Switch</button>` : ""}
      <button class="btn btn-quiet" data-wdel="${esc(n.ssid)}">Forget</button></span></li>`).join("")
    : `<li class="empty">No saved networks.</li>`);
  const saved = new Set(w.saved.map(n => n.ssid));
  const scan = w.scan.filter(n => !saved.has(n.ssid));
  setHTML($("#scanList"), scan.length ? scan.map(n => `<li>${bars(n.rssi)}
      <span><span class="n-name">${esc(n.ssid)}</span><br><span class="n-sub">${n.eap ? "University login" : n.lock ? "Password" : "Open"}, ${n.rssi} dBm</span></span>
      <span class="n-act"><button class="btn btn-quiet" data-wadd="${esc(n.ssid)}" data-eap="${n.eap ? 1 : 0}">Add</button></span></li>`).join("")
    : `<li class="empty">${w.age == null ? "No scan yet." : "Nothing new in range."}</li>`);
}

let manifest = null;
async function loadManifest() {
  try { const r = await fetch("firmware/manifest.json", { cache: "no-store" }); if (r.ok) manifest = await r.json(); } catch {}
  scheduleRender();
}
function renderFirmware(d, s) {
  const o = d && d.ota;
  $("#fwCur").textContent = (o && o.cur) || s.fw || "—";
  const latest = (o && o.new) || (manifest && manifest.version) || "—";
  $("#fwNew").textContent = latest;
  const st = o ? o.st : null;
  const txt = {
    idle: "No update check yet.", checking: "Checking for new firmware.", uptodate: "This instrument runs the latest firmware.",
    available: `Version ${o && o.new} is ready to install.`, downloading: `Downloading and checking, ${o && o.pct}%.`,
    done: "Installed. The instrument is restarting.", error: `Update failed: ${o && o.err}`
  }[st];
  $("#fwState").textContent = transport !== "cloud" ? "Firmware updates need the cloud link (the instrument downloads over Wi-Fi). Over Bluetooth or USB you can still send ota commands from the console."
    : !o ? "Waiting for the instrument's update report." : (o.probation ? "Running new firmware on trial. " : "") + (txt || "");
  $("#fwProg").hidden = st !== "downloading"; $("#fwBar").style.width = (o && o.pct || 0) + "%";
  $("#fwNotes").textContent = (o && o.notes) || (manifest && manifest.notes) || "";
  $("#fwInstall").disabled = !(o && o.st === "available");
}

function uptime(s) { const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? `${h} h ${m} min` : m ? `${m} min` : `${s} s`; }
function ago(t) { const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString(); }
setInterval(() => {                                   // an instrument that stops talking is shown offline
  for (const d of devices.values()) updatePresence(d);
  scheduleRender();
}, 2000);

// ===================================================================== charts
function niceTicks(lo, hi, n = 5) {
  if (!(hi > lo)) { const c = isFinite(lo) ? lo : 0, h = Math.abs(c) * 0.05 || 1e-15; lo = c - h; hi = c + h; }
  const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
  const t0 = Math.ceil(lo / step) * step, out = [];
  for (let v = t0; v <= hi + step * 1e-6; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { ticks: out, step };
}
function setupCanvas(cv) {
  // the CSS height is fixed once from the HTML height attribute; the backing store is then scaled by the
  // pixel ratio (reading the attribute again would read back the scaled size and grow the chart every frame)
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;   // size comes from the CSS
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  return { g, w, h };
}
const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
// series: [{pts:[[t,y],...], color, band:[[t,lo,hi],...]}], x range [x0,x1], unit "A" | "Ω"
function plot(cv, series, x0, x1, unit, xFmt, hover) {
  if (!cv.clientWidth) return null;
  const { g, w, h } = setupCanvas(cv);
  const L = 74, R = 16, T = 14, B = 30, pw = w - L - R, ph = h - T - B;
  let lo = Infinity, hi = -Infinity;
  for (const s of series) {
    for (const p of s.pts) if (p[0] >= x0 && p[1] != null && isFinite(p[1])) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
    if (s.band) for (const p of s.band) if (p[0] >= x0) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[2]); }
  }
  const font = `12px ${css("--font")}`;
  g.font = font; g.fillStyle = css("--ink-3");
  if (lo === Infinity) { g.textAlign = "center"; g.fillText(series[0] && series[0].empty || "No data in this window yet", L + pw / 2, T + ph / 2); return null; }
  // ---- vertical scale ----
  // Modes (chart bar): "auto" follows the trace, "zero" also keeps 0 in view, "lock" freezes the scale.
  // Auto never zooms in further than 4 % of the reading (5 fA minimum for current), so flat noise is not blown
  // up to fill the chart; it widens at once when the trace leaves the scale and narrows only after the trace
  // has used less than 30 % of the height for 2 s.
  const mode = cv._mode || "auto";
  let dlo = lo, dhi = hi;
  if (mode === "zero") { dlo = Math.min(dlo, 0); dhi = Math.max(dhi, 0); }
  const mid = (dlo + dhi) / 2, minSpan = Math.max(Math.abs(mid) * 0.04, unit === "A" ? 5e-15 : 1e-6);
  if (dhi - dlo < minSpan) { dlo = mid - minSpan / 2; dhi = mid + minSpan / 2; }
  const k = cv._yr, now = performance.now(), span = x1 - x0;
  let use = null;
  if (k && k.unit === unit && mode === "lock") use = k;
  else if (k && k.unit === unit && k.x === span && k.mode === mode && dlo >= k.lo && dhi <= k.hi) {
    if (dhi - dlo >= 0.3 * (k.hi - k.lo)) { k.since = 0; use = k; }
    else { if (!k.since) k.since = now; if (now - k.since < 2000) use = k; }
  }
  if (!use) { const pad = (dhi - dlo) * 0.1; use = cv._yr = { lo: dlo - pad, hi: dhi + pad, unit, x: span, mode, since: 0 }; }
  lo = use.lo; hi = use.hi;
  const { ticks, step } = niceTicks(lo, hi, Math.max(3, Math.round(ph / 55)));
  const X = t => L + (t - x0) / (x1 - x0) * pw, Y = v => T + (1 - (v - lo) / (hi - lo)) * ph;
  // grid + y labels
  g.strokeStyle = css("--line"); g.lineWidth = 1; g.textAlign = "right"; g.textBaseline = "middle";
  const [, uref] = si(Math.max(Math.abs(lo), Math.abs(hi)), unit);
  const pre = PREFIX.find(p => p[1] + unit === uref) || [1, ""];
  const dp = Math.max(0, -Math.floor(Math.log10(step / pre[0]) + 1e-9));
  for (const v of ticks) {
    const y = Math.round(Y(v)) + 0.5;
    g.beginPath(); g.moveTo(L, y); g.lineTo(L + pw, y); g.stroke();
    g.fillText(minus((v / pre[0]).toFixed(Math.min(dp, 6))) + " " + uref, L - 8, y);
  }
  if (lo < 0 && hi > 0) { g.strokeStyle = css("--ink-3"); g.beginPath(); g.moveTo(L, Math.round(Y(0)) + .5); g.lineTo(L + pw, Math.round(Y(0)) + .5); g.stroke(); }
  // x labels
  g.textAlign = "center"; g.textBaseline = "top"; g.fillStyle = css("--ink-3");
  for (const [t, label] of xFmt(x0, x1)) { const x = X(t); if (x > L + 20 && x < L + pw - 10) g.fillText(label, x, T + ph + 9); }
  // data
  g.save(); g.beginPath(); g.rect(L, T, pw, ph); g.clip();
  for (const s of series) {
    if (s.band && s.band.length) {
      g.fillStyle = s.bandColor; g.beginPath();
      s.band.forEach((p, i) => i ? g.lineTo(X(p[0]), Y(p[2])) : g.moveTo(X(p[0]), Y(p[2])));
      for (let i = s.band.length - 1; i >= 0; i--) g.lineTo(X(s.band[i][0]), Y(s.band[i][1]));
      g.closePath(); g.fill();
    }
    g.strokeStyle = s.color; g.lineWidth = 1.6; g.lineJoin = "round"; g.beginPath();
    let pen = false, lastT = null, lastXY = null;
    const gap = s.gap || Infinity, join = s.join || 0, bridges = [];
    // decimate to ~2 points per pixel column (min/max) so long windows stay fast
    const cols = new Map();
    for (const p of s.pts) {
      if (p[0] < x0 - (x1 - x0) * 0.01 || p[1] == null || !isFinite(p[1])) { if (p[1] == null) pen = false; continue; }
      const x = X(p[0]), y = Y(p[1]);
      if (lastT != null && p[0] - lastT > gap) {
        // a short hole (samples still on their way, or being refilled from the board) is bridged with a thin
        // dashed line so the trace stays continuous; only a long one (board off, restarted) is left open
        if (p[0] - lastT <= join && lastXY) bridges.push([lastXY[0], lastXY[1], x, y]);
        pen = false;
      }
      lastT = p[0]; lastXY = [x, y];
      const c = Math.round(x * 2);
      if (cols.has(c) && pen) { const e = cols.get(c); if (y < e.min || y > e.max) { g.lineTo(x, y); e.min = Math.min(e.min, y); e.max = Math.max(e.max, y); } continue; }
      cols.set(c, { min: y, max: y });
      if (pen) g.lineTo(x, y); else { g.moveTo(x, y); pen = true; }
    }
    g.stroke();
    if (bridges.length) {
      g.save(); g.setLineDash([4, 4]); g.lineWidth = 1.2; g.globalAlpha = 0.7; g.beginPath();
      for (const [ax, ay, bx, by] of bridges) { g.moveTo(ax, ay); g.lineTo(bx, by); }
      g.stroke(); g.restore();
    }
  }
  g.restore();
  // hover read-out
  if (hover && hover.x >= L && hover.x <= L + pw && series[0].pts.length) {
    const t = x0 + (hover.x - L) / pw * (x1 - x0);
    let best = null, bd = Infinity;
    for (const p of series[0].pts) { const dd = Math.abs(p[0] - t); if (dd < bd && p[1] != null) { bd = dd; best = p; } }
    if (best && bd < (x1 - x0) * 0.03) {
      const x = X(best[0]), y = Y(best[1]);
      g.strokeStyle = css("--ink-3"); g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x, T); g.lineTo(x, T + ph); g.stroke(); g.setLineDash([]);
      g.fillStyle = series[0].color; g.beginPath(); g.arc(x, y, 3.5, 0, 7); g.fill();
      const label = `${minus(siStr(best[1], unit, 5))}   ${hover.fmt(best[0])}`;
      g.font = `600 12px ${css("--font")}`; const tw = g.measureText(label).width + 16;
      const bx = Math.min(Math.max(x - tw / 2, L), L + pw - tw);
      g.fillStyle = css("--ink"); g.beginPath(); g.roundRect ? g.roundRect(bx, T + 4, tw, 22, 4) : g.rect(bx, T + 4, tw, 22); g.fill();
      g.fillStyle = "#fff"; g.textAlign = "left"; g.textBaseline = "middle"; g.fillText(label, bx + 8, T + 15);
    }
  }
  return true;
}

// ---- live chart
let plotMode = "i", winS = 120, paused = false, liveHover = null;
// time of day on the axis (it used to count back from "now" as −20 s, −40 s, ...)
function liveTicks(x0, x1) {
  const span = (x1 - x0) / 1000, step = [5, 10, 15, 30, 60, 120, 300, 600].find(s => span / s <= 6) || 900, out = [];
  for (let t = Math.ceil(x0 / 1000 / step) * step * 1000; t <= x1; t += step * 1000)
    out.push([t, new Date(t).toLocaleTimeString([], step < 60 ? { hour12: false } : { hour12: false, hour: "2-digit", minute: "2-digit" })]);
  return out;
}
function drawLive() {
  const cv = $("#liveChart"); if (!cv || $('.view[data-view="live"]').hidden) return;
  const d = current && devices.get(current);
  const all = d ? d.samples : [];
  const newest = all.length ? all[all.length - 1][0] : 0;
  const x1 = paused && all.length ? newest : Math.max(Date.now(), newest), x0 = x1 - winS * 1000;
  let lo = 0, hi = all.length;                 // binary search: first sample inside the window
  while (lo < hi) { const mid = (lo + hi) >> 1; if (all[mid][0] < x0 - 2000) lo = mid + 1; else hi = mid; }
  const pts = all.slice(lo);
  let series;
  // nothing in the window although samples came earlier: say how long the stream has been silent
  const silent = !pts.length && all.length && d.lastData
    ? `Nothing received from the instrument for ${Math.round((Date.now() - d.lastData) / 1000)} s: its link is stalled or it stopped streaming` : null;
  if (plotMode === "i") series = [{ pts: pts.map(p => [p[0], p[1] * 1e-12]), color: css("--uv"), gap: 1500, join: 120000, empty: silent }];
  else {
    const b = d && d.state.bias;
    // resistance = bias / current has no value at (near) zero bias, so say why the chart is empty
    const why = pts.length && (b == null || Math.abs(b) < 1e-3)
      ? `Resistance needs a sensor bias of at least 1 mV (now ${b == null ? "unknown" : (b * 1e3).toFixed(2) + " mV"}). Set a bias on the Control page, or view Current.`
      : pts.length ? "Current too small to work out a resistance" : silent;
    series = [{ pts: pts.map(p => [p[0], resistance(b, p[1])]), color: css("--uv"), gap: 1500, join: 120000, empty: why }];
  }
  const fmt = t => new Date(t).toLocaleTimeString([], { hour12: false });
  plot(cv, series, x0, x1, plotMode === "i" ? "A" : "Ω", liveTicks, liveHover && { x: liveHover, fmt });
}
setInterval(() => { if (!paused) drawLive(); }, 250);
window.addEventListener("resize", () => { drawLive(); drawHist(); });

// ---- history chart (ThingSpeak)
let hist = null, histDays = 1, histHover = null;
async function loadHistory() {
  const ch = LS.get("tsChannel", CFG.thingspeak.channel), key = LS.get("tsKey", CFG.thingspeak.readKey);
  $("#tsChannel").value = ch || ""; $("#tsKey").value = key || "";
  const note = $("#histNote");
  if (!ch) { hist = null; note.textContent = "Add the ThingSpeak channel below to see the long-term record."; $("#tsSettings").open = true; drawHist(); return; }
  note.textContent = "Loading…";
  try {
    const u = new URL(`https://api.thingspeak.com/channels/${encodeURIComponent(ch)}/feeds.json`);
    u.searchParams.set("days", histDays); u.searchParams.set("results", 8000); u.searchParams.set("status", "true"); if (key) u.searchParams.set("api_key", key);
    const r = await fetch(u); if (!r.ok) throw new Error(r.status === 400 || r.status === 401 ? "the channel is private: add its Read API key" : `ThingSpeak answered ${r.status}`);
    const j = await r.json();
    // field 7 is the sensor resistance (ohms) since firmware 10.2.1; older uploads had VREF there (~2.5 V),
    // so for those rows the resistance is worked out from the bias (field 8) and the mean current.
    const rows = (j.feeds || []).map(f => {
      const f7 = num(f.field7), bias = num(f.field8), mean = +f.field1;
      const newer = f7 != null && f7 >= 10;
      const m = /VREF ([\d.]+)/.exec(f.status || "");
      return { t: Date.parse(f.created_at), mean, sd: +f.field2, min: +f.field3, max: +f.field4,
        range: f.field5 != null ? +f.field5 : null, va: num(f.field6), bias,
        vref: newer ? (m ? +m[1] : null) : f7,
        res: newer ? f7 : resistance(bias, mean) };
    }).filter(x => isFinite(x.mean));
    hist = { rows, name: j.channel && j.channel.name };
    note.textContent = rows.length ? `${rows.length.toLocaleString()} summaries from ${j.channel && j.channel.name ? `“${j.channel.name}”` : "the channel"}. Current: mean, shaded from minimum to maximum. Resistance: bias ÷ mean current.`
      : "No uploads in this period. Check that the instrument has a ThingSpeak write key (tskey).";
  } catch (e) { hist = null; note.textContent = "Could not load the history: " + e.message + "."; }
  drawHist();
}
const num = v => v == null || v === "" || v === "nan" ? null : +v;
function clockTicks(x0, x1) {
  const span = x1 - x0, H = 3600e3, steps = [5 * 60e3, 15 * 60e3, H, 3 * H, 6 * H, 12 * H, 24 * H, 2 * 24 * H, 7 * 24 * H];
  const step = steps.find(s => span / s <= 7) || steps[steps.length - 1], out = [];
  const tz = new Date().getTimezoneOffset() * 60e3;
  for (let t = Math.ceil((x0 - tz) / step) * step + tz; t <= x1; t += step) {
    const dd = new Date(t);
    out.push([t, step >= 24 * H ? dd.toLocaleDateString([], { month: "short", day: "numeric" }) : dd.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })]);
  }
  return out;
}
let histPlot = "i";
function drawHist() {
  const cv = $("#histChart"); if (!cv || $('.view[data-view="history"]').hidden) return;
  const x1 = Date.now(), x0 = x1 - histDays * 864e5;
  const rows = hist ? hist.rows : [];
  const series = histPlot === "i"
    ? [{ pts: rows.map(r => [r.t, r.mean * 1e-12]), band: rows.map(r => [r.t, r.min * 1e-12, r.max * 1e-12]),
         color: css("--uv"), bandColor: "rgba(74,47,208,.14)", gap: 10 * 60e3 }]
    : [{ pts: rows.map(r => [r.t, r.res]), color: css("--uv"), gap: 10 * 60e3,
         empty: rows.length ? "No resistance in this period: it is only recorded while the sensor bias is at least 1 mV" : null }];
  plot(cv, series, x0, x1, histPlot === "i" ? "A" : "Ω", clockTicks,
    histHover && { x: histHover, fmt: t => new Date(t).toLocaleString([], { hour12: false }) });
}

function hoverOn(cv, set, redraw) {
  cv.addEventListener("pointermove", e => { set(e.clientX - cv.getBoundingClientRect().left); redraw(); });
  cv.addEventListener("pointerleave", () => { set(null); redraw(); });
}
hoverOn($("#liveChart"), v => liveHover = v, drawLive);
hoverOn($("#histChart"), v => histHover = v, drawHist);

function download(name, text) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");

// ===================================================================== sign-in artwork: a photocurrent record (static)
function drawArt() {
  const cv = $("#artCanvas"); if (!cv || !cv.clientWidth) return;
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  cv.width = w * dpr; cv.height = h * dpr; const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.strokeStyle = "rgba(255,255,255,.06)"; g.lineWidth = 1;
  for (let y = h * 0.15; y < h; y += h * 0.14) { g.beginPath(); g.moveTo(0, Math.round(y) + .5); g.lineTo(w, Math.round(y) + .5); g.stroke(); }
  // LED on/off cycles: exponential rise and decay of the sensor current, with a little noise
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
  const base = h * 0.72, amp = h * 0.38, pts = [];
  const period = w / 3.2;
  let v = 0;
  for (let x = 0; x <= w; x += 2) {
    const ph = (x % period) / period, on = ph > 0.18 && ph < 0.62;
    v += ((on ? 1 : 0) - v) * (on ? 0.045 : 0.03);
    pts.push([x, base - v * amp + rnd() * 3]);
  }
  g.strokeStyle = "#9d8cff"; g.lineWidth = 2; g.lineJoin = "round"; g.beginPath();
  pts.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.stroke();
  g.fillStyle = "rgba(157,140,255,.10)"; g.beginPath(); g.moveTo(0, h);
  pts.forEach(p => g.lineTo(p[0], p[1])); g.lineTo(w, h); g.closePath(); g.fill();
  g.fillStyle = "rgba(255,255,255,.55)"; g.font = `13px ${css("--font")}`;
  g.fillText("Photocurrent, UV LED switched on and off", 28, h - 28);
}
window.addEventListener("resize", () => { if (!$("#signin").hidden) drawArt(); });

// ===================================================================== events
$("#signinForm").addEventListener("submit", e => {
  e.preventDefault();
  const host = (CFG.broker || $("#inHost").value).trim().replace(/^wss?:\/\//, "").replace(/[:/].*$/, "");
  if (!host) { const er = $("#signinError"); er.textContent = "Enter the broker address."; er.hidden = false; return; }
  cloudConnect(host, $("#inUser").value.trim(), $("#inPass").value, $("#inRemember").checked);
});
$("#localBle").addEventListener("click", bleConnect);
$("#localUsb").addEventListener("click", usbConnect);
$("#signOut").addEventListener("click", async () => {
  if (transport === "cloud") { LS.del("pass"); SS.del("pass"); if (client) client.end(true); client = null; }
  if (transport === "ble" && ble) { try { ble.device.gatt.disconnect(); } catch {} ble = null; }
  if (transport === "usb" && usb) { try { usb.writer.releaseLock(); await usb.port.close(); } catch {} usb = null; }
  transport = null; devices.clear(); current = null;
  $("#signOut").textContent = "Sign out"; $("#inPass").value = "";
  signedIn(false);
});

$("#deviceList").addEventListener("click", e => { const b = e.target.closest("[data-dev]"); if (b) select(b.dataset.dev); });

document.addEventListener("click", async e => {             // any button with data-cmd sends that command
  const b = e.target.closest("[data-cmd]"); if (!b || b.disabled) return;
  if (b.dataset.confirm && !(await confirmBox(b.dataset.confirm))) return;
  if (await send(b.dataset.cmd)) toast(`Sent: ${b.dataset.cmd}`, 1800);
});

$$("[data-plot]").forEach(b => b.addEventListener("click", () => { plotMode = b.dataset.plot; $("#liveChart")._yr = null; $$("[data-plot]").forEach(x => x.classList.toggle("seg-on", x === b)); drawLive(); }));
$$("[data-win]").forEach(b => b.addEventListener("click", () => { winS = +b.dataset.win; $$("[data-win]").forEach(x => x.classList.toggle("seg-on", x === b)); drawLive(); }));
$$("[data-scale]").forEach(b => b.addEventListener("click", () => {
  const cv = $("#liveChart"); cv._mode = b.dataset.scale; if (cv._mode !== "lock") cv._yr = null;
  $$("[data-scale]").forEach(x => x.classList.toggle("seg-on", x === b)); drawLive();
}));
$("#liveChart").addEventListener("dblclick", () => { const cv = $("#liveChart"); cv._mode = "auto"; cv._yr = null;
  $$("[data-scale]").forEach(x => x.classList.toggle("seg-on", x.dataset.scale === "auto")); drawLive(); });
$("#chartPause").addEventListener("click", e => { paused = !paused; e.target.textContent = paused ? "Resume" : "Pause"; scheduleRender(); drawLive(); });
$("#chartClear").addEventListener("click", () => { const d = current && devices.get(current); if (d) d.samples = []; drawLive(); scheduleRender(); });
$("#chartCsv").addEventListener("click", () => {
  const d = current && devices.get(current); if (!d || !d.samples.length) { toast("No samples to save yet."); return; }
  const b = d.state.bias;      // the bias is reported every few seconds; each sample uses the latest value
  download(`${d.id}-live-${stamp()}.csv`, `time_iso,current_pA,range,resistance_ohm,bias_V\n` +
    d.samples.map(p => { const R = resistance(b, p[1]); return `${new Date(p[0]).toISOString()},${p[1]},${p[2]},${R == null ? "" : R.toPrecision(6)},${b ?? ""}`; }).join("\n"));
});

$$("[data-hplot]").forEach(b => b.addEventListener("click", () => { histPlot = b.dataset.hplot; $$("[data-hplot]").forEach(x => x.classList.toggle("seg-on", x === b)); $("#histChart")._yr = null; drawHist(); }));
$$("[data-days]").forEach(b => b.addEventListener("click", () => { histDays = +b.dataset.days; $$("[data-days]").forEach(x => x.classList.toggle("seg-on", x === b)); loadHistory(); }));
$("#histReload").addEventListener("click", loadHistory);
$("#histCsv").addEventListener("click", () => {
  if (!hist || !hist.rows.length) { toast("No history loaded."); return; }
  download(`history-${stamp()}.csv`, "time_iso,mean_pA,sd_pA,min_pA,max_pA,resistance_ohm,range,va_V,vref_V,bias_V\n" +
    hist.rows.map(r => [new Date(r.t).toISOString(), r.mean, r.sd, r.min, r.max, r.res ?? "", r.range, r.va, r.vref ?? "", r.bias].join(",")).join("\n"));
});
$("#tsForm").addEventListener("submit", e => {
  e.preventDefault(); LS.set("tsChannel", $("#tsChannel").value.trim()); LS.set("tsKey", $("#tsKey").value.trim()); loadHistory();
  const ch = $("#tsChannel").value.trim();
  if (/^\d+$/.test(ch) && current && devices.get(current) && devices.get(current).online) send(`tschan ${ch}`);   // for catch-up uploads
});

// ===================================================================== recordings (flash on the instrument)
// rec list -> topic "recl" (JSON). rec get <id> [offset] -> topic "recd": binary pieces, each starting with
// 12 bytes: recording id, offset, total size (little-endian uint32). A missed piece is asked for again from
// where the data stopped, so a weak link only makes the download slower, never wrong.
function recRequestList() { if (transport === "cloud" && client && client.connected && current) client.publish(`${P}/${current}/cmd`, "rec list", { qos: 1 }); }
function fmtMB(b) { return b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} kB`; }
function recDuration(bytes) { const n = Math.max(0, (bytes - 64) / 8); const s = n / 20; return s >= 3600 ? `${Math.floor(s / 3600)} h ${String(Math.round(s % 3600 / 60)).padStart(2, "0")} min` : s >= 60 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`; }
function renderRecordings() {
  if ($('.view[data-view="recordings"]').hidden) return;
  const d = current ? devices.get(current) : null, s = d ? d.state : {}, L = d && d.recList;
  setHTML($("#recState"), !d ? "No instrument selected." : s.rec === -1 ? "This instrument cannot record to flash (no file system)." :
    s.rec == null ? "Recordings need firmware 10.5.0 or newer." : s.rec === 2 ? `<span class="rec-live">Recording now</span>: #${s.recid}, ${fmtMB(s.recb || 0)} so far.` :
    s.rec === 0 ? "Flash recording is switched off (rec on turns it back on)." : "Not recording. Every measurement you start is recorded.");
  const tot = (L && L.total) || s.fstot, free = (L && L.free) || s.fsfree;
  if (tot) { $("#recBar").style.width = `${Math.min(100, 100 * (tot - free) / tot).toFixed(1)}%`;
    $("#recStore").textContent = `${fmtMB(tot - free)} used of ${fmtMB(tot)}, about ${Math.max(0, Math.floor((free - 786432) / 600000))} h of recording left.`; }
  if (!L) return;
  const rows = (L.files || []).map(f => {
    const t0 = f.t0 > 0 ? new Date(f.t0) : null;
    const when = t0 ? t0.toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : `#${f.id} (time not known)`;
    const busy = d.dl && d.dl.id === f.id;
    return `<tr><td>${when}${f.live ? ' <span class="rec-live">recording</span>' : ""}</td><td>${recDuration(f.bytes)}</td><td>${fmtMB(f.bytes)}</td>
      <td>${f.bias.toFixed(3)} V</td><td>${f.led > 0 ? `${f.led.toFixed(2)} mA` : "off"}</td>
      <td><button class="btn" type="button" data-recget="${f.id}" ${busy ? "disabled" : ""}>Download CSV</button>
      ${f.live ? "" : `<button class="btn btn-quiet" type="button" data-recdel="${f.id}">Delete</button>`}</td></tr>`;
  });
  setHTML($("#recRows"), rows.length ? rows.join("") : `<tr><td colspan="6" class="rec-empty">No recordings yet. Start a measurement on the Control page.</td></tr>`);
  if (L.count > (L.files || []).length) $("#recStore").textContent += ` The newest ${(L.files || []).length} of ${L.count} are listed.`;
}
$("#recRefresh").addEventListener("click", recRequestList);
$("#recDelAll").addEventListener("click", async () => {
  if (await confirmBox("Delete every finished recording on the instrument? This cannot be undone.", "Delete all")) { await send("rec delall"); }
});
$("#recRows").addEventListener("click", async e => {
  const g = e.target.closest("[data-recget]"), x = e.target.closest("[data-recdel]");
  const d = current && devices.get(current); if (!d) return;
  if (g) recDownload(d, +g.dataset.recget);
  if (x && await confirmBox(`Delete recording #${x.dataset.recdel} from the instrument? This cannot be undone.`, "Delete")) send(`rec del ${x.dataset.recdel}`);
});
$("#recDlCancel").addEventListener("click", () => { const d = current && devices.get(current); if (d && d.dl) { clearInterval(d.dl.timer); d.dl = null; send("rec cancel"); } $("#recDl").hidden = true; renderRecordings(); });
function recDownload(d, id) {
  if (d.dl) { toast("One download at a time."); return; }
  d.dl = { id, parts: [], next: 0, total: 0, last: Date.now(), tries: 0, t0: Date.now() };
  d.dl.timer = setInterval(() => {                     // nothing for 8 s: ask again from where it stopped
    const dl = d.dl; if (!dl) return;
    if (Date.now() - dl.last > 8000) {
      if (++dl.tries > 6) { clearInterval(dl.timer); d.dl = null; $("#recDl").hidden = true; toast("The download stopped: no answer from the instrument."); renderRecordings(); return; }
      dl.last = Date.now(); client.publish(`${P}/${d.id}/cmd`, `rec get ${dl.id} ${dl.next}`, { qos: 1 });
    }
  }, 2000);
  $("#recDl").hidden = false; $("#recDlText").textContent = `Downloading recording #${id}…`; $("#recDlBar").style.width = "0%";
  client.publish(`${P}/${d.id}/cmd`, `rec get ${id} 0`, { qos: 1 });
  renderRecordings();
}
function recChunk(d, buf) {
  const dl = d.dl; if (!dl || buf.length < 12) return;
  const u8 = new Uint8Array(buf.buffer ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) : buf);
  const dv = new DataView(u8.buffer), id = dv.getUint32(0, true), off = dv.getUint32(4, true), total = dv.getUint32(8, true);
  if (id !== dl.id) return;
  dl.last = Date.now(); dl.total = total;
  if (off !== dl.next) {                                // a piece went missing: restart from the gap (once per gap)
    if (off > dl.next && dl.askedFor !== dl.next) { dl.askedFor = dl.next; client.publish(`${P}/${d.id}/cmd`, `rec get ${dl.id} ${dl.next}`, { qos: 1 }); }
    return;
  }
  const body = u8.subarray(12); dl.parts.push(body.slice()); dl.next += body.length; dl.tries = 0;
  const pct = total ? 100 * dl.next / total : 0;
  $("#recDlBar").style.width = `${pct.toFixed(1)}%`;
  $("#recDlText").textContent = `Downloading recording #${id}: ${fmtMB(dl.next)} of ${fmtMB(total)}`;
  if (dl.next >= total || !body.length) {
    clearInterval(dl.timer); d.dl = null;
    const all = new Uint8Array(dl.next); let p = 0; for (const x of dl.parts) { all.set(x, p); p += x.length; }
    const out = recToCsv(all, d.id);
    $("#recDl").hidden = true;
    if (!out) { toast("That file is not a recording this page can read."); return; }
    download(out.name, out.csv);
    toast(`Saved ${out.rows.toLocaleString()} samples.`);
    renderRecordings();
  }
}
// binary recording -> CSV (format: recorder.h in the firmware)
function recToCsv(u8, devId) {
  if (u8.length < 64 || String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== "UVR1") return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const hs = dv.getUint16(6, true), seq = dv.getUint32(8, true);
  const startMs = dv.getUint32(32, true), startEpoch = Number(dv.getBigInt64(36, true));
  let bias = dv.getFloat32(44, true), led = dv.getFloat32(48, true);
  // time anchors: (board ms, epoch ms). Board ms is 30 bits in each sample; unwrap it.
  const anchors = []; if (startEpoch > 0) anchors.push([startMs, startEpoch]);
  let aMs = null, aLo = null;
  const lines = ["time_utc,time_local,elapsed_s,current_pA,range,bias_V,uv_led_mA"];
  const samples = [];
  let wrap = 0, prev = -1;
  for (let o = hs; o + 8 <= u8.length; o += 8) {
    const a = dv.getUint32(o, true), b = dv.getUint32(o + 4, true);
    if ((a & 0xFFFFFF00) >>> 0 === 0xFFFFFF00) {
      const t = a & 0xFF, f = dv.getFloat32(o + 4, true);
      if (t === 1) aMs = b; else if (t === 2) aLo = b;
      else if (t === 3 && aMs != null && aLo != null) { anchors.push([aMs, b * 4294967296 + aLo]); aMs = aLo = null; }
      else if (t === 4) samples.push(["b", f]); else if (t === 5) samples.push(["l", f]);
      continue;
    }
    let ms = (a & 0x3FFFFFFF) >>> 0; if (prev >= 0 && ms + wrap < prev - 1e8) wrap += 0x40000000; ms += wrap; prev = ms;
    samples.push([ms, dv.getFloat32(o + 4, true), a >>> 30]);
  }
  const anc = anchors.length ? anchors[anchors.length - 1] : null;      // latest anchor (all in one board boot)
  let first = null, n = 0;
  for (const x of samples) {
    if (x[0] === "b") { bias = x[1]; continue; }
    if (x[0] === "l") { led = x[1]; continue; }
    const [ms, pA, r] = x; if (first == null) first = ms;
    const ep = anc ? anc[1] + (ms - anc[0]) : null;
    const tu = ep ? new Date(ep).toISOString() : "", tl = ep ? new Date(ep - new Date(ep).getTimezoneOffset() * 60000).toISOString().replace("Z", "") : "";
    lines.push(`${tu},${tl},${((ms - first) / 1000).toFixed(3)},${pA.toPrecision(7)},${r},${bias.toFixed(4)},${led.toFixed(2)}`);
    n++;
  }
  const day = anc ? new Date(anc[1] + ((first ?? anc[0]) - anc[0])).toISOString().slice(0, 16).replace(/[:T]/g, "-") : `rec${seq}`;
  return { csv: lines.join("\n") + "\n", name: `uvchem_${devId}_rec${seq}_${day}.csv`, rows: n };
}

$("#sessLen").addEventListener("change", () => { $("#sessCustomWrap").hidden = $("#sessLen").value !== "custom"; });
$("#sessLed").addEventListener("change", () => { $$(".sess-led").forEach(x => x.hidden = $("#sessLed").value !== "on"); });
$("#idleClk").addEventListener("change", e => send(`idleclk ${e.target.checked ? 80 : 240}`));
function lenText(min) { return min >= 60 ? `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}` : `${min} min`; }
$("#sessForm").addEventListener("submit", async e => {
  e.preventDefault();
  let min = $("#sessLen").value;
  if (min === "custom") { min = parseInt($("#sessCustom").value, 10); if (!(min >= 1 && min <= 600)) { toast("Choose 1 to 600 minutes."); return; } }
  else min = +min;
  const d = current && devices.get(current);
  if (d && d.state.sess === 1 && !(await confirmBox("A measurement is running. Start again with the new length?"))) return;
  let extra = "";
  const bv = $("#sessBias").value.trim();
  if (bv !== "") { const b = parseFloat(bv); if (!(b >= 0 && b <= 4)) { toast("Bias must be between 0 and 4 V."); return; } extra += ` bias=${b.toFixed(4)}`; }
  const lm = $("#sessLed").value;
  if (lm === "off") extra += " led=off";
  if (lm === "on") {
    const v = parseFloat($("#sessLedmA").value), max = d && d.state.ledmax;
    if (!(v > 0)) { toast("Enter the LED current in mA."); return; }
    if (max && v > max) { toast(`The LED maximum is ${max.toFixed(1)} mA on this instrument.`); return; }
    extra += ` led=${v.toFixed(2)}`;
    const at = parseInt($("#sessLedAt").value || "0", 10), dur = parseInt($("#sessLedFor").value || "0", 10);
    if (!(at >= 0) || !(dur >= 0)) { toast("LED times are whole minutes, 0 or more."); return; }
    if (min && at >= min) { toast(`The LED would turn on after the ${lenText(min)} measurement ends.`); return; }
    if (at) extra += ` ledat=${at}`;
    if (dur) extra += ` ledfor=${dur}`;
  }
  if (await send(`start ${min}${$("#sessZero").checked ? "" : " nozero"}${extra}`))
    toast(min ? `Measurement started for ${lenText(min)}.` : "Measurement started. It runs until you stop it.");
});
$("#biasForm").addEventListener("submit", async e => {
  e.preventDefault(); const v = parseFloat($("#biasIn").value);
  if (!(v >= 0 && v <= 4)) { toast("Bias must be between 0 and 4 V."); return; }
  if (await send("b" + v.toFixed(4))) { toast(`Bias set to ${v.toFixed(3)} V. It settles in a few seconds.`); $("#biasIn").value = ""; }
});
$("#ledForm").addEventListener("submit", async e => {
  e.preventDefault(); const v = parseFloat($("#ledIn").value), d = current && devices.get(current), max = d && d.state.ledmax;
  if (!(v > 0)) { toast("Enter the LED current in mA."); return; }
  if (max && v > max) { toast(`The maximum is ${max.toFixed(1)} mA on this instrument.`); return; }
  if (await send("led " + v.toFixed(2))) { toast(`UV LED on at ${v.toFixed(2)} mA.`); $("#ledIn").value = ""; }
});
$("#avgForm").addEventListener("submit", e => { e.preventDefault(); const n = parseInt($("#avgIn").value, 10); if (n >= 1 && n <= 64) send("n" + n).then(ok => ok && ($("#avgIn").value = "")); else toast("Choose 1 to 64 samples."); });
$("#gainForm").addEventListener("submit", async e => {
  e.preventDefault(); const v = parseFloat($("#gainIn").value); if (!v) { toast("Enter the known current in pA."); return; }
  if (await confirmBox(`Calibrate the gain of this range to ${v} pA? Keep that current steady for 5 s.`, "Calibrate")) send("c" + v);
});
$("#vaForm").addEventListener("submit", async e => {
  e.preventDefault(); const v = parseFloat($("#vaIn").value); if (!(v > 0.2)) { toast("Enter the Va reading from your meter (above 0.2 V)."); return; }
  send("v" + v.toFixed(4));
});

// Wi-Fi
let secMode = "psk";
$$("[data-sec]").forEach(b => b.addEventListener("click", () => { secMode = b.dataset.sec; $$("[data-sec]").forEach(x => x.classList.toggle("seg-on", x === b)); $$(".eap-only").forEach(x => x.hidden = secMode !== "eap"); }));
$("#addNetForm").addEventListener("submit", async e => {
  e.preventDefault();
  const ssid = $("#anSsid").value.trim(), pass = $("#anPass").value, user = $("#anUser").value.trim(), ident = $("#anIdent").value.trim();
  if (!ssid) return;
  if ([ssid, pass, user, ident].some(x => x.includes("|"))) { toast("Names and passwords cannot contain the | character."); return; }
  if (secMode === "psk" && pass && pass.length < 8) { toast("Wi-Fi passwords are at least 8 characters."); return; }
  if (secMode === "eap" && (!user || !pass)) { toast("A university login needs a username and a password."); return; }
  const cmd = secMode === "eap" ? `wifi eap ${ssid}|${user}|${pass}${ident ? "|" + ident : ""}` : `wifi add ${ssid}|${pass}`;
  if (!(await send(cmd))) return;
  if ($("#anUse").checked && secMode === "psk") await send(`wifi use ${ssid}`);
  toast(`Saved “${ssid}”.${$("#anUse").checked ? " The instrument is switching to it." : ""}`);
  e.target.reset(); $("#anUse").checked = true;
});
$("#scanBtn").addEventListener("click", () => send("wifi scan"));
document.addEventListener("click", async e => {
  const u = e.target.closest("[data-wuse]"), d = e.target.closest("[data-wdel]"), a = e.target.closest("[data-wadd]");
  if (u) { if (await confirmBox(`Move the instrument to “${u.dataset.wuse}”? If it cannot join, it returns to the current network.`, "Switch")) send(`wifi use ${u.dataset.wuse}`); }
  if (d) {
    const cur = current && devices.get(current) && devices.get(current).wifi && devices.get(current).wifi.cur === d.dataset.wdel;
    if (await confirmBox(cur ? `Forget “${d.dataset.wdel}”? The instrument is on this network now and will move to another saved one. If none is in range, it goes offline until you add one over Bluetooth, USB or the setup hotspot.` : `Forget “${d.dataset.wdel}”?`, "Forget")) send(`wifi del ${d.dataset.wdel}`);
  }
  if (a) {
    $("#anSsid").value = a.dataset.wadd; $$("[data-sec]")[a.dataset.eap === "1" ? 1 : 0].click();
    $("#anPass").focus(); $(".net-add").scrollIntoView({ behavior: "smooth", block: "center" });
  }
});

// console
const hist2 = LS.get("hist", []); let hIdx = hist2.length;
$("#cmdForm").addEventListener("submit", async e => {
  e.preventDefault(); const inp = $("#cmdIn"), v = inp.value.trim(); if (!v) return;
  if (await send(v)) { if (hist2[hist2.length - 1] !== v) hist2.push(v); if (hist2.length > 100) hist2.shift(); LS.set("hist", hist2); hIdx = hist2.length; inp.value = ""; }
});
$("#cmdIn").addEventListener("keydown", e => {
  if (e.key === "ArrowUp" && hIdx > 0) { e.preventDefault(); e.target.value = hist2[--hIdx]; }
  if (e.key === "ArrowDown") { e.preventDefault(); hIdx = Math.min(hist2.length, hIdx + 1); e.target.value = hist2[hIdx] || ""; }
});
$("#logClear").addEventListener("click", () => { const d = current && devices.get(current); if (d) d.log = []; renderLog(true); });
$("#logAux").addEventListener("change", () => renderLog(true));

// ===================================================================== start
(function start() {
  if (CFG.broker) $("#hostField").hidden = true;
  $("#inHost").value = LS.get("host", "");
  $("#inUser").value = LS.get("user", "");
  const saved = LS.get("pass", null) || SS.get("pass");
  const host = CFG.broker || LS.get("host", "");
  const wanted = LS.get("device", null); if (wanted) current = null;
  $("#signin").hidden = false; drawArt();
  if (saved && host && LS.get("user", "")) { $("#inPass").value = saved; $("#inRemember").checked = !!LS.get("pass", null); cloudConnect(host, LS.get("user", ""), saved, !!LS.get("pass", null)); }
  // re-select the instrument used last time once it reports in
  if (wanted) {
    const t = setInterval(() => { if (devices.has(wanted)) { select(wanted); clearInterval(t); } }, 300);
    setTimeout(() => clearInterval(t), 15000);
  }
})();
})();

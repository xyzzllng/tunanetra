"use strict";

function getOrCreateSessionId() {
  let id = localStorage.getItem("spidersense_session_id");
  if (!id) {
    id = crypto.randomUUID ? crypto.randomUUID() :
      "sess-" + Date.now() + "-" + Math.random().toString(16).slice(2);
    localStorage.setItem("spidersense_session_id", id);
  }
  return id;
}

function newRequestId() {
  return crypto.randomUUID ? crypto.randomUUID() :
    "req-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

const SESSION_ID = getOrCreateSessionId();
const els = {
  wsStatus: document.getElementById("wsStatus"),
  wsStatusLabel: document.getElementById("wsStatusLabel"),
  mainStatus: document.getElementById("mainStatus"),
  mainStatusLabel: document.getElementById("mainStatusLabel"),
  mainDeviceLabel: document.getElementById("mainDeviceLabel"),
  camStatus: document.getElementById("camStatus"),
  camStatusLabel: document.getElementById("camStatusLabel"),
  systemStatus: document.getElementById("systemStatus"),
  systemStatusLabel: document.getElementById("systemStatusLabel"),
  systemDetail: document.getElementById("systemDetail"),
  statusUpdated: document.getElementById("statusUpdated"),
  quickStatus: document.getElementById("quickStatus"),
  resultText: document.getElementById("resultText"),
  resultWarnings: document.getElementById("resultWarnings"),
  resultAudio: document.getElementById("resultAudio"),
  replayBtn: document.getElementById("replayBtn"),
  esp32Log: document.getElementById("esp32Log"),
  deviceStatus: document.getElementById("deviceStatus"),
  deviceIdInput: document.getElementById("deviceIdInput"),
  pairBtn: document.getElementById("pairBtn"),
  talkBtn: document.getElementById("talkBtn"),
  talkStatus: document.getElementById("talkStatus"),
  sensorDistance: document.getElementById("sensorDistance"),
  sensorTimestamp: document.getElementById("sensorTimestamp"),
  virtualButton: document.getElementById("virtualButton"),
  virtualButtonStatus: document.getElementById("virtualButtonStatus"),
  navToggle: document.getElementById("navToggle"),
  primaryNav: document.getElementById("primaryNav"),
};

const quickButtons = Array.from(document.querySelectorAll(".quick-command"));
const ESP32_MODES = ["objek", "ekspresi", "rambu"];
let ws = null;
let wsReconnectTimer = null;
let wsRetryMs = 2000;
let esp32Source = null;
let esp32ReconnectTimer = null;
let esp32RetryMs = 2000;
let healthTimer = null;
let deviceTelemetryTimer = null;
let quickBusy = false;
let requestBusy = false;
let lastAudioUrl = null;
let audioGeneration = 0;
let disposed = false;
let mediaRecorder = null;
let audioStream = null;
let audioChunks = [];
let isRecording = false;
let stopRequested = false;
let recordingTimer = null;
let webSocketConnected = false;
let backendReachable = false;
let deviceTelemetryKnown = false;
let connectedDevices = [];
let cameraReachable = null;
let clientConfig = {};

function setText(element, text) {
  if (element) element.textContent = text;
}

function setIndicator(dot, label, state, text) {
  if (dot) dot.dataset.state = state;
  setText(label, text);
}

function updateSystemIndicator() {
  if (!backendReachable) {
    setIndicator(els.systemStatus, els.systemStatusLabel, "disconnected", "Disconnected");
    setText(els.systemDetail, "Backend belum dapat dijangkau");
    return;
  }
  if (webSocketConnected && connectedDevices.length > 0 && cameraReachable === true) {
    setIndicator(els.systemStatus, els.systemStatusLabel, "connected", "Connected");
    setText(els.systemDetail, "Backend dan perangkat utama siap");
    return;
  }
  setIndicator(els.systemStatus, els.systemStatusLabel, "standby", "Standby");
  if (!webSocketConnected) setText(els.systemDetail, "Menunggu kanal WebSocket");
  else if (!connectedDevices.length) setText(els.systemDetail, "Menunggu ESP32 Main");
  else if (cameraReachable === false) setText(els.systemDetail, "ESP32-CAM tidak terjangkau");
  else setText(els.systemDetail, "Menunggu status ESP32-CAM");
}


/* ===== Hardware Mode: tampilan status perangkat NYATA =====
   Hanya memakai data dari backend. Field opsional yang BELUM dikirim
   firmware/backend ditampilkan sebagai "Belum dikirim perangkat"; tidak ada
   data simulasi di sini. Format data usulan: lihat KONTRAK_DATA_HARDWARE.md. */
const HW_MISSING = "Belum dikirim perangkat";
const hwEls = {
  power: document.getElementById("hwTPower"), mode: document.getElementById("hwTMode"),
  sensor: document.getElementById("hwTSensor"), buzzer: document.getElementById("hwTBuzzer"),
  led: document.getElementById("hwTLed"), obj: document.getElementById("hwTObj"),
  rambu: document.getElementById("hwTRambu"), send: document.getElementById("hwTSend"),
  zone: document.getElementById("hwZone"),
  ledBulb: document.getElementById("hwLedBulb"), ledText: document.getElementById("hwLedText"),
  buzzIcon: document.getElementById("hwBuzzIcon"), buzzText: document.getElementById("hwBuzzText"),
  rbSvg: document.getElementById("hwRbSvg"), rbEmpty: document.getElementById("hwRbEmpty"),
  rbBox: document.getElementById("hwRbBox"), rbSignC: document.getElementById("hwRbSignC"), rbCamC: document.getElementById("hwRbCamC"),
  rbLink: document.getElementById("hwRbLink"), rbAxes: document.getElementById("hwRbAxes"), rbBg: document.getElementById("hwRbBg"),
  rbLabel: document.getElementById("hwRbLabel"), rbName: document.getElementById("hwRbName"), rbDesc: document.getElementById("hwRbDesc"),
  clkNums: document.getElementById("hwClkNums"), clkHand: document.getElementById("hwClkHand"),
};
let hwState = {};          // device_state dari backend (opsional)
let hwSign = null;         // hasil rambu terstruktur (opsional)
let hwDistance = null;     // jarak nyata terakhir (cm)
let hwStartedAt = 0;       // waktu event quick_started terakhir
const hwLast = { objek: null, ekspresi: null, rambu: null };
const HW_CAL = { px: 85, m: 2, fov: 66 };   // asumsi kalibrasi bila backend hanya mengirim bounding box

(function buildHwClock() {
  if (!hwEls.clkNums) return;
  let s = "";
  for (let h = 1; h <= 12; h++) {
    const a = (h * 30 * Math.PI) / 180;
    s += `<text data-h="${h}" x="${(100 + 76 * Math.sin(a)).toFixed(1)}" y="${(105 - 76 * Math.cos(a)).toFixed(1)}">${h}</text>`;
  }
  hwEls.clkNums.innerHTML = s;
})();

function hwTile(tile, state, text) {
  if (!tile) return;
  if (tile.dataset.state !== state) tile.dataset.state = state;
  const strong = tile.querySelector("strong");
  if (strong && strong.textContent !== text) strong.textContent = text;
}
const hwClock = (ts) => new Date(ts).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const hwNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
function hwOn(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") { const v = value.toLowerCase(); if (v === "on") return true; if (v === "off") return false; }
  return null;
}
function hwModeName(value) {
  if (typeof value !== "string") return null;
  const v = value.toLowerCase();
  if (v === "normal" || v === "biasa") return "Mode Biasa";
  if (v === "saver" || v === "power_save" || v === "hemat" || v === "hemat_daya") return "Mode Hemat Daya";
  return null;
}
function hwSignGeometry(sign) {
  // Arah jam dan jarak: pakai nilai dari perangkat bila ada; jika hanya ada bounding box + ukuran frame, hitung.
  let hour = hwNum(sign.hour), dist = hwNum(sign.distance_m), computed = false;
  const bb = Array.isArray(sign.bbox) && sign.bbox.length === 4 ? sign.bbox.map(Number) : null;
  const fr = Array.isArray(sign.frame) && sign.frame.length === 2 ? sign.frame.map(Number) : null;
  if (bb && fr && bb.every(Number.isFinite) && fr.every((v) => Number.isFinite(v) && v > 0)) {
    const cx = bb[0] + bb[2] / 2, dx = cx - fr[0] / 2;
    const f = (fr[0] / 2) / Math.tan((HW_CAL.fov / 2) * Math.PI / 180);
    const ang = Math.atan2(dx, f) * 180 / Math.PI;
    if (hour === null) { let h = Math.round(ang / 30); h = ((h % 12) + 12) % 12 || 12; hour = h; computed = true; }
    if (dist === null && bb[2] > 0) { dist = (HW_CAL.px * HW_CAL.m) / bb[2]; computed = true; }
  }
  return { hour, dist, bb, fr, computed };
}
function renderHwSign() {
  if (!hwEls.rbName) return;
  const online = connectedDevices.length > 0;
  const sign = online ? hwSign : null;
  const last = online ? hwLast.rambu : null;
  for (const n of hwEls.clkNums.querySelectorAll("text")) n.classList.remove("on");
  hwEls.clkHand.style.display = "none";
  hwEls.rbSvg.toggleAttribute("hidden", true); hwEls.rbEmpty.hidden = false;
  if (sign) {
    const g = hwSignGeometry(sign);
    const name = sign.name || "Rambu";
    const parts = [];
    if (g.hour !== null) parts.push(`terdeteksi di arah jam ${g.hour}`);
    if (g.dist !== null) parts.push(`sekitar ${g.dist.toFixed(1).replace(".", ",")} meter`);
    hwEls.rbName.textContent = g.hour !== null ? `${name} · jam ${g.hour}` : name;
    hwEls.rbDesc.textContent = parts.length
      ? `${name} ${parts.join(", ")}.${g.computed ? " (Arah/jarak dihitung web dari bounding box dengan kalibrasi contoh 85 px = 2 m dan sudut pandang 66°.)" : ""}`
      : `${name} terdeteksi.`;
    if (g.hour !== null) {
      const node = hwEls.clkNums.querySelector(`text[data-h="${g.hour}"]`);
      if (node) node.classList.add("on");
      const a = (g.hour * 30 * Math.PI) / 180;
      hwEls.clkHand.setAttribute("x2", (100 + 60 * Math.sin(a)).toFixed(1));
      hwEls.clkHand.setAttribute("y2", (100 - 60 * Math.cos(a)).toFixed(1));
      hwEls.clkHand.style.display = "";
    }
    if (g.bb && g.fr) {
      const [W, H] = g.fr, [x, y, w, h] = g.bb;
      hwEls.rbSvg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      hwEls.rbBg.setAttribute("width", W); hwEls.rbBg.setAttribute("height", H);
      hwEls.rbAxes.setAttribute("d", `M${W / 2} 0V${H}M0 ${H / 2}H${W}`);
      hwEls.rbBox.setAttribute("x", x); hwEls.rbBox.setAttribute("y", y);
      hwEls.rbBox.setAttribute("width", w); hwEls.rbBox.setAttribute("height", h);
      const r = Math.max(5, W / 90);
      for (const c of [hwEls.rbSignC, hwEls.rbCamC]) c.setAttribute("r", r);
      hwEls.rbSignC.setAttribute("cx", x + w / 2); hwEls.rbSignC.setAttribute("cy", y + h / 2);
      hwEls.rbCamC.setAttribute("cx", W / 2); hwEls.rbCamC.setAttribute("cy", H / 2);
      hwEls.rbLink.setAttribute("x1", W / 2); hwEls.rbLink.setAttribute("y1", H / 2);
      hwEls.rbLink.setAttribute("x2", x + w / 2); hwEls.rbLink.setAttribute("y2", y + h / 2);
      hwEls.rbLabel.setAttribute("x", Math.max(4, x)); hwEls.rbLabel.setAttribute("y", Math.max(18, y - 8));
      hwEls.rbLabel.setAttribute("font-size", Math.max(12, W / 42));
      hwEls.rbLabel.textContent = `${name} · ${Math.round(w)} px`;
      hwEls.rbSvg.toggleAttribute("hidden", false); hwEls.rbEmpty.hidden = true;
    }
  } else if (last) {
    hwEls.rbName.textContent = "Hasil teks dari backend";
    hwEls.rbDesc.textContent = `${last.result || "(kosong)"} — ${hwClock(last.at)}. Arah jam dan bounding box belum dikirim perangkat.`;
  } else {
    hwEls.rbName.textContent = online ? "Belum ada hasil" : "—";
    hwEls.rbDesc.textContent = online ? "Belum ada hasil deteksi rambu dari perangkat." : "Perangkat tidak terhubung.";
  }
}
function renderHwState() {
  if (!hwEls.power) return;
  const online = connectedDevices.length > 0;
  const ds = online && hwState && typeof hwState === "object" ? hwState : {};
  const off = "Perangkat tidak terhubung";
  // switch & mode (field opsional dari perangkat)
  const pw = hwOn(ds.power);
  hwTile(hwEls.power, !online ? "off" : pw === null ? "off" : pw ? "on" : "warn", !online ? off : pw === null ? HW_MISSING : pw ? "ON" : "OFF");
  const mn = hwModeName(ds.mode);
  hwTile(hwEls.mode, !online ? "off" : mn === null ? "off" : mn === "Mode Biasa" ? "on" : "warn", !online ? off : mn === null ? HW_MISSING : mn);
  // ultrasonic (data nyata yang sudah ada)
  const zone = hwDistance === null ? null : hwDistance < 50 ? "near" : hwDistance <= 150 ? "mid" : "far";
  hwTile(hwEls.sensor, online && hwDistance !== null ? "on" : "off", !online ? off : hwDistance === null ? "Menunggu data jarak" : `${hwDistance.toFixed(1)} cm`);
  if (hwEls.zone) {
    hwEls.zone.hidden = !(online && zone);
    if (zone) { hwEls.zone.dataset.zone = zone; hwEls.zone.textContent = zone === "near" ? "DEKAT" : zone === "mid" ? "SEDANG" : "JAUH"; }
  }
  // buzzer & LED
  const outText = (o, label) => {
    if (!online) return { state: "off", text: off, active: false };
    if (!o || typeof o !== "object") return { state: "off", text: HW_MISSING, active: false };
    const iv = hwNum(o.interval_ms), act = o.active === true;
    const text = iv !== null ? `Interval ${iv} ms${act ? " · aktif" : ""}` : act ? "Aktif" : "Tidak aktif";
    return { state: act ? "on" : "off", text, active: act };
  };
  const bz = outText(ds.buzzer), ld = outText(ds.led);
  hwTile(hwEls.buzzer, bz.state, bz.text); hwTile(hwEls.led, ld.state, ld.text);
  hwEls.buzzText.textContent = bz.text; hwEls.ledText.textContent = ld.text;
  hwEls.buzzIcon.classList.toggle("on", bz.active); hwEls.ledBulb.classList.toggle("on", ld.active);
  // deteksi objek / cooldown
  const cd = ds.object && hwNum(ds.object.cooldown_remaining_s);
  const lastObj = hwLast.objek;
  let objText, objState = "off";
  if (!online) objText = off;
  else if (cd !== null && cd !== undefined && cd > 0) { objText = `Cooldown ${Math.ceil(cd)} dtk`; objState = "warn"; }
  else if (lastObj) { objText = `Hasil terakhir ${hwClock(lastObj.at)}`; objState = "on"; }
  else objText = ds.object ? "Siap (menunggu pemicu)" : "Belum ada deteksi";
  hwTile(hwEls.obj, objState, objText);
  // rambu
  const lastRb = hwLast.rambu;
  hwTile(hwEls.rambu, online && (hwSign || lastRb) ? "on" : "off",
    !online ? off : hwSign ? `${hwSign.name || "Rambu"}${hwSignGeometry(hwSign).hour !== null ? ` · jam ${hwSignGeometry(hwSign).hour}` : ""}` : lastRb ? `Hasil terakhir ${hwClock(lastRb.at)}` : "Belum ada deteksi");
  // sinyal ke web server / kamera (event quick_started nyata)
  const recent = hwStartedAt && Date.now() - hwStartedAt < 15000;
  hwTile(hwEls.send, online && recent ? "on" : "off", !online ? off : recent ? `Deteksi dimulai ${hwClock(hwStartedAt)}` : "Tidak ada");
  renderHwSign();
}
function resetHwState() {
  hwState = {}; hwSign = null; hwDistance = null; hwStartedAt = 0;
  hwLast.objek = hwLast.ekspresi = hwLast.rambu = null;
  renderHwState();
}

function updateDistance(distance) {
  if (!distance || typeof distance.distance_cm !== "number") {
    hwDistance = null;
    setText(els.sensorDistance, "—");
    setText(els.sensorTimestamp, "Menunggu data ultrasonik nyata");
    return;
  }
  hwDistance = distance.distance_cm;
  setText(els.sensorDistance, distance.distance_cm.toFixed(1));
  const age = Number(distance.age_ms);
  const source = distance.device_id ? `ESP32 ${distance.device_id}` : "ESP32 Main";
  setText(els.sensorTimestamp, `${source} · diperbarui ${age < 1000 ? "baru saja" : `${Math.round(age / 1000)} dtk lalu`}`);
}

function updateDeviceStatus() {
  if (connectedDevices.length) {
    const names = connectedDevices.join(", ");
    setIndicator(els.mainStatus, els.mainStatusLabel, "connected", "Connected");
    setText(els.mainDeviceLabel, names);
    setText(els.deviceStatus, `ESP32 Main terhubung: ${names}`);
  } else {
    const state = backendReachable && deviceTelemetryKnown ? "disconnected" : "standby";
    setIndicator(els.mainStatus, els.mainStatusLabel, state,
      state === "disconnected" ? "Disconnected" : "Checking");
    setText(els.mainDeviceLabel, "Physical buttons & sensor");
    setText(els.deviceStatus, "ESP32 Main belum terdaftar pada backend.");
  }
}

function updateDeviceTelemetry(esp32) {
  connectedDevices = Array.isArray(esp32?.connected_devices) ? esp32.connected_devices : [];
  deviceTelemetryKnown = true;
  if (esp32 && esp32.device_state && typeof esp32.device_state === "object") hwState = esp32.device_state;
  if (esp32 && esp32.device_state && esp32.device_state.sign && typeof esp32.device_state.sign === "object") hwSign = esp32.device_state.sign;
  updateDeviceStatus();
  updateDistance(esp32?.distance);
  updateSystemIndicator();
  renderHwState();
}

async function refreshSystemStatus() {
  try {
    const response = await fetch("/api/health", { cache: "no-store" });
    if (!response.ok) throw new Error(`Health check gagal (${response.status})`);
    const health = await response.json();
    if (health.status !== "success") throw new Error("Health check tidak tersedia");
    backendReachable = true;
    updateDeviceTelemetry(health.esp32);
    cameraReachable = health.camera?.configured === false
      ? false
      : typeof health.camera?.reachable === "boolean" ? health.camera.reachable : null;
    setIndicator(els.camStatus, els.camStatusLabel,
      cameraReachable === true ? "connected" : cameraReachable === false ? "disconnected" : "standby",
      cameraReachable === true ? "Connected" : cameraReachable === false ? "Disconnected" : "Standby");
    updateDeviceStatus();
    updateDistance(health.esp32?.distance);
    updateSystemIndicator();
    const checkedAt = new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    setText(els.statusUpdated, `Updated ${checkedAt}`);
  } catch (error) {
    backendReachable = false;
    deviceTelemetryKnown = false;
    cameraReachable = null;
    connectedDevices = [];
    setIndicator(els.camStatus, els.camStatusLabel, "standby", "Standby");
    updateDeviceStatus();
    updateDistance(null);
    updateSystemIndicator();
    renderHwState();
    setText(els.statusUpdated, "Status server tidak tersedia");
    console.warn("Status Spider Sense tidak dapat diperbarui:", error);
  }
}

async function refreshDeviceTelemetry() {
  try {
    const response = await fetch("/api/esp32/status", { cache: "no-store" });
    if (!response.ok) throw new Error(`Device status gagal (${response.status})`);
    const status = await response.json();
    if (status.status !== "success") throw new Error("Device status tidak tersedia");
    updateDeviceTelemetry(status);
  } catch (error) {
    deviceTelemetryKnown = false;
    connectedDevices = [];
    updateDeviceStatus();
    updateDistance(null);
    updateSystemIndicator();
    renderHwState();
  }
}

function setControlsBusy(busy) {
  quickButtons.forEach((button) => { button.disabled = busy; });
}

function speak(text) {
  if (!text || !window.speechSynthesis || typeof SpeechSynthesisUtterance === "undefined") return;
  try {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "id-ID";
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  } catch (error) {
    console.warn("Browser tidak dapat memutar teks:", error);
  }
}

function stopOutput() {
  audioGeneration += 1;
  if (els.resultAudio) {
    els.resultAudio.pause();
    els.resultAudio.removeAttribute("src");
  }
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  lastAudioUrl = null;
  return audioGeneration;
}

function playResultAudio(url, fallbackText = "") {
  if (!url || !els.resultAudio) {
    if (fallbackText) speak(fallbackText);
    return;
  }
  lastAudioUrl = url;
  els.resultAudio.src = url;
  const playback = els.resultAudio.play();
  if (playback && typeof playback.catch === "function") {
    playback.catch(() => { if (fallbackText) speak(fallbackText); });
  }
}

els.replayBtn?.addEventListener("click", () => {
  if (!lastAudioUrl) {
    speak(els.resultText?.textContent || "");
    return;
  }
  els.resultAudio.src = lastAudioUrl;
  const playback = els.resultAudio.play();
  if (playback && typeof playback.catch === "function") {
    playback.catch(() => speak(els.resultText?.textContent || ""));
  }
});

async function pollQuickAudio(url, text, generation) {
  for (let attempt = 0; attempt < 60 && generation === audioGeneration && !disposed; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      let response;
      try { response = await fetch(url, { signal: controller.signal, cache: "no-store" }); }
      finally { clearTimeout(timer); }
      const data = await response.json();
      if (generation !== audioGeneration) return;
      if (data.status === "ready") {
        lastAudioUrl = data.audio_url;
        if (data.audio_output === "browser") playResultAudio(data.audio_url, text);
        else if (els.resultAudio) els.resultAudio.src = data.audio_url;
        return;
      }
      if (data.status === "superseded") return;
      if (data.status !== "pending") { speak(text); return; }
    } catch (error) {
      if (generation === audioGeneration) speak(text);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (generation === audioGeneration) setText(els.quickStatus, "Hasil siap. Audio masih diproses; gunakan tombol Dengar hasil.");
}

async function runQuick(mode) {
  if (!ESP32_MODES.includes(mode) || quickBusy || requestBusy || isRecording) return;
  quickBusy = true;
  const generation = stopOutput();
  setControlsBusy(true);
  setText(els.quickStatus, "Mengirim permintaan ke backend. Gambar diambil oleh ESP32-CAM bila tersedia…");
  setText(els.resultWarnings, "");
  setText(els.resultText, "Menunggu hasil deteksi…");

  try {
    const form = new FormData();
    form.append("session_id", SESSION_ID);
    form.append("request_id", newRequestId());
    form.append("mode", mode);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    let response;
    try {
      response = await fetch("/api/quick", { method: "POST", body: form, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || `Server error ${response.status}`);
    setText(els.resultText, data.result || "Deteksi selesai, tetapi backend tidak mengembalikan ringkasan.");
    setText(els.resultWarnings, (data.warnings || []).join("\n"));
    setText(els.quickStatus, `Selesai (${data.processing_ms ?? "—"} ms). Pemrosesan dilakukan di backend.`);
    if (data.audio_job) pollQuickAudio(data.audio_job, data.result, generation);
    else if (data.result) speak(data.result);
  } catch (error) {
    const message = error.name === "AbortError"
      ? "Backend terlalu lama merespons. Periksa status server dan perangkat."
      : error.message || "Permintaan deteksi gagal.";
    setText(els.resultText, message);
    setText(els.quickStatus, "Permintaan tidak berhasil. Periksa koneksi ESP32-CAM dan backend.");
  } finally {
    quickBusy = false;
    setControlsBusy(false);
  }
}

function setConnectionStatus(state, label) {
  webSocketConnected = state === "connected";
  setIndicator(els.wsStatus, els.wsStatusLabel, state, label);
  updateSystemIndicator();
}

function scheduleWebSocketReconnect() {
  if (disposed || wsReconnectTimer) return;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWebSocket();
  }, wsRetryMs);
  wsRetryMs = Math.min(wsRetryMs * 2, 30000);
}

function connectWebSocket() {
  if (disposed) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  setConnectionStatus("standby", "Connecting");
  try {
    ws = new WebSocket(`${protocol}//${location.host}/ws`);
  } catch (error) {
    setConnectionStatus("disconnected", "Disconnected");
    scheduleWebSocketReconnect();
    return;
  }
  ws.onopen = () => {
    wsRetryMs = 2000;
    setConnectionStatus("connected", "Connected");
    ws.send(JSON.stringify({ type: "register", role: "web", session_id: SESSION_ID }));
  };
  ws.onclose = () => {
    setConnectionStatus("disconnected", "Disconnected");
    scheduleWebSocketReconnect();
  };
  ws.onerror = () => setConnectionStatus("disconnected", "Disconnected");
  ws.onmessage = (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message.type === "registered") {
      setConnectionStatus("connected", "Connected");
    } else if (message.type === "paired") {
      setText(els.deviceStatus, `ESP32 ${message.device_id || ""} berhasil dipasangkan.`);
      refreshSystemStatus();
    } else if (message.type === "start_recording") {
      startRecording();
    } else if (message.type === "stop_recording") {
      stopRecording();
    } else if (message.type === "toggle") {
      setText(els.deviceStatus, message.state === "on" ? "Sistem perangkat aktif." : "Sistem perangkat standby.");
    } else if (message.type === "status") {
      setText(els.resultText, message.message || "");
    }
  };
}

els.pairBtn?.addEventListener("click", () => {
  const deviceId = els.deviceIdInput?.value.trim();
  if (!deviceId) {
    setText(els.deviceStatus, "Masukkan ID perangkat terlebih dahulu.");
    return;
  }
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setText(els.deviceStatus, "WebSocket belum tersambung; perangkat belum dipasangkan.");
    return;
  }
  ws.send(JSON.stringify({ type: "pair_device", device_id: deviceId }));
  setText(els.deviceStatus, "Permintaan pairing dikirim ke ESP32.");
});

function setEsp32Status(text) {
  if (!connectedDevices.length) setText(els.deviceStatus, text);
}

function appendEsp32Log(text) {
  if (!els.esp32Log) return;
  const stamp = new Date().toLocaleTimeString("id-ID");
  const lines = (els.esp32Log.textContent || "").split("\n").filter(Boolean);
  lines.unshift(`${stamp} — ${text}`);
  els.esp32Log.textContent = lines.slice(0, 5).join("\n");
}

function handleEsp32Event(message) {
  if (!message || !message.type) return;
  const label = message.label || message.mode || "";
  if (message.type === "quick_started") {
    hwStartedAt = Date.now();
    setText(els.quickStatus, `Deteksi ${label} dimulai di backend (sumber: ${message.source || "perangkat"}). Backend mengambil gambar dari ESP32-CAM…`);
    appendEsp32Log(`Deteksi ${label} dimulai (${message.source || "perangkat"})`);
    renderHwState();
  } else if (message.type === "quick_rejected") {
    const reason = message.reason || "perintah tidak dimulai";
    setText(els.quickStatus, `Deteksi ${label} tidak dijalankan: ${reason}`);
    appendEsp32Log(`Deteksi ${label} ditolak: ${reason}`);
  } else if (message.type === "quick_result") {
    setText(els.resultText, message.result || "Backend tidak mengembalikan hasil.");
    setText(els.quickStatus, message.http_status === 200
      ? `Selesai (${message.processing_ms ?? "—"} ms). Audio diarahkan ke speaker ESP32.`
      : "Deteksi dari perangkat gagal diproses.");
    if (message.http_status === 200) {
      if (hwLast[message.mode] !== undefined) hwLast[message.mode] = { result: message.result || "", at: Date.now() };
      refreshSystemStatus();
    }
    renderHwState();
  } else if (message.type === "device_state") {
    // Opsional: perangkat/backend dapat mendorong status ke web (lihat KONTRAK_DATA_HARDWARE.md).
    const state = message.state && typeof message.state === "object" ? message.state : message;
    hwState = Object.assign({}, hwState, state);
    if (state.sign && typeof state.sign === "object") hwSign = state.sign;
    renderHwState();
  } else if (message.type === "sign_result") {
    const sign = message.sign && typeof message.sign === "object" ? message.sign : message;
    hwSign = sign;
    if (sign.name) hwLast.rambu = { result: `${sign.name}${sign.hour ? `, arah jam ${sign.hour}` : ""}`, at: Date.now() };
    renderHwState();
  }
}

function scheduleEsp32Reconnect() {
  if (disposed || esp32ReconnectTimer) return;
  esp32ReconnectTimer = setTimeout(() => {
    esp32ReconnectTimer = null;
    connectEsp32Stream();
  }, esp32RetryMs);
  esp32RetryMs = Math.min(esp32RetryMs * 2, 30000);
}

function connectEsp32Stream() {
  if (disposed || typeof EventSource === "undefined") return;
  if (esp32Source) {
    esp32Source.close();
    esp32Source = null;
  }
  try {
    esp32Source = new EventSource(`/api/esp32/stream?session_id=${encodeURIComponent(SESSION_ID)}`);
  } catch (error) {
    scheduleEsp32Reconnect();
    return;
  }
  esp32Source.onopen = () => { esp32RetryMs = 2000; };
  esp32Source.onmessage = (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message.type === "ready") return;
    handleEsp32Event(message);
  };
  esp32Source.onerror = () => {
    if (esp32Source) {
      esp32Source.close();
      esp32Source = null;
    }
    scheduleEsp32Reconnect();
  };
}

function ensureMicrophone() {
  if (audioStream && audioStream.getAudioTracks().some((track) => track.readyState === "live")) {
    return Promise.resolve(audioStream);
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    return Promise.reject(new Error("Mikrofon tidak tersedia di browser ini."));
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    video: false,
  }).then((stream) => {
    audioStream = stream;
    return stream;
  });
}

function bestAudioMimeType() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return "";
  return ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]
    .find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

function audioFileName(blob) {
  const type = (blob.type || "").toLowerCase();
  if (type.includes("ogg")) return "speech.ogg";
  if (type.includes("mp4")) return "speech.m4a";
  return "speech.webm";
}

async function startRecording() {
  if (isRecording || requestBusy || quickBusy) return;
  if (!window.MediaRecorder) {
    setText(els.talkStatus, "Browser ini tidak mendukung perekaman suara.");
    return;
  }
  isRecording = true;
  stopRequested = false;
  audioChunks = [];
  els.talkBtn?.setAttribute("aria-pressed", "true");
  setText(els.talkStatus, "Mendengarkan…");
  try {
    const stream = await ensureMicrophone();
    if (stopRequested) {
      isRecording = false;
      els.talkBtn?.setAttribute("aria-pressed", "false");
      return;
    }
    const mimeType = bestAudioMimeType();
    mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) audioChunks.push(event.data);
    };
    mediaRecorder.onerror = (event) => {
      console.error("MediaRecorder error", event.error || event);
      setText(els.talkStatus, "Perekaman suara gagal.");
    };
    mediaRecorder.onstop = async () => {
      if (recordingTimer) clearTimeout(recordingTimer);
      isRecording = false;
      els.talkBtn?.setAttribute("aria-pressed", "false");
      const blob = new Blob(audioChunks, { type: mediaRecorder?.mimeType || audioChunks[0]?.type || "audio/webm" });
      audioChunks = [];
      if (blob.size < 256) {
        setText(els.talkStatus, "Rekaman terlalu singkat. Coba lagi.");
        return;
      }
      await sendToServer({ audioBlob: blob });
    };
    mediaRecorder.start(100);
    recordingTimer = setTimeout(stopRecording, 15000);
  } catch (error) {
    isRecording = false;
    els.talkBtn?.setAttribute("aria-pressed", "false");
    setText(els.talkStatus, `Mikrofon tidak dapat digunakan: ${error.message}`);
  }
}

function stopRecording() {
  stopRequested = true;
  if (recordingTimer) {
    clearTimeout(recordingTimer);
    recordingTimer = null;
  }
  if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
  else if (isRecording) {
    isRecording = false;
    els.talkBtn?.setAttribute("aria-pressed", "false");
  }
}

els.talkBtn?.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  startRecording();
});
["pointerup", "pointercancel", "pointerleave"].forEach((type) => {
  els.talkBtn?.addEventListener(type, (event) => {
    event.preventDefault();
    stopRecording();
  });
});

async function sendToServer({ transcript = "", audioBlob = null } = {}) {
  if (requestBusy || quickBusy) return;
  requestBusy = true;
  stopOutput();
  setText(els.talkStatus, "Mengirim permintaan suara…");
  try {
    const form = new FormData();
    form.append("session_id", SESSION_ID);
    form.append("request_id", newRequestId());
    if (transcript) form.append("transcript", transcript);
    if (audioBlob) form.append("audio", audioBlob, audioFileName(audioBlob));
    const response = await fetch("/api/upload", { method: "POST", body: form });
    const data = await response.json().catch(() => ({}));
    if (data.status === "ignored" || data.duplicate_suppressed) {
      if (data.result) setText(els.resultText, data.result);
      setText(els.talkStatus, "Siap mendengarkan.");
      return;
    }
    if (!response.ok || !["success", "partial"].includes(data.status)) {
      throw new Error(data.message || "Layanan suara tidak tersedia.");
    }
    setText(els.resultText, data.result || "Tidak ada jawaban dari backend.");
    setText(els.quickStatus, "Permintaan suara selesai.");
    setText(els.talkStatus, "Siap mendengarkan.");
    if (data.audio_url) {
      const url = `${data.audio_url}?rid=${encodeURIComponent(data.request_id || "")}`;
      if (data.audio_output !== "esp32") playResultAudio(url, data.result);
      else lastAudioUrl = url;
    } else if (data.audio_output !== "esp32") {
      speak(data.result);
    }
  } catch (error) {
    setText(els.resultText, error.message || "Server tidak dapat terhubung.");
    setText(els.talkStatus, "Siap mendengarkan.");
  } finally {
    requestBusy = false;
    isRecording = false;
    els.talkBtn?.setAttribute("aria-pressed", "false");
  }
}

quickButtons.forEach((button) => button.addEventListener("click", () => runQuick(button.dataset.mode)));
els.virtualButton?.addEventListener("click", () => {
  els.virtualButton.setAttribute("aria-pressed", "true");
  setText(els.virtualButtonStatus, "Simulasi visual saja — perintah tidak dikirim ke ESP32.");
  setTimeout(() => els.virtualButton?.setAttribute("aria-pressed", "false"), 250);
});
els.navToggle?.addEventListener("click", () => {
  const expanded = els.navToggle.getAttribute("aria-expanded") === "true";
  els.navToggle.setAttribute("aria-expanded", String(!expanded));
  els.primaryNav?.classList.toggle("is-open", !expanded);
});
els.primaryNav?.querySelectorAll("a").forEach((link) => {
  link.addEventListener("click", () => {
    els.navToggle?.setAttribute("aria-expanded", "false");
    els.primaryNav?.classList.remove("is-open");
  });
});

window.addEventListener("pagehide", () => {
  disposed = true;
  stopOutput();
  if (healthTimer) clearInterval(healthTimer);
  if (deviceTelemetryTimer) clearInterval(deviceTelemetryTimer);
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  if (esp32ReconnectTimer) clearTimeout(esp32ReconnectTimer);
  if (ws) ws.close();
  if (esp32Source) esp32Source.close();
  if (audioStream) audioStream.getTracks().forEach((track) => track.stop());
});

/* ===== Hardware Mode: koneksi backend/WebSocket/ESP32 =====
   Logika di bawah ini sama dengan versi sebelumnya. Bedanya, koneksi tidak
   lagi dimulai otomatis saat halaman dibuka, melainkan hanya ketika pengguna
   memilih Hardware Mode (start) dan dihentikan penuh saat kembali ke
   Standalone Simulation (stopHardware). hwGen mencegah balapan jika pengguna
   berpindah mode dengan cepat. */
let hardwareActive = false;
let hwGen = 0;

async function start() {
  if (hardwareActive) return;
  hardwareActive = true;
  disposed = false;
  wsRetryMs = 2000;
  esp32RetryMs = 2000;
  const gen = ++hwGen;
  const stale = () => !hardwareActive || gen !== hwGen;
  setIndicator(els.wsStatus, els.wsStatusLabel, "standby", "Connecting");
  setIndicator(els.mainStatus, els.mainStatusLabel, "standby", "Checking");
  setIndicator(els.camStatus, els.camStatusLabel, "standby", "Checking");
  try {
    const response = await fetch("/api/client_config", { cache: "no-store" });
    if (!response.ok) throw new Error(`Konfigurasi server gagal (${response.status})`);
    clientConfig = await response.json();
  } catch (error) {
    setText(els.quickStatus, "Konfigurasi backend tidak tersedia; periksa server.");
    console.warn("Konfigurasi Spider Sense tidak dapat dimuat:", error);
  }
  if (stale()) return;
  connectWebSocket();
  connectEsp32Stream();
  await refreshSystemStatus();
  if (stale()) return;
  await refreshDeviceTelemetry();
  if (stale()) return;
  healthTimer = setInterval(refreshSystemStatus, 30000);
  deviceTelemetryTimer = setInterval(refreshDeviceTelemetry, 2000);
}

function stopHardware() {
  if (!hardwareActive) return;
  hardwareActive = false;
  hwGen += 1;
  disposed = true; // menghentikan reconnect WebSocket/SSE dan polling audio
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
  if (deviceTelemetryTimer) { clearInterval(deviceTelemetryTimer); deviceTelemetryTimer = null; }
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (esp32ReconnectTimer) { clearTimeout(esp32ReconnectTimer); esp32ReconnectTimer = null; }
  if (isRecording) stopRecording();
  if (ws) { ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null; try { ws.close(); } catch (e) { /* abaikan */ } ws = null; }
  if (esp32Source) { esp32Source.close(); esp32Source = null; }
  if (audioStream) { audioStream.getTracks().forEach((track) => track.stop()); audioStream = null; }
  stopOutput();
  webSocketConnected = false;
  backendReachable = false;
  deviceTelemetryKnown = false;
  connectedDevices = [];
  cameraReachable = null;
  resetHwState();
}

window.runQuick = runQuick;
window.spiderSense = {
  MODES: ESP32_MODES,
  runQuick,
  deteksiObjek: () => runQuick("objek"),
  deteksiEkspresi: () => runQuick("ekspresi"),
  deteksiRambu: () => runQuick("rambu"),
  handleEsp32Event,
};

// start() tidak lagi dipanggil otomatis: Hardware Mode dimulai dari pemilih mode
// (lihat modul "Standalone Simulation Mode" di bagian paling bawah file ini).

/* ===== Router halaman berbasis hash: #home #components #workflow #simulation =====
   Setiap halaman hanya menampilkan satu .view; navbar & footer dipakai bersama.
   WebSocket/ESP32/kamera tetap berjalan di latar belakang saat berpindah halaman. */
const VIEW_IDS = ["home", "components", "workflow", "simulation"];
const VIEW_TITLES = {
  home: "Spider Sense — Smart Assistance System",
  components: "Components — Spider Sense",
  workflow: "Workflow — Spider Sense",
  simulation: "Simulation — Spider Sense",
};
function showView() {
  const hash = location.hash.slice(1);
  const id = VIEW_IDS.includes(hash) ? hash : "home";
  document.querySelectorAll(".view").forEach((view) => view.classList.toggle("is-active", view.id === `v-${id}`));
  document.querySelectorAll(".nav-links > a").forEach((link) => {
    const active = link.getAttribute("href") === `#${id}`;
    link.classList.toggle("is-active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  document.title = VIEW_TITLES[id];
  window.scrollTo({ top: 0, behavior: "instant" });
}
window.addEventListener("hashchange", showView);
showView(); // tampilkan halaman sesuai URL saat pertama dibuka (default: Home)

document.getElementById("backToTop")?.addEventListener("click", () => {
  window.scrollTo({ top: 0, behavior: "smooth" });
});
/* =====================================================================
   STANDALONE SIMULATION MODE + pemilih mode
   ---------------------------------------------------------------------
   Seluruh kode di bawah berjalan 100% di browser: tidak memanggil /api/*,
   tidak membuka WebSocket/EventSource, tidak memakai ESP32 maupun kamera.
   Semua hasil adalah DATA CONTOH; tidak ada model AI yang dijalankan.
   Hardware Mode memakai kode lama di atas (start / stopHardware).
   ===================================================================== */
(function setupSimulation() {
  const $ = (id) => document.getElementById(id);
  const panelSim = $("simPanel");
  const panelHw = $("hardwarePanel");
  if (!panelSim || !panelHw) return;

  /* ---------- Gambar contoh (SVG dibuat di browser, tanpa file gambar) ---------- */
  const svgUri = (svg) => "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);

  function drawSign(x, type) {
    const cy = 130, base = 330;
    const pole = `<rect x="${x - 3}" y="${cy + 40}" width="6" height="${base - cy - 40}" fill="#6B6354"/>`;
    let shape;
    if (type === "stop") {
      const pts = Array.from({ length: 8 }, (_, k) => {
        const a = (Math.PI / 180) * (22.5 + 45 * k);
        return `${(x + 44 * Math.cos(a)).toFixed(1)},${(cy + 44 * Math.sin(a)).toFixed(1)}`;
      }).join(" ");
      shape = `<polygon points="${pts}" fill="#B4523A" stroke="#fff" stroke-width="3"/><text x="${x}" y="${cy + 8}" text-anchor="middle" font-family="Arial,sans-serif" font-weight="700" font-size="21" fill="#fff">STOP</text>`;
    } else if (type === "noentry") {
      shape = `<circle cx="${x}" cy="${cy}" r="42" fill="#B4523A" stroke="#fff" stroke-width="3"/><rect x="${x - 26}" y="${cy - 7}" width="52" height="14" rx="3" fill="#fff"/>`;
    } else {
      shape = `<rect x="${x - 42}" y="${cy - 42}" width="84" height="84" rx="10" fill="#4F6D8A" stroke="#fff" stroke-width="3"/><polygon points="${x},${cy - 30} ${x + 28},${cy + 22} ${x - 28},${cy + 22}" fill="#fff"/><circle cx="${x}" cy="${cy - 4}" r="4.5" fill="#4F6D8A"/><path d="M${x} ${cy + 1}v12m0 0-5 7m5-7 5 7M${x - 7} ${cy + 5}h14" stroke="#4F6D8A" stroke-width="3" stroke-linecap="round" fill="none"/>`;
    }
    return { svg: pole + shape, box: [x - 46, cy - 46, 92, 92] };
  }

  function drawPerson(x, mood) {
    const base = 360, cy = base - 205;
    const eyeR = mood === "surprised" ? 4.6 : 3.4;
    let mouth;
    if (mood === "happy") mouth = `<path d="M${x - 12} ${cy + 9}Q${x} ${cy + 23} ${x + 12} ${cy + 9}" stroke="#403B32" stroke-width="3" fill="none" stroke-linecap="round"/>`;
    else if (mood === "surprised") mouth = `<ellipse cx="${x}" cy="${cy + 15}" rx="6" ry="8" fill="#403B32"/>`;
    else mouth = `<path d="M${x - 9} ${cy + 14}h18" stroke="#403B32" stroke-width="3" stroke-linecap="round"/>`;
    const brows = mood === "surprised"
      ? `<path d="M${x - 17} ${cy - 13}q6-7 12 0M${x + 5} ${cy - 13}q6-7 12 0" stroke="#403B32" stroke-width="2.5" fill="none" stroke-linecap="round"/>` : "";
    const svg = `<rect x="${x - 24}" y="285" width="20" height="75" rx="5" fill="#403B32"/><rect x="${x + 4}" y="285" width="20" height="75" rx="5" fill="#403B32"/>
      <rect x="${x - 34}" y="187" width="68" height="105" rx="22" fill="#78866B"/>
      <circle cx="${x}" cy="${cy}" r="32" fill="#E5C3A6" stroke="#C9A58A" stroke-width="2"/>
      <path d="M${x - 32} ${cy - 4}A32 32 0 0 1 ${x + 32} ${cy - 4}Q${x} ${cy - 22} ${x - 32} ${cy - 4}Z" fill="#403B32"/>
      <circle cx="${x - 11}" cy="${cy - 3}" r="${eyeR}" fill="#403B32"/><circle cx="${x + 11}" cy="${cy - 3}" r="${eyeR}" fill="#403B32"/>${brows}${mouth}`;
    return { svg, box: [x - 36, cy - 36, 72, 72] };
  }

  function drawObject(x, type) {
    const base = 368;
    if (type === "chair") {
      return {
        svg: `<rect x="${x - 34}" y="${base - 38}" width="8" height="38" fill="#7A4228"/><rect x="${x + 26}" y="${base - 38}" width="8" height="38" fill="#7A4228"/>
          <rect x="${x - 36}" y="${base - 50}" width="72" height="12" rx="3" fill="#A5603F"/>
          <rect x="${x - 36}" y="${base - 112}" width="10" height="66" rx="3" fill="#A5603F"/><rect x="${x - 36}" y="${base - 112}" width="44" height="10" rx="3" fill="#A5603F"/>`,
        box: [x - 40, base - 116, 80, 116],
      };
    }
    if (type === "bin") {
      return {
        svg: `<polygon points="${x - 28},${base - 86} ${x + 28},${base - 86} ${x + 22},${base} ${x - 22},${base}" fill="#5C6A50"/><rect x="${x - 32}" y="${base - 96}" width="64" height="10" rx="3" fill="#4F5C44"/>
          <path d="M${x - 12} ${base - 70}v56M${x}  ${base - 70}v56M${x + 12} ${base - 70}v56" stroke="#78866B" stroke-width="3" stroke-linecap="round"/>`,
        box: [x - 34, base - 98, 68, 98],
      };
    }
    return {
      svg: `<rect x="${x - 42}" y="${base - 58}" width="84" height="58" rx="3" fill="#C9A06A" stroke="#A8804F" stroke-width="2"/><rect x="${x - 6}" y="${base - 58}" width="12" height="58" fill="#E5D7C3" opacity=".8"/>`,
      box: [x - 44, base - 60, 88, 60],
    };
  }

  function buildScene(def) {
    const o = drawObject(def.obj.x, def.obj.type);
    const f = drawPerson(def.face.x, def.face.mood);
    const s = drawSign(def.sign.x, def.sign.type);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">
      <rect width="640" height="400" fill="${def.sky}"/><circle cx="${def.sun}" cy="64" r="30" fill="#F1D8C8"/>
      <g fill="${def.far}" opacity=".75"><rect x="18" y="176" width="92" height="130"/><rect x="118" y="208" width="68" height="98"/><rect x="430" y="190" width="84" height="116"/><rect x="522" y="164" width="100" height="142"/></g>
      <rect y="300" width="640" height="100" fill="${def.ground}"/><rect y="300" width="640" height="6" fill="#A8B59A"/>
      <path d="M0 392H640" stroke="#A8957C" stroke-width="2" stroke-dasharray="26 18"/>
      ${s.svg}${f.svg}${o.svg}</svg>`;
    const pct = (b) => [(b[0] / 640) * 100, (b[1] / 400) * 100, (b[2] / 640) * 100, (b[3] / 400) * 100];
    return Object.assign({}, def, {
      src: svgUri(svg),
      boxes: { objek: pct(o.box), ekspresi: pct(f.box), rambu: pct(s.box) },
    });
  }

  const SCENES = [
    { id: "trotoar", name: "Trotoar pagi", sky: "#F1E4CC", ground: "#D8C8AD", far: "#C9B79C", sun: 90,
      obj: { x: 150, type: "chair", label: "Kursi", phrase: "kursi", conf: 91 },
      face: { x: 350, mood: "happy", label: "Senang", phrase: "senang", conf: 87 },
      sign: { x: 540, type: "stop", label: "Rambu Berhenti (STOP)", phrase: "berhenti", conf: 94 } },
    { id: "persimpangan", name: "Persimpangan", sky: "#EADFC8", ground: "#CDBB9E", far: "#A8B59A", sun: 540,
      sign: { x: 110, type: "noentry", label: "Rambu Dilarang Masuk", phrase: "dilarang masuk", conf: 89 },
      face: { x: 300, mood: "surprised", label: "Terkejut", phrase: "terkejut", conf: 82 },
      obj: { x: 500, type: "bin", label: "Tong sampah", phrase: "tong sampah", conf: 88 } },
    { id: "taman", name: "Taman kota", sky: "#EFE6D6", ground: "#CFC3A4", far: "#78866B", sun: 320,
      face: { x: 120, mood: "neutral", label: "Netral", phrase: "netral", conf: 85 },
      obj: { x: 330, type: "box", label: "Kardus", phrase: "kardus", conf: 86 },
      sign: { x: 530, type: "crossing", label: "Rambu Penyeberangan", phrase: "penyeberangan pejalan kaki", conf: 92 } },
  ].map(buildScene);

  /* Hasil contoh tetap untuk gambar unggahan (gambar tidak dianalisis). */
  const GENERIC = {
    objek: { label: "Objek (contoh)", phrase: "objek contoh", conf: 80, box: [28, 30, 44, 56] },
    ekspresi: { label: "Ekspresi senang (contoh)", phrase: "senang", conf: 80, box: [36, 14, 28, 42] },
    rambu: { label: "Rambu berhenti (contoh)", phrase: "berhenti", conf: 80, box: [62, 12, 26, 36] },
  };


  /* =====================================================================
     MESIN PERANGKAT SIMULASI
     Semua nilai di bawah adalah ASUMSI CONTOH untuk demonstrasi.
     Waktu memakai performance.now() (jam monoton): cooldown berupa tenggat
     absolut, jadi tidak bisa dilewati dengan menggeser slider, mengganti
     mode, atau memperbarui tampilan.
     ===================================================================== */
  const TRIGGER_CM = 100;        // ambang pemicu deteksi objek (≈ 1 m)
  const TRIGGER_READS = 3;       // pembacaan berturut-turut yang diperlukan
  const SENSOR_MS = 200;         // periode baca ultrasonic
  const NORMAL_BUZZ_MS = 3000;   // Mode Biasa: interval buzzer tetap
  const NORMAL_LED_MS = 1500;    // Mode Biasa: interval LED tetap
  const SAVER_LED_MS = 1000;     // Mode Hemat Daya: interval LED tetap
  const BUZZ_ON_MS = 90, LED_ON_MS = 160;
  const saverBuzzMs = (cm) => Math.min(2000, Math.max(100, Math.round(cm * 5)));
  const STAGE_MS = { signal: 700, capture: 900, process: 1400 };
  const FRAME = { w: 640, h: 400, fov: 66 };   // frame kamera simulasi & sudut pandang asumsi
  const SIGN_CY = 150;
  const TL_WINDOW = 6000;

  const SIGN_PRESETS = [
    { name: "Rambu Berhenti", type: "stop", cx: 120, w: 85 },
    { name: "Rambu Dilarang Masuk", type: "noentry", cx: 330, w: 130 },
    { name: "Rambu Penyeberangan", type: "crossing", cx: 540, w: 60 },
    { name: "Rambu Berhenti", type: "stop", cx: 300, w: 200 },
  ];

  const D = {
    power: true, mode: "normal", distance: 120,
    reading: null, lastRead: 0, consec: 0, blockedLogged: false,
    stage: "idle", stageAt: 0, cooldownUntil: 0, cooldownMs: 30000, coolTotal: 30000,
    triggers: 0, blocked: 0, captured: null, objResult: null, objDone: false,
    rb: { present: true, name: "Rambu Berhenti", type: "stop", cx: 120, w: 85, frame: 0, lastFrame: 0, lastAuto: 0, autoIdx: 0, auto: false },
    cal: { px: 85, m: 2 },
    lastBuzz: -1e9, lastLed: -1e9, buzzOn: false, ledOn: false,
    beeps: [], flashes: [],
    source: null, uploadUrl: null,
    speakObj: "", speakRb: "",
  };
  const E = {
    modeBtns: Array.from(document.querySelectorAll("[data-app-mode]")),
    banner: $("modeBanner"), bannerTitle: $("modeBannerTitle"), bannerText: $("modeBannerText"),
    power: $("simPower"), powerLabel: $("simPowerLabel"), modeBtn: $("simModeBtn"), modeName: $("simModeName"), modeNext: $("simModeNext"),
    tiles: { power: $("tPower"), mode: $("tMode"), sensor: $("tSensor"), buzzer: $("tBuzzer"), led: $("tLed"), obj: $("tObj"), rambu: $("tRambu"), send: $("tSend") },
    range: $("simDistance"), num: $("simDistNum"), distVal: $("simDistanceValue"), zone: $("simZone"), trigger: $("simTrigger"),
    obj: $("simObj"), rings: Array.from(document.querySelectorAll("#simRings path")),
    ledBulb: $("simLedBulb"), ledText: $("simLedText"), buzzIcon: $("simBuzzIcon"), buzzText: $("simBuzzText"),
    tlBuzz: $("simTlBuzz"), tlLed: $("simTlLed"), buzzSound: $("simBuzzSound"), intervalNote: $("simIntervalNote"),
    steps: Array.from(document.querySelectorAll("#simSteps li")), coolText: $("simCoolText"), coolFill: $("simCoolFill"), coolSel: $("simCoolSel"), objMeta: $("simObjMeta"),
    stage: $("simDetectStage"), detectImg: $("simDetectImg"), detectEmpty: $("simDetectEmpty"), box: $("simBox"), boxLabel: $("simBoxLabel"),
    resLabel: $("simResultLabel"), resDesc: $("simResultDesc"), conf: $("simConf"), confVal: $("simConfValue"), confFill: $("simConfFill"),
    thumbs: $("simThumbs"), uploadBtn: $("simUploadBtn"), upload: $("simUpload"), srcNote: $("simSrcNote"),
    objLock: $("simObjLock"), rbLock: $("simRbLock"),
    rbSvg: $("rbSvg"), rbSign: $("rbSign"), rbOverlay: $("rbOverlay"), rbLink: $("rbLink"), rbBox: $("rbBox"), rbCenter: $("rbSignCenter"), rbBoxLabel: $("rbBoxLabel"), rbCenterLabel: $("rbSignCenterLabel"),
    rbLed: $("rbLed"), rbScan: $("rbScan"), rbLabel: $("rbLabel"), rbDesc: $("rbDesc"),
    clkWedge: $("clkWedge"), clkNums: $("clkNums"), clkHand: $("clkHand"),
    rbCx: $("rbCx"), rbCxVal: $("rbCxVal"), rbW: $("rbW"), rbWVal: $("rbWVal"), calPx: $("calPx"), calM: $("calM"), rbAuto: $("rbAuto"),
    cW: $("cW"), cDist: $("cDist"), cBox: $("cBox"), cDx: $("cDx"), cAng: $("cAng"), cHour: $("cHour"),
    speechText: $("simSpeechText"), speakObj: $("simSpeakObj"), speakRb: $("simSpeakRb"), stopBtn: $("simStopBtn"), autoSpeak: $("simAutoSpeak"),
    audioLed: $("simAudioLed"), audioStatus: $("simAudioStatus"), log: $("simLog"),
  };
  const clock = (d) => d.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const nowMs = () => performance.now();
  const fmtM = (v) => v.toFixed(1).replace(".", ",");
  const setTxt = (el, v) => { if (el && el.textContent !== v) el.textContent = v; };
  const setTile = (tile, state, text) => { tile.dataset.state = state; setTxt(tile.querySelector("strong"), text); };
  const isActiveNormal = () => D.power && D.mode === "normal";

  /* ---------- Log ---------- */
  const logLines = [];
  function log(text) {
    logLines.unshift(`${clock(new Date())}  ${text}`);
    if (logLines.length > 40) logLines.pop();
    E.log.textContent = "";
    logLines.slice(0, 10).forEach((l) => { const li = document.createElement("li"); li.textContent = l; E.log.appendChild(li); });
  }

  /* ---------- Audio (speechSynthesis) ---------- */
  const hasSpeech = "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
  let speechId = 0;
  function audioState(state, text) { E.audioLed.dataset.state = state; E.audioStatus.textContent = text; E.stopBtn.disabled = state !== "busy"; }
  function stopSpeech(silent) {
    if (!hasSpeech) return;
    const was = speechSynthesis.speaking || speechSynthesis.pending;
    speechId += 1;
    speechSynthesis.cancel();
    if (was) audioState("idle", silent ? "Audio siap." : "Suara dihentikan.");
  }
  function speak(text) {
    if (!hasSpeech || !text) return;
    const id = ++speechId;
    speechSynthesis.cancel();
    E.speechText.textContent = `“${text}”`;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "id-ID";
    const voice = speechSynthesis.getVoices().find((v) => v.lang && v.lang.toLowerCase().startsWith("id"));
    if (voice) u.voice = voice;
    u.onstart = () => { if (id === speechId) audioState("busy", "Memutar audio…"); };
    u.onend = () => { if (id === speechId) audioState("done", "Selesai diputar."); };
    u.onerror = () => { if (id === speechId) audioState("idle", "Audio tidak dapat diputar atau dihentikan."); };
    audioState("busy", voice ? "Memutar audio…" : "Memutar audio (suara Indonesia tidak ditemukan; memakai suara default browser)…");
    speechSynthesis.speak(u);
  }
  function refreshSpeakButtons() {
    if (!hasSpeech) return;
    E.speakObj.disabled = !D.speakObj;
    E.speakRb.disabled = !D.speakRb;
  }

  /* ---------- Nada buzzer (opsional, WebAudio) ---------- */
  let actx = null;
  function beepSound() {
    if (!E.buzzSound.checked || !actx) return;
    try {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = "square"; o.frequency.value = 2000; g.gain.value = 0.04;
      o.connect(g); g.connect(actx.destination);
      o.start(); o.stop(actx.currentTime + BUZZ_ON_MS / 1000);
    } catch (e) { /* abaikan */ }
  }

  /* ---------- Deteksi objek ---------- */
  function setSource(src) {
    D.source = src;
    Array.from(E.thumbs.children).forEach((b, i) => b.setAttribute("aria-pressed", String(src.kind === "sample" && src.index === i)));
    E.srcNote.textContent = src.kind === "upload"
      ? `Sumber: ${src.name} (unggahan; hasil deteksi tetap berupa contoh, gambar tidak dianalisis).`
      : `Sumber: gambar contoh “${src.name}”.`;
  }
  function objResultFor(snap, reading) {
    const scene = snap.scene;
    let label, phrase, conf, box, generic = false;
    if (scene) { label = scene.obj.label; phrase = scene.obj.phrase; conf = scene.obj.conf; box = scene.boxes.objek; }
    else { const g = GENERIC.objek; label = g.label; phrase = g.phrase; conf = g.conf; box = g.box; generic = true; }
    let desc = `${label} terdeteksi di depan Anda; jarak ultrasonic saat pemicu ${reading} cm (data simulasi).`;
    if (generic) desc += " Posisi kotak dan hasil ini contoh tetap; gambar Anda tidak dianalisis.";
    return { label, desc, conf, box, speech: `Objek terdeteksi di depan Anda: ${phrase}, sekitar ${reading} sentimeter.` };
  }
  function startPipeline(now) {
    D.stage = "signal"; D.stageAt = now; D.objDone = false;
    D.cooldownMs = Number(E.coolSel.value) * 1000;
    D.coolTotal = D.cooldownMs;
    D.cooldownUntil = now + D.cooldownMs;
    D.triggers += 1; D.blockedLogged = false;
    D.captured = { reading: D.reading, snap: D.source };
    D.objResult = null;
    log(`Pemicu: jarak ${D.reading} cm ≤ ${TRIGGER_CM} cm. ESP32 mengirim sinyal ke kamera.`);
    log(`Cooldown ${D.coolTotal / 1000} dtk dimulai.`);
  }
  function abortPipeline(reason) {
    if (D.stage !== "idle") log(`Proses deteksi objek dibatalkan: ${reason}.`);
    D.stage = "idle";
  }
  function pipelineTick(now) {
    if (D.stage === "idle") return;
    if (D.stage === "signal" && now - D.stageAt >= STAGE_MS.signal) { D.stage = "capture"; D.stageAt = now; log("Kamera mengambil gambar (simulasi)."); }
    else if (D.stage === "capture" && now - D.stageAt >= STAGE_MS.capture) { D.stage = "process"; D.stageAt = now; log("Web server menjalankan deteksi (simulasi, tanpa model AI)."); }
    else if (D.stage === "process" && now - D.stageAt >= STAGE_MS.process) {
      D.stage = "idle"; D.objDone = true;
      D.objResult = objResultFor(D.captured.snap, D.captured.reading);
      D.speakObj = D.objResult.speech;
      log(`Hasil contoh: ${D.objResult.label} (SIMULATION RESULT).`);
      refreshSpeakButtons();
      if (E.autoSpeak.checked) speak(D.speakObj);
    }
  }
  function onSensorRead(now) {
    D.reading = D.distance;
    if (D.mode !== "normal") { D.consec = 0; return; }
    if (D.reading <= TRIGGER_CM) D.consec += 1; else { D.consec = 0; D.blockedLogged = false; }
    if (D.consec >= TRIGGER_READS && D.stage === "idle") {
      if (now < D.cooldownUntil) {
        if (!D.blockedLogged) {
          D.blocked += 1; D.blockedLogged = true;
          log(`Pemicu ditahan: cooldown tersisa ${Math.ceil((D.cooldownUntil - now) / 1000)} dtk.`);
        }
      } else startPipeline(now);
    }
  }

  function renderObject(now) {
    const remain = Math.max(0, D.cooldownUntil - now);
    const cooling = remain > 0;
    const trig = D.reading != null && D.reading <= TRIGGER_CM;
    // langkah-langkah
    const order = ["signal", "capture", "process"];
    const si = order.indexOf(D.stage);
    const st = ["idle", "idle", "idle", "idle", "idle", "idle", "idle"];
    if (isActiveNormal()) {
      st[0] = "done";
      st[1] = trig ? (D.consec >= TRIGGER_READS ? "done" : "active") : "idle";
      if (D.stage !== "idle") {
        st[0] = st[1] = "done";
        st[2] = si === 0 ? "active" : "done";
        if (si >= 1) st[3] = si === 1 ? "active" : "done";
        if (si >= 2) st[4] = "active";
      } else if (D.objDone) { st[1] = st[2] = st[3] = st[4] = st[5] = "done"; }
      if (cooling && D.triggers > 0) st[6] = "active";
    }
    E.steps.forEach((li, i) => { if (li.dataset.state !== st[i]) li.dataset.state = st[i]; });
    // cooldown
    if (cooling) {
      setTxt(E.coolText, `${Math.ceil(remain / 1000)} dtk lagi`);
      E.coolFill.style.width = `${(remain / D.coolTotal) * 100}%`;
    } else { setTxt(E.coolText, "Siap"); E.coolFill.style.width = "0%"; }
    setTxt(E.objMeta, `Pemicu dijalankan: ${D.triggers} · Pemicu tertahan cooldown: ${D.blocked}`);
    // trigger text
    let tt;
    if (!D.power) tt = "Perangkat OFF: sensor tidak membaca. Objek virtual tetap bisa digeser.";
    else if (D.mode === "saver") tt = `Sensor membaca ${D.reading ?? "—"} cm. Mode Hemat Daya: pemicu deteksi objek dinonaktifkan; jarak hanya mengatur interval buzzer.`;
    else if (D.reading == null) tt = "Menunggu pembacaan sensor…";
    else if (trig) tt = `Sensor ${D.reading} cm ≤ ${TRIGGER_CM} cm: kondisi pemicu ${D.consec >= TRIGGER_READS ? "TERPENUHI" : `terpenuhi sementara (${D.consec}/${TRIGGER_READS} pembacaan)`}${cooling && D.stage === "idle" ? "; deteksi ditahan cooldown" : ""}.`;
    else tt = `Sensor ${D.reading} cm > ${TRIGGER_CM} cm: kondisi pemicu belum terpenuhi.`;
    setTxt(E.trigger, tt);
    // gambar & hasil
    const showImg = D.captured && (D.stage === "capture" || D.stage === "process" || D.objDone);
    E.detectImg.hidden = !showImg;
    E.detectEmpty.hidden = !!showImg;
    if (showImg && E.detectImg.getAttribute("src") !== D.captured.snap.src) E.detectImg.src = D.captured.snap.src;
    E.stage.classList.toggle("is-processing", D.stage === "process");
    const r = D.objResult;
    E.box.hidden = !r;
    if (r) {
      const [l, t, w, h] = r.box;
      E.box.style.cssText = `left:${l}%;top:${t}%;width:${w}%;height:${h}%`;
      E.box.classList.toggle("label-in", t < 14);
      E.box.classList.toggle("label-right", l + w > 62);
      setTxt(E.boxLabel, `${r.label} · DEMO`);
    }
    setTxt(E.resLabel, r ? r.label : D.stage !== "idle" ? "Memproses…" : "—");
    setTxt(E.resDesc, r ? r.desc : D.stage !== "idle" ? "Web server sedang memproses gambar (simulasi)." : "Belum ada hasil deteksi objek.");
    E.conf.hidden = !r;
    if (r) { setTxt(E.confVal, `${r.conf}% · contoh`); E.confFill.style.width = `${r.conf}%`; }
  }

  /* ---------- Deteksi rambu ---------- */
  const CLOCK_R = 76;
  function buildClock() {
    let s = "";
    for (let h = 1; h <= 12; h++) {
      const a = (h * 30 * Math.PI) / 180;
      s += `<text id="clkN${h}" x="${(100 + CLOCK_R * Math.sin(a)).toFixed(1)}" y="${(105 - CLOCK_R * Math.cos(a)).toFixed(1)}">${h}</text>`;
    }
    E.clkNums.innerHTML = s;
    const half = FRAME.fov / 2, rad = (d) => (d * Math.PI) / 180;
    const p = (deg, r) => `${(100 + r * Math.sin(rad(deg))).toFixed(1)} ${(100 - r * Math.cos(rad(deg))).toFixed(1)}`;
    E.clkWedge.setAttribute("d", `M100 100L${p(-half, 90)}A90 90 0 0 1 ${p(half, 90)}Z`);
  }
  function computeRambu() {
    const R = D.rb;
    if (!R.present) return null;
    const f = (FRAME.w / 2) / Math.tan((FRAME.fov / 2) * Math.PI / 180);
    const dx = R.cx - FRAME.w / 2;
    const ang = Math.atan2(dx, f) * 180 / Math.PI;
    let hour = Math.round(ang / 30);
    hour = ((hour % 12) + 12) % 12 || 12;
    const dist = (D.cal.px * D.cal.m) / R.w;
    return { name: R.name, w: R.w, cx: R.cx, cy: SIGN_CY, dx, ang, hour, dist };
  }
  function signShape(type) {
    if (type === "stop") {
      const pts = Array.from({ length: 8 }, (_, k) => { const a = (Math.PI / 180) * (22.5 + 45 * k); return `${(45.5 * Math.cos(a)).toFixed(1)},${(45.5 * Math.sin(a)).toFixed(1)}`; }).join(" ");
      return `<polygon points="${pts}" fill="#B4523A" stroke="#fff" stroke-width="3"/><text y="8" text-anchor="middle" font-family="Arial,sans-serif" font-weight="700" font-size="22" fill="#fff">STOP</text>`;
    }
    if (type === "noentry") return `<circle r="42" fill="#B4523A" stroke="#fff" stroke-width="3"/><rect x="-26" y="-7" width="52" height="14" rx="3" fill="#fff"/>`;
    return `<rect x="-42" y="-42" width="84" height="84" rx="10" fill="#4F6D8A" stroke="#fff" stroke-width="3"/><polygon points="0,-30 28,22 -28,22" fill="#fff"/><circle cy="-4" r="4.5" fill="#4F6D8A"/><path d="M0 1v12m0 0-5 7m5-7 5 7M-7 5h14" stroke="#4F6D8A" stroke-width="3" stroke-linecap="round" fill="none"/>`;
  }
  let lastSignKey = "";
  function renderRambu(now) {
    const live = isActiveNormal();
    const r = computeRambu();
    const R = D.rb;
    // kontrol & rumus
    setTxt(E.rbCxVal, String(R.cx)); setTxt(E.rbWVal, String(R.w));
    if (r) {
      const key = `${R.type}|${R.cx}|${R.w}`;
      if (key !== lastSignKey) {
        lastSignKey = key;
        const s = R.w / 84, sy = SIGN_CY, bottom = sy + R.w / 2, pw = Math.max(4, R.w * 0.07);
        E.rbSign.innerHTML = `<rect x="${(R.cx - pw / 2).toFixed(1)}" y="${bottom.toFixed(1)}" width="${pw.toFixed(1)}" height="${Math.max(0, 330 - bottom).toFixed(1)}" fill="#6B6354"/><g transform="translate(${R.cx} ${sy}) scale(${s.toFixed(3)})">${signShape(R.type)}</g>`;
      }
      const half = R.w / 2;
      E.rbBox.setAttribute("x", R.cx - half); E.rbBox.setAttribute("y", SIGN_CY - half);
      E.rbBox.setAttribute("width", R.w); E.rbBox.setAttribute("height", R.w);
      E.rbCenter.setAttribute("cx", R.cx); E.rbCenter.setAttribute("cy", SIGN_CY);
      E.rbLink.setAttribute("x1", 320); E.rbLink.setAttribute("y1", 200); E.rbLink.setAttribute("x2", R.cx); E.rbLink.setAttribute("y2", SIGN_CY);
      const lx = Math.min(Math.max(R.cx - half, 4), 480), ly = Math.max(SIGN_CY - half - 8, 18);
      E.rbBoxLabel.setAttribute("x", lx); E.rbBoxLabel.setAttribute("y", ly);
      setTxt(E.rbBoxLabel, `${R.name} · ${R.w} px · SIMULASI`);
      const cl = R.cx > 480 ? R.cx - 92 : R.cx + 12;
      E.rbCenterLabel.setAttribute("x", cl); E.rbCenterLabel.setAttribute("y", SIGN_CY + 4);
    } else { lastSignKey = ""; E.rbSign.innerHTML = ""; }
    E.rbOverlay.style.display = r ? "" : "none";
    // tabel
    setTxt(E.cW, r ? `${r.w} px` : "—");
    setTxt(E.cDist, r ? `(${D.cal.px} × ${D.cal.m}) ÷ ${r.w} = ${fmtM(r.dist)} m` : "—");
    setTxt(E.cBox, r ? `${r.cx}, ${r.cy} px` : "—");
    setTxt(E.cDx, r ? `${r.cx} − 320 = ${Math.round(r.dx)} px` : "—");
    setTxt(E.cAng, r ? `${r.ang.toFixed(1).replace(".", ",")}°` : "—");
    setTxt(E.cHour, r ? `${r.ang.toFixed(1).replace(".", ",")} ÷ 30 ≈ ${Math.round(r.ang / 30)} → jam ${r.hour}` : "—");
    // jam
    for (let h = 1; h <= 12; h++) {
      const n = document.getElementById(`clkN${h}`);
      const on = !!r && h === r.hour;
      if (n && n.classList.contains("on") !== on) n.classList.toggle("on", on);
    }
    E.clkHand.style.display = r ? "" : "none";
    if (r) { const a = (r.hour * 30 * Math.PI) / 180; E.clkHand.setAttribute("x2", (100 + 60 * Math.sin(a)).toFixed(1)); E.clkHand.setAttribute("y2", (100 - 60 * Math.cos(a)).toFixed(1)); }
    // hasil
    if (r) {
      const text = `${r.name} terdeteksi di arah jam ${r.hour}, sekitar ${fmtM(r.dist)} meter.`;
      setTxt(E.rbLabel, `${r.name} · jam ${r.hour}`);
      setTxt(E.rbDesc, text);
      D.speakRb = text;
    } else {
      setTxt(E.rbLabel, "Tidak ada rambu");
      setTxt(E.rbDesc, "Tidak ada rambu terdeteksi pada frame ini (data contoh).");
      D.speakRb = "Tidak ada rambu terdeteksi.";
    }
    refreshSpeakButtons();
    E.rbLed.dataset.state = live ? "busy" : "idle";
    setTxt(E.rbScan, live ? `Deteksi berjalan terus-menerus · frame #${R.frame} dipindai ${R.lastFrame ? clock(new Date()) : "—"}` : "Deteksi rambu tidak berjalan.");
  }
  function rambuTick(now) {
    if (!isActiveNormal()) return;
    const R = D.rb;
    if (now - R.lastFrame >= 1000) { R.lastFrame = now; R.frame += 1; }
    if (R.auto && now - R.lastAuto >= 4000) {
      R.lastAuto = now;
      R.autoIdx = (R.autoIdx + 1) % (SIGN_PRESETS.length + 1);
      applyPreset(R.autoIdx < SIGN_PRESETS.length ? R.autoIdx : -1);
    }
  }
  function applyPreset(i) {
    const R = D.rb;
    if (i < 0) { R.present = false; }
    else { const p = SIGN_PRESETS[i]; Object.assign(R, { present: true, name: p.name, type: p.type, cx: p.cx, w: p.w }); }
    E.rbCx.value = String(R.cx); E.rbW.value = String(R.w);
  }

  /* ---------- Buzzer & LED ---------- */
  function buzzInterval() { return D.mode === "normal" ? NORMAL_BUZZ_MS : saverBuzzMs(D.distance); }
  function ledInterval() { return D.mode === "normal" ? NORMAL_LED_MS : SAVER_LED_MS; }
  function outputsTick(now) {
    if (!D.power) { D.buzzOn = false; D.ledOn = false; return; }
    const bi = buzzInterval(), li = ledInterval();
    if (now - D.lastBuzz >= bi) { D.lastBuzz = now; D.beeps.push(now); beepSound(); }
    if (now - D.lastLed >= li) { D.lastLed = now; D.flashes.push(now); }
    D.buzzOn = now - D.lastBuzz < BUZZ_ON_MS;
    D.ledOn = now - D.lastLed < LED_ON_MS;
    const cut = now - TL_WINDOW - 500;
    while (D.beeps.length && D.beeps[0] < cut) D.beeps.shift();
    while (D.flashes.length && D.flashes[0] < cut) D.flashes.shift();
  }
  function renderOutputs(now) {
    E.ledBulb.classList.toggle("on", D.ledOn);
    E.buzzIcon.classList.toggle("on", D.buzzOn);
    if (!D.power) {
      setTxt(E.ledText, "Mati (perangkat OFF)"); setTxt(E.buzzText, "Mati (perangkat OFF)");
      setTxt(E.intervalNote, "Perangkat OFF: buzzer dan LED berhenti.");
    } else {
      const bi = buzzInterval(), li = ledInterval();
      setTxt(E.ledText, `Berkedip tiap ${(li / 1000).toFixed(1).replace(".", ",")} dtk (tetap)`);
      setTxt(E.buzzText, D.mode === "normal"
        ? `Berbunyi tiap ${(bi / 1000).toFixed(1).replace(".", ",")} dtk (tetap)`
        : `Berbunyi tiap ${bi} ms (≈ ${(1000 / bi).toFixed(1).replace(".", ",")} Hz)`);
      setTxt(E.intervalNote, D.mode === "normal"
        ? "Mode Biasa: buzzer dan LED berinterval tetap sebagai penanda lokasi pengguna bagi orang di sekitarnya."
        : `Mode Hemat Daya: interval buzzer = jarak × 5 ms (batas 100–2000 ms). Jarak ${D.distance} cm → ${bi} ms. Makin dekat, makin cepat.`);
    }
    // timeline
    const mk = (arr, dur, y, h) => arr.map((t) => {
      const x = ((t - (now - TL_WINDOW)) / TL_WINDOW) * 600;
      return x < -10 ? "" : `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(3, (dur / TL_WINDOW) * 600).toFixed(1)}" height="${h}" rx="1.5"/>`;
    }).join("");
    const sig = `${D.beeps.length}|${D.flashes.length}|${Math.round(now / 100)}`;
    if (sig !== renderOutputs.sig) {
      renderOutputs.sig = sig;
      E.tlBuzz.innerHTML = mk(D.beeps, BUZZ_ON_MS, 6, 30);
      E.tlLed.innerHTML = mk(D.flashes, LED_ON_MS, 48, 30);
    }
  }

  /* ---------- Sensor (visual) ---------- */
  const SENSOR_X0 = 90, SENSOR_SPAN = 270, SENSOR_FRONT = 76;
  const objFront = () => SENSOR_X0 + (D.distance / 400) * SENSOR_SPAN;
  let phase = 0, lastF = 0, raf = 0;
  function drawRings(ph, faint) {
    const fx = objFront(), span = Math.max(fx - SENSOR_FRONT, 10);
    E.rings.forEach((p, i) => {
      const q = (ph + i / 3) % 1, x = SENSOR_FRONT + q * span, r = 8 + q * 26;
      p.setAttribute("d", `M${x.toFixed(1)} ${(75 - r).toFixed(1)}A${r.toFixed(1)} ${r.toFixed(1)} 0 0 1 ${x.toFixed(1)} ${(75 + r).toFixed(1)}`);
      p.setAttribute("stroke-opacity", (faint ? 0.15 : (1 - q) * 0.9).toFixed(2));
    });
  }
  function frameLoop(ts) {
    raf = requestAnimationFrame(frameLoop);
    const dt = lastF ? Math.min((ts - lastF) / 1000, 0.1) : 0; lastF = ts;
    phase = (phase + dt / (0.9 + (D.distance / 400) * 1.8)) % 1;
    drawRings(phase, !D.power);
  }
  const reducedMotion = () => window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  function syncAnimation() {
    const run = S.appMode === "sim" && location.hash === "#simulation" && !document.hidden && !reducedMotion();
    if (run && !raf) { lastF = 0; raf = requestAnimationFrame(frameLoop); }
    else if (!run && raf) { cancelAnimationFrame(raf); raf = 0; }
    if (!run) drawRings(0.3, !D.power);
  }
  function setDistance(cm) {
    cm = Math.min(400, Math.max(2, Math.round(Number(cm)) || 2));
    D.distance = cm;
    E.range.value = String(cm);
    if (document.activeElement !== E.num) E.num.value = String(cm);
    E.range.setAttribute("aria-valuetext", `${cm} sentimeter`);
    setTxt(E.distVal, String(cm));
    E.obj.style.transform = `translateX(${objFront().toFixed(1)}px)`;
    const zone = cm < 50 ? "near" : cm <= 150 ? "mid" : "far";
    E.zone.dataset.zone = zone;
    setTxt(E.zone, zone === "near" ? "DEKAT" : zone === "mid" ? "SEDANG" : "JAUH");
    if (!raf) drawRings(0.3, !D.power);
  }

  /* ---------- Daya & mode ---------- */
  function renderDevice() {
    const on = D.power, saver = D.mode === "saver";
    E.power.setAttribute("aria-checked", String(on));
    setTxt(E.powerLabel, on ? "ON" : "OFF");
    E.modeBtn.disabled = !on;
    setTxt(E.modeName, saver ? "Mode Hemat Daya" : "Mode Biasa");
    setTxt(E.modeNext, !on ? "Nyalakan perangkat (switch ON) untuk memakai tombol ini" : `Tekan untuk beralih ke ${saver ? "Mode Biasa" : "Mode Hemat Daya"}`);
    E.modeBtn.dataset.mode = saver ? "saver" : "normal";
    setTile(E.tiles.power, on ? "on" : "off", on ? "ON" : "OFF");
    setTile(E.tiles.mode, !on ? "off" : saver ? "warn" : "on", on ? (saver ? "Mode Hemat Daya" : "Mode Biasa") : "— (perangkat OFF)");
    setTile(E.tiles.sensor, on ? "on" : "off", on ? `Aktif · ${D.reading ?? "—"} cm` : "Mati");
    setTile(E.tiles.buzzer, on ? "on" : "off", on ? (D.buzzOn ? "Berbunyi" : "Aktif") : "Mati");
    setTile(E.tiles.led, on ? "on" : "off", on ? (D.ledOn ? "Menyala" : "Aktif") : "Mati");
    setTile(E.tiles.obj, on && !saver ? "on" : "off", !on ? "Mati" : saver ? "Nonaktif" : D.stage !== "idle" ? "Berjalan" : "Aktif (menunggu pemicu)");
    setTile(E.tiles.rambu, on && !saver ? "on" : "off", !on ? "Mati" : saver ? "Nonaktif" : "Aktif (terus-menerus)");
    setTile(E.tiles.send, on && !saver && D.stage !== "idle" ? "on" : "off", !on ? "Tidak ada (OFF)" : saver ? "Tidak ada (hemat daya)" : D.stage !== "idle" ? "Sedang dikirim" : "Tidak ada");
    const lockText = !on ? "Perangkat OFF: fungsi ini berhenti" : saver ? "Dinonaktifkan di Mode Hemat Daya" : "";
    [E.objLock, E.rbLock].forEach((el) => { el.hidden = !lockText; setTxt(el.firstElementChild, lockText); });
  }
  function setPower(on) {
    if (on === D.power) return;
    D.power = on;
    stopSpeech(true);
    if (!on) {
      // ESP32 mati: seluruh keadaan internal (termasuk cooldown) hilang
      D.stage = "idle"; D.cooldownUntil = 0; D.consec = 0; D.reading = null; D.blockedLogged = false;
      D.objResult = null; D.objDone = false; D.captured = null; D.beeps = []; D.flashes = []; D.buzzOn = D.ledOn = false;
      log("Switch OFF: ESP32 dimatikan (simulasi). Semua fungsi berhenti.");
    } else {
      D.mode = "normal"; D.lastBuzz = D.lastLed = nowMs(); D.lastRead = 0;
      log("Switch ON: ESP32 dinyalakan (simulasi), boot ke Mode Biasa.");
    }
    renderAll();
  }
  function toggleMode() {
    if (!D.power) return;
    const now = nowMs();
    D.mode = D.mode === "normal" ? "saver" : "normal";
    D.consec = 0; D.blockedLogged = false;
    D.lastBuzz = now; D.lastLed = now; D.beeps = []; D.flashes = [];
    if (D.mode === "saver") {
      abortPipeline("beralih ke Mode Hemat Daya");
      log("Push Button: Mode Hemat Daya. Deteksi objek & rambu nonaktif; ultrasonic, buzzer, LED tetap aktif.");
    } else {
      D.rb.lastFrame = 0;
      log("Push Button: Mode Biasa. Semua fungsi aktif.");
    }
    renderAll();
  }

  /* ---------- Render & loop ---------- */
  function renderAll() {
    const now = nowMs();
    renderDevice(); renderObject(now); renderRambu(now); renderOutputs(now);
  }
  function tick() {
    if (S.appMode !== "sim") return;
    const now = nowMs();
    if (D.power) {
      if (now - D.lastRead >= SENSOR_MS) { D.lastRead = now; onSensorRead(now); }
      pipelineTick(now);
      rambuTick(now);
    }
    outputsTick(now);
    renderAll();
  }

  /* ---------- Pemilih mode: Standalone Simulation / Hardware ---------- */
  const S = { appMode: "sim" };
  const BANNER = {
    sim: ["SIMULATION MODE", "Semua angka, gambar, dan hasil di bawah ini adalah data simulasi lokal di browser. Tidak ada permintaan ke backend, WebSocket, ESP32, atau ESP32-CAM."],
    hardware: ["HARDWARE MODE", "Menggunakan backend, WebSocket, ESP32 Main, dan ESP32-CAM yang sebenarnya. Status koneksi di bawah mencerminkan perangkat nyata; tidak ada data simulasi di panel ini."],
  };
  function setAppMode(mode) {
    S.appMode = mode;
    panelSim.hidden = mode !== "sim";
    panelHw.hidden = mode !== "hardware";
    E.modeBtns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.appMode === mode)));
    E.banner.dataset.mode = mode;
    E.bannerTitle.textContent = BANNER[mode][0];
    E.bannerText.textContent = BANNER[mode][1];
    if (mode === "hardware") {
      abortPipeline("keluar dari Simulation Mode");
      stopSpeech(true);
      syncAnimation();
      start();
    } else {
      stopHardware();
      syncAnimation();
      renderAll();
    }
  }

  /* ---------- Event ---------- */
  E.modeBtns.forEach((b) => b.addEventListener("click", () => { if (b.dataset.appMode !== S.appMode) setAppMode(b.dataset.appMode); }));
  E.power.addEventListener("click", () => setPower(!D.power));
  E.modeBtn.addEventListener("click", toggleMode);
  E.range.addEventListener("input", () => setDistance(E.range.value));
  E.num.addEventListener("input", () => { if (E.num.value !== "") setDistance(E.num.value); });
  E.num.addEventListener("change", () => setDistance(E.num.value));
  document.querySelectorAll(".sim-presets [data-cm]").forEach((b) => b.addEventListener("click", () => setDistance(b.dataset.cm)));
  E.coolSel.addEventListener("change", () => log(`Durasi cooldown berikutnya: ${E.coolSel.value} dtk (tidak memengaruhi cooldown yang sedang berjalan).`));
  document.querySelectorAll("[data-rb]").forEach((b) => b.addEventListener("click", () => { D.rb.auto = false; E.rbAuto.checked = false; applyPreset(Number(b.dataset.rb)); }));
  E.rbCx.addEventListener("input", () => { D.rb.present = true; D.rb.cx = Number(E.rbCx.value); });
  E.rbW.addEventListener("input", () => { D.rb.present = true; D.rb.w = Number(E.rbW.value); });
  const readCal = () => {
    const px = Number(E.calPx.value), m = Number(E.calM.value);
    if (px >= 10 && px <= 400) D.cal.px = px;
    if (m >= 0.5 && m <= 10) D.cal.m = m;
  };
  E.calPx.addEventListener("input", readCal); E.calM.addEventListener("input", readCal);
  E.rbAuto.addEventListener("change", () => { D.rb.auto = E.rbAuto.checked; D.rb.lastAuto = nowMs(); });
  E.buzzSound.addEventListener("change", () => {
    if (E.buzzSound.checked && !actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { E.buzzSound.checked = false; } }
    if (actx && actx.state === "suspended") actx.resume();
  });
  E.uploadBtn.addEventListener("click", () => E.upload.click());
  E.upload.addEventListener("change", () => {
    const file = E.upload.files && E.upload.files[0];
    E.upload.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) { E.srcNote.textContent = "File bukan gambar. Pilih berkas JPG, PNG, atau WebP."; return; }
    if (file.size > 10 * 1024 * 1024) { E.srcNote.textContent = "Gambar lebih dari 10 MB. Pilih gambar yang lebih kecil."; return; }
    if (D.uploadUrl) URL.revokeObjectURL(D.uploadUrl);
    D.uploadUrl = URL.createObjectURL(file);
    setSource({ kind: "upload", src: D.uploadUrl, name: file.name });
  });
  E.speakObj.addEventListener("click", () => speak(D.speakObj));
  E.speakRb.addEventListener("click", () => speak(D.speakRb));
  E.stopBtn.addEventListener("click", () => stopSpeech(false));
  document.addEventListener("visibilitychange", syncAnimation);
  window.addEventListener("hashchange", () => { if (location.hash !== "#simulation") stopSpeech(true); syncAnimation(); });
  window.addEventListener("pagehide", () => { stopSpeech(true); if (D.uploadUrl) URL.revokeObjectURL(D.uploadUrl); });

  /* ---------- Inisialisasi ---------- */
  SCENES.forEach((scene, index) => {
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "sim-thumb"; btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-label", `Pilih gambar contoh: ${scene.name}`);
    const img = document.createElement("img"); img.src = scene.src; img.alt = ""; img.loading = "lazy";
    const cap = document.createElement("span"); cap.textContent = scene.name;
    btn.append(img, cap);
    btn.addEventListener("click", () => setSource({ kind: "sample", index, src: scene.src, name: scene.name, scene }));
    E.thumbs.appendChild(btn);
  });
  if (!hasSpeech) {
    [E.speakObj, E.speakRb, E.stopBtn, E.autoSpeak].forEach((b) => { b.disabled = true; });
    audioState("idle", "Browser ini tidak mendukung Web Speech API (speechSynthesis). Hasil tetap tampil sebagai teks.");
    E.stopBtn.disabled = true;
  }
  buildClock();
  setSource({ kind: "sample", index: 0, src: SCENES[0].src, name: SCENES[0].name, scene: SCENES[0] });
  setDistance(D.distance);
  D.lastBuzz = D.lastLed = nowMs();
  log("Simulasi siap: perangkat ON, Mode Biasa. Semua data berasal dari simulasi di browser.");
  setInterval(tick, 50);

  // Standalone Simulation adalah mode default. ?mode=hardware membuka Hardware Mode langsung.
  const wantHardware = new URLSearchParams(location.search).get("mode") === "hardware";
  setAppMode(wantHardware ? "hardware" : "sim");
  window.spiderSenseSim = { setMode: setAppMode, getState: () => ({ mode: S.appMode, power: D.power, deviceMode: D.mode, distance: D.distance }) };
})();
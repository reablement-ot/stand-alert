// app.js · 카메라, 자세 인식, 자리 지정, 알람 (손대지 않는 파일)
import { APP, DEFAULTS } from "./settings.js";
import { StandDetector, upperPoint } from "./detector.js";

const MP_VERSION = "0.10.21";
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";
const DETECT_EVERY_MS = 100;   // 1초에 10번 정도만 분석 (배터리 절약)
const SAVE_KEY = "sa_settings";
const ZONE_KEY = "sa_zone";
const LOG_KEY = "sa_log";

const $ = (id) => document.getElementById(id);
const showError = (msg) => window.__showError(msg);

let video, canvas, ctx, landmarker, detector = null;
let zone = loadJSON(ZONE_KEY, null);
let opts = { ...DEFAULTS, ...loadJSON(SAVE_KEY, {}) };
let watching = false, lastDetect = 0, lastPoses = [], drawing = null;
let alarmAudio = null, lastVideoTime = -1, alarmReason = null;

function loadJSON(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } }
function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* 저장 불가 */ } }

// ---------------- 시작 ----------------
document.title = APP.title;
$("appTitle").textContent = APP.title;
if (APP.fontSize) document.documentElement.style.setProperty("--base", `${Number(APP.fontSize)}px`);
$("startBtn").addEventListener("click", start);

async function start() {
  $("startBtn").disabled = true;
  $("loading").hidden = false;
  try {
    alarmAudio = makeAlarmAudio();
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (_) { /* 아이폰 무음 스위치 대응 */ }
    await openCamera();
    await loadModel();
    await keepScreenOn();
    $("loading").hidden = true;
    $("start").classList.remove("active");
    $("watch").classList.add("active");
    setupZoneDrawing();
    setupSettings();
    renderLog();
    refreshUI();
    requestAnimationFrame(loop);
  } catch (err) {
    $("loading").hidden = true;
    $("startBtn").disabled = false;
    showError(explain(err));
  }
}

function explain(err) {
  const name = err && err.name;
  if (!window.isSecureContext) return "카메라는 https 주소에서만 켜집니다.";
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return "이 브라우저에서는 카메라를 쓸 수 없어요. 크롬이나 사파리로 여세요.";
  if (name === "NotAllowedError") return "카메라 권한이 거부됐어요. 주소창의 카메라(자물쇠) 아이콘에서 허용한 뒤 새로고침하세요.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "카메라를 찾을 수 없어요.";
  if (name === "NotReadableError") return "다른 앱이 카메라를 쓰고 있어요. 다른 앱을 닫고 새로고침하세요.";
  if (err && err.isModelError) return "자세 인식 모델을 불러오지 못했어요. 와이파이 연결을 확인하고 새로고침하세요.";
  return (err && err.message) || String(err);
}

async function openCamera() {
  video = $("video");
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: "environment" }, width: { ideal: 640 }, height: { ideal: 480 } },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
  canvas = $("overlay");
  ctx = canvas.getContext("2d");
  const fit = () => {
    if (!video.videoWidth) return;
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    $("stage").style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
  };
  video.addEventListener("resize", fit);
  fit();
}

async function loadModel() {
  try {
    const { PoseLandmarker, FilesetResolver } = await import(`${MP_BASE}/vision_bundle.mjs`);
    const vision = await FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
    const options = (delegate) => ({
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode: "VIDEO",
      numPoses: 4,                 // 화면에 여러 분이 있어도 지정한 자리의 분만 봅니다
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    try { landmarker = await PoseLandmarker.createFromOptions(vision, options("GPU")); }
    catch (_) { landmarker = await PoseLandmarker.createFromOptions(vision, options("CPU")); }
  } catch (err) {
    err.isModelError = true;
    throw err;
  }
}

let wakeLock = null;
async function keepScreenOn() {
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch (_) { /* 지원 안 하면 기기 설정에서 화면 꺼짐을 늘려 주세요 */ }
}
let wasHidden = false;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { wasHidden = watching; return; }
  if (wasHidden) $("hiddenWarn").hidden = false;
  setTimeout(() => { $("hiddenWarn").hidden = true; }, 6000);
  keepScreenOn();
});

// ---------------- 자리 지정 (손가락/마우스로 네모 그리기) ----------------
function toNorm(e) {
  const r = canvas.getBoundingClientRect();
  return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
}
function setupZoneDrawing() {
  const stage = $("stage");
  stage.addEventListener("pointerdown", (e) => {
    if (watching) return;
    drawing = { a: toNorm(e), b: toNorm(e) };
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", (e) => { if (drawing) drawing.b = toNorm(e); });
  stage.addEventListener("pointerup", () => {
    if (!drawing) return;
    const { a, b } = drawing;
    const z = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
    drawing = null;
    if (z.w < 0.08 || z.h < 0.08) { setStatus("네모가 너무 작아요. 다시 그려 주세요", "warn"); return; }
    zone = z;
    saveJSON(ZONE_KEY, zone);
    refreshUI();
  });
  $("zoneBtn").addEventListener("click", () => {
    stopWatching();
    zone = null;
    saveJSON(ZONE_KEY, null);
    refreshUI();
  });
  $("watchBtn").addEventListener("click", () => (watching ? stopWatching() : startWatching()));
}

function startWatching() {
  if (!zone) return;
  unlockAudio();
  detector = new StandDetector(zone, opts);
  watching = true;
  refreshUI();
}
function stopWatching() {
  watching = false;
  detector = null;
  stopAlarm();
  refreshUI();
}

function refreshUI() {
  $("drawHint").hidden = !!zone || watching;
  $("watchBtn").disabled = !zone;
  $("watchBtn").textContent = watching ? "감시 멈춤" : "감시 시작";
  $("watchBtn").classList.toggle("stop", watching);
  $("zoneBtn").disabled = watching;
  if (!watching) setStatus(zone ? `${opts.seatName} · '감시 시작'을 누르세요` : "자리를 지정해 주세요", null);
}

function setStatus(text, level) {
  const s = $("status");
  s.textContent = text;
  s.className = "status" + (level ? " " + level : "");
}

// ---------------- 반복 ----------------
function loop(now) {
  requestAnimationFrame(loop);
  if (!landmarker || !video.videoWidth) return;
  if (now - lastDetect >= DETECT_EVERY_MS && video.currentTime !== lastVideoTime) {
    lastDetect = now;
    lastVideoTime = video.currentTime;
    try {
      const res = landmarker.detectForVideo(video, now);
      lastPoses = res.landmarks || [];
    } catch (err) { showError(err.message); }
    if (watching && detector) handle(detector.update(lastPoses, now));
  }
  draw();
}

function handle(r) {
  const label = `${opts.seatName} · ${r.text}`;
  if (r.state === "alarm") setStatus(label, "bad");
  else if (r.state === "watching") setStatus(label, r.level === "rising" ? "warn" : "ok");
  else setStatus(label, "warn");
  $("panel").textContent = r.state === "watching" ? `올라간 정도 ${Math.round(r.rise * 100)}% / 기준 ${Math.round(opts.riseRatio * 100)}%` : "";
  if (r.fired) startAlarm(r.reason);
}

function draw() {
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  const lw = Math.max(3, W / 160);
  // 사람 표시 (어깨 가운데 점)
  for (const lm of lastPoses) {
    const p = upperPoint(lm);
    if (!p) continue;
    ctx.fillStyle = "#F2B632";
    ctx.beginPath(); ctx.arc(p.x * W, p.y * H, lw * 2.5, 0, Math.PI * 2); ctx.fill();
  }
  const z = drawing ? { x: Math.min(drawing.a.x, drawing.b.x), y: Math.min(drawing.a.y, drawing.b.y), w: Math.abs(drawing.a.x - drawing.b.x), h: Math.abs(drawing.a.y - drawing.b.y) } : zone;
  if (!z) return;
  const alarm = detector && detector.state === "alarm";
  ctx.lineWidth = lw;
  ctx.strokeStyle = alarm ? "#FF5252" : watching ? "#8FC2AB" : "#FFFFFF";
  ctx.setLineDash(watching ? [] : [lw * 3, lw * 2]);
  ctx.strokeRect(z.x * W, z.y * H, z.w * W, z.h * H);
  ctx.setLineDash([]);
  // 앉은 높이(초록)와 알람 높이(빨강) 선
  if (detector && detector.baseY != null) {
    const y0 = detector.baseY * H, y1 = (detector.baseY - opts.riseRatio * z.h) * H;
    ctx.strokeStyle = "#8FC2AB"; ctx.beginPath(); ctx.moveTo(z.x * W, y0); ctx.lineTo((z.x + z.w) * W, y0); ctx.stroke();
    ctx.strokeStyle = "#FF5252"; ctx.setLineDash([lw * 2, lw * 2]);
    ctx.beginPath(); ctx.moveTo(z.x * W, y1); ctx.lineTo((z.x + z.w) * W, y1); ctx.stroke(); ctx.setLineDash([]);
  }
}

// ---------------- 알람 ----------------
// 삐-뽀 소리를 직접 만들어 반복 재생 (인터넷 없이도 울림)
function makeAlarmAudio() {
  const rate = 22050, sec = 1.2, n = Math.floor(rate * sec);
  const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const t = i / rate, f = t < 0.6 ? 960 : 720;
    const env = Math.min(1, (t % 0.6) * 50, (0.6 - (t % 0.6)) * 50);
    v.setInt16(44 + i * 2, Math.sin(2 * Math.PI * f * t) * 0.9 * env * 32767, true);
  }
  const a = new Audio(URL.createObjectURL(new Blob([buf], { type: "audio/wav" })));
  a.loop = true;
  return a;
}
// 브라우저는 버튼을 누른 순간에만 소리를 허락하므로, 감시 시작 때 한 번 소리 없이 재생해 둡니다
function unlockAudio() {
  if (!alarmAudio) return;
  alarmAudio.muted = true;
  alarmAudio.play().then(() => { alarmAudio.pause(); alarmAudio.currentTime = 0; alarmAudio.muted = false; }).catch(() => { alarmAudio.muted = false; });
}

function startAlarm(reason) {
  alarmReason = reason;
  $("alarmSeat").textContent = opts.seatName;
  $("alarmText").textContent = reason === "test" ? "알람 시험 중" : reason === "empty" ? "자리를 비우셨어요!" : "일어나셨어요!";
  $("alarm").hidden = false;
  if (alarmAudio) { alarmAudio.currentTime = 0; alarmAudio.play().catch(() => showError("소리를 낼 수 없어요. 화면을 한 번 누른 뒤 '알람 소리 시험'을 눌러 주세요.")); }
  try { navigator.vibrate?.([600, 300, 600, 300, 600]); } catch (_) { /* 진동 미지원 */ }
  if (reason !== "test") addLog(reason);
}
function stopAlarm() {
  $("alarm").hidden = true;
  if (alarmAudio) alarmAudio.pause();
  try { navigator.vibrate?.(0); } catch (_) { /* */ }
}
$("ackBtn").addEventListener("click", () => {
  stopAlarm();
  if (detector && alarmReason !== "test") detector.acknowledge(performance.now());
});

// ---------------- 기록 (시각과 종류만, 이 기기에만) ----------------
function todayKey() { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
function getLog() { const l = loadJSON(LOG_KEY, null); return l && l.day === todayKey() ? l : { day: todayKey(), items: [] }; }
function addLog(reason) {
  const l = getLog();
  const d = new Date();
  l.items.unshift(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")} · ${opts.seatName} · ${reason === "empty" ? "자리 비움" : "일어남"}`);
  l.items = l.items.slice(0, 50);
  saveJSON(LOG_KEY, l);
  renderLog();
}
function renderLog() {
  const items = getLog().items;
  $("logList").innerHTML = "";
  if (!items.length) { const li = document.createElement("li"); li.textContent = "아직 없음"; $("logList").append(li); return; }
  for (const t of items) { const li = document.createElement("li"); li.textContent = t; $("logList").append(li); }
}
$("logClear").addEventListener("click", () => { saveJSON(LOG_KEY, { day: todayKey(), items: [] }); renderLog(); });

// ---------------- 설정 ----------------
function setupSettings() {
  const sync = () => {
    $("seatName").value = opts.seatName;
    $("riseSlider").value = Math.round(opts.riseRatio * 100); $("riseVal").textContent = Math.round(opts.riseRatio * 100);
    $("holdSlider").value = opts.holdSec; $("holdVal").textContent = Number(opts.holdSec).toFixed(1);
    $("emptyChk").checked = opts.emptyAlarm;
    $("emptySlider").value = opts.emptySec; $("emptyVal").textContent = opts.emptySec;
    $("emptySlider").disabled = !opts.emptyAlarm;
  };
  const save = () => { saveJSON(SAVE_KEY, opts); if (detector) detector.setOptions(opts); sync(); refreshUI(); };
  $("seatName").addEventListener("change", (e) => { opts.seatName = e.target.value.trim() || DEFAULTS.seatName; save(); });
  $("riseSlider").addEventListener("input", (e) => { opts.riseRatio = Number(e.target.value) / 100; save(); });
  $("holdSlider").addEventListener("input", (e) => { opts.holdSec = Number(e.target.value); save(); });
  $("emptyChk").addEventListener("change", (e) => { opts.emptyAlarm = e.target.checked; save(); });
  $("emptySlider").addEventListener("input", (e) => { opts.emptySec = Number(e.target.value); save(); });
  $("testBtn").addEventListener("click", () => startAlarm("test"));
  $("resetBtn").addEventListener("click", () => { opts = { ...DEFAULTS }; save(); });
  sync();
}

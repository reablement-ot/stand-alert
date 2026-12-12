// detector.js · 자세 좌표만 보고 "앉아 있음 / 일어남 / 자리 비움"을 판단합니다 (카메라·화면과 무관한 순수 계산)
// 좌표는 화면 왼쪽 위 (0,0) ~ 오른쪽 아래 (1,1). y가 작을수록 위쪽입니다.

const VIS = 0.5;            // 이 값보다 확실한 관절만 사용
const CALIB_MS = 3000;      // 앉은 높이를 재는 시간
const GRACE_MS = 400;       // 잠깐 인식이 끊겨도 봐주는 시간
const REARM_MS = 3000;      // 알람 확인 뒤, 자리에 다시 앉아 이 시간 지나면 감시 재개

// 한 사람의 기준점: 양 어깨 가운데 (어깨가 안 보이면 코)
export function upperPoint(lm) {
  if (!lm) return null;
  const ls = lm[11], rs = lm[12], nose = lm[0];
  const ok = (p) => p && (p.visibility ?? 1) >= VIS;
  if (ok(ls) && ok(rs)) return { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 };
  if (ok(nose)) return { x: nose.x, y: nose.y + 0.05 }; // 코는 어깨보다 조금 위라 보정
  return null;
}

// 앉아 있는 사람의 관절 위치로 '자리 네모'를 자동으로 만듭니다 (머리~엉덩이 + 여유)
export function zoneFromPose(lm) {
  const ok = (p) => p && (p.visibility ?? 1) >= VIS;
  const up = upperPoint(lm);
  if (!up) return null;
  const pts = [0, 2, 5, 7, 8, 11, 12, 13, 14, 23, 24].map((i) => lm[i]).filter(ok);
  let x0 = Math.min(...pts.map((p) => p.x)), x1 = Math.max(...pts.map((p) => p.x));
  let y0 = Math.min(...pts.map((p) => p.y)), y1 = Math.max(...pts.map((p) => p.y));
  const hipsSeen = ok(lm[23]) || ok(lm[24]);
  const shW = ok(lm[11]) && ok(lm[12]) ? Math.abs(lm[11].x - lm[12].x) : 0.12;
  if (!hipsSeen) y1 = Math.max(y1, up.y + shW * 1.6);   // 엉덩이가 가려졌으면 어깨 아래로 늘림
  const w = Math.max(x1 - x0, shW) , h = Math.max(y1 - y0, 0.12);
  x0 -= w * 0.35; x1 += w * 0.35; y0 -= h * 0.15; y1 += h * 0.15;
  const c = (v) => Math.min(1, Math.max(0, v));
  x0 = c(x0); x1 = c(x1); y0 = c(y0); y1 = c(y1);
  const z = { x: x0, y: y0, w: Math.max(x1 - x0, 0.15), h: Math.max(y1 - y0, 0.2) };
  if (z.x + z.w > 1) z.x = 1 - z.w;
  if (z.y + z.h > 1) z.y = 1 - z.h;
  return z;
}

const inZone = (p, z) => p.x >= z.x && p.x <= z.x + z.w && p.y >= z.y && p.y <= z.y + z.h;

export class StandDetector {
  constructor(zone, opts) {
    this.zone = zone;          // { x, y, w, h }
    this.opts = { ...opts };   // { riseRatio, holdSec, emptyAlarm, emptySec }
    this.reset("calibrating");
  }

  setOptions(opts) { Object.assign(this.opts, opts); }

  reset(state, t = null) {
    this.state = state;        // calibrating | watching | alarm | waiting
    this.samples = [];
    this.phaseStart = t;
    this.baseY = null;
    this.trackX = null;
    this.riseSince = null;
    this.lastSeen = null;
    this.emptySince = null;
    this.seatedSince = null;
    this.reason = null;
    this.rise = 0;
  }

  acknowledge(t) { this.reset("waiting", t); }

  // poses: [[landmark...], ...]  t: 밀리초
  update(poses, t) {
    const z = this.zone;
    const pts = (poses || []).map(upperPoint).filter(Boolean);
    const margin = z.w * 0.15;
    // 자리 위쪽(일어선 높이)까지 포함해, 자리의 가로 범위 안에 있는 사람만 후보
    const cands = pts.filter((p) => p.x >= z.x - margin && p.x <= z.x + z.w + margin && p.y <= z.y + z.h);
    const seated = pts.filter((p) => inZone(p, z));

    if (this.state === "calibrating" || this.state === "waiting") {
      const p = nearest(seated, z.x + z.w / 2);
      if (!p) {
        this.samples = []; this.seatedSince = null;
        return this.out(this.state === "calibrating" ? "자리에 앉은 분이 안 보여요" : "다시 앉으시면 감시를 이어갑니다");
      }
      if (this.seatedSince == null) this.seatedSince = t;
      this.samples.push(p);
      const need = this.state === "calibrating" ? CALIB_MS : REARM_MS;
      if (t - this.seatedSince >= need) {
        const ys = this.samples.map((s) => s.y).sort((a, b) => a - b);
        this.baseY = ys[Math.floor(ys.length / 2)];   // 중앙값
        this.trackX = p.x;
        this.state = "watching";
        this.lastSeen = t;
        return this.out("감시 중");
      }
      const left = Math.ceil((need - (t - this.seatedSince)) / 1000);
      return this.out(`앉은 높이를 재는 중… ${left}`);
    }

    if (this.state === "alarm") return this.out(this.reason === "empty" ? "자리를 비우셨어요!" : "일어나셨어요!");

    // watching
    const p = nearest(cands, this.trackX);
    if (!p) {
      if (this.lastSeen != null && t - this.lastSeen <= GRACE_MS) return this.out("감시 중");
      if (this.emptySince == null) this.emptySince = t;
      this.riseSince = null;
      if (this.opts.emptyAlarm && t - this.emptySince >= this.opts.emptySec * 1000) return this.fire("empty", t);
      return this.out("사람이 안 보여요");
    }
    this.lastSeen = t;
    this.emptySince = null;
    this.trackX = this.trackX * 0.7 + p.x * 0.3;
    this.rise = (this.baseY - p.y) / z.h;
    const th = this.opts.riseRatio;

    if (this.rise >= th) {
      if (this.riseSince == null) this.riseSince = t;
      if (t - this.riseSince >= this.opts.holdSec * 1000) return this.fire("stand", t);
      return this.out("일어나려 하세요", "rising");
    }
    this.riseSince = null;
    // 편히 앉아 자세가 조금씩 바뀌는 것은 기준 높이에 천천히 반영
    if (Math.abs(this.rise) < th * 0.3) this.baseY = this.baseY * 0.99 + p.y * 0.01;
    return this.out(this.rise >= th * 0.5 ? "몸을 들썩이세요" : "감시 중", this.rise >= th * 0.5 ? "rising" : null);
  }

  fire(reason, t) {
    this.state = "alarm";
    this.reason = reason;
    this.phaseStart = t;
    return this.out(reason === "empty" ? "자리를 비우셨어요!" : "일어나셨어요!", null, true);
  }

  out(text, level = null, fired = false) {
    return { state: this.state, level, text, rise: this.rise, baseY: this.baseY, fired, reason: this.reason };
  }
}

function nearest(list, x) {
  let best = null, bd = Infinity;
  for (const p of list) { const d = Math.abs(p.x - x); if (d < bd) { bd = d; best = p; } }
  return best;
}

// 小橘云控网页版 · 实时画面、声音、对讲。对应 App 的 RemoteVideo / RemoteAV / RemoteH264 / LiveHub / Talk。
"use strict";

// ───────────────────────── 实时画面 ─────────────────────────

/** 两台手机的时间线（和 RemoteAV.swift 的 LiveTimeline 一样）：缓冲按最近 150 个包的 95% 分位数定 */
class LiveTimeline {
  constructor(delay) { this.delay = delay; this.offset = null; this.late = []; this.tunedAt = 0; }
  observe(senderMs, arrivedMs) {
    const v = arrivedMs - senderMs;
    if (this.offset === null) { this.offset = v; this.tunedAt = arrivedMs; return; }
    const o = this.offset;
    const n = v < o ? v : o + (v - o) * 0.01;
    this.offset = n;
    this.late.push(Math.max(0, v - n));
    if (this.late.length > 150) this.late.splice(0, this.late.length - 150);
    if (arrivedMs - this.tunedAt < 1000 || this.late.length < 20) return;
    this.tunedAt = arrivedMs;
    const s = [...this.late].sort((a, b) => a - b);
    const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
    const want = Math.min(Math.max(p95 + 40, 80), 600);
    this.delay = want > this.delay ? want : Math.max(want, this.delay - 10);
  }
  playout(senderMs) { return this.offset === null ? null : senderMs + this.offset + this.delay; }
}

/** G.711 μ-law 解码表（和安卓 Ulaw.kt 对应） */
const ULAW = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 255, exp = (u >> 4) & 7;
  const sample = ((((u & 15) << 3) + 0x84) << exp) - 0x84;
  ULAW[i] = ((u & 0x80) ? -sample : sample) / 32768;
}

/** 播放对方的声音：按本机时钟（performance.now）排进 AudioContext */
class LiveAudio {
  constructor() {
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    this.endMs = null;
    this.ctx.resume();
  }
  set volume(v) { this.gain.gain.value = v; }
  schedule(ulaw, rate, atMs) {
    if (!ulaw.length) return;
    const dur = ulaw.length / rate * 1000;
    const now = performance.now();
    if (atMs + dur < now - 50) return; // 早就过了，丢掉
    let start;
    if (this.endMs !== null && this.endMs > now + 5) {
      if (atMs < this.endMs - 150) return;            // 排得太晚：丢这一包追上
      if (atMs <= this.endMs + 120) start = this.endMs; // 接得上：无缝接着播
    }
    if (start === undefined) start = Math.max(atMs, now + 5);
    const buf = this.ctx.createBuffer(1, ulaw.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < ulaw.length; i++) ch[i] = ULAW[ulaw[i]];
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    src.start(Math.max(this.ctx.currentTime, this.ctx.currentTime + (start - performance.now()) / 1000));
    this.endMs = start + dur;
  }
  stop() { try { this.ctx.close(); } catch { /* 已关 */ } }
}

/** 被控端的硬件 H.264（Annex-B，每个关键帧前有 SPS/PPS），用浏览器的 WebCodecs 解 */
class LiveH264 {
  constructor(onFrame) { this.onFrame = onFrame; this.dec = null; this.sps = null; this.pps = null; this.waitKey = true; this.ts = 0; }
  static supported() { return typeof window.VideoDecoder === "function" && typeof window.EncodedVideoChunk === "function"; }
  static split(b) {
    const starts = [];
    for (let i = 0; i + 2 < b.length;) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) { starts.push(i + 3); i += 3; } else i++;
    }
    const out = [];
    starts.forEach((s, k) => {
      let e = k + 1 < starts.length ? starts[k + 1] - 3 : b.length;
      while (e > s && b[e - 1] === 0) e--;
      if (e > s) out.push(b.subarray(s, e));
    });
    return out;
  }
  get queue() { return this.dec ? this.dec.decodeQueueSize : 0; }
  reset() { try { this.dec && this.dec.state !== "closed" && this.dec.close(); } catch { /* 已关 */ } this.dec = null; this.waitKey = true; }
  same(a, b) { return a && b && a.length === b.length && a.every((v, i) => v === b[i]); }
  configure() {
    const sps = this.sps, pps = this.pps;
    const hex = n => n.toString(16).padStart(2, "0");
    const codec = "avc1." + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
    const avcc = new Uint8Array(11 + sps.length + pps.length);
    avcc.set([1, sps[1], sps[2], sps[3], 0xff, 0xe1, sps.length >> 8, sps.length & 255]);
    avcc.set(sps, 8);
    avcc.set([1, pps.length >> 8, pps.length & 255], 8 + sps.length);
    avcc.set(pps, 11 + sps.length);
    this.dec = new VideoDecoder({
      output: f => this.onFrame(f),
      error: () => { this.dec = null; this.waitKey = true; },  // 解坏了：等下一个关键帧重建
    });
    this.dec.configure({ codec, description: avcc, optimizeForLatency: true });
  }
  /** 送一帧；返回 false 表示这帧没送进去（等关键帧） */
  decode(annexB, rot, at) {
    let nSps = null, nPps = null, key = false;
    const vcl = [];
    for (const n of LiveH264.split(annexB)) {
      const t = n[0] & 0x1f;
      if (t === 7) nSps = n; else if (t === 8) nPps = n;
      else if (t === 5) { key = true; vcl.push(n); } else if (t === 1) vcl.push(n);
    }
    if (nSps && nPps && (!this.dec || !this.same(nSps, this.sps) || !this.same(nPps, this.pps))) {
      this.reset();
      this.sps = nSps.slice(); this.pps = nPps.slice();
      try { this.configure(); } catch { this.dec = null; return false; }
    }
    if (!this.dec || !vcl.length) return false;
    if (this.waitKey && !key) return false;
    let len = 0; for (const n of vcl) len += n.length + 4;
    const data = new Uint8Array(len);
    let o = 0;
    for (const n of vcl) { data.set([n.length >>> 24, n.length >>> 16 & 255, n.length >>> 8 & 255, n.length & 255], o); data.set(n, o + 4); o += n.length + 4; }
    this.ts += 33333;
    // 解码是异步的：每帧的角度和播放时间按时间戳记下，解出来时再取
    this.meta = this.meta || new Map();
    this.meta.set(this.ts, { rot, at });
    if (this.meta.size > 64) this.meta.delete(this.meta.keys().next().value);
    try {
      this.dec.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: this.ts, data }));
      this.waitKey = false;
      return true;
    } catch { this.reset(); return false; }
  }
}

const bigTs = (u8, at) => { // 8 字节大端毫秒时间戳
  let v = 0; for (let k = 0; k < 8; k++) v = v * 256 + u8[at + k];
  return v;
};

LiveAudio.all = new Set();
// 浏览器要点过一下才让出声：每次点都试着把声音打开
for (const t of ["click", "touchend", "keydown"]) document.addEventListener(t, () => { for (const a of LiveAudio.all) a.ctx.resume(); }, true);

const VIA_SERVER = "经家里电脑", VIA_RELAY = "经 Hugging Face 中转", VIA_MAIL = "一张张传（慢）";

/** 一路实时画面，画在自己的 canvas 上；canvas 可以在控制台小图、设备页、全屏之间搬来搬去，画面不断。
    note / 有没有画面变了 emit("live:名字")，帧率码率每秒 emit("stat:名字") */
class Player {
  constructor(name) {
    this.name = name; this.gen = 0; this.running = false; this.hasFrame = false; this.note = ""; this.tip = "";
    this.canvas = document.createElement("canvas"); this.ctx = this.canvas.getContext("2d");
    this.frames = 0; this.fps = 0; this.kbps = 0; this.codec = ""; this.route = ""; this.muted = false; this.withAudio = false;
    this.pendingFrames = []; this.startedAt = 0; this.blipUntil = 0;
  }
  changed() { bus.emit("live:" + this.name); }
  say(s) { this.note = s; this.changed(); }
  setTip(s) { this.tip = s; this.changed(); }
  get delay() { return this.withAudio && this.timeline ? Math.round(this.timeline.delay) : 0; }
  live(g) { return this.running && this.gen === g; }
  mount(host) { if (this.canvas.parentNode !== host) host.prepend(this.canvas); }
  expectBlip(ms = 10000) { this.blipUntil = Date.now() + ms; }   // 刚改了门铃设置：断两三秒是正常的

  /** 这台只有画面、不送声音的（要了 10 秒一个声音包都没有）：不摆喇叭，画面也不等声音。以后有声音了，一收到就改回来 */
  get silent() { return readJSON("yk.silent." + this.name, false); }
  setSilent(v) {
    writeJSON("yk.silent." + this.name, v);
    if (v) { if (this.withAudio) this.disableAudio(); } else if (this.wanted && !this.withAudio) this.enableAudio();
    this.changed();
  }

  /** o: {fps,width,quality,sound,requestAudio,lens,compat,flip,stamp,mailbox}。
      sound 本机播不播声音；requestAudio 监控一直向对方要声音（先不播，之后 setSound 不用重新连） */
  async start(o) {
    if (this.running) return;
    if (!cfg.token) return this.say("先在设置里填云盘令牌");
    const g = ++this.gen, dev = this.name;
    const wantAudio = !!(o.sound || o.requestAudio);
    Object.assign(this, { running: true, hasFrame: false, frames: 0, fps: 0, kbps: 0, codec: "", route: "", tip: "", needKey: false,
      jpegBusy: 0, serverH264: false, relayOK: false, pubGone: false, liveCmd: null, audioRequested: wantAudio, withAudio: false,
      wanted: !!o.sound, learn: !!o.requestAudio, heard: false, firstAt: 0,
      startedAt: Date.now(), lastVideoAt: Date.now(), lastDataAt: Date.now(),
      win: { t: performance.now(), n: 0 }, bytes: { t: performance.now(), n: 0 } });
    this.resetTimeline(200);
    this.h264 = this.newDecoder(g);
    if (o.sound && !this.silent) this.enableAudio();
    this.say("正在连…");
    this.room = `遥控/${dev}/视频/` + [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, "0")).join("");
    const cmd = { id: newId(), do: "video", lens: o.lens, fps: o.fps, width: o.width, quality: o.quality, av: true, audio: wantAudio,
      flip: o.flip, stamp: o.stamp, pair: cfg.pair(dev) };

    // 1. 家里电脑的直播通道（服务端要认子协议里的令牌）；2. Hugging Face 中转；3. 即时信箱一帧帧传（只给大画面用）
    let ws = await this.connect(this.serverURL(), 8000, ["xiaoju", cfg.token]), route = VIA_SERVER;
    if (!ws && this.live(g)) {
      const t = await this.ticket();
      if (t && this.live(g)) { ws = await this.connect(t, 8000); route = VIA_RELAY; }
    }
    if (!this.live(g)) { if (ws) ws.close(); return; }
    if (!ws) {
      if (o.mailbox) await this.mailbox(cmd, g); else this.say("连不上家里的云盘");
      if (this.live(g)) this.stop();
      return;
    }
    this.ws = ws; this.route = route;
    this.serverH264 = !!ws.helloH264;
    Object.assign(cmd, { codec: this.serverH264 && !o.compat && this.h264 ? "h264" : "jpeg", transport: "ws", room: this.room });
    try { await cloud.relaySend(RemoteBox.inbox(dev), cmd); }
    catch (e) { if (this.live(g)) { this.stop(); this.say("发起失败：" + why(e)); } return; }
    if (!this.live(g)) return;
    this.liveCmd = cmd;
    this.say("等它开始传画面…");
    this.attach(ws, g);
    this.guard = setInterval(() => this.watch(g), 1000);
    this.watchReceipt(cmd.id, g);
  }

  serverURL() {
    const u = new URL(cfg.base.replace(/^http/, "ws") + "/api/agent/v1/stream");
    for (const [k, v] of Object.entries({ role: "sub", ack: "1", window: "8", room: this.room })) u.searchParams.set(k, v);
    return u.toString();
  }
  /** 向家里电脑要一张中转的通行证 */
  async ticket() {
    try {
      const j = await api("GET", "/stream/relay", { query: { role: "sub", room: this.room }, timeout: 10000 });
      return j.url ? j.url + "&ack=1&window=8" : null;
    } catch { return null; }
  }
  /** 连上并等第一条消息（{"pub":false}，新服务端带 "h264":true）；needPub：再等到对方在推。不行返回 null */
  connect(url, timeout, protocols, needPub = false) {
    return new Promise(resolve => {
      let ws;
      try { ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url); } catch { return resolve(null); }
      ws.binaryType = "arraybuffer";
      const done = v => { clearTimeout(t); ws.onmessage = ws.onerror = ws.onclose = null; if (!v) try { ws.close(); } catch { /* */ } resolve(v); };
      const t = setTimeout(() => done(null), timeout);
      ws.onmessage = ev => {
        if (typeof ev.data === "string") {
          if (ev.data.includes('"h264":true')) ws.helloH264 = true;
          ws.sawPub = ev.data.includes('"pub":true');
        }
        if (!needPub || ws.sawPub) done(ws);
      };
      ws.onerror = ws.onclose = () => done(null);
    });
  }

  attach(ws, g) {
    let seenPub = !!ws.sawPub;
    const mine = () => ws === this.ws && this.live(g);
    ws.onclose = () => { if (mine()) this.lost(ws, g); };
    ws.onmessage = ev => {
      if (!mine()) return;
      const arrived = performance.now();
      this.lastDataAt = Date.now();
      if (typeof ev.data === "string") {
        if (ev.data.includes('"pub":true')) {
          seenPub = true;
          if (this.pubGone) {   // 推流端回来了：从它的关键帧重新开始
            this.pubGone = false; this.switched(g);
            if (!this.hasFrame) this.say("它回来了，等画面…");
          } else if (!this.frames) this.say("画面马上来…");
        } else if (ev.data.includes('"pub":false') && seenPub) {
          // 中转上的推流断了：对方可能还连着家里电脑，换回去；不然连接留着，等它回来（见 watch）
          if (this.route === VIA_RELAY) this.lost(ws, g); else this.pubGone = true;
        }
        return;
      }
      const d = new Uint8Array(ev.data);
      if (d.length <= 2) return;
      this.count(d.length);
      const kind = d[0];
      if (kind === 2) {
        if (this.learn && !this.heard) { this.heard = true; if (this.silent) this.setSilent(false); }
        if (!this.withAudio || !this.audio || d.length <= 10) return;
        const ts = bigTs(d, 2);
        this.audioSeen = true;
        this.timeline.observe(ts, arrived);
        const at = this.timeline.playout(ts);
        if (at !== null && this.audio.ctx.state === "running") this.audio.schedule(d.subarray(10), d[1] === 2 ? 8000 : 16000, at);
        return;
      }
      if (kind !== 1 && kind !== 3 && kind !== 4) return;
      ws.send("ok"); // 每收到一帧马上回，服务端才接着发
      this.lastVideoAt = Date.now();
      this.firstAt ||= Date.now();
      if (this.learn && !this.heard && Date.now() - this.firstAt > 10000 && !this.silent) this.setSilent(true);
      const head = kind === 4 ? 11 : kind === 3 ? 10 : 2;
      if (d.length <= head) return;
      let at = null;
      if (kind !== 1 && this.withAudio) {
        const ts = bigTs(d, 2);
        if (!this.audioSeen) this.timeline.observe(ts, arrived);
        at = this.timeline.playout(ts);
      }
      const rot = d[1] * 90, payload = d.subarray(head);
      if (kind === 4) {
        const key = (d[10] & 1) === 1;
        if (!this.h264) return;
        if (this.h264.queue >= 24 && !key) { this.needKey = true; return; }
        if (this.needKey && !key) return;
        if (key) this.needKey = false;
        this.codec = "H.264";
        this.h264.decode(payload, rot, at);
      } else {
        if (this.jpegBusy >= 24) return;
        this.codec = "JPEG"; this.jpegBusy++;
        createImageBitmap(new Blob([payload], { type: "image/jpeg" }))
          .then(b => { if (this.live(g)) this.queue(b, rot, at); else b.close(); })
          .catch(() => {}).finally(() => { this.jpegBusy--; });
      }
    };
  }

  newDecoder(g) {
    if (!LiveH264.supported()) return null;
    const dec = new LiveH264(frame => {
      if (!this.live(g) || dec !== this.h264) { frame.close(); return; }
      const m = (dec.meta && dec.meta.get(frame.timestamp)) || { rot: 0, at: null };
      if (m.at == null || !this.withAudio) { this.draw(frame, m.rot); frame.close(); return; }
      // 有声音：等到播放时间再显示。VideoFrame 不能久拿（解码器的缓冲有限），换成 ImageBitmap
      createImageBitmap(frame).then(b => { if (this.live(g)) this.queue(b, m.rot, m.at); else b.close(); }).catch(() => {}).finally(() => frame.close());
    });
    return dec;
  }
  /** 换了一条路 / 对方重新推：解码从下一个关键帧开始，时间线重新对表 */
  switched(g) { if (this.h264) this.h264.reset(); this.h264 = this.newDecoder(g); this.resetTimeline(this.timeline.delay); }
  resetTimeline(delay) { this.timeline = new LiveTimeline(delay); this.audioSeen = false; }

  queue(bmp, rot, at) {
    if (at == null || !this.withAudio) { this.draw(bmp, rot); bmp.close(); return; }
    this.pendingFrames.push({ at, bmp, rot });
    while (this.pendingFrames.length > 30) this.pendingFrames.shift().bmp.close();
  }
  showDue(all = false) {
    const now = performance.now();
    let i = -1;
    this.pendingFrames.forEach((f, k) => { if (all || f.at <= now) i = k; });
    if (i < 0) return;
    this.draw(this.pendingFrames[i].bmp, this.pendingFrames[i].rot);
    for (const x of this.pendingFrames.splice(0, i + 1)) x.bmp.close();
  }
  /** 按被控端给的角度转正画到画布上 */
  draw(src, rot) {
    const w = src.displayWidth || src.width, h = src.displayHeight || src.height, r = ((rot % 360) + 360) % 360;
    const cw = r % 180 ? h : w, ch = r % 180 ? w : h, c = this.canvas, x = this.ctx;
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    x.save(); x.translate(cw / 2, ch / 2); x.rotate(r * Math.PI / 180); x.drawImage(src, -w / 2, -h / 2, w, h); x.restore();
    this.frames++; this.win.n++;
    if (!this.hasFrame) { this.hasFrame = true; this.say(""); }
    const now = performance.now();
    if (now - this.win.t >= 1000) { this.fps = this.win.n; this.win = { t: now, n: 0 }; bus.emit("stat:" + this.name); }
  }
  count(n) {
    this.bytes.n += n;
    const now = performance.now(), dt = now - this.bytes.t;
    if (dt < 1000) return;
    this.kbps = Math.round(this.bytes.n * 8 / dt); this.bytes = { t: now, n: 0 };
    bus.emit("stat:" + this.name);
  }

  /** 对方出错会回 ok:false；回执里 relay = true（对方也在往中转推）就换过去，画面不经过家里电脑 */
  async watchReceipt(id, g) {
    for (let k = 0; k < 2; k++) {
      let r;
      try { r = (await cloud.relayWait(RemoteBox.receipt(this.name, id), 20))[0]; } catch { await sleep(1000); }
      if (!this.live(g)) return;
      if (!r) continue;
      if (r.ok === false) { this.stop(); this.say(r.text || "它没开始传画面"); return; }
      this.relayOK = r.relay === true;
      if (this.relayOK && this.route === VIA_SERVER) {
        const t = await this.ticket();
        const ws = t && this.live(g) ? await this.connect(t, 8000, undefined, true) : null;
        if (!ws) return;
        if (!this.live(g)) { ws.close(); return; }
        this.swap(ws, VIA_RELAY, g);
      }
      return;
    }
  }
  swap(ws, route, g) {
    const old = this.ws;
    this.ws = ws; this.route = route; this.pubGone = false; this.switched(g); this.attach(ws, g);
    try { old && old.close(); } catch { /* */ }
    this.changed();
  }
  /** 连接断了：中转断了换回家里电脑（同一个房间，对方还连着）；家里电脑的断了再连一次 */
  async lost(ws, g) {
    if (this.swapping) return;
    this.swapping = true;
    const back = await this.connect(this.serverURL(), 8000, ["xiaoju", cfg.token]);
    this.swapping = false;
    if (!this.live(g)) { if (back) back.close(); return; }
    if (back) { const seen = back.sawPub; this.swap(back, VIA_SERVER, g); this.pubGone = !seen; return; }
    const had = this.frames;
    this.stop();
    this.say(had ? "你这边和云盘的连接断了" : "连接断了");
  }

  /** 对方那头出了问题不马上结束（和 App 一样）：推流端断开先等 8 秒，或者连着但 10 秒没画面，就重新叫它推流一次；
      再过 20 秒还不行才停，停的时候说清楚是哪头的问题 */
  watch(g) {
    if (!this.live(g)) return;
    const now = Date.now(), stalled = this.frames > 0 && now - this.lastVideoAt > 10000;
    if (!this.pubGone && !stalled) { this.troubleAt = this.resentAt = 0; return; }
    if (now < this.blipUntil || this.swapping) return;
    if (!this.troubleAt) {
      this.troubleAt = now; this.hasFrame = false;
      this.say(this.pubGone ? "它断开了，等它回来…" : "它没画面了，重新叫它传…");
    }
    if (!this.resentAt) {
      if (stalled || now - this.troubleAt >= 8000) { this.resentAt = now; this.resend(g); }
    } else if (now - this.resentAt >= 20000) {
      const alive = now - this.lastDataAt < 5000, gone = this.pubGone;
      this.stop();
      this.say(gone ? "它断开了，重新叫也没回来（是那台设备的问题，不是你的网络）"
        : alive ? "它一直没画面，重新叫也没恢复（是那台设备的问题，连接是好的）"
        : "画面和声音都停了，重新叫也没恢复（可能是你的网络，也可能是那台设备）");
    }
  }
  async resend(g) {
    if (!this.liveCmd) return;
    const id = newId();
    this.say("重新叫它传画面…"); this.switched(g);
    try { await cloud.relaySend(RemoteBox.inbox(this.name), { ...this.liveCmd, id }); }
    catch (e) { if (this.live(g)) this.say("重新叫它传画面，没发出去：" + why(e)); return; }
    let r; try { r = (await cloud.relayWait(RemoteBox.receipt(this.name, id), 20))[0]; } catch { /* */ }
    if (this.live(g) && r && r.ok === false) { this.stop(); this.say("重新叫它传画面，它说：" + (r.text || "没开始传")); }
  }

  /** 旧服务端 / 直播通道都连不上：即时信箱一帧帧长轮询（最多 60 秒，只有 JPEG） */
  async mailbox(cmd, g) {
    try { await cloud.relaySend(RemoteBox.inbox(this.name), { ...cmd, seconds: 60 }); }
    catch (e) { this.end = relayMissing(e) ? "云盘服务端还不支持实时画面" : "发起失败：" + why(e); this.say(this.end); return; }
    this.route = VIA_MAIL; this.codec = "JPEG";
    this.say("连得不顺，先一张张传（慢一些，最多 60 秒）…");
    const end = Date.now() + 72000;
    while (this.live(g) && Date.now() < end) {
      let msgs = [];
      try { msgs = await cloud.relayWait(RemoteBox.video(this.name), 15); } catch { await sleep(1000); }
      const last = msgs[msgs.length - 1];
      if (!this.live(g) || !last || !last.jpg) continue;
      try { const b = await createImageBitmap(new Blob([b64.dec(last.jpg)], { type: "image/jpeg" })); this.draw(b, last.rot || 0); b.close(); } catch { /* 坏帧 */ }
    }
    if (this.live(g)) this.say("看完了");
  }

  /** 直播中调参数，对方回的话放进 tip */
  async adjust(changes) {
    if (!this.running || this.route === VIA_MAIL) return;
    if ("codec" in changes) {
      if (!this.serverH264) return this.setTip("云盘服务端还不能转 H.264，只能用 JPEG");
      if (changes.codec === "h264" && !this.h264) return this.setTip("这个浏览器不能解 H.264（要 iOS 16.4+ 的 Safari 或新版 Chrome），只能用 JPEG");
    }
    if (this.liveCmd) for (const k of ["lens", "width", "quality", "fps", "flip", "stamp", "codec"]) if (k in changes) this.liveCmd[k] = changes[k];
    const id = newId(), g = this.gen;
    this.setTip("调整中…");
    try { await cloud.relaySend(RemoteBox.inbox(this.name), { ...changes, id, do: "video_set", pair: cfg.pair(this.name) }); }
    catch (e) { return this.setTip("没发出去：" + why(e)); }
    let r; try { r = (await cloud.relayWait(RemoteBox.receipt(this.name, id), 15))[0]; } catch { /* */ }
    if (this.gen !== g) return;
    const text = (r && r.text) || "对方没回话";
    this.setTip(text);
    setTimeout(() => { if (this.tip === text) this.setTip(""); }, 4000);
  }

  /** 直播中开关声音，不重新连。开播时没向对方要声音的做不到，返回 false */
  setSound(on) {
    if (!this.running || !this.audioRequested) return false;
    this.wanted = on;
    on = on && !this.silent;
    if (on !== this.withAudio) { if (on) this.enableAudio(); else this.disableAudio(); this.changed(); }
    return true;
  }
  setMuted(m) { this.muted = m; if (this.audio) this.audio.volume = m ? 0 : 1; this.changed(); }
  enableAudio() {
    this.withAudio = true; this.resetTimeline(200);
    try { this.audio = new LiveAudio(); this.audio.volume = this.muted ? 0 : 1; LiveAudio.all.add(this.audio); this.audio.ctx.onstatechange = () => this.changed(); }
    catch { this.audio = null; }
    const loop = () => { if (!this.withAudio) return; this.showDue(); this.raf = requestAnimationFrame(loop); };
    this.raf = requestAnimationFrame(loop);
  }
  disableAudio() {
    this.withAudio = false; cancelAnimationFrame(this.raf);
    this.showDue(true);
    if (this.audio) { this.audio.ctx.onstatechange = null; LiveAudio.all.delete(this.audio); this.audio.stop(); this.audio = null; }
  }
  /** 浏览器还没让出声（要点一下） */
  get soundBlocked() { return this.withAudio && !!this.audio && this.audio.ctx.state === "suspended"; }

  stop() {
    this.gen++; clearInterval(this.guard);
    if (this.withAudio) this.disableAudio();
    for (const f of this.pendingFrames.splice(0)) f.bmp.close();
    if (this.h264) { this.h264.reset(); this.h264 = null; }
    const ws = this.ws; this.ws = null;
    if (ws) try { ws.close(); } catch { /* */ }
    this.running = false; this.hasFrame = false; this.troubleAt = this.resentAt = 0;
    this.changed();
  }
  /** 现在（或最后）这一帧存成 JPEG */
  shot(maxSide = 4096, quality = 0.9) {
    const c = this.canvas;
    if (!this.frames || !c.width) return Promise.resolve(null);
    const k = Math.min(1, maxSide / Math.max(c.width, c.height));
    const t = document.createElement("canvas");
    t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
    t.getContext("2d").drawImage(c, 0, 0, t.width, t.height);
    return new Promise(res => t.toBlob(res, "image/jpeg", quality));
  }
}

// ───────────────────────── 每台设备只开一路 ─────────────────────────
// 被控端一次只推一路，小图、设备页、全屏看同一路：
// 只有小图在看 = 低清晰度、不出声；有大画面 = 按「画面设置」；没人看 1.5 秒后才真的停。
// 监控一开始就要声音（小图只是不播），点进设备页不用重新连。

const TILE = { fps: 6, width: 320, quality: 40 };
const livePrefs = {
  get: () => ({ fps: pref.get("fps", 10), width: pref.get("width", 480), quality: pref.get("quality", 50) }),
  get sound() { return pref.get("sound", true); },
};
/** 控制台小图：always 一直播、wifi 只在 Wi-Fi 下播（浏览器说得出是不是 Wi-Fi 时才有）、off 不播 */
const net = {
  known: !!(navigator.connection && "type" in navigator.connection),
  get wifi() { return this.known && ["wifi", "ethernet"].includes(navigator.connection.type); },
};
if (net.known) navigator.connection.addEventListener("change", () => bus.emit("prefs"));

const hub = {
  players: {}, tiles: {}, fulls: {}, timers: {}, paused: false,
  player(name) { return this.players[name] ||= new Player(name); },
  isFull(name) { return (this.fulls[name] || 0) > 0; },
  watched(name) { return (this.tiles[name] || 0) + (this.fulls[name] || 0) > 0; },

  acquire(d, use) {
    const n = d.name, p = this.player(n), box = use === "full" ? this.fulls : this.tiles;
    clearTimeout(this.timers[n]);
    box[n] = (box[n] || 0) + 1;
    if (!p.running) this.start(n);
    else if (use === "full" && this.fulls[n] === 1) {
      if (livePrefs.sound && !p.withAudio) this.setSound(n, true);
      else if (d.kind !== "camera") p.adjust(livePrefs.get());
    }
  },
  release(d, use) {
    const n = d.name, box = use === "full" ? this.fulls : this.tiles;
    box[n] = Math.max(0, (box[n] || 0) - 1);
    clearTimeout(this.timers[n]);
    this.timers[n] = setTimeout(() => this.settle(n), 1500);
  },
  settle(n) {
    const p = this.players[n], d = devices.get(n);
    if (!this.watched(n) || !d) return this.stop(n);
    if (this.isFull(n) || !p.running) return;
    if (p.wanted) this.setSound(n, false);
    else if (d.kind !== "camera") p.adjust(TILE);
  },
  /** 监控只换本机播不播；别的设备（要开关麦克风、换清晰度）重新连一次 */
  setSound(n, on) {
    const d = devices.get(n), p = this.player(n);
    if (d && d.kind === "camera" && p.setSound(on)) return;
    this.restart(n, on);
  },
  restart(n, sound = this.isFull(n) && livePrefs.sound) { this.player(n).stop(); this.start(n, sound); },
  start(n, sound = this.isFull(n) && livePrefs.sound) {
    const d = devices.get(n);
    if (this.paused || !d) return;
    const cam = d.kind === "camera", full = this.isFull(n);
    this.player(n).start({ ...(full ? livePrefs.get() : TILE), sound, requestAudio: cam, mailbox: full,
      lens: cam ? "back" : pref.get("lens", "back"), compat: pref.get("compat", false), flip: pref.get("flip", false), stamp: pref.get("stamp", true) });
  },
  async stop(n) {
    const p = this.players[n];
    if (!p) return;
    const shot = p.frames && devices.get(n) ? p.shot(960, 0.8) : null;   // 先把最后一帧画下来再停
    p.stop();
    const b = await shot;
    if (b && devices.get(n)) { p.frames = 0; await devices.snapshot(n, b); devices.set(n, { seen: Date.now() }); }
  },
  retryFailed() { for (const n in this.players) if (!this.players[n].running && this.watched(n)) this.start(n); },
  /** 网页退到后台全停，回来再开 */
  pause() { if (this.paused) return; this.paused = true; talk.stop(); for (const n in this.players) if (this.players[n].running) this.stop(n); },
  resume() { if (!this.paused) return; this.paused = false; for (const n in this.players) if (this.watched(n)) this.start(n); },
};
document.addEventListener("visibilitychange", () => document.hidden ? hub.pause() : hub.resume());
window.addEventListener("pagehide", () => hub.pause());
window.addEventListener("pageshow", () => { if (!document.hidden) hub.resume(); });

// ───────────────────────── 对讲（前门门铃） ─────────────────────────
// 随机房间名 → 以推流方连直播通道 → 发 talk on，回 ok 才推声音：每 20 ms 一包
// [2][3][毫秒时间戳 8 字节大端][16 kHz 单声道 16 位小端 PCM，320 个样本]。松手发 talk off。说话时关掉直播的声音，免得回声。

const talk = {
  phase: "idle", note: "", level: 0, gen: 0, want: false,
  set(phase, note) { this.phase = phase; if (note !== undefined) this.note = note; bus.emit("talk"); },

  async start(dev) {
    if (this.phase !== "idle") return;
    const g = ++this.gen;
    this.dev = dev; this.want = true;
    this.set("connecting", "正在接通门铃…");
    try {
      if (!navigator.mediaDevices) throw new Error("这个浏览器用不了麦克风（要用 https 打开）");
      const had = await micGranted();
      try { this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
      catch (e) { throw new Error(e.name === "NotAllowedError" ? "没有麦克风权限：在浏览器的网站设置里允许麦克风" : "麦克风打不开：" + e.message); }
      // 第一次会弹权限框，这时手早就松开了，有的浏览器还不报松手：不接着说，免得没按着也在传声音
      const first = !this.granted && !had;
      this.granted = true;
      if (!this.want || first) return this.finish("可以了，再按住说话");
      const room = "talk-" + [...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, "0")).join("");
      const u = new URL(cfg.base.replace(/^http/, "ws") + "/api/agent/v1/stream");
      u.searchParams.set("room", room); u.searchParams.set("role", "pub");
      this.ws = new WebSocket(u, ["xiaoju", cfg.token]);
      const open = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = () => rej(new Error("对讲没接通：连不上家里的云盘")); });
      await open;
      this.asked = true;
      const r = await control.send("talk", dev, { on: true, room }, 20);
      if (!isOK(r)) { this.asked = !r; throw new Error("对讲没接通：" + ((r && r.text) || "家里电脑没回答")); }
      if (!this.want) return this.finish("");
      const p = hub.player(dev);
      this.soundWas = p.withAudio && p.setSound(false);
      await this.mic();
      if (!this.want) return this.finish("");
      this.set("talking", "正在说话，松手结束");
      this.ws.onclose = () => { if (g === this.gen && this.phase === "talking") this.finish("对讲断了，再按住试试"); };
    } catch (e) { this.finish(e.message); }
  },
  /** 松手。还在接通的话，等接通那一步自己收尾 */
  stop() { this.want = false; if (this.phase === "talking") this.finish(""); },

  async mic() {
    const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await ctx.resume();
    const code = "registerProcessor('tap',class extends AudioWorkletProcessor{process(i){if(i[0][0])this.port.postMessage(i[0][0].slice());return true}})";
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
    const node = new AudioWorkletNode(ctx, "tap", { numberOfOutputs: 0 });
    const step = ctx.sampleRate / 16000, ws = this.ws;
    let sum = 0, n = 0, pos = 0, out = new Int16Array(320), k = 0;
    node.port.onmessage = ev => {   // 降到 16 kHz：每个输出样本取这一小段的平均
      for (const v of ev.data) {
        sum += v; n++; pos++;
        if (pos < step) continue;
        pos -= step;
        out[k++] = Math.max(-1, Math.min(1, sum / n)) * 32767; sum = n = 0;
        if (k < 320) continue;
        k = 0;
        if (ws.readyState === 1) ws.send(talkPacket(out, Date.now()));
        this.level = Math.min(1, out.reduce((m, x) => Math.max(m, Math.abs(x)), 0) / 12000);
        bus.emit("talkLevel");
      }
    };
    ctx.createMediaStreamSource(this.stream).connect(node);
  },
  finish(note) {
    if (this.stream) { this.stream.getTracks().forEach(t => t.stop()); this.stream = null; }
    if (this.ctx) { this.ctx.close(); this.ctx = null; }
    if (this.asked) { this.asked = false; control.send("talk", this.dev, { on: false }, 15); }
    if (this.ws) { this.ws.onclose = this.ws.onerror = null; this.ws.close(); this.ws = null; }
    if (this.soundWas) { this.soundWas = false; hub.player(this.dev).setSound(true); }
    this.level = 0; this.want = false;
    this.set("idle", note); bus.emit("talkLevel");
  },
};
async function micGranted() {
  try { return (await navigator.permissions.query({ name: "microphone" })).state === "granted"; } catch { return false; }
}
window.addEventListener("blur", () => talk.stop());
function talkPacket(pcm, ms) {
  const b = new ArrayBuffer(10 + pcm.length * 2), v = new DataView(b);
  v.setUint8(0, 2); v.setUint8(1, 3); v.setBigUint64(2, BigInt(ms));
  pcm.forEach((x, i) => v.setInt16(10 + i * 2, x, true));
  return b;
}

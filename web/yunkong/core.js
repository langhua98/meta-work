// 小橘云控网页版 · 底层：云盘接口、备用通道、设备、事件、发指令、云台、移动侦测。
// 协议和 App（ios/）、安卓被控端（xiaoju-remote）、scripts/遥控/遥控.py 一样，改协议要几边一起改。
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ───────────────────────── 设置 ─────────────────────────

const store = {
  get(k) { try { return localStorage.getItem(k) ?? sessionStorage.getItem(k) ?? ""; } catch { return ""; } },
  set(k, v, keep = true) {
    try {
      localStorage.removeItem(k); sessionStorage.removeItem(k);
      if (v !== "") (keep ? localStorage : sessionStorage).setItem(k, v);
    } catch { /* 隐私模式 */ }
  },
};
const DEFAULT_BASE = "https://node.tail823dbd.ts.net";
const cfg = {
  get base() { return (store.get("yk.base") || DEFAULT_BASE).replace(/\/+$/, ""); },
  get token() { return store.get("yk.token"); },
  /** 发给某台的口令：这台单独填了就用它；没填的话监控用 0（家里电脑桥接的默认），别的用通用口令（空着 = 0） */
  pair(dev) {
    const own = store.get("yk.pair." + dev);
    if (own) return own;
    const d = devices.get(dev);
    if (d && d.kind === "camera") return "0";
    return store.get("yk.pair") || "0";
  },
};

// ───────────────────────── 云盘接口 ─────────────────────────

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
/** 服务端还没有即时信箱：404 / 405 / 501 */
const relayMissing = e => e instanceof ApiError && [404, 405, 501].includes(e.status);
/** 连不上云盘（家里电脑关机、Tailscale 掉线）：fetch 直接抛 TypeError，或者网关 5xx */
const cloudDown = e => !(e instanceof ApiError) || e.status >= 500;

async function api(method, path, { query, body, json = true, timeout = 60000, as = "json", signal, progress } = {}) {
  const u = new URL(cfg.base + "/api/agent/v1" + path);
  for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, v);
  const headers = { Authorization: "Bearer " + cfg.token };
  let data;
  if (body !== undefined) {
    if (json) { headers["Content-Type"] = "application/json"; data = JSON.stringify(body); }
    else { headers["Content-Type"] = "application/octet-stream"; data = body; }
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  if (signal) { if (signal.aborted) ctl.abort(); signal.addEventListener("abort", () => ctl.abort(), { once: true }); }
  let res;
  try {
    res = await fetch(u, { method, headers, body: data, signal: ctl.signal, cache: "no-store" });
  } finally { clearTimeout(timer); }
  if (!res.ok) {
    let msg = "";
    try { const j = await res.json(); msg = j.message || j.error || ""; } catch { /* 不是 JSON */ }
    throw new ApiError(res.status, `云盘 ${res.status}${msg ? "：" + msg : ""}`);
  }
  if (as === "blob" && progress && res.body) {   // 边下边报：下了多少、一共多少（不知道是 0）
    const all = Number(res.headers.get("content-length")) || 0, r = res.body.getReader(), parts = [];
    for (let n = 0; ;) {
      const { done, value } = await r.read();
      if (done) { if (all && n < all) throw new TypeError("没下完"); break; }
      parts.push(value); n += value.length; progress(n, all);
    }
    return new Blob(parts, { type: res.headers.get("content-type") || "" });
  }
  if (as === "blob") return res.blob();
  if (as === "text") return res.text();
  const t = await res.text();
  return t ? JSON.parse(t) : {};
}

const cloud = {
  relaySend: (box, obj) => api("POST", "/relay", { query: { box }, body: obj }),
  async relayWait(box, seconds = 25) {
    const j = await api("GET", "/relay", { query: { box, wait: String(seconds) }, timeout: (seconds + 20) * 1000 });
    return (j.messages || []).map(m => m.body).filter(b => b && typeof b === "object");
  },
  async item(path) {
    try { return (await api("GET", "/items", { query: { path, limit: "1" } })).item || null; }
    catch (e) { if (e instanceof ApiError && e.status === 404) return null; throw e; }
  },
  async list(path, limit = 1000) {
    try { return (await api("GET", "/items", { query: { path, limit: String(limit) } })).children || []; }
    catch (e) { if (e instanceof ApiError && e.status === 404) return []; throw e; }
  },
  async read(path, { signal, progress } = {}) {
    const it = await this.item(path);
    if (!it || it.is_folder || it.type === "folder") return null;
    return api("GET", `/items/${it.id}/content`, { as: "blob", timeout: 600000, signal, progress });
  },
  /** 视频走 Hugging Face 中转的地址（边下边放）；没配中转时 null */
  async streamURL(path) {
    const it = await this.item(path);
    if (!it) return null;
    const j = await api("POST", `/items/${it.id}/link`);
    return j.stream || null;
  },
  upload: (path, text) => api("PUT", "/files", { query: { path }, body: text, json: false }),
};

const RemoteBox = {
  inbox: dev => `遥控/${dev}/收件`,
  receipt: (dev, id) => `遥控/${dev}/回执/${id}`,
  video: dev => `遥控/${dev}/视频`,
};

function newId() {
  const d = new Date(), p = n => String(n).padStart(2, "0");
  const rnd = crypto.getRandomValues(new Uint8Array(3));
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-`
    + [...rnd].map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
const hhmmss = () => new Date().toTimeString().slice(0, 8);

// ───────────────────────── 备用通道（ntfy.sh，加密） ─────────────────────────
// 和 RemoteBackup.swift / 安卓 BackupCrypto.kt / 遥控.py 一样算：
// nonce(16) ‖ 明文 XOR 密钥流 ‖ tag(32)；密钥流第 i 块 = HMAC(enc, nonce ‖ i 的 4 字节大端)；tag = HMAC(mac, nonce ‖ 密文)。

const enc = new TextEncoder(), dec = new TextDecoder();
async function hmac(key, ...parts) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  let len = 0; for (const p of parts) len += p.length;
  const all = new Uint8Array(len); let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, all));
}
async function keystream(encKey, nonce, data) {
  const out = new Uint8Array(data.length);
  for (let blk = 0, off = 0; off < data.length; blk++, off += 32) {
    const ctr = new Uint8Array([blk >>> 24 & 255, blk >>> 16 & 255, blk >>> 8 & 255, blk & 255]);
    const ks = await hmac(encKey, nonce, ctr);
    for (let i = 0; i < 32 && off + i < data.length; i++) out[off + i] = data[off + i] ^ ks[i];
  }
  return out;
}
const b64 = { enc: u8 => btoa(String.fromCharCode(...u8)), dec: s => Uint8Array.from(atob(s), c => c.charCodeAt(0)) };
function b64big(u8) { // 大数据不能一次展开参数
  let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}
const BackupCrypto = {
  async seal(key, plain) {
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const ct = await keystream(await hmac(key, enc.encode("xj-enc")), nonce, plain);
    const tag = await hmac(await hmac(key, enc.encode("xj-mac")), nonce, ct);
    const out = new Uint8Array(16 + ct.length + 32);
    out.set(nonce); out.set(ct, 16); out.set(tag, 16 + ct.length);
    return out;
  },
  async open(key, sealed) {
    if (sealed.length < 48) return null;
    const nonce = sealed.subarray(0, 16), ct = sealed.subarray(16, sealed.length - 32), tag = sealed.subarray(sealed.length - 32);
    const want = await hmac(await hmac(key, enc.encode("xj-mac")), nonce, ct);
    let diff = 0; for (let i = 0; i < 32; i++) diff |= want[i] ^ tag[i];
    if (diff) return null;
    return keystream(await hmac(key, enc.encode("xj-enc")), nonce, ct);
  },
  async openText(key, text) {
    if (!text.startsWith("xj1.")) return null;
    try { return await this.open(key, b64.dec(text.slice(4))); } catch { return null; }
  },
};

const Backup = {
  extraWait: 300, // 云盘停了以后，等手机切过来：多等 5 分钟
  refreshed: new Set(),
  info(dev) { try { return JSON.parse(localStorage.getItem("yk.backup." + dev) || "null"); } catch { return null; } },
  /** 云盘正常时取一次手机存的密钥（每次打开网页每台设备一次） */
  async refreshOnce(dev) {
    if (this.refreshed.has(dev)) return;
    try {
      const blob = await cloud.read(`/小橘推送/遥控/${dev}/备用通道.json`);
      if (!blob) return;
      const i = JSON.parse(await blob.text());
      if (b64.dec(i.key || "").length !== 32) return;
      this.refreshed.add(dev);
      localStorage.setItem("yk.backup." + dev, JSON.stringify({ server: i.server, key: i.key, cmd: i.cmd, reply: i.reply }));
    } catch { /* 取不到不要紧 */ }
  },
  async send(info, cmd) {
    const c = { ...cmd, at: Math.floor(Date.now() / 1000) }; // 手机拒绝 15 分钟以前的指令
    const sealed = await BackupCrypto.seal(b64.dec(info.key), enc.encode(JSON.stringify(c)));
    const res = await fetch(`${info.server}/${info.cmd}`, { method: "POST", body: "xj1." + b64big(sealed) });
    if (!res.ok) throw new Error("备用通道 " + res.status);
  },
  /** 等这条指令的回执；onPending：对方回了「收到了」 */
  async wait(info, id, sinceMs, deadlineMs, onPending = () => {}, alive = () => true) {
    const key = b64.dec(info.key);
    const since = Math.floor(sinceMs / 1000) - 5;
    while (Date.now() < deadlineMs && alive()) {
      const ctl = new AbortController();
      const stop = setTimeout(() => ctl.abort(), Math.min(90000, Math.max(1000, deadlineMs - Date.now())));
      try {
        const res = await fetch(`${info.server}/${info.reply}/json?since=${since}`, { signal: ctl.signal });
        const reader = res.body.getReader();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
            let m; try { m = JSON.parse(line); } catch { continue; }
            if (m.event !== "message") continue;
            let plain = null;
            if (m.attachment && m.attachment.url) {
              try { plain = await BackupCrypto.open(key, new Uint8Array(await (await fetch(m.attachment.url)).arrayBuffer())); } catch { /* 跳过 */ }
            } else if (m.message) plain = await BackupCrypto.openText(key, m.message);
            if (!plain) continue;
            let r; try { r = JSON.parse(dec.decode(plain)); } catch { continue; }
            if (r.id !== id) continue;
            if (r.pending === true) { onPending(); continue; }
            clearTimeout(stop); ctl.abort();
            return r;
          }
        }
      } catch { await sleep(3000); }
      finally { clearTimeout(stop); }
    }
    return null;
  },
};

// ───────────────────────── 通知、存图 ─────────────────────────

/** 哪里变了就 emit 哪个主题，界面上订了这个主题的那一块重画（同一轮里的合成一次） */
const bus = {
  subs: new Map(), queued: new Set(),
  on(topic, fn) {
    if (!this.subs.has(topic)) this.subs.set(topic, new Set());
    this.subs.get(topic).add(fn);
    return () => this.subs.get(topic).delete(fn);
  },
  emit(...topics) {
    const first = !this.queued.size;
    for (const t of topics) this.queued.add(t);
    if (first && this.queued.size) setTimeout(() => {
      const now = [...this.queued]; this.queued.clear();
      const fns = new Set();
      for (const t of now) for (const f of this.subs.get(t) || []) fns.add(f);
      for (const f of fns) f();
    }, 0);
  },
};

/** 照片、录音存在浏览器的 IndexedDB 里（localStorage 太小）。隐私模式打不开时只放内存 */
const blobs = {
  mem: new Map(), urls: new Map(), db: null,
  open() {
    if (!this.db) this.db = new Promise(res => {
      try {
        const q = indexedDB.open("yunkong", 1);
        q.onupgradeneeded = () => q.result.createObjectStore("blobs");
        q.onsuccess = () => res(q.result);
        q.onerror = q.onblocked = () => res(null);
      } catch { res(null); }
    });
    return this.db;
  },
  async run(mode, fn) {
    const db = await this.open();
    if (!db) return undefined;
    return new Promise(res => {
      try {
        const tx = db.transaction("blobs", mode), q = fn(tx.objectStore("blobs"));
        tx.oncomplete = () => res(q.result);
        tx.onerror = tx.onabort = () => res(undefined);
      } catch { res(undefined); }
    });
  },
  drop(key) { const u = this.urls.get(key); if (u) URL.revokeObjectURL(u); this.urls.delete(key); this.mem.delete(key); },
  put(key, blob) { this.drop(key); this.mem.set(key, blob); return this.run("readwrite", s => s.put(blob, key)); },
  del(key) { this.drop(key); return this.run("readwrite", s => s.delete(key)); },
  async get(key) { return this.mem.get(key) || await this.run("readonly", s => s.get(key)) || null; },
  async url(key) {
    if (this.urls.has(key)) return this.urls.get(key);
    const b = await this.get(key);
    if (!b) return null;
    if (!this.urls.has(key)) this.urls.set(key, URL.createObjectURL(b));
    return this.urls.get(key);
  },
};

const readJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 满了 / 隐私模式 */ } };
/** 开关、数字这类小设置 */
const pref = {
  get: (k, d) => readJSON("yk.p." + k, d),
  set(k, v) { writeJSON("yk.p." + k, v); bus.emit("prefs"); },
};

// ───────────────────────── 时间的写法 ─────────────────────────

const p2 = n => String(n).padStart(2, "0");
const fmt = {
  ago(ms) {
    const s = Math.floor((Date.now() - ms) / 1000);
    if (s < 60) return "刚刚";
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
    if (s < 86400 * 7) return `${Math.floor(s / 86400)} 天前`;
    return this.day(new Date(ms));
  },
  hm: d => `${p2(d.getHours())}:${p2(d.getMinutes())}`,
  hms: d => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
  day: d => `${d.getMonth() + 1}月${d.getDate()}日`,
  full(d) { return `${d.getFullYear()}年${this.day(d)} ${this.hms(d)}`; },
  key: d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`,
  dayTitle(d) {
    const y = new Date(); y.setDate(y.getDate() - 1);
    return this.key(d) === this.key(new Date()) ? "今天" : this.key(d) === this.key(y) ? "昨天" : this.day(d);
  },
  mins: m => m >= 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${m} 分钟`,
};

// ───────────────────────── 设备 ─────────────────────────

const KINDS = {
  android: { title: "安卓手机（法莉娅）", short: "安卓", icon: "smartphone", color: "teal",
    actions: ["photo", "front", "audio", "torch", "ring", "location", "vibrate", "info", "update"] },
  iphone: { title: "iPhone（Vania）", short: "iPhone", icon: "tablet-smartphone", color: "blue",
    actions: ["photo", "front", "audio", "torch", "ring", "location", "vibrate", "info"] },
  camera: { title: "监控摄像头", short: "监控", icon: "cctv", color: "indigo",
    actions: ["torch", "led", "flip", "mirror", "synctime", "quality", "info"] },
  computer: { title: "电脑", short: "电脑", icon: "monitor", color: "gray", actions: ["info"] },
};
/** 按名字猜类型：法莉娅是 A～D */
function guessKind(name) {
  if (["A", "B", "C", "D"].includes(name.toUpperCase())) return "android";
  if (name.includes("监控") || name.includes("门铃") || name === "前门" || name.toLowerCase().includes("cam")) return "camera";
  return "iphone";
}

const ROOT = "/小橘推送/遥控";
const isFolder = x => !!x.is_folder || x.type === "folder";
/** 家里固定有的两台：自带，不用绑定。别的（安卓、iPhone）从云盘自动找，见 discover() */
const BUILT_IN = ["前门", "监控"];

const devices = {
  list: [], status: {}, discovering: null,

  load() {
    const old = store.get("yk.target").trim();   // 旧网页选过的那台先放进来
    this.list = readJSON("yk.devices", null) || (old ? [{ name: old, alias: "", kind: guessKind(old) }] : []);
    this.status = readJSON("yk.status", {});
    const gone = this.gone(), star = pref.get("star", "");   // star：0.5.0 里选的「放大看哪台」，现在就是排第一
    for (const name of BUILT_IN) if (!this.get(name) && !gone.has(name)) this.list.push({ name, alias: "", kind: "camera" });
    if (!readJSON("yk.sorted", false)) {   // 只排一次：选过的那台（没选过就是前门）放最前面，以后按设置里排的来
      const i = this.list.findIndex(d => d.name === (this.get(star) ? star : "前门"));
      if (i > 0) this.list.unshift(...this.list.splice(i, 1));
      writeJSON("yk.sorted", true); writeJSON("yk.devices", this.list);
    }
  },
  get(name) { return this.list.find(d => d.name === name); },
  title(name) { const d = this.get(name); return d ? d.alias || d.name : name; },
  st(name) { return this.status[name] || {}; },
  save() { writeJSON("yk.devices", this.list); bus.emit("devices"); },
  gone: () => new Set(readJSON("yk.removed", [])),

  add(d) {
    if (this.get(d.name)) return;
    const g = this.gone(); if (g.delete(d.name)) writeJSON("yk.removed", [...g]);
    this.list.push(d); this.save();
  },
  update(d) { const i = this.list.findIndex(x => x.name === d.name); if (i >= 0) { this.list[i] = d; this.save(); } },
  /** 记下来：自动找设备时不再把它加回来（手动添加还是可以） */
  remove(name) {
    writeJSON("yk.removed", [...this.gone().add(name)]);
    this.list = this.list.filter(d => d.name !== name);
    delete this.status[name]; writeJSON("yk.status", this.status);
    blobs.del("snap:" + name);
    this.save();
  },
  move(i, by) {
    const j = i + by;
    if (j < 0 || j >= this.list.length) return;
    [this.list[i], this.list[j]] = [this.list[j], this.list[i]]; this.save();
  },

  /** 去云盘 /小橘推送/遥控/ 找在用的：文件夹里有 设备.json（家里电脑的桥接写的）或 备用通道.json（安卓 0.31+ 写的） */
  discover() {
    if (!cfg.token) return Promise.resolve();
    if (!this.discovering) this.discovering = (async () => {
      const gone = this.gone();
      const folders = (await cloud.list(ROOT, 100)).filter(f => isFolder(f) && !this.get(f.name) && !gone.has(f.name));
      await Promise.all(folders.map(async f => {
        const names = new Set((await cloud.list(`${ROOT}/${f.name}`, 100)).map(x => x.name));
        const d = { name: f.name, alias: "", kind: guessKind(f.name) };
        if (names.has("设备.json")) {
          try {
            const o = JSON.parse(await (await cloud.read(`${ROOT}/${f.name}/设备.json`)).text());
            if (o.kind === "doorbell") d.kind = "camera";   // 门铃按监控算，有哪些按钮看 cam_get 的 features
            else if (KINDS[o.kind]) d.kind = o.kind;
            if (o.title && o.title !== f.name) d.alias = String(o.title);
          } catch { /* 读不了就按名字猜 */ }
        } else if (!names.has("备用通道.json")) return;
        this.add(d);
      }));
    })().catch(() => {}).finally(() => { this.discovering = null; });
    return this.discovering;
  },

  set(name, changes) {
    this.status[name] = { ...this.status[name], ...changes };
    writeJSON("yk.status", this.status); bus.emit("status");
  },
  heard(name, action, text) {
    const c = { seen: Date.now() };
    if (action === "info") {
      c.info = text;
      const m = /电量[：:]\s*(\d{1,3})\s*%(.*)/.exec(text);
      if (m) {
        c.battery = Number(m[1]);
        if (/没在充电|没插电|未充电/.test(m[2])) c.charging = false;
        else if (/在充电|充电中|插着电/.test(m[2])) c.charging = true;
      }
      if (text.includes("夜视红外：开")) c.torch = true;
      if (text.includes("夜视红外：关")) c.torch = false;
    }
    this.set(name, c);
  },
  /** 拍照的回执、截图、看完实时画面的最后一帧：当这台的「上次画面」 */
  async snapshot(name, blob) {
    await blobs.put("snap:" + name, blob);
    this.set(name, { snapAt: Date.now() });
  },
  low(name) { const s = this.st(name); return (s.battery ?? 100) <= 20 && s.charging !== true; },

  /** 在线状态按最近一次回应算（被控端没有心跳，问了才知道） */
  presence(name) {
    const s = this.st(name);
    if (hub.players[name] && hub.players[name].hasFrame) return { id: "online", label: "在线", color: "green" };   // 正在出画面
    if (s.miss && s.miss > (s.seen || 0)) return { id: "noAnswer", label: "没回应", color: "orange" };
    if (!s.seen) return { id: "unknown", label: "未检查", color: "gray" };
    if (Date.now() - s.seen < 300000) return { id: "online", label: "在线", color: "green" };
    return { id: "seen", label: fmt.ago(s.seen), color: "gray" };
  },
  refreshAll() {
    for (const d of this.list) if (!control.isPending("info", d.name)) control.send("info", d.name, {}, 25);
  },
};

// ───────────────────────── 事件（发出去的每条指令的结果，最多留 300 条） ─────────────────────────

const events = {
  LIMIT: 300, list: [],
  load() { this.list = readJSON("yk.events", []); },
  of(name) { return name ? this.list.filter(e => e.target === name) : this.list; },
  key: (e, i) => `ev:${e.id}:${i}`,
  /** files: [{name, blob}] */
  add({ target = "", action = "提示", text = "", outcome = "failed", files = [] }) {
    const e = { id: newId(), at: Date.now(), target, action, text, outcome,
      files: files.map(f => ({ name: f.name, kind: kindOf(f.blob.type || mimeOf(f.name)) })) };
    files.forEach((f, i) => blobs.put(this.key(e, i), f.blob));
    this.list.unshift(e);
    for (const old of this.list.splice(this.LIMIT)) this.drop(old);
    this.save();
    return e;
  },
  drop(e) { e.files.forEach((_, i) => blobs.del(this.key(e, i))); },
  remove(e) { this.drop(e); this.list = this.list.filter(x => x !== e); this.save(); },
  clear(name) {
    const out = this.of(name); out.forEach(e => this.drop(e));
    this.list = name ? this.list.filter(e => e.target !== name) : []; this.save();
  },
  save() { writeJSON("yk.events", this.list); bus.emit("events"); },
};

// ───────────────────────── 发指令、等回执 ─────────────────────────

const LABELS = { photo: "拍照", audio: "录音", location: "在哪里", torch: "开关灯", ring: "响铃", info: "它怎么样",
  bench: "测认人速度", vibrate: "震动", gimbal: "转镜头", update: "更新", video: "实时画面", cancel: "取消", talk: "按住说话",
  cam_get: "看设置", cam_set: "改设置" };
const label = a => LABELS[a] || a;

const isOK = r => !!r && r.ok !== false;

const control = {
  pending: [],     // {id, action, target, started, received}
  isPending(action, name) { return this.pending.some(p => p.action === action && p.target === name); },
  fail(target, action, text, outcome = "failed") {
    events.add({ target, action, text, outcome });
    if (outcome === "failed") toast(`${label(action)}：${text.split("\n")[0]}`.replace(/^(.+?)：\1：/, "$1："));
  },

  /** 发一条指令。收到回执就返回回执（ok:false 也是），没收到、取消了返回 undefined */
  async send(action, dev, extra = {}, wait = 90) {
    if (!cfg.token) { this.fail(dev, action, "先在设置里填小橘云盘令牌"); return undefined; }
    const id = newId();
    const cmd = { ...extra, id, do: action, ack: true, pair: cfg.pair(dev) };
    const p = { id, action, target: dev, started: Date.now(), received: false };
    const alive = () => this.pending.includes(p);
    this.pending.push(p); bus.emit("pending");
    try {
      // 快路：即时信箱；服务端还没有时写文件信箱；云盘连不上走备用通道
      let viaRelay = true, backup = null;
      try {
        await cloud.relaySend(RemoteBox.inbox(dev), cmd);
        Backup.refreshOnce(dev);
      } catch (e) {
        if (relayMissing(e)) viaRelay = false;
        else {
          const info = cloudDown(e) && Backup.info(dev);
          if (!info) {
            this.fail(dev, action, "发送失败：" + why(e) + (cloudDown(e)
              ? "。备用通道还没准备好：云盘正常时给这台设备发过一次指令，才会取到备用通道的密钥。" : ""));
            return undefined;
          }
          try { await Backup.send(info, cmd); backup = info; }
          catch (e2) { this.fail(dev, action, `发送失败：云盘和备用通道都连不上（${why(e2)}）`); return undefined; }
          this.fail(dev, action, `云盘连不上（${why(e)}），改走备用通道，手机切过来可能要等一会儿`, "note");
        }
      }
      if (!viaRelay) {
        try { await cloud.upload(`${ROOT}/${dev}/收件/${id}.json`, JSON.stringify(cmd)); }
        catch (e) { this.fail(dev, action, "发送失败：" + why(e)); return undefined; }
      }
      const sent = Date.now();
      const got = () => { p.received = true; bus.emit("pending"); };
      if (backup) {
        const r = await Backup.wait(backup, id, sent, sent + (wait + Backup.extraWait) * 1000, got, alive);
        if (!alive()) return undefined;
        if (r) { await this.present(action, dev, r, Date.now() - sent, "，走的备用通道"); return r; }
        this.fail(dev, action, "备用通道也没等到回话。那台手机可能没开着小橘遥控、没联网，或者还没升级到 0.31。");
        devices.set(dev, { miss: Date.now() });
        return undefined;
      }
      let deadline = sent + wait * 1000;
      while (Date.now() < deadline) {
        if (!alive()) return undefined;
        let msgs = [];
        if (viaRelay) {
          const left = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
          try { msgs = await cloud.relayWait(RemoteBox.receipt(dev, id), left); } catch { /* 再等一轮 */ }
          if (!msgs.length) await sleep(300);
        } else {
          await sleep(1000);
          try {
            const blob = await cloud.read(`${ROOT}/${dev}/回执/${id}.json`);
            if (blob) msgs = [JSON.parse(await blob.text())];
          } catch { /* 下一轮再看 */ }
        }
        if (!alive()) return undefined;
        const r = msgs.find(x => x.pending !== true);
        if (r) { await this.present(action, dev, r, Date.now() - sent, viaRelay ? "" : "，走的慢路"); return r; }
        if (msgs.length && !p.received) { got(); deadline = Math.max(deadline, Date.now() + Math.max(wait, 120) * 1000); }
      }
      this.fail(dev, action, "对方没回话。看看它开着没有、连着网没有，口令对不对。");
      devices.set(dev, { miss: Date.now() });
      return undefined;
    } finally {
      this.pending = this.pending.filter(x => x !== p); bus.emit("pending");
    }
  },

  /** 不等这条了；对方是安卓 0.11+ 的话，那边也停下来 */
  async cancel(p) {
    this.pending = this.pending.filter(x => x !== p); bus.emit("pending");
    this.fail(p.target, p.action, "已取消", "note");
    const cmd = { id: "cancel-" + newId().slice(-6), do: "cancel", target: p.id, pair: cfg.pair(p.target) };
    try { await cloud.relaySend(RemoteBox.inbox(p.target), cmd); }
    catch { const info = Backup.info(p.target); if (info) Backup.send(info, cmd).catch(() => {}); }
  },

  async present(action, dev, r, tookMs, via) {
    if (gimbal.superseded(action, r)) { devices.set(dev, { seen: Date.now() }); return; }
    const text = (r.text || "") + `\n（${(tookMs / 1000).toFixed(1)} 秒${via}）`;
    const files = await receiptFiles(r);
    const img = files.find(f => f.blob.type.startsWith("image/"));
    devices.heard(dev, action, text);
    if (img) devices.snapshot(dev, img.blob);
    if (action === "cam_get" && (r.ok !== false || lacks(r))) return;   // 打开设备页自动读设置，不记，免得刷屏；没成功的才记
    events.add({ target: dev, action, text, outcome: r.ok === false ? "failed" : "ok", files });
    if (r.ok === false) toast(`${label(action)}：${(r.text || "没成功").split("\n")[0]}`);
  },
};

const why = e => e && e.name === "AbortError" ? "超时" : e instanceof TypeError ? "网络不通" : (e && e.message) || "网络错误";

/** 回执里的文件：即时信箱直接放在里面（{"name","data": base64}）；文件信箱是云盘路径 */
async function receiptFiles(r) {
  const out = [];
  for (const f of r.files || []) {
    try {
      if (f && typeof f === "object" && f.data) out.push({ name: f.name || "file", blob: new Blob([b64.dec(f.data)], { type: mimeOf(f.name || "") }) });
      else if (typeof f === "string") {
        const b = await cloud.read(f), name = f.split("/").pop();
        if (b) out.push({ name, blob: new Blob([b], { type: mimeOf(name) }) });
      }
    } catch { /* 这个文件取不到，跳过 */ }
  }
  return out;
}

const kindOf = type => ["image", "audio", "video"].find(k => type.startsWith(k + "/")) || "file";

// ───────────────────────── 云台 ─────────────────────────

/** 摇杆推到哪儿、该发什么（桥接还不会「一直转」的时候用）。桥接每条只会「转几度就停」，正在转时又来的只留最新一条，
    所以要让下一条总在这一条转完之前到，中间才不停顿；早了没关系，多的会被顶掉。转一下要多久每台不一样，
    看回执学：有被顶掉的就发慢一点，没有就快一点（pace，毫秒，每台记着）。松手就不再发。
    只管算，不碰网络，和 App 的 StickPlan 一样。
    bell：门铃，5° 就是 5°；cam：YIIOT 云台监控，5 = 最小的一下（实际约 12°）；
    om：大疆，那台 iPhone 一条做完才做下一条，只能一段一段转，两个方向能一起 */
class StickPlan {
  constructor(style, pace = {}) { this.style = style; this.pace = pace; this.reset(); }
  reset() { this.x = this.y = this.k = 0; this.owe = [0, 0]; this.due = 0; this.sent = 0; this.last = null; }
  /** 手推到 (x, y)：右、上为正，推到底是 1。偏一点点的当成没偏，免得左右转的时候上下乱动 */
  aim(x, y, now) {
    const m = Math.hypot(x, y), was = this.x || this.y;
    if (m < StickPlan.dead) x = y = 0;
    else if (Math.abs(x) < Math.abs(y) * 0.38) x = 0;
    else if (Math.abs(y) < Math.abs(x) * 0.38) y = 0;
    const turned = Math.sign(x) !== Math.sign(this.x) || Math.sign(y) !== Math.sign(this.y);
    if (turned) { this.owe = [0, 0]; this.due = was ? now : now + 60; }   // 换方向马上发；刚推的一瞬间方向还没推准，等一下下
    this.x = x; this.y = y; this.k = x || y ? Math.min(1, (m - StickPlan.dead) / (1 - StickPlan.dead)) : 0;
    return turned;
  }
  /** 往哪边、多快：-1～1，长连接上发的就是它 */
  get vector() { const m = Math.hypot(this.x, this.y), v = m && (0.1 + 0.9 * this.k) / m; return { x: this.x * v, y: this.y * v }; }
  /** 一下转多少：门铃推得多用 10 度的，转起来快一倍 */
  get size() { return this.style === "bell" && this.k >= 0.6 ? 10 : 5; }
  /** 从推多少开始连着转；再轻就一下一下，方便对准 */
  get flow() { return this.style === "bell" ? 0.25 : 0.5; }
  beat(size) { return this.pace[size] || (size === 10 ? 420 : 350); }
  get gap() { const b = this.beat(this.size); return this.k >= this.flow ? b : Math.max(b, 900 - (900 - b) * this.k / this.flow); }
  /** 现在该发的一条；还不到时候、路上的太多，是 null */
  next(now, flying) {
    if (!this.x && !this.y || now < this.due) return null;
    if (this.style === "om") {
      if (flying) return null;
      const m = Math.hypot(this.x, this.y), v = 8 + 22 * this.k;
      this.sent++;
      return { action: "move", yaw: Math.round(v * this.x / m), pitch: Math.round(v * this.y / m), ms: 800 };
    }
    if (flying >= 6) return null;
    const { x, y, size } = this, sum = Math.abs(x) + Math.abs(y);
    this.owe = [this.owe[0] + Math.abs(x) / sum, this.owe[1] + Math.abs(y) / sum];   // 斜着推：两个方向按推的多少轮流
    const i = this.owe[0] >= this.owe[1] ? 0 : 1;
    this.owe[i]--; this.sent++;
    this.due = Math.max(this.due, now - 60) + this.gap;
    return this.last = i ? { action: "turn", pitch: Math.sign(y) * size } : { action: "turn", yaw: Math.sign(x) * size };
  }
  /** 收到回执：done 是转了，false 是被新的顶掉了；rtt 是一来一回多久。顺便学这台转一下要多久 */
  answered(cmd, done, rtt) {
    const a = Math.abs(cmd.yaw || cmd.pitch || 0), p = this.pace;
    if (cmd.action !== "turn" || a < 5) return;
    p.rtt = Math.min(rtt, (p.rtt || rtt) + 30);
    const slow = !done || rtt > p.rtt + 1200;   // 越等越久：对方在排队，也慢一点
    if (slow) p["met" + a] = true;
    p[a] = Math.min(1200, Math.max(150, this.beat(a) * (slow ? 1.1 : p["met" + a] ? 0.985 : 0.93)));
  }
  /** 松手：轻轻拨一下的还没来得及发，补一小步；连着转的踩一脚刹车，不然排着的那条还会转完。
      云台监控有「停」；门铃没有，发个 1 度的，把排着的那条顶掉 */
  release(now, flying) {
    let r = null;
    if (!this.sent && (this.x || this.y)) { this.due = 0; this.k = 0; r = this.next(now, flying); }
    else if (this.sent > 1 && this.style === "cam") r = { action: "stop" };
    else if (this.sent > 1 && this.style === "bell") r = this.last && ("yaw" in this.last ? { action: "turn", yaw: Math.sign(this.last.yaw) } : { action: "turn", pitch: Math.sign(this.last.pitch) });
    this.reset();
    return r;
  }
}
StickPlan.dead = 0.2;

/** 摇杆的长连接（桥接报了 "drive" 才用，格式见 docs/电脑交接.md 的任务 17）：像对讲那样开一个房间，叫桥接进来听，
    推着的时候每 50 毫秒说一次现在推到哪，桥接带着电机一直转，中间不等来回。摇杆一摆出来就先连好；没连上照样能用 StickPlan 转 */
class DriveLink {
  constructor(name) { this.name = name; this.users = new Map(); this.ws = null; this.ready = false; this.again = 0; this.watch = 0; this.brakes = []; this.lost = this.readyAt = this.nos = 0; }
  get wanted() { return this.users.size > 0 && !document.hidden && !this.refused && !!cfg.token && (cams.of(this.name).state.features || []).includes("drive"); }
  /** alive 说摇杆还在不在页面上：都不在了就断开 */
  warm(alive) {
    this.users.set(alive, Date.now());
    this.watch ||= setInterval(() => this.check(), 1000);
    this.check();
  }
  check() {
    const now = Date.now();
    for (const [f, born] of this.users) if (!f() && now - born > 3000) this.users.delete(f);
    if (!this.wanted) {
      this.close();
      if (!this.users.size) { clearInterval(this.watch); this.watch = 0; }
    } else if (!this.ws) { if (now >= this.again) this.open(); }
    else if (!this.ready) { if (now - this.at > 25000) this.drop(30000); }
    else if (now - this.at > 10000) this.say(0, 0);   // 没推也隔一会儿说一声，桥接知道人还在
  }
  open() {
    const room = "stick-" + [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, "0")).join("");
    const u = new URL(cfg.base.replace(/^http/, "ws") + "/api/agent/v1/stream");
    u.searchParams.set("room", room); u.searchParams.set("role", "pub");
    let ws;
    try { ws = new WebSocket(u, ["xiaoju", cfg.token]); } catch { this.again = Date.now() + 30000; return; }
    this.ws = ws; this.at = Date.now();
    ws.onclose = ws.onerror = () => { if (this.ws === ws) this.drop(5000); };
    ws.onmessage = ev => {   // {"subs":N}：桥接进来了 / 走了
      let n; try { n = JSON.parse(ev.data).subs; } catch { return; }
      if (this.ws !== ws || typeof n !== "number") return;
      if (this.ready && !n) {   // 进来又走了：越连不住隔越久再连
        this.lost = Date.now() - this.readyAt > 60000 ? 1 : this.lost + 1;
        this.drop(Math.min(60, 3 * 2 ** (this.lost - 1)) * 1000);
      } else if (n > 0 && !this.ready) { this.ready = true; this.readyAt = Date.now(); this.nos = 0; }
    };
    ws.onopen = async () => {
      const r = await relayCall(this.name, "gimbal", { action: "drive", room }, 15);
      if (this.ws !== ws || r && r.ok !== false || !r && this.ready) return;
      if (lacks(r)) this.refused = true;   // 桥接说没有：这次打开网页不再问
      this.drop(Math.min(30, 3 * 2 ** this.nos++) * 1000);   // 这会儿不行（门铃还没醒）：过几秒再问，越问越慢
    };
  }
  /** 开始推了还没连上：不等了，马上再试一次 */
  hurry() { if (!this.ws && this.again > Date.now()) { this.again = 0; this.check(); } }
  /** 断开，过 wait 毫秒再连 */
  drop(wait) { this.close(); this.again = Date.now() + wait; }
  close() {
    const ws = this.ws;
    this.ws = null; this.ready = false; this.calm();
    if (ws) { ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null; ws.close(); }
  }
  /** 说一次推到哪。网络堵住的时候不往里堆：堆着的到了也是旧的 */
  say(x, y) {
    const now = Date.now();
    if (this.ws.bufferedAmount < 60) { this.ws.send(stickPacket(x, y, now)); this.at = now; }
    else if (now - this.at > 1500) this.drop(1000);
  }
  push(v) { this.calm(); this.say(v.x, v.y); }
  /** 停。多说几遍：云盘那边两条挨得太近（33 毫秒）会丢掉后一条。
      after：轻轻一拨的，先照刚才的方向 v 再说几遍，过这么久才停，至少转一小步 */
  stop(after = 0, v = { x: 0, y: 0 }) {
    after = Math.max(0, after); this.calm();
    const at = (t, x, y) => this.brakes.push(setTimeout(() => { if (this.ready) this.say(x, y); }, t));
    for (let t = 45; t < after; t += 45) at(t, v.x, v.y);
    for (const t of [0, 60, 150, 300, 500, 800]) at(after + t, 0, 0);
  }
  calm() { this.brakes.forEach(clearTimeout); this.brakes = []; }
}
/** [9][1][x][y][毫秒时间戳 8 字节大端]。x 右为正、y 上为正，-100～100 */
function stickPacket(x, y, ms) {
  const v = new DataView(new ArrayBuffer(12));
  v.setUint8(0, 9); v.setUint8(1, 1); v.setInt8(2, Math.round(x * 100)); v.setInt8(3, Math.round(y * 100)); v.setBigUint64(4, BigInt(ms));
  return v.buffer;
}

/** 转镜头的摇杆：推着就转，松手就停。一秒要发好几条，不记进「最近做过的」 */
class Gimbal {
  constructor(dev) {
    this.dev = dev; this.flying = 0; this.doing = 0; this.note = ""; this.timer = 0; this.stuck = false; this.plan = null; this.linked = false; this.since = 0;
    this.pace = readJSON("yk.pace." + dev.name, null) || {}; this.link = dev.kind === "camera" ? new DriveLink(dev.name) : null;
  }
  static of(dev) { return Gimbal.all[dev.name] ||= new Gimbal(dev); }
  get pushing() { return this.timer > 0; }
  get busy() { return this.pushing || this.flying > 0 || this.doing > 0; }
  changed() { bus.emit("gimbal"); }
  get style() { return this.dev.kind !== "camera" ? "om" : gimbal.offers(this.dev.name, "center") ? "cam" : "bell"; }

  /** 推到 (x, y)。alive 说摇杆还在不在页面上：不在了当松手，免得一直转 */
  push(x, y, alive = () => true) {
    if (this.doing) return;
    if (!this.pushing) {
      this.plan = new StickPlan(this.style, this.pace); this.stuck = false; this.note = ""; this.linked = false;
      if (this.link) this.link.hurry();
      this.timer = setInterval(() => { if (document.hidden || !alive()) this.release(); else this.tick(); }, 50);
      this.changed();
    }
    if (this.plan.aim(x, y, Date.now())) this.stuck = false;   // 换个方向再试
    this.tick();
  }
  tick() {
    if (this.link && this.link.ready) {
      const v = this.plan.vector;
      if (!this.linked && !v.x && !v.y) return;   // 刚按下还没推：先不说，免得挤掉真推的那条
      if (!this.linked) { this.linked = true; this.since = Date.now(); }
      this.link.push(v);
      return;
    }
    if (this.stuck) return;
    const cmd = this.plan.next(Date.now(), this.flying);
    if (cmd) this.fire(cmd);
  }
  release() {
    if (!this.pushing) return;
    clearInterval(this.timer); this.timer = 0;
    if (this.linked && (this.link.ready || !this.plan.sent)) this.link.stop(150 - (Date.now() - this.since), this.plan.vector);
    else {
      const cmd = !this.stuck && this.plan.release(Date.now(), this.flying);
      if (cmd) this.fire(cmd);
      if (this.pace.rtt) writeJSON("yk.pace." + this.dev.name, { 5: this.pace[5], 10: this.pace[10] });
    }
    this.changed();
  }
  /** 转一小步（给读屏的人用的四个键） */
  nudge(x, y) { this.push(x * 0.3, y * 0.3); this.release(); }
  async fire(cmd) {
    const n = this.dev.name, plan = this.plan, at = Date.now(), brake = cmd.action === "stop" || Math.abs(cmd.yaw || cmd.pitch) === 1;
    let miss = "";
    this.flying++;
    const r = await relayCall(n, "gimbal", cmd, 10, t => { miss = t; });
    this.flying--;
    if (r) devices.set(n, { seen: Date.now() });
    const old = !!r && gimbal.superseded("gimbal", r);   // 桥接只做最新的一下
    if (old || r && r.ok !== false) { plan.answered(cmd, !old, Date.now() - at); if (!old) this.note = r.text || ""; }
    else if (!brake && plan === this.plan && !this.stuck) {   // 转不了：说一次，松手再推之前不再发
      this.stuck = true; this.note = "";
      toast("转镜头：" + firstLine(r ? r.text || "没成功" : miss || "对方没回话"));
    }
    this.changed();
  }
  /** 转到正中间：路远，多等一会儿 */
  center() { return this.run("center", 30, false); }
  /** 回中、连接、状态、停、自检。hold：做完之前摇杆先不动 */
  async run(action, wait = 40, hold = action !== "stop") {
    if (hold) this.release();
    this.doing += hold ? 1 : 0; this.flying += hold ? 0 : 1; this.changed();
    try {
      const r = await control.send("gimbal", this.dev.name, { action }, wait);
      if (!r) this.note = "对方没回话，等一下再试";
      else if (!gimbal.superseded("gimbal", r)) this.note = r.text || "";
      if (lacks(r)) gimbal.refuse(this.dev.name, action);
      return r;
    } finally { this.doing -= hold ? 1 : 0; this.flying -= hold ? 0 : 1; this.changed(); }
  }
}
Gimbal.all = {};
const gimbal = {
  /** 桥接只做最新的一下，前面的回「有新的指令，这下没转」：不是出错，不记也不显示 */
  superseded: (action, r) => action === "gimbal" && r.ok === false && String(r.text || "").includes("有新的指令"),
  /** 监控能不能转：没问过才问桥接一次，结果记住 */
  can: name => readJSON("yk.gimbalCan." + name, null),
  /** 有没有回中（center）、自检（selfcheck）：能转的摄像头都有，只是门铃没有回中。
      按了对方说没有的收起来，下次打开网页再摆 */
  refused: new Set(),
  offers(name, action) {
    const f = cams.of(name).state.features;
    return this.can(name) === true && !this.refused.has(name + "/" + action) && (action !== "center" || !!f && !f.includes("settings"));
  },
  refuse(name, action) { if (action === "center" || action === "selfcheck") { this.refused.add(name + "/" + action); bus.emit("cam"); } },
  /** 能转的以后不再问；不能转的每次打开网页再问一次，家里电脑后来接上了，按钮自己会出来 */
  asked: new Set(),
  async probe(name) {
    if (this.can(name) || this.asked.has(name)) return;
    const r = await relayCall(name, "gimbal", { action: "status" }, 20);
    if (!r) return;
    const ok = r.ok === true;
    if (ok || lacks(r)) { this.asked.add(name); writeJSON("yk.gimbalCan." + name, ok); bus.emit("cam"); }
  },
};

// ───────────────────────── 监控 / 门铃的设置 ─────────────────────────

/** 对方说没有这个功能（「不支持」，或者列出它「能用的」那些）。只是没成功、没回话的不算 */
const lacks = r => !!r && r.ok === false && /不支持|能用的/.test(r.text || "");
/** 回执里带的最新状态（夜视 night、翻转 flip）：按它说的显示，别的手机改过也不会反着来。没带是 undefined */
const told = (r, k) => [r[k], (r.state || {})[k]].find(v => typeof v === "boolean");

const cams = {
  all: {},
  /** 有哪些功能记在浏览器里：下次一打开按钮就在，不用等家里电脑回话 */
  of(name) {
    const f = this.all[name] ? null : readJSON("yk.feat." + name, null);
    return this.all[name] ||= { state: f ? { features: f } : {}, busy: new Set(), loaded: false, note: "", reply: "" };
  },
  has(name, a) { const f = this.of(name).state.features; return f ? f.includes(a) : a !== "quality"; },
  /** 门铃：只有门铃有「高清 / 标清」。这次还没读到就按上次记下的 */
  bell(name) { const f = this.of(name).state.features; return f ? f.includes("quality") : readJSON("yk.bell." + name, false); },
  async load(name) {
    const c = this.of(name);
    const r = await control.send("cam_get", name, {}, 25), now = r && (r.state || lacks(r) && { features: [] });   // 连设置都读不了的：只有画面
    if (!now) return;
    c.state = now; c.loaded = true;
    const f = now.features, st = {};
    if (Array.isArray(f)) { writeJSON("yk.bell." + name, f.includes("quality")); writeJSON("yk.feat." + name, f); }
    if (typeof now.night === "boolean") st.torch = now.night;
    if (typeof now.battery === "number") st.battery = now.battery;
    if (typeof now.charging === "boolean") st.charging = now.charging;
    if (Object.keys(st).length) devices.set(name, st);
    bus.emit("cam");
  },
  /** 亮度的字段名：桥接报的是哪个，改的时候就发哪个 */
  brightKey(name) { const s = this.of(name).state; return s.brightness === undefined && s.bright !== undefined ? "bright" : "brightness"; },
  /** 发一项设置：回 ok 才改本地的值。key 用来在界面上转圈 */
  async set(name, args, key, apply = {}) {
    const c = this.of(name);
    if (c.busy.has(key)) return undefined;
    c.busy.add(key); bus.emit("cam");
    try {
      const r = await control.send("cam_set", name, args, 30);
      if (r && r.ok === true) { Object.assign(c.state, apply); const f = told(r, "flip"); if (f !== undefined) c.state.flip = f; }
      if (r && r.text) c.reply = r.text;
      return r;
    } finally { c.busy.delete(key); bus.emit("cam"); }
  },
};

// ───────────────────────── 录像、移动侦测（不记进事件的指令） ─────────────────────────

/** 发一条指令等回执，不记进事件；失败的原因交给 note。返回回执或 null */
async function relayCall(dev, action, extra = {}, wait = 30, note = () => {}) {
  if (!cfg.token) { note("先在设置里填小橘云盘令牌"); return null; }
  const id = newId();
  const cmd = { ...extra, id, do: action, pair: cfg.pair(dev) };
  try {
    await cloud.relaySend(RemoteBox.inbox(dev), cmd);
    Backup.refreshOnce(dev);
  } catch (e) {
    const info = Backup.info(dev);
    if (!cloudDown(e) || !info) { note("发送失败：" + why(e)); return null; }
    const sent = Date.now();
    try { await Backup.send(info, cmd); } catch { note("发送失败：云盘和备用通道都连不上"); return null; }
    note("云盘连不上，走的备用通道");
    const r = await Backup.wait(info, id, sent, sent + (wait + Backup.extraWait) * 1000);
    if (!r) note("对方没回话。看看它开着没有，要安卓 0.31 以上");
    return r;
  }
  const deadline = Date.now() + wait * 1000;
  while (Date.now() < deadline) {
    const left = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
    try { const r = (await cloud.relayWait(RemoteBox.receipt(dev, id), left)).find(x => x.pending !== true); if (r) return r; } catch { /* */ }
    await sleep(300);
  }
  note("对方没回话，看看它开着没有");
  return null;
}

/** 录像一直开着，不给关：打开设备页、录像设置时看一眼，关着的就替他打开。变了就 emit("rec")
    state："" 没问到；on 开着；opening 正在打开；fresh 刚打开，还没录到东西；off 打不开；stopped 开着，可是停了。后两种原因在 note */
const always = {
  all: {},
  of(name) { return this.all[name] ||= { state: "", note: "", at: 0, asking: null }; },
  /** 太久没看才看；正在看就等那一次。回家里电脑最后说的 {settings, status}，没问到是 null，原因给 note */
  keep(name, maxAge = 60000, note = () => {}) {
    const a = this.of(name);
    if (a.asking) return a.asking;
    if (Date.now() - a.at < maxAge) return Promise.resolve(null);
    a.at = Date.now();
    return a.asking = this.look(name, a, note).finally(() => { a.asking = null; });
  },
  async look(name, a, note) {
    const put = (state, why = "") => { a.state = state; a.note = why; bus.emit("rec"); };
    const r = await relayCall(name, "rec_get", {}, 25, note);
    if (!r || r.ok === false || !r.settings) return r;
    const off = ["continuous", "motion"].filter(k => r.settings[k] === false);
    if (!off.length) { const s = r.status || {}; put(s.why_not && !s.recording ? "stopped" : "on", s.why_not); return r; }
    put("opening");
    let said = "";
    const w = await relayCall(name, "rec_set", Object.fromEntries(off.map(k => [k, true])), 25, t => { said = t; });
    const now = { ...r.settings, ...(w && w.settings || (w && w.ok !== false ? Object.fromEntries(off.map(k => [k, true])) : {})) };
    if (off.every(k => now[k] === true)) put("fresh");
    else { a.at = 0; put("off", w ? w.ok === false && firstLine(w.text) || "家里电脑没照做" : said || "家里电脑没回话"); }
    return { ok: true, settings: now, status: w && w.status || r.status };
  },
};

/** thumb：小图。手机和门铃直接给图（base64），监控给的是云盘路径（放在 pic，显示的时候再去取）。
    person：家里电脑看过画面，有人 true、没人 false；没看过是 null，就按 labels 算 */
const eventOf = o => {
  const t = String(o.thumb || ""), path = /\.(jpe?g|png|webp)$/i.test(t);
  return { name: o.name || "", at: new Date(Number(o.at) || 0), dur: o.dur || 0, motions: o.motions ?? 1,
    video: !!o.video, uploaded: o.uploaded || "", size: o.size || 0, labels: o.labels || "", sound: !!o.sound,
    person: typeof o.person === "boolean" ? o.person : null, thumb: path ? "" : t, pic: path ? t : o.pic || "",
    // 这段动静在全天录像里的位置（监控、门铃）：有它时动静片段可以不单独传，看的时候直接放全天录像的那一段
    parts: (Array.isArray(o.parts) ? o.parts : []).filter(p => p && p.path && Number(p.to) > Number(p.from))
      .map(p => ({ path: String(p.path), from: Number(p.from), to: Number(p.to) })) };
};

/** 一台设备的录像列表和移动侦测设置。变了就 emit("mon") */
class Monitor {
  /** 首页、动态、设备页看的是同一份列表 */
  static of(dev) { return Monitor.all[dev] ||= new Monitor(dev); }
  constructor(dev) {
    this.dev = dev; this.note = ""; this.inflight = 0; this.loaded = false; this.listed = false; this.at = 0; this.asking = null; this.failed = false;
    this.events = []; this.more = false; this.opening = "";
    this.hasEngine = false; this.hasSound = false; this.objects = ""; this.lines = []; this.soundLine = "";
    this.s = { on: false, sensitivity: 50, regions: [], pre: 5, post: 15, notify: true, people: false, cooldown: 5, audio: true,
      upload: true, lens: "back", width: 640, eco: true, engine: "kotlin",
      sound: false, soundSens: 50, soundPre: 3, soundPost: 10, soundNotify: false };
  }
  say(s) { this.note = s; bus.emit("mon"); }
  /** 这台说过它不记录像（只有实时画面的摄像头）。以后它能记了，打开设备页一问就改回来 */
  get none() { return readJSON("yk.norecord." + this.dev, false); }
  set none(v) { if (this.none !== v) writeJSON("yk.norecord." + this.dev, v); }
  call(action, extra, wait) { return relayCall(this.dev, action, extra, wait, s => this.say(s)); }
  async busy(fn) { this.inflight++; bus.emit("mon"); try { return await fn(); } finally { this.inflight--; bus.emit("mon"); } }

  refresh() {
    return this.busy(async () => { const r = await this.call("monitor_status"); if (r) { this.take(r); this.loaded = true; } });
  }
  save(changes = {}) {
    const s = { ...this.s, ...changes };
    const cmd = { sensitivity: Math.round(s.sensitivity), pre: s.pre, post: s.post, notify: s.notify, people: s.people,
      cooldown: s.cooldown, audio: s.audio, upload: s.upload, lens: s.lens, width: s.width, eco: s.eco, engine: s.engine,
      regions: s.regions.map(r => [r.x, r.y, r.w, r.h]), on: s.on, sound: s.sound, sound_sens: Math.round(s.soundSens),
      sound_pre: s.soundPre, sound_post: s.soundPost, sound_notify: s.soundNotify };
    return this.busy(async () => { const r = await this.call("monitor", cmd); if (r) this.take(r); return r; });
  }
  take(r) {
    let note = r.text || "";
    const st = r.status;
    if (r.ok === false || !st) return this.say(note);
    const m = st.monitor, s = this.s;
    if (m) {
      Object.assign(s, { on: !!m.on, sensitivity: m.sensitivity ?? 50, pre: m.pre ?? 5, post: m.post ?? 15, notify: m.notify ?? true,
        people: !!m.people, cooldown: m.cooldown ?? 5, audio: m.audio ?? true, upload: m.upload ?? true, lens: m.lens || "back",
        width: m.width || 640, eco: m.eco ?? true, engine: m.engine || "kotlin", sound: !!m.sound, soundSens: m.sound_sens ?? 50,
        soundPre: m.sound_pre ?? 3, soundPost: m.sound_post ?? 10, soundNotify: !!m.sound_notify,
        regions: (m.regions || []).filter(a => a.length === 4).map(a => ({ x: a[0], y: a[1], w: a[2], h: a[3] })) });
      this.hasEngine = m.engine !== undefined; this.hasSound = m.sound !== undefined;
    }
    const p = [];
    if (st.stage === "watch") p.push("省电守望中");
    else if (st.stage === "record") p.push(st.recording ? "正在录" : "开着编码器（不省电）");
    else if (st.recording) p.push("正在录");
    if (st.current_ma > 0) p.push(`电流约 ${st.current_ma} mA`);
    p.push(`今天 ${st.today || 0} 段`, `手机上共 ${st.events || 0} 段（${st.storage_mb || 0} MB，还剩 ${st.free_mb || 0} MB）`);
    if (st.pending > 0) p.push(`${st.pending} 段等着备份`);
    if (s.on && typeof st.score === "number") p.push(`画面变化 ${(st.score * 100).toFixed(1)}%`);
    this.lines = [p.join(" · ")];
    if (st.telegram) this.lines.push("Telegram：" + st.telegram);
    if (st.backup) this.lines.push("备份：" + st.backup);
    const eng = engineText(st.engine);
    if (eng) this.lines.push("侦测：" + eng);
    this.soundLine = soundText(st.sound);
    this.objects = st.objects || "";
    if (st.codec_note) note += "\n" + st.codec_note;
    this.say(note);
  }

  /** 先把上次看到的几条摆出来，不用等 */
  async recall() {
    if (this.recalled) return;
    this.recalled = true;
    const b = await blobs.get("feed:" + this.dev);
    if (!b || this.events.length) return;
    try { this.events = JSON.parse(await b.text()).map(eventOf); bus.emit("mon"); } catch { /* 存坏了就不要 */ }
  }
  /** 太久没问了才问一次最新的 */
  fresh(maxAge = 45000) {
    this.recall();
    if (this.asking || Date.now() - this.at < maxAge) return this.asking;
    return this.loadEvents();
  }
  loadEvents(more = false) {
    if (!more && this.asking) return this.asking;
    const run = this.busy(async () => {
      const extra = { limit: 30 }, last = this.events[this.events.length - 1];
      if (more && last) extra.before = last.name;
      const r = await this.call("events", extra);
      this.at = Date.now();
      if (lacks(r)) { this.none = true; this.failed = false; this.events = []; this.more = false; this.say(""); return true; }   // 只有画面，不记录像：不算没问到
      if (!r || !Array.isArray(r.events)) { this.failed = true; if (r) this.say(r.text || "对方没给列表"); return false; }
      this.failed = this.none = false;
      this.take_(r.events.map(eventOf), more, r.more ?? r.events.length >= 30);
      this.listed = true;
      this.say("");
      if (!more) this.keep();
      return true;
    });
    if (more) return run;
    return this.asking = run.finally(() => { this.asking = null; });
  }
  /** 新的一页并进来：同一段还是原来那个对象；这页管到的时间里对方没有的就是删掉了 */
  take_(got, more, hasMore) {
    const old = new Map(this.events.map(e => [e.name, e]));
    got = got.map(e => old.has(e.name) ? Object.assign(old.get(e.name), e) : e);
    const names = new Set(got.map(e => e.name)), end = got.length ? got[got.length - 1].at : null;
    const rest = more ? this.events.filter(e => !names.has(e.name)) : hasMore && end ? this.events.filter(e => e.at < end && !names.has(e.name)) : [];
    if (more || !rest.length) this.more = hasMore;
    this.events = got.concat(rest).sort((a, b) => b.at - a.at);
  }
  keep() { blobs.put("feed:" + this.dev, new Blob([JSON.stringify(this.events.slice(0, 12).map(e => ({ ...e, at: +e.at })))], { type: "application/json" })); }
  /** 一页页往前翻，翻到这个时间为止 */
  async back(to, pages = 6) {
    while (pages-- > 0 && this.more && this.events.length && this.events[this.events.length - 1].at > to) if (!await this.loadEvents(true)) return;
  }
  /** 把今天的都问来：动静多的时候一页 30 条不够，早一点来的人会漏掉 */
  today(maxAge) {
    return this.getting ||= (async () => { await this.fresh(maxAge); await this.back(+dayStart(today()), 5); })().catch(() => {}).finally(() => { this.getting = null; });
  }
  /** 重新拉最新一页，找同一段（看它传上云盘没有），顺便更新列表里的这一条 */
  async latest(e) {
    const r = await this.call("events", { limit: 30 });
    const o = r && Array.isArray(r.events) && r.events.find(x => x.name === e.name);
    return o ? Object.assign(e, eventOf(o)) : null;
  }
  async del(e) {
    const r = await this.call("event_delete", { name: e.name });
    if (!r) return;
    if (r.ok === true) { this.events = this.events.filter(x => x.name !== e.name); this.keep(); }
    this.say(r.ok === true ? "" : r.text || "没删掉");
    return r;
  }

  /** 取一段，返回 {url, blob?}。备份过的视频有中转就直接用中转地址（边下边放），别的整段下 */
  async open(e) {
    this.opening = e.name; bus.emit("mon");
    try {
      if (e.video && !e.sound && e.parts && e.parts.length) {
        // 从全天录像里放这一段：每段问一个中转地址，放的时候跳到 from、到 to 停（跨两段时接着放下一段）
        this.say("从全天录像里找这一段…");
        const parts = [];
        for (const p of e.parts) {
          let url = null;
          try { url = await cloud.streamURL(p.path); } catch { /* 全天录像还没传上去 */ }
          if (!url) { parts.length = 0; break; }
          parts.push({ url, from: p.from, to: p.to });
        }
        if (parts.length) { this.say(""); return { url: parts[0].url, parts }; }
        // 还没传完：照旧放单独传的动静片段，或者问对方要
      }
      if (e.video && !e.sound && e.uploaded) {
        this.say("问云盘要中转地址…");
        try { const url = await cloud.streamURL(e.uploaded); if (url) { this.say(""); return { url }; } } catch { /* 改走下载 */ }
      }
      return await this.fetch(e, true);
    } finally { this.opening = ""; bus.emit("mon"); }
  }
  fetch(e, preferStream = false) {
    const what = e.sound ? "录音" : "视频";
    const local = (blob, name) => {
      this.say("");
      const b = new Blob([blob], { type: mimeOf(name) });
      return { url: URL.createObjectURL(b), blob: b, name: name.split("/").pop() };
    };
    return this.busy(async () => {
      if ((e.video || e.sound) && e.uploaded) {
        this.say("从云盘下载…");
        try {
          const blob = await cloud.read(e.uploaded);
          if (blob) return local(blob, e.uploaded);
          this.say("云盘上没找到这段，问对方要…");
        } catch (err) { this.say(`云盘下载失败（${why(err)}），问对方要…`); }
      } else this.say(e.size > (5 << 20) ? `${what}比较大，对方先传到云盘再给你，要等一会儿…` : `取${what}…`);
      const r = await this.call("event_get", { name: e.name }, 180);
      if (!r) return null;
      if (r.ok === false) {
        const why = r.text || "取不到", d = devices.get(this.dev);
        // 列表是之前拉的，这段可能刚传好：再问一次列表，有云盘路径了就从云盘放
        if (!e.uploaded && await this.latest(e)) {
          if (e.uploaded) return this.open(e);
          if (d && d.kind === "camera") { this.say("这段还没传上云盘，过一两分钟再点" + (why.includes("能用的") ? "" : "\n" + why)); return null; }
        }
        this.say(why); return null;
      }
      for (const f of r.files || []) {
        if (f && typeof f === "object" && f.data) return local(b64.dec(f.data), f.name || (e.sound ? "a.wav" : "a.mp4"));
        if (typeof f !== "string") continue;
        if (preferStream && e.video && !e.sound) {
          this.say("对方传好了，问云盘要中转地址…");
          try { const url = await cloud.streamURL(f); if (url) { this.say(""); return { url }; } } catch { /* */ }
        }
        this.say("从云盘下载…");
        try {
          const blob = await cloud.read(f);
          if (blob) return local(blob, f);
          this.say("云盘上没找到 " + f);
        } catch (err) { this.say("云盘下载失败：" + why(err)); }
        return null;
      }
      this.say(`对方没给${what}`);
      return null;
    });
  }
  /** 让对方拍一张（框选区域用） */
  snapshot() {
    return this.busy(async () => {
      const r = await this.call("photo", { lens: this.s.lens }, 40);
      if (!r) return null;
      const f = (await receiptFiles(r)).find(x => x.blob.type.startsWith("image/"));
      if (!f) this.say(r.text || "没拿到画面");
      return f ? f.blob : null;
    });
  }
}

Monitor.all = {};

/** 会记下有人来、有动静的：监控、门铃（家里电脑记）、安卓（手机自己记）。只有实时画面的摄像头不算 */
const keeps = d => d.kind === "camera" || d.kind === "android";
const hasRecords = d => keeps(d) && !Monitor.of(d.name).none;
const recorders = () => devices.list.filter(hasRecords);
const isDoor = d => d.kind === "camera" && (cams.bell(d.name) || /门铃|前门/.test(d.name + d.alias));
const isBell = e => /按门铃/.test(e.labels);
const isPerson = e => !e.sound && (isBell(e) || (e.person ?? /人/.test(e.labels)));
/** 认得出是什么的：人、猫、狗、车。别的（光线、树影、没看清的）都是「别的动静」 */
const isKnown = e => isPerson(e) || !e.sound && !!e.labels && !/动静|感应/.test(e.labels);
/** 这一段是什么事：「有人来过」「有人按门铃」「看见猫」「有动静」 */
function what(e, d) {
  if (e.sound) return "有声音";
  if (isBell(e)) return "有人按门铃";
  if (isPerson(e) && e.person === null && /感应/.test(e.labels)) return "可能有人来";   // 只是热感应，没人看过画面
  if (isPerson(e)) return d && isDoor(d) ? "有人来过" : "有人";
  return e.labels && !/动静|感应/.test(e.labels) ? "看见" + e.labels : "有动静";
}

/** 同一台前后隔不到 3 分钟的几段算同一次，只占一张卡片：[{d, e: 最该看的那段, all: 这一次的每一段, from, to}]，新的在前。
    认得出的（人、猫）先归到一起，旁边的动静并进去；剩下的动静自己归 */
function visitsOf(d, events) {
  const GAP = 180000, old = [...events].sort((a, b) => a.at - b.at), out = [];
  const group = (list, into) => {
    let v = null;
    for (const e of list) {
      const end = +e.at + (e.dur || 0);
      if (v && +e.at - v.to <= GAP) { v.all.push(e); v.to = Math.max(v.to, end); } else into.push(v = { d, all: [e], from: +e.at, to: end });
    }
  };
  group(old.filter(isKnown), out);
  const rest = old.filter(e => !isKnown(e)).filter(e => {
    const v = out.find(v => +e.at + (e.dur || 0) >= v.from - GAP && +e.at <= v.to + GAP);
    if (v) (v.near ||= []).push(e);
    return !v;
  });
  for (const v of out) if (v.near) { v.all = v.all.concat(v.near).sort((a, b) => a.at - b.at); delete v.near; }
  group(rest, out);
  const rank = e => (isBell(e) ? 8 : 0) + (isPerson(e) ? e.person ? 6 : 4 : isKnown(e) ? 2 : 0) + (e.thumb || e.pic ? 1 : 0);
  for (const v of out) {
    v.e = v.all.reduce((a, b) => rank(b) > rank(a) ? b : a);
    v.key = [d.name, v.e.name, v.all.length, v.e.labels, v.e.person, v.e.dur, v.e.thumb.length, v.e.pic].join("|");
  }
  return out.sort((a, b) => b.from - a.from);
}
/** 这台认不认得出人。从来没认出过的（监控只看画面动没动），动静就直接列出来 */
const canTell = d => Monitor.of(d.name).events.some(isKnown);
const howLong = ms => { const s = Math.round(ms / 1000); return s < 1 ? "" : s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分${s % 60 ? ` ${s % 60} 秒` : ""}`; };

function mimeOf(name) {
  const ext = name.toLowerCase().split(".").pop();
  return { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", m4a: "audio/mp4", aac: "audio/aac",
    wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", mp4: "video/mp4", mov: "video/quicktime", json: "application/json",
    txt: "text/plain", log: "text/plain" }[ext] || "application/octet-stream";
}
function engineText(e) {
  if (!e || !e.engine) return "";
  const p = [e.engine === "native" ? "C++ 引擎" : e.engine === "ab" ? "C++ 和 Kotlin 对比" : "Kotlin 引擎"];
  if (e.since_min !== undefined) p.push(`开了 ${e.since_min} 分钟`);
  if (e.events !== undefined) p.push(`报了 ${e.events} 次`);
  if (e.filtered > 0) p.push(`过滤掉 ${e.filtered} 次`);
  if (typeof e.standby_sensor_fps === "number" && typeof e.standby_looks_per_s === "number")
    p.push(`待命时相机每秒出 ${e.standby_sensor_fps.toFixed(1)} 帧、看 ${e.standby_looks_per_s.toFixed(1)} 帧`);
  if (typeof e.app_cpu_pct === "number") p.push(`App CPU ${e.app_cpu_pct.toFixed(1)}%`);
  if (typeof e.battery_pct_per_h === "number") p.push(`每小时掉电 ${e.battery_pct_per_h.toFixed(1)}%`);
  if (e.ab) p.push(`两个都发现 ${e.ab.both || 0} 次、只有 C++ ${e.ab.native_only || 0} 次、只有 Kotlin ${e.ab.kotlin_only || 0} 次`);
  if (e.note) p.push(e.note);
  return p.join(" · ");
}
function soundText(s) {
  if (!s || s.on !== true) return "";
  if (s.listening !== true) return "麦克风还没开（被别的占着，或者没有麦克风权限）";
  const p = [s.recording ? "正在录" : "正在听"];
  if (s.level !== undefined && s.floor !== undefined) {
    p.push(`现在音量 ${s.level}、底噪 ${s.floor}`);
    if (s.margin !== undefined) p.push(`比底噪高 ${s.margin} 才录`);
  }
  return p.join(" · ");
}

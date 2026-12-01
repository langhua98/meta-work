// 小橘云控网页版：小橘推送「云控」的网页版（src/xiaoju-push/App/Remote/ 的移植）。
// 和小橘推送、安卓被控端（xiaoju-remote）、scripts/遥控/遥控.py 用同一套云盘信箱，改协议要几边一起改。
//
// 放在 GitHub Pages（https://langhua98.github.io/...）：小桔云盘的接口允许这个来源跨域调用（XIAOJU_CORS_ORIGINS）。
// 实时画面的 WebSocket：浏览器不能加 Authorization 头，令牌放在子协议里（["xiaoju", "xa_…"]），
// 要 xiaoju-cloud 服务端认子协议、不按 Origin 拦（见 web/yunkong/README.md）。服务端还是旧的时候，
// 先试 Hugging Face 中转（通行证是普通请求要的），再不行用即时信箱一帧帧传（最多 60 秒）。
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
  get pair() { return store.get("yk.pair") || "0"; },   // 空着发默认口令 0（法莉娅 0.20 默认口令是 0）
  get target() { return store.get("yk.target").trim(); },
};

// ───────────────────────── 云盘接口 ─────────────────────────

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
/** 服务端还没有即时信箱：404 / 405 / 501 */
const relayMissing = e => e instanceof ApiError && [404, 405, 501].includes(e.status);
/** 连不上云盘（家里电脑关机、Tailscale 掉线）：fetch 直接抛 TypeError，或者网关 5xx */
const cloudDown = e => !(e instanceof ApiError) || e.status >= 500;

async function api(method, path, { query, body, json = true, timeout = 60000, as = "json" } = {}) {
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
  let res;
  try {
    res = await fetch(u, { method, headers, body: data, signal: ctl.signal, cache: "no-store" });
  } finally { clearTimeout(timer); }
  if (!res.ok) {
    let msg = "";
    try { const j = await res.json(); msg = j.message || j.error || ""; } catch { /* 不是 JSON */ }
    throw new ApiError(res.status, `云盘 ${res.status}${msg ? "：" + msg : ""}`);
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
  async read(path) {
    const it = await this.item(path);
    if (!it || it.is_folder || it.type === "folder") return null;
    return api("GET", `/items/${it.id}/content`, { as: "blob", timeout: 600000 });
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

// ───────────────────────── 发指令、等回执 ─────────────────────────

const LABELS = { photo: "拍照", audio: "录音", location: "定位", torch: "手电筒", ring: "响铃", info: "设备信息",
  bench: "模型测速", vibrate: "震动", gimbal: "云台", update: "更新", cancel: "取消" };
const label = a => LABELS[a] || a;

const control = {
  pending: [],   // {id, action, target, started, received}
  replies: [],   // {at, action, text, files:[{name, url, kind}]}

  isPending(action) { return this.pending.some(p => p.action === action); },

  async send(action, extra = {}, wait = 90) {
    const dev = cfg.target;
    if (!dev) return this.log("先选要控制的设备");
    if (!cfg.token) { openSettings(); return this.log("先在设置里填小橘云盘令牌"); }
    const id = newId();
    const cmd = { id, do: action, ack: true, ...extra, pair: cfg.pair };
    const inbox = `/小橘推送/遥控/${dev}/收件/${id}.json`;
    const outbox = `/小橘推送/遥控/${dev}/回执`;

    // 快路：即时信箱；服务端还没有时写文件信箱；云盘连不上走备用通道
    let viaRelay = true, backup = null;
    try {
      await cloud.relaySend(RemoteBox.inbox(dev), cmd);
      Backup.refreshOnce(dev);
    } catch (e) {
      if (relayMissing(e)) viaRelay = false;
      else if (!cloudDown(e)) return this.log("发送失败：" + e.message);
      else {
        const info = Backup.info(dev);
        if (!info) return this.log(`发送失败：${e.message}。备用通道还没准备好：云盘正常时给这台设备发过一次指令，才会取到备用通道的密钥。`);
        try { await Backup.send(info, cmd); backup = info; this.log(`云盘连不上（${e.message}），改走备用通道，手机切过来可能要等一会儿`); }
        catch (e2) { return this.log(`发送失败：云盘和备用通道都连不上（${e2.message}）`); }
      }
    }
    if (!viaRelay && !backup) {
      try { await cloud.upload(inbox, JSON.stringify(cmd)); }
      catch (e) { return this.log("发送失败：" + e.message); }
    }
    const sent = Date.now();
    const p = { id, action, target: dev, started: sent, received: false };
    this.pending.push(p); render.pending();
    const alive = () => this.pending.includes(p);
    try {
      if (backup) {
        const r = await Backup.wait(backup, id, sent, sent + (wait + Backup.extraWait) * 1000,
          () => { p.received = true; render.pending(); }, alive);
        if (!alive()) return;
        if (r) await this.present(action, r, Date.now() - sent, "，走的备用通道");
        else this.log(`${label(action)}：备用通道等不到回执。手机可能没开待命、没联网，或者还没升级到 0.31。`);
        return;
      }
      let deadline = sent + wait * 1000;
      while (Date.now() < deadline) {
        if (!alive()) return;
        let got = [];
        if (viaRelay) {
          const left = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
          try { got = await cloud.relayWait(RemoteBox.receipt(dev, id), left); } catch { got = []; }
          if (!got.length) await sleep(300);
        } else {
          await sleep(1000);
          try {
            const items = await cloud.list(outbox);
            if (items.some(x => x.name === `${id}.json`)) {
              const blob = await cloud.read(`${outbox}/${id}.json`);
              if (blob) got = [JSON.parse(await blob.text())];
            }
          } catch { /* 下一轮再看 */ }
        }
        if (!alive()) return;
        const r = got.find(x => x.pending !== true);
        if (r) return await this.present(action, r, Date.now() - sent, viaRelay ? "" : "，走的文件信箱");
        if (got.length && !p.received) {
          p.received = true; render.pending();
          deadline = Math.max(deadline, Date.now() + Math.max(wait, 120) * 1000);
        }
      }
      this.log(`${label(action)}：等不到回执。确认对方开着待命、口令和设备名一致。`);
    } finally {
      this.pending = this.pending.filter(x => x !== p); render.pending();
    }
  },

  /** 不等这条了；对方是安卓 0.11+ 的话，那边也停下来 */
  async cancel(p) {
    this.pending = this.pending.filter(x => x !== p); render.pending();
    this.log(`${label(p.action)}：已取消`);
    const cmd = { id: "cancel-" + newId().slice(-6), do: "cancel", target: p.id, pair: cfg.pair };
    try { await cloud.relaySend(RemoteBox.inbox(p.target), cmd); }
    catch { const info = Backup.info(p.target); if (info) Backup.send(info, cmd).catch(() => {}); }
  },

  async present(action, r, tookMs, via) {
    const text = (r.text || "") + `\n（${(tookMs / 1000).toFixed(1)} 秒${via}）`;
    const files = [];
    for (const f of r.files || []) {
      try {
        // 即时信箱：文件直接放在回执里（{"name","data": base64}）；文件信箱：回执里是云盘路径
        if (f && typeof f === "object" && f.data) {
          const blob = new Blob([b64.dec(f.data)], { type: mimeOf(f.name || "") });
          files.push(fileEntry(f.name || "file", blob));
        } else if (typeof f === "string") {
          const blob = await cloud.read(f);
          if (blob) files.push(fileEntry(f.split("/").pop(), blob));
        }
      } catch { /* 这个文件取不到，跳过 */ }
    }
    this.add({ at: hhmmss(), action, text, files });
  },

  log(s) { this.add({ at: hhmmss(), action: "提示", text: s, files: [] }); },
  add(r) {
    this.replies.unshift(r);
    for (const old of this.replies.splice(50)) for (const f of old.files) URL.revokeObjectURL(f.url);
    render.replies();
  },
};

function mimeOf(name) {
  const ext = name.toLowerCase().split(".").pop();
  return { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", m4a: "audio/mp4", aac: "audio/aac",
    wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", mp4: "video/mp4", mov: "video/quicktime", json: "application/json",
    txt: "text/plain", log: "text/plain" }[ext] || "application/octet-stream";
}
function fileEntry(name, blob) {
  const type = blob.type && blob.type !== "application/octet-stream" ? blob.type : mimeOf(name);
  const b = blob.type === type ? blob : new Blob([blob], { type });
  const kind = type.startsWith("image/") ? "image" : type.startsWith("audio/") ? "audio" : type.startsWith("video/") ? "video" : "file";
  return { name, url: URL.createObjectURL(b), kind };
}

// ───────────────────────── 界面：设置、设备、指令 ─────────────────────────

const DEVICES = ["A", "B", "C", "D"];
let customDev = false;

function openSettings(show = true) {
  $("#settings").hidden = !show;
  if (show) {
    $("#cfg-base").value = cfg.base;
    $("#cfg-token").value = cfg.token;
    $("#cfg-remember").checked = !!(localStorage.getItem("yk.token"));
    $("#cfg-pair").value = store.get("yk.pair");
  }
}

function renderDevices() {
  const t = cfg.target;
  const isCustom = customDev || (t && !DEVICES.includes(t));
  const box = $("#devices");
  box.innerHTML = "";
  for (const d of [...DEVICES, "其他"]) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = d;
    b.classList.toggle("on", d === "其他" ? isCustom : (!isCustom && t === d));
    b.onclick = () => {
      if (d === "其他") { customDev = true; if (DEVICES.includes(cfg.target)) store.set("yk.target", ""); }
      else { customDev = false; store.set("yk.target", d); }
      renderDevices(); onTargetChange();
    };
    box.append(b);
  }
  const inp = $("#dev-custom");
  inp.hidden = !isCustom;
  if (isCustom && document.activeElement !== inp) inp.value = t;
  $("#dev-hint").textContent = t ? `发给「${t}」。口令要和那台一样。` : "先选一台。法莉娅（安卓）的设备名是 A～D，在它的 App 里选。";
  const none = !t;
  $$("#tab-cmd button, #tab-video button, #tab-monitor button").forEach(b => { if (!b.dataset.keep) b.disabled = none; });
  if (!none) monitor.syncDisabled();
}

const TILES = [
  ["拍照", "📷", "photo", () => ({ lens: "back" })],
  ["前摄拍照", "🤳", "photo", () => ({ lens: "front" })],
  [() => `录音 ${secs} 秒`, "🎙️", "audio", () => ({ seconds: secs })],
  ["手电 开", "🔦", "torch", () => ({ on: true })],
  ["手电 关", "🌑", "torch", () => ({ on: false })],
  ["响铃找手机", "🔔", "ring", () => ({ seconds: secs })],
  ["定位", "📍", "location", () => ({})],
  ["设备信息", "ℹ️", "info", () => ({})],
  ["更新到最新", "⬇️", "update", () => ({}), 300],
];
let secs = 5;

function renderTiles() {
  const box = $("#tiles");
  box.innerHTML = "";
  for (const [title, icon, action, args, wait] of TILES) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "tile";
    b.classList.toggle("busy", control.isPending(action));
    b.innerHTML = `<span class="ic"></span><span class="t"></span>`;
    $(".ic", b).textContent = control.isPending(action) ? "◌" : icon;
    $(".t", b).textContent = typeof title === "function" ? title() : title;
    b.disabled = !cfg.target;
    b.onclick = () => control.send(action, args(), wait || 90);
    box.append(b);
  }
}

const render = {
  pending() {
    const ul = $("#pending");
    $("#pending-card").hidden = !control.pending.length;
    ul.innerHTML = "";
    for (const p of control.pending) {
      const li = document.createElement("li");
      li.className = "pend";
      li.innerHTML = `<span class="spinner"></span><div class="grow"><span class="t"></span><small></small></div><button type="button" class="ghost small danger" data-keep="1">取消</button>`;
      $(".t", li).textContent = `${label(p.action)} → ${p.target}`;
      li.dataset.started = p.started;
      li.dataset.received = p.received ? "1" : "";
      $("button", li).onclick = () => control.cancel(p);
      ul.append(li);
    }
    tickPending();
    renderTiles();
  },
  replies() {
    const ul = $("#replies");
    $("#replies-card").hidden = !control.replies.length;
    ul.innerHTML = "";
    for (const r of control.replies) {
      const li = document.createElement("li");
      li.innerHTML = `<div class="head"><b></b><span></span></div><div class="text"></div>`;
      $(".head b", li).textContent = label(r.action);
      $(".head span", li).textContent = r.at;
      $(".text", li).textContent = r.text;
      for (const f of r.files) {
        let el;
        if (f.kind === "image") { el = document.createElement("img"); el.src = f.url; el.alt = f.name; }
        else if (f.kind === "audio") { el = document.createElement("audio"); el.controls = true; el.src = f.url; }
        else if (f.kind === "video") { el = document.createElement("video"); el.controls = true; el.playsInline = true; el.src = f.url; }
        if (el) li.append(el);
        const a = document.createElement("a");
        a.href = f.url; a.download = f.name; a.textContent = "下载 " + f.name;
        a.style.cssText = "display:inline-block;margin-top:6px;font-size:13px";
        li.append(a);
      }
      ul.append(li);
    }
  },
};
function tickPending() {
  for (const li of $$("#pending li")) {
    const s = Math.floor((Date.now() - Number(li.dataset.started)) / 1000);
    $("small", li).textContent = `${li.dataset.received ? "对方收到了，正在做" : "已发出，等对方收到"} · ${s} 秒`;
  }
}
setInterval(tickPending, 1000);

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

const video = {
  running: false, ws: null, route: "", room: "", target: "", id: "",
  frames: 0, fps: 0, win: { t: 0, n: 0 }, bytes: { t: 0, n: 0 }, kbps: 0,
  withAudio: false, audio: null, timeline: null, pendingFrames: [], audioSeen: false,
  h264: null, jpegBusy: 0, needKey: false, codec: "", serverH264: false, askedH264: false, relayOK: false,
  muted: false, flip: false, raf: 0,

  canvas: null, ctx2d: null,

  note(s) { const el = $("#v-note"); el.textContent = s; el.hidden = !s; },
  tip(s) { $("#v-tip").textContent = s; },

  opts() {
    return {
      lens: segValue("lens"), width: Number(segValue("width")), quality: Number($("#v-quality").value),
      fps: Number($("#v-fps").textContent), sound: $("#v-sound").checked, compat: $("#v-compat").checked,
      flip: this.flip, stamp: $("#v-stamp").checked,
    };
  },

  async start() {
    if (this.running) return;
    const dev = cfg.target;
    if (!dev) return this.note("先选设备");
    if (!cfg.token) { openSettings(); return this.note("先在设置里填云盘令牌"); }
    const o = this.opts();
    this.running = true; this.frames = 0; this.fps = 0; this.kbps = 0; this.codec = ""; this.route = "";
    this.withAudio = o.sound; this.pendingFrames = []; this.timeline = new LiveTimeline(200); this.audioSeen = false;
    this.needKey = false; this.jpegBusy = 0; this.serverH264 = false; this.askedH264 = false; this.relayOK = false;
    this.target = dev; this.id = newId();
    this.win = { t: performance.now(), n: 0 }; this.bytes = { t: performance.now(), n: 0 };
    this.tip("");
    this.ctx2d.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ui();
    if (o.sound) {
      try { this.audio = new LiveAudio(); this.audio.volume = this.muted ? 0 : 1; } catch { this.audio = null; }
      const loop = () => { if (!this.running) return; this.showDue(); this.raf = requestAnimationFrame(loop); };
      this.raf = requestAnimationFrame(loop);
    }
    this.h264 = LiveH264.supported() ? new LiveH264(f => this.onVideoFrame(f)) : null;
    this.room = `遥控/${dev}/视频/` + [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, "0")).join("");

    const cmd = { id: this.id, do: "video", lens: o.lens, fps: o.fps, width: o.width, quality: o.quality,
      av: true, audio: o.sound, flip: o.flip, stamp: o.stamp, pair: cfg.pair };

    // 1. 家里电脑的直播通道（要服务端认子协议里的令牌）；2. Hugging Face 中转；3. 即时信箱一帧帧传
    this.note("连接直播通道…");
    let ws = await this.connect(this.serverURL(), 8000, ["xiaoju", cfg.token]);
    if (ws) this.route = "经家里电脑";
    else {
      const t = await this.ticket();
      if (t) { ws = await this.connect(t, 8000); if (ws) this.route = "经 Hugging Face 中转"; }
    }
    if (!this.running) { ws && ws.close(); return; }
    if (!ws) {
      cmd.seconds = 60;
      await this.mailboxFallback(dev, cmd);
      this.stop(false);
      return;
    }
    this.ws = ws;
    this.serverH264 = !!ws.helloH264;
    this.askedH264 = this.serverH264 && !o.compat && !!this.h264;
    cmd.codec = this.askedH264 ? "h264" : "jpeg";
    cmd.transport = "ws"; cmd.room = this.room;
    try { await cloud.relaySend(RemoteBox.inbox(dev), cmd); }
    catch (e) { this.note("发起失败：" + e.message); this.stop(false); return; }
    this.note("等对方开始推流…");
    this.attach(ws);
    this.watchReceipt(dev);
    this.ui();
  },

  serverURL() {
    const u = new URL(cfg.base.replace(/^http/, "ws") + "/api/agent/v1/stream");
    u.searchParams.set("role", "sub"); u.searchParams.set("ack", "1"); u.searchParams.set("window", "8");
    u.searchParams.set("room", this.room);
    return u.toString();
  },

  /** 向家里电脑要一张中转的通行证（普通请求，带令牌） */
  async ticket() {
    try {
      const j = await api("GET", "/stream/relay", { query: { role: "sub", room: this.room }, timeout: 10000 });
      return j.url ? j.url + "&ack=1&window=8" : null;
    } catch { return null; }
  },

  /** 连上并等第一条消息（{"pub":false}，新服务端带 "h264":true）。超时、连不上返回 null */
  connect(url, timeout, protocols) {
    return new Promise(resolve => {
      let ws;
      try { ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url); } catch { return resolve(null); }
      ws.binaryType = "arraybuffer";
      const done = v => { clearTimeout(t); ws.onmessage = ws.onerror = ws.onclose = null; resolve(v); };
      const t = setTimeout(() => { try { ws.close(); } catch { /* */ } done(null); }, timeout);
      ws.onmessage = ev => {
        if (typeof ev.data === "string") { ws.helloH264 = ev.data.includes('"h264":true'); ws.sawPub = ev.data.includes('"pub":true'); }
        done(ws);
      };
      ws.onerror = ws.onclose = () => done(null);
    });
  },

  attach(ws) {
    let seenPub = !!ws.sawPub;
    ws.onmessage = ev => {
      if (ws !== this.ws || !this.running) return;
      const arrived = performance.now();
      if (typeof ev.data === "string") {
        if (ev.data.includes('"pub":true')) { seenPub = true; if (!this.frames) this.note("对方开始推流了…"); }
        else if (ev.data.includes('"pub":false') && seenPub) this.lost(ws, true);
        return;
      }
      const d = new Uint8Array(ev.data);
      if (d.length <= 2) return;
      this.count(d.length);
      const kind = d[0];
      if (kind === 2) {
        if (!this.withAudio || !this.audio || d.length <= 10) return;
        const ts = bigTs(d, 2);
        this.audioSeen = true;
        this.timeline.observe(ts, arrived);
        const at = this.timeline.playout(ts);
        if (at !== null) this.audio.schedule(d.subarray(10), d[1] === 2 ? 8000 : 16000, at);
        return;
      }
      if (kind !== 1 && kind !== 3 && kind !== 4) return;
      ws.send("ok"); // 每收到一帧马上回，服务端才接着发
      const head = kind === 4 ? 11 : kind === 3 ? 10 : 2;
      if (d.length <= head) return;
      let at = null;
      if (kind !== 1 && this.withAudio) {
        const ts = bigTs(d, 2);
        if (!this.audioSeen) this.timeline.observe(ts, arrived);
        at = this.timeline.playout(ts);
      }
      const rot = d[1] * 90;
      const payload = d.subarray(head);
      if (kind === 4) {
        const key = (d[10] & 1) === 1;
        if (!this.h264) return;
        if (this.h264.queue >= 24 && !key) { this.needKey = true; return; }
        if (this.needKey && !key) return;
        if (key) this.needKey = false;
        if (this.codec !== "H.264") { this.codec = "H.264"; this.ui(); }
        this.h264.decode(payload, rot, at);
      } else {
        if (this.jpegBusy >= 24) return;
        if (this.codec !== "JPEG") { this.codec = "JPEG"; this.ui(); }
        this.jpegBusy++;
        createImageBitmap(new Blob([payload], { type: "image/jpeg" }))
          .then(bmp => { if (this.running) this.queue(bmp, rot, at); else bmp.close(); })
          .catch(() => {})
          .finally(() => { this.jpegBusy--; });
      }
    };
    ws.onclose = () => { if (ws === this.ws && this.running) this.lost(ws, false); };
  },

  onVideoFrame(frame) {
    if (!this.running) { frame.close(); return; }
    const m = (this.h264 && this.h264.meta && this.h264.meta.get(frame.timestamp)) || { rot: 0, at: null };
    const rot = m.rot, at = m.at;
    if (at === null || at === undefined) { this.draw(frame, rot); frame.close(); return; }
    // 有声音：等到播放时间再显示。VideoFrame 不能久拿（解码器的缓冲有限），换成 ImageBitmap
    createImageBitmap(frame).then(bmp => this.queue(bmp, rot, at)).catch(() => {}).finally(() => frame.close());
  },

  queue(bmp, rot, at) {
    if (at === null || at === undefined) { this.draw(bmp, rot); bmp.close(); return; }
    this.pendingFrames.push({ at, bmp, rot });
    while (this.pendingFrames.length > 30) this.pendingFrames.shift().bmp.close();
  },

  showDue() {
    const now = performance.now();
    let i = -1;
    for (let k = 0; k < this.pendingFrames.length; k++) if (this.pendingFrames[k].at <= now) i = k;
    if (i < 0) return;
    const f = this.pendingFrames[i];
    this.draw(f.bmp, f.rot);
    for (const x of this.pendingFrames.splice(0, i + 1)) x.bmp.close();
  },

  /** 按被控端给的角度转正画到画布上 */
  draw(src, rot) {
    const w = src.displayWidth || src.width, h = src.displayHeight || src.height;
    const r = ((rot % 360) + 360) % 360;
    const cw = r % 180 ? h : w, ch = r % 180 ? w : h;
    const c = this.canvas, g = this.ctx2d;
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    g.save();
    g.translate(cw / 2, ch / 2);
    g.rotate(r * Math.PI / 180);
    g.drawImage(src, -w / 2, -h / 2, w, h);
    g.restore();
    this.frames++;
    if (this.frames === 1) this.note("");
    this.win.n++;
    const now = performance.now();
    if (now - this.win.t >= 1000) { this.fps = this.win.n; this.win = { t: now, n: 0 }; this.ui(); }
  },

  count(n) {
    this.bytes.n += n;
    const now = performance.now(), dt = now - this.bytes.t;
    if (dt < 1000) return;
    this.kbps = Math.round(this.bytes.n * 8 / dt);
    this.bytes = { t: now, n: 0 };
    this.ui();
  },

  /** 对方出错会回 ok:false；回执里 relay = true（对方也在往 Hugging Face 中转推）就换过去，画面不经过家里电脑 */
  async watchReceipt(dev) {
    const id = this.id;
    for (let k = 0; k < 2; k++) {
      let msgs = [];
      try { msgs = await cloud.relayWait(RemoteBox.receipt(dev, id), 20); } catch { /* 再等一轮 */ }
      if (!this.running || this.id !== id) return;
      const r = msgs[0];
      if (!r) continue;
      if (r.ok === false) { this.note(r.text || "对方没开始推流"); this.stop(false); return; }
      this.relayOK = r.relay === true;
      if (this.relayOK && this.route !== "经 Hugging Face 中转") await this.toRelay();
      return;
    }
  },

  async toRelay() {
    const t = await this.ticket();
    if (!t || !this.running) return false;
    const ws = await this.connect(t, 8000);
    if (!ws || !this.running) { ws && ws.close(); return false; }
    if (!ws.sawPub) {
      // 第一条是 {"pub":false}：对方还没往中转推，再等一条
      const ok = await new Promise(res => {
        const t2 = setTimeout(() => res(false), 4000);
        ws.onmessage = ev => { if (typeof ev.data === "string" && ev.data.includes('"pub":true')) { clearTimeout(t2); res(true); } };
        ws.onclose = () => { clearTimeout(t2); res(false); };
      });
      if (!ok || !this.running) { ws.close(); return false; }
      ws.sawPub = true;
    }
    const old = this.ws;
    this.ws = ws; this.route = "经 Hugging Face 中转";
    if (this.h264) this.h264.reset();  // 从关键帧重新开始
    this.attach(ws);
    try { old && old.close(1001); } catch { /* */ }
    this.ui();
    return true;
  },

  /** 连接断了：中转断了换回家里电脑（同一个房间，对方还连着） */
  async lost(ws, pubGone) {
    if (this.route === "经 Hugging Face 中转" && this.running) {
      const back = await this.connect(this.serverURL(), 8000, ["xiaoju", cfg.token]);
      if (back && this.running) {
        this.ws = back; this.route = "经家里电脑";
        if (this.h264) this.h264.reset();
        this.attach(back);
        try { ws.close(); } catch { /* */ }
        this.ui();
        return;
      }
    }
    if (!this.running) return;
    this.note(this.frames ? "直播结束" : (pubGone ? "对方停止推流" : "直播通道断了"));
    this.stop(false);
  },

  /** 旧服务端 / 直播通道都连不上：即时信箱一帧帧长轮询（最多 60 秒，只有 JPEG） */
  async mailboxFallback(dev, cmd) {
    try { await cloud.relaySend(RemoteBox.inbox(dev), cmd); }
    catch (e) { this.note(relayMissing(e) ? "云盘服务端还不支持实时画面" : "发起失败：" + e.message); return; }
    this.route = "即时信箱（慢）"; this.codec = "JPEG"; this.ui();
    this.note("直播通道连不上，用旧方式（较慢，最多 60 秒）…");
    const end = Date.now() + 72000;
    while (this.running && Date.now() < end) {
      let msgs = [];
      try { msgs = await cloud.relayWait(RemoteBox.video(dev), 15); } catch { await sleep(1000); }
      if (!this.running) break;
      const last = msgs[msgs.length - 1];
      if (last && last.jpg) {
        try {
          const bmp = await createImageBitmap(new Blob([b64.dec(last.jpg)], { type: "image/jpeg" }));
          this.draw(bmp, last.rot || 0); bmp.close();
        } catch { /* 坏帧 */ }
      }
    }
    if (this.running) this.note("直播结束");
  },

  /** 直播中调参数，对方回的话放进 tip */
  adjust(changes) {
    if (!this.running || !this.target || this.route === "即时信箱（慢）") return;
    if ("codec" in changes) {
      if (!this.serverH264) return this.tip("云盘服务端还不能转 H.264，只能用 JPEG");
      if (changes.codec === "h264" && !this.h264) return this.tip("这个浏览器不能解 H.264（要 iOS 16.4+ 的 Safari 或新版 Chrome），只能用 JPEG");
      this.askedH264 = changes.codec === "h264";
    }
    const dev = this.target, id = newId();
    const cmd = { ...changes, id, do: "video_set", pair: cfg.pair };
    this.tip("调整中…");
    (async () => {
      try { await cloud.relaySend(RemoteBox.inbox(dev), cmd); } catch (e) { return this.tip("没发出去：" + e.message); }
      let r = null;
      try { r = (await cloud.relayWait(RemoteBox.receipt(dev, id), 15))[0]; } catch { /* */ }
      this.tip((r && r.text) || "对方没回话");
    })();
  },

  stop(clearNote = true) {
    this.running = false;
    cancelAnimationFrame(this.raf);
    if (this.audio) { this.audio.stop(); this.audio = null; }
    for (const f of this.pendingFrames) f.bmp.close();
    this.pendingFrames = [];
    if (this.h264) { this.h264.reset(); this.h264 = null; }
    if (this.ws) { try { this.ws.close(1001); } catch { /* */ } this.ws = null; }
    if (clearNote && !this.frames) this.note("没有画面");
    this.ui();
  },

  ui() {
    const b = $("#v-start");
    b.textContent = this.running ? "停止" : "开始看画面";
    b.classList.toggle("primary", !this.running);
    b.classList.toggle("danger", this.running);
    $("#v-live-only").hidden = !this.running;
    $("#v-sound-row").hidden = this.running;
    $("#v-mute").hidden = !(this.running && this.withAudio);
    $("#v-mute").textContent = this.muted ? "取消静音" : "静音";
    const parts = [];
    if (this.running) {
      if (this.route) parts.push(this.route);
      if (this.codec) parts.push(this.codec);
      parts.push(`${this.fps} 帧/秒`);
      if (this.kbps) parts.push(`${this.kbps} kbps`);
      if (this.withAudio && this.audioSeen) parts.push(`缓冲 ${Math.round(this.timeline.delay)} ms`);
    }
    $("#v-stats").textContent = parts.join(" · ");
  },
};

// ───────────────────────── 移动侦测 ─────────────────────────

const monitor = {
  s: { on: false, sensitivity: 50, regions: [], pre: 5, post: 15, notify: true, people: false, cooldown: 5, audio: true,
    upload: true, lens: "back", width: 640, eco: true, engine: "kotlin",
    sound: false, soundSens: 50, soundPre: 3, soundPost: 10, soundNotify: false },
  loaded: false, inflight: 0, hasEngine: false, hasSound: false, objects: "",
  events: [], moreEvents: false, target: "", opening: "",

  use(t) { if (t !== this.target) { this.target = t; this.loaded = false; this.events = []; this.render(); } },
  note(s) { $("#m-note").textContent = s; $("#m-events-note").textContent = this.events.length ? s : ""; },

  /** 发一条指令，等回执（即时信箱；云盘连不上走备用通道） */
  async call(action, extra = {}, wait = 30) {
    const dev = this.target;
    if (!dev) { this.note("先选要控制的设备"); return null; }
    if (!cfg.token) { openSettings(); this.note("先在设置里填小橘云盘令牌"); return null; }
    const id = newId();
    const cmd = { ...extra, id, do: action, pair: cfg.pair };
    try {
      await cloud.relaySend(RemoteBox.inbox(dev), cmd);
      Backup.refreshOnce(dev);
    } catch (e) {
      const info = Backup.info(dev);
      if (!cloudDown(e) || !info) { this.note("发送失败：" + e.message); return null; }
      const sent = Date.now();
      try { await Backup.send(info, cmd); } catch { this.note("发送失败：云盘和备用通道都连不上"); return null; }
      this.note("云盘连不上，走的备用通道");
      const r = await Backup.wait(info, id, sent, sent + (wait + Backup.extraWait) * 1000);
      if (!r) this.note("备用通道等不到回执：确认对方开着待命、是安卓 0.31 以上");
      return r;
    }
    const deadline = Date.now() + wait * 1000;
    while (Date.now() < deadline) {
      const left = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
      try { const r = (await cloud.relayWait(RemoteBox.receipt(dev, id), left))[0]; if (r) return r; } catch { /* */ }
      await sleep(300);
    }
    this.note("等不到回执：确认对方开着待命、是安卓 0.8 以上");
    return null;
  },

  async busy(fn) { this.inflight++; this.render(); try { return await fn(); } finally { this.inflight--; this.render(); } },

  async refresh() {
    await this.busy(async () => {
      const r = await this.call("monitor_status");
      if (!r) return;
      this.take(r); this.loaded = true;
    });
  },

  async save(turnOn, soundOn) {
    const s = this.s;
    const cmd = { sensitivity: Math.round(s.sensitivity), pre: s.pre, post: s.post, notify: s.notify, people: s.people,
      cooldown: s.cooldown, audio: s.audio, upload: s.upload, lens: s.lens, width: s.width, eco: s.eco, engine: s.engine,
      regions: s.regions.map(r => [r.x, r.y, r.w, r.h]),
      on: turnOn ?? s.on, sound: soundOn ?? s.sound, sound_sens: Math.round(s.soundSens), sound_pre: s.soundPre,
      sound_post: s.soundPost, sound_notify: s.soundNotify };
    await this.busy(async () => { const r = await this.call("monitor", cmd); if (r) this.take(r); });
  },

  take(r) {
    let note = r.text || "";
    if (r.ok === false) { this.note(note); return; }
    const st = r.status;
    if (!st) { this.note(note); return; }
    const m = st.monitor;
    if (m) {
      const s = this.s;
      s.on = !!m.on; s.sensitivity = m.sensitivity ?? 50; s.pre = m.pre ?? 5; s.post = m.post ?? 15;
      s.notify = m.notify ?? true; s.people = !!m.people; s.cooldown = m.cooldown ?? 5; s.audio = m.audio ?? true;
      s.upload = m.upload ?? true; s.lens = m.lens || "back"; s.width = m.width || 640; s.eco = m.eco ?? true;
      this.hasEngine = m.engine !== undefined; this.hasSound = m.sound !== undefined;
      s.sound = !!m.sound; s.soundSens = m.sound_sens ?? 50; s.soundPre = m.sound_pre ?? 3; s.soundPost = m.sound_post ?? 10;
      s.soundNotify = !!m.sound_notify; s.engine = m.engine || "kotlin";
      s.regions = (m.regions || []).filter(a => a.length === 4).map(a => ({ x: a[0], y: a[1], w: a[2], h: a[3] }));
    }
    const parts = [];
    switch (st.stage || "") {
      case "watch": parts.push("省电守望中"); break;
      case "record": parts.push(st.recording ? "正在录" : "开着编码器（不省电）"); break;
      default: if (st.recording) parts.push("正在录");
    }
    if (st.current_ma > 0) parts.push(`电流约 ${st.current_ma} mA`);
    parts.push(`今天 ${st.today || 0} 段`);
    parts.push(`手机上共 ${st.events || 0} 段（${st.storage_mb || 0} MB，还剩 ${st.free_mb || 0} MB）`);
    if (st.pending > 0) parts.push(`${st.pending} 段等着备份`);
    if (this.s.on && typeof st.score === "number") parts.push(`画面变化 ${(st.score * 100).toFixed(1)}%`);
    const lines = [parts.join(" · ")];
    if (st.telegram) lines.push("Telegram：" + st.telegram);
    if (st.backup) lines.push("备份：" + st.backup);
    const eng = engineText(st.engine);
    if (eng) lines.push("侦测：" + eng);
    $("#m-status").textContent = lines.join("\n");
    $("#m-sound-line").textContent = soundText(st.sound);
    this.objects = st.objects || "";
    if (st.codec_note) note += "\n" + st.codec_note;
    this.note(note);
    this.render();
  },

  async loadEvents(more = false) {
    await this.busy(async () => {
      const extra = { limit: 30 };
      if (more && this.events.length) extra.before = this.events[this.events.length - 1].name;
      const r = await this.call("events", extra);
      if (!r || !Array.isArray(r.events)) return;
      const got = r.events.map(o => ({ name: o.name || "", at: new Date(Number(o.at) || 0), dur: o.dur || 0, motions: o.motions ?? 1,
        video: !!o.video, uploaded: o.uploaded || "", size: o.size || 0, labels: o.labels || "", sound: !!o.sound, thumb: o.thumb || "" }));
      this.events = more ? this.events.concat(got) : got;
      this.moreEvents = got.length >= 30;
      if (!more) this.note("");
      this.renderEvents();
    });
  },

  async del(e) {
    if (!confirm("删掉这一段？（对方手机上也删）")) return;
    const r = await this.call("event_delete", { name: e.name });
    if (!r) return;
    this.note(r.text || "");
    if (r.ok === true) { this.events = this.events.filter(x => x !== e); this.renderEvents(); }
  },

  /** 取一段，返回 {url, local}。备份过的视频有中转就直接用中转地址（边下边放），别的下成 blob */
  async open(e) {
    if (e.video && !e.sound && e.uploaded) {
      this.note("问云盘要中转地址…");
      try { const st = await cloud.streamURL(e.uploaded); if (st) { this.note(""); return { url: st, local: false }; } } catch { /* 改走下载 */ }
    }
    return this.fetch(e, true);
  },

  async fetch(e, preferStream = false) {
    const what = e.sound ? "录音" : "视频";
    return this.busy(async () => {
      if ((e.video || e.sound) && e.uploaded) {
        this.note("从云盘下载…");
        try {
          const blob = await cloud.read(e.uploaded);
          if (blob) { this.note(""); return { url: URL.createObjectURL(blob), local: true }; }
          this.note("云盘上没找到这段，问对方手机要…");
        } catch (err) { this.note(`云盘下载失败（${err.message}），问对方手机要…`); }
      } else {
        this.note(e.size > (5 << 20) ? `${what}比较大，对方先传到云盘再给你，要等一会儿…` : `取${what}…`);
      }
      const r = await this.call("event_get", { name: e.name }, 180);
      if (!r) return null;
      if (r.ok === false) { this.note(r.text || "取不到"); return null; }
      for (const f of r.files || []) {
        if (f && typeof f === "object" && f.data) {
          this.note("");
          return { url: URL.createObjectURL(new Blob([b64.dec(f.data)], { type: mimeOf(f.name || "") })), local: true };
        }
        if (typeof f === "string") {
          if (preferStream && e.video && !e.sound) {
            this.note("对方传好了，问云盘要中转地址…");
            try { const st = await cloud.streamURL(f); if (st) { this.note(""); return { url: st, local: false }; } } catch { /* */ }
          }
          this.note("从云盘下载…");
          try {
            const blob = await cloud.read(f);
            if (!blob) { this.note("云盘上没找到 " + f); return null; }
            this.note("");
            return { url: URL.createObjectURL(blob), local: true };
          } catch (err) { this.note("云盘下载失败：" + err.message); return null; }
        }
      }
      this.note(`对方回执里没有${what}`);
      return null;
    });
  },

  /** 让对方拍一张（框选区域用） */
  async snapshot() {
    return this.busy(async () => {
      const r = await this.call("photo", { lens: this.s.lens }, 40);
      if (!r) return null;
      for (const f of r.files || []) {
        if (f && typeof f === "object" && f.data) return URL.createObjectURL(new Blob([b64.dec(f.data)], { type: "image/jpeg" }));
      }
      this.note(r.text || "没拿到画面");
      return null;
    });
  },

  syncDisabled() {
    $("#m-on").disabled = !this.loaded;
    $("#m-save").disabled = !this.loaded;
    $("#m-sound").disabled = !this.loaded || !this.hasSound;
    $("#m-ssave").disabled = !this.loaded;
  },

  render() {
    const s = this.s;
    $("#m-on").checked = s.on;
    $("#m-sens").value = s.sensitivity; $("#m-sens-l").textContent = Math.round(s.sensitivity);
    $("#m-regions-btn").textContent = s.regions.length ? `只看 ${s.regions.length} 个区域…` : "只看画面的一部分…（现在看整个画面）";
    $("#m-eco").checked = s.eco;
    $("#m-eco-hint").textContent = s.eco
      ? "没动静时相机每秒只看 4 帧、不录像，有动静才开始录（动静前只留几张画面，最多 3 秒）。安卓 0.14 以上。"
      : `编码器一直开着，能录到动静前 ${s.pre} 秒，但费电得多，要一直插着电。`;
    $("#m-engine-box").hidden = !(s.eco && this.hasEngine);
    setSeg("engine", s.engine);
    $("#m-engine-hint").textContent = s.engine === "native"
      ? "C++ 超低功耗版：没动静时每秒只看 2 帧，有变化升到 4 帧、连续 3 帧才算，误报少。安卓 0.29 以上。"
      : s.engine === "ab" ? "两个引擎看同一帧，按 C++ 的结果录像，状态里记下两个哪里不一样（用来比漏检和误报）。"
        : "原来的版本：没动静时每秒看 4 帧、连续 2 帧算动。";
    $("#m-pre-l").textContent = s.eco ? "动静前留画面" : "动静前录";
    $("#m-pre").textContent = s.eco ? Math.min(s.pre, 3) : s.pre;
    $("#m-post").textContent = s.post;
    $("#m-audio").checked = s.audio;
    $("#m-notify").checked = s.notify;
    $("#m-notify-box").hidden = !s.notify;
    $("#m-people").checked = s.people;
    $("#m-cooldown").textContent = s.cooldown;
    $("#m-upload").checked = s.upload;
    setSeg("m-lens", s.lens);
    setSeg("m-width", String(s.width));
    $("#m-sound").checked = s.sound;
    $("#m-sound-box").hidden = !this.hasSound;
    if (this.loaded && !this.hasSound) $("#m-sound-line").textContent = "那台手机的小橘遥控要更新到安卓 0.41 以上才有声音监听。";
    $("#m-ssens").value = s.soundSens; $("#m-ssens-l").textContent = Math.round(s.soundSens);
    $("#m-soundPre").textContent = s.soundPre;
    $("#m-soundPost").textContent = s.soundPost;
    $("#m-snotify").checked = s.soundNotify;
    $("#m-refresh").textContent = this.inflight ? "…" : "刷新";
    if (cfg.target) this.syncDisabled();
  },

  renderEvents() {
    const ul = $("#m-events");
    ul.innerHTML = "";
    if (!this.events.length) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="hint">${this.loaded ? "还没有" : "…"}</span>`;
      li.style.cursor = "default";
      ul.append(li);
    }
    for (const e of this.events) {
      const li = document.createElement("li");
      let thumb;
      if (e.thumb) { thumb = document.createElement("img"); thumb.src = "data:image/jpeg;base64," + e.thumb; thumb.alt = ""; }
      else { thumb = document.createElement("div"); thumb.textContent = e.sound ? "声音" : ""; }
      thumb.className = "thumb";
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.innerHTML = `<b></b><span class="labels"></span><small></small>`;
      $("b", meta).textContent = fmtTime(e.at);
      $(".labels", meta).textContent = e.labels;
      $(".labels", meta).hidden = !e.labels;
      $("small", meta).textContent = e.sound ? `声音 · ${Math.round(e.dur / 1000)} 秒` : e.video ? `${Math.round(e.dur / 1000)} 秒 · 动了 ${e.motions} 次` : "只有截图";
      const side = document.createElement("div");
      side.className = "side";
      side.textContent = this.opening === e.name ? "打开中…" : e.uploaded ? "已备份" : "";
      const del = document.createElement("button");
      del.type = "button"; del.className = "ghost del danger"; del.textContent = "删";
      del.onclick = ev => { ev.stopPropagation(); this.del(e); };
      li.append(thumb, meta, side, del);
      li.onclick = () => openEvent(e);
      ul.append(li);
    }
    $("#m-more").hidden = !this.moreEvents;
  },
};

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
const fmtTime = d => `${d.getMonth() + 1}月${d.getDate()}日 ${d.toTimeString().slice(0, 8)}`;

// ── 播放一段 ──

let playerURL = null;
async function openEvent(e) {
  if (monitor.opening) return;
  monitor.opening = e.name; monitor.renderEvents();
  let got;
  try { got = await monitor.open(e); } finally { monitor.opening = ""; monitor.renderEvents(); }
  if (!got) return;
  showPlayer(e, got);
}

function showPlayer(e, got) {
  const dlg = $("#player"), body = $("#p-body"), status = $("#p-status"), save = $("#p-save");
  if (playerURL) URL.revokeObjectURL(playerURL);
  playerURL = got.local ? got.url : null;
  body.innerHTML = ""; status.textContent = "";
  $("#p-title").textContent = fmtTime(e.at) + (e.labels ? " · " + e.labels : "");
  const ext = e.sound ? "wav" : e.video ? "mp4" : "jpg";
  save.href = got.url; save.download = `${monitor.target}-${e.name}.${ext}`;
  save.hidden = false;
  let el;
  if (!e.video && !e.sound) { el = document.createElement("img"); el.src = got.url; }
  else if (e.sound) { el = document.createElement("audio"); el.controls = true; el.autoplay = true; el.src = got.url; }
  else {
    el = document.createElement("video");
    el.controls = true; el.autoplay = true; el.playsInline = true; el.src = got.url;
    if (!got.local) {
      // 中转地址：20 秒放不起来或者出错，改从云盘整段下
      status.textContent = "从中转播放…";
      let fell = false;
      const fallback = async () => {
        if (fell || !dlg.open) return; fell = true;
        el.pause();
        status.textContent = "中转放不了，改从云盘下载（会慢一些）…";
        const local = await monitor.fetch(e, false);
        if (!dlg.open) return;
        if (local) { playerURL = local.url; el.src = local.url; save.href = local.url; status.textContent = ""; el.play().catch(() => {}); }
        else status.textContent = "云盘也取不到";
      };
      el.addEventListener("canplay", () => { if (!fell) status.textContent = ""; }, { once: true });
      el.addEventListener("error", fallback, { once: true });
      setTimeout(() => { if (el.readyState < 3) fallback(); }, 20000);
    }
  }
  body.append(el);
  dlg.showModal();
}

// ── 框选区域 ──

const regionEd = {
  rects: [], drag: null, start: null,
  async open() {
    this.rects = monitor.s.regions.map(r => ({ ...r }));
    $("#r-img").removeAttribute("src");
    $("#regions").showModal();
    this.draw();
    await this.take();
  },
  async take() {
    $("#r-note").textContent = "让对方拍一张…";
    const url = await monitor.snapshot();
    if (!url) { $("#r-note").textContent = $("#m-note").textContent || "拿不到画面"; return; }
    $("#r-img").src = url;
    $("#r-note").textContent = "在图上拖出要看的地方（最多 4 块）。不框 = 看整个画面。";
  },
  pos(ev) {
    const b = $("#r-canvas").getBoundingClientRect();
    const c = v => Math.min(Math.max(v, 0), 1);
    return { x: c((ev.clientX - b.left) / b.width), y: c((ev.clientY - b.top) / b.height) };
  },
  norm(a, b) { return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }; },
  draw() {
    const c = $("#r-canvas"), b = c.getBoundingClientRect();
    c.width = Math.max(1, Math.round(b.width * devicePixelRatio)); c.height = Math.max(1, Math.round(b.height * devicePixelRatio));
    const g = c.getContext("2d");
    g.clearRect(0, 0, c.width, c.height);
    const color = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#f08c00";
    for (const r of this.drag ? [...this.rects, this.drag] : this.rects) {
      g.fillStyle = color + "26"; g.strokeStyle = color; g.lineWidth = 2 * devicePixelRatio;
      g.fillRect(r.x * c.width, r.y * c.height, r.w * c.width, r.h * c.height);
      g.strokeRect(r.x * c.width, r.y * c.height, r.w * c.width, r.h * c.height);
    }
  },
};

// ───────────────────────── 小工具、事件绑定 ─────────────────────────

function segValue(name) { const b = $(`.seg[data-bind="${name}"] button.on`); return b ? b.dataset.v : ""; }
function setSeg(name, v) { $$(`.seg[data-bind="${name}"] button`).forEach(b => b.classList.toggle("on", b.dataset.v === v)); }

function onTargetChange() {
  if (video.running) video.stop();
  monitor.use(cfg.target);
  if (currentTab === "monitor" && cfg.target && !monitor.loaded) loadMonitor();
}

let currentTab = "cmd";
function showTab(t) {
  currentTab = t;
  $$(".tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === t));
  for (const id of ["cmd", "video", "monitor"]) $("#tab-" + id).hidden = id !== t;
  try { sessionStorage.setItem("yk.tab", t); } catch { /* */ }
  if (t === "monitor" && cfg.target && !monitor.loaded && !monitor.inflight) loadMonitor();
}
function loadMonitor() {
  monitor.use(cfg.target);
  monitor.refresh();
  monitor.loadEvents();
}

function bind() {
  video.canvas = $("#v-canvas");
  video.ctx2d = video.canvas.getContext("2d");

  $("#settings-btn").onclick = () => openSettings($("#settings").hidden);
  $("#settings-btn").dataset.keep = "1";
  $("#cfg-save").dataset.keep = "1";
  $("#cfg-save").onclick = () => {
    const base = $("#cfg-base").value.trim().replace(/\/+$/, "");
    store.set("yk.base", base && base !== DEFAULT_BASE ? base : "");
    store.set("yk.token", $("#cfg-token").value.trim(), $("#cfg-remember").checked);
    store.set("yk.pair", $("#cfg-pair").value.trim());
    openSettings(false);
    renderDevices();
  };

  $("#dev-custom").oninput = ev => { store.set("yk.target", ev.target.value.trim()); renderDevices(); };
  $("#dev-custom").onchange = onTargetChange;

  $$(".tabs button").forEach(b => { b.dataset.keep = "1"; b.onclick = () => showTab(b.dataset.tab); });

  // 指令
  $$("[data-step]").forEach(b => b.onclick = () => {
    secs = Math.min(60, Math.max(1, secs + Number(b.dataset.step))); $("#secs").textContent = secs; renderTiles();
  });
  $("[data-cmd=update-check]").onclick = () => control.send("update", { check: true }, 60);
  $("[data-cmd=bench]").onclick = () => control.send("bench", {}, 180);
  $$("[data-gimbal]").forEach(b => b.onclick = () => {
    const a = JSON.parse(b.dataset.gimbal);
    control.send("gimbal", a, a.action === "connect" ? 30 : 40);
  });

  // 实时画面
  $("#v-start").onclick = () => video.running ? video.stop() : video.start();
  $("#v-mute").onclick = () => { video.muted = !video.muted; if (video.audio) video.audio.volume = video.muted ? 0 : 1; video.ui(); };
  $$(".seg[data-bind] button").forEach(b => b.onclick = () => {
    const name = b.parentElement.dataset.bind;
    setSeg(name, b.dataset.v);
    if (name === "lens") {
      if (b.dataset.v === "front") $("#v-torch").checked = false;
      video.adjust({ lens: b.dataset.v });
    } else if (name === "width") video.adjust({ width: Number(b.dataset.v) });
    else if (name === "engine") monitor.s.engine = b.dataset.v;
    else if (name === "m-lens") monitor.s.lens = b.dataset.v;
    else if (name === "m-width") monitor.s.width = Number(b.dataset.v);
    if (name.startsWith("m-") || name === "engine") monitor.render();
  });
  try {
    video.flip = localStorage.getItem("yk.flip") === "1";
    $("#v-stamp").checked = localStorage.getItem("yk.stamp") !== "0";
    $("#v-compat").checked = localStorage.getItem("yk.compat") === "1";
  } catch { /* */ }
  const flipUI = () => { $("#v-flip").classList.toggle("on", video.flip); $("#v-flip").textContent = video.flip ? "已上下翻转" : "上下翻转"; };
  flipUI();
  $("#v-flip").onclick = () => {
    video.flip = !video.flip; flipUI();
    try { localStorage.setItem("yk.flip", video.flip ? "1" : "0"); } catch { /* */ }
    video.adjust({ flip: video.flip });
  };
  $("#v-stamp").onchange = ev => { try { localStorage.setItem("yk.stamp", ev.target.checked ? "1" : "0"); } catch { /* */ } video.adjust({ stamp: ev.target.checked }); };
  $("#v-compat").onchange = ev => { try { localStorage.setItem("yk.compat", ev.target.checked ? "1" : "0"); } catch { /* */ } video.adjust({ codec: ev.target.checked ? "jpeg" : "h264" }); };
  $("#v-quality").oninput = ev => { $("#v-quality-l").textContent = ev.target.value; };
  $("#v-quality").onchange = ev => video.adjust({ quality: Number(ev.target.value) });
  $$("[data-fps]").forEach(b => b.onclick = () => {
    const v = Math.min(15, Math.max(1, Number($("#v-fps").textContent) + Number(b.dataset.fps)));
    $("#v-fps").textContent = v; video.adjust({ fps: v });
  });
  $("#v-exposure").oninput = ev => { const v = Number(ev.target.value); $("#v-exposure-l").textContent = v === 0 ? "自动" : (v > 0 ? "+" : "") + v.toFixed(1); };
  $("#v-exposure").onchange = ev => video.adjust({ exposure: Number(ev.target.value) });
  $("#v-zoom").oninput = ev => { $("#v-zoom-l").textContent = Math.round(ev.target.value * 100) + "%"; };
  $("#v-zoom").onchange = ev => video.adjust({ zoom: Number(ev.target.value) });
  $("#v-torch").onchange = ev => {
    if (segValue("lens") === "front") { ev.target.checked = false; return; }
    video.adjust({ torch: ev.target.checked });
  };
  $(".screen").ondblclick = () => { const s = $(".screen"); (s.requestFullscreen || s.webkitRequestFullscreen || (() => {})).call(s); };

  // 移动侦测
  const s = monitor.s;
  $("#m-refresh").onclick = () => loadMonitor();
  $("#m-on").onchange = ev => monitor.save(ev.target.checked);
  $("#m-sound").onchange = ev => monitor.save(undefined, ev.target.checked);
  $("#m-sens").oninput = ev => { s.sensitivity = Number(ev.target.value); $("#m-sens-l").textContent = ev.target.value; };
  $("#m-ssens").oninput = ev => { s.soundSens = Number(ev.target.value); $("#m-ssens-l").textContent = ev.target.value; };
  const checks = { "m-eco": "eco", "m-audio": "audio", "m-notify": "notify", "m-people": "people", "m-upload": "upload", "m-snotify": "soundNotify" };
  for (const [id, k] of Object.entries(checks)) $("#" + id).onchange = ev => { s[k] = ev.target.checked; monitor.render(); };
  const ranges = { pre: [0, 10], post: [5, 120], cooldown: [0, 60], soundPre: [0, 10], soundPost: [5, 120] };
  $$("[data-num]").forEach(b => b.onclick = () => {
    const [k, d] = b.dataset.num.split(":");
    s[k] = Math.min(ranges[k][1], Math.max(ranges[k][0], s[k] + Number(d)));
    monitor.render();
  });
  $("#m-save").onclick = () => monitor.save();
  $("#m-ssave").onclick = () => monitor.save();
  $("#m-more").onclick = () => monitor.loadEvents(true);
  $("#m-regions-btn").onclick = () => regionEd.open();

  // 播放
  $("#p-close").dataset.keep = "1";
  $("#p-close").onclick = () => $("#player").close();
  $("#player").addEventListener("close", () => {
    const m = $("#p-body video, #p-body audio"); if (m) { m.pause(); m.removeAttribute("src"); m.load(); }
    $("#p-body").innerHTML = "";
  });

  // 框选
  for (const id of ["r-cancel", "r-retake", "r-clear", "r-save"]) $("#" + id).dataset.keep = "1";
  $("#r-cancel").onclick = () => $("#regions").close();
  $("#r-retake").onclick = () => regionEd.take();
  $("#r-clear").onclick = () => { regionEd.rects = []; regionEd.draw(); };
  $("#r-save").onclick = () => { monitor.s.regions = regionEd.rects; $("#regions").close(); monitor.render(); monitor.save(); };
  $("#r-img").onload = () => regionEd.draw();
  const rc = $("#r-canvas");
  rc.onpointerdown = ev => { if (!$("#r-img").src) return; rc.setPointerCapture(ev.pointerId); regionEd.start = regionEd.pos(ev); };
  rc.onpointermove = ev => { if (!regionEd.start) return; regionEd.drag = regionEd.norm(regionEd.start, regionEd.pos(ev)); regionEd.draw(); };
  rc.onpointerup = rc.onpointercancel = ev => {
    if (!regionEd.start) return;
    const r = regionEd.norm(regionEd.start, regionEd.pos(ev));
    if (r.w > 0.03 && r.h > 0.03 && regionEd.rects.length < 4) regionEd.rects.push(r);
    regionEd.start = null; regionEd.drag = null; regionEd.draw();
  };

  window.addEventListener("pagehide", () => video.running && video.stop());
}

document.addEventListener("DOMContentLoaded", () => {
  bind();
  renderDevices();
  renderTiles();
  monitor.render();
  monitor.renderEvents();
  video.ui();
  if (!cfg.token) openSettings();
  let t = "cmd"; try { t = sessionStorage.getItem("yk.tab") || "cmd"; } catch { /* */ }
  monitor.use(cfg.target);
  showTab(t);
});

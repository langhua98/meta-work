// 小橘云控网页版 · 看画面：实时、录像、一天的时间条、方向盘、按住说话。手机和电脑的设备页共用。
"use strict";

const hasVideo = d => d.kind !== "computer";
const feat = (n, a) => (cams.of(n).state.features || []).includes(a);
const href = (...parts) => "#/" + parts.map(encodeURIComponent).join("/");
const firstLine = t => String(t || "").split("\n")[0];
const clock = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return s >= 3600 ? `${Math.floor(s / 3600)}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}` : `${p2(Math.floor(s / 60))}:${p2(s % 60)}`; };
const dayStart = key => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d); };
const today = () => fmt.key(new Date());
const jpg = b64 => "data:image/jpeg;base64," + b64;

/** 上次画面放进 <img>，变了自动换 */
function snapImage(sc, name, cls = "snap") {
  const img = h("img", { class: cls, alt: "", hidden: true });
  let at = null;
  const load = async () => {
    const t = devices.st(name).snapAt || 0;
    if (t === at) return;
    at = t;
    const u = t && await blobs.url("snap:" + name);
    if (u) { img.src = u; img.hidden = false; }
  };
  sc.on(["status"], load); load();
  return img;
}
/** 只在不对劲的时候出现的黄标签 */
function warnTag(d) {
  const s = devices.st(d.name), p = hub.players[d.name];
  if (devices.presence(d.name).id === "noAnswer") return h("span", { class: "warn" }, icon("triangle-alert"), "没回应");
  if (p && !p.running && p.note && hub.watched(d.name)) return h("span", { class: "warn" }, icon("triangle-alert"), "没画面");
  if (devices.low(d.name)) return h("span", { class: "warn" }, icon("battery-low"), `电量 ${s.battery}%`);
  return null;
}

// ── 门铃改设置时画面上轻轻说一声 ──
const blip = { name: "", text: "" };
/** 门铃改灯、翻转、高清都会重启视频编码器，画面断 2～3 秒。门铃睡着时会回「下次打开画面时生效」，那就显示它回的话 */
function showBlip(n, r) {
  if (!cams.bell(n)) return;
  const text = (r && r.text) || "", later = text.includes("下次");
  if (!later) hub.player(n).expectBlip();
  Object.assign(blip, { name: n, text: later ? firstLine(text) : "切换中，画面会顿一下" });
  bus.emit("blip");
  clearTimeout(blip.t);
  blip.t = setTimeout(() => { blip.text = ""; bus.emit("blip"); }, later ? 5000 : 4000);
}

async function capture(d) {
  const b = await hub.player(d.name).shot();
  if (!b) return toast("还没有画面");
  const t = new Date();
  saveBlob(b, `${d.name}-${fmt.key(t)}-${fmt.hms(t).replace(/:/g, "")}.jpg`);
  devices.snapshot(d.name, b);
  events.add({ target: d.name, action: "video", text: "实时画面截图", outcome: "ok", files: [{ name: "截图.jpg", blob: b }] });
  toast("截图存好了");
}
/** 喇叭按钮：没开声音就开，开着就静音 / 取消静音 */
function toggleSound(d) {
  const p = hub.player(d.name);
  if (p.withAudio) return p.setMuted(!p.muted);
  p.setMuted(false); pref.set("sound", true); hub.setSound(d.name, true);
}
const soundIcon = p => p.withAudio && !p.muted ? "volume-2" : "volume-x";
const soundTitle = p => !p.withAudio ? "打开声音" : p.muted ? "打开声音" : "静音";
/** 喇叭。只有画面、不送声音的不摆 */
const soundBtn = (d, p) => !p.silent && iconBtn(soundIcon(p), soundTitle(p), () => toggleSound(d), "gl");

/** 监控夜视 / 门铃补光灯 / 手机手电。回 ok 才算 */
async function toggleTorch(d) {
  const on = !devices.st(d.name).torch;
  if (control.isPending("torch", d.name)) return;
  const r = await control.send("torch", d.name, { on }, cams.bell(d.name) ? 30 : 90);
  if (!isOK(r)) return;
  devices.set(d.name, { torch: on });
  showBlip(d.name, r);
}
const lamp = d => d.kind !== "camera" ? ["手电", "flashlight"] : isDoor(d) ? ["补光灯", "lightbulb"] : ["夜视", "moon-star"];
/** 有没有灯可以开。摄像头没说自己有哪些功能的，当它有 */
const hasLamp = d => d.kind !== "camera" || cams.has(d.name, "torch");

// ───────────────────────── 看一台：实时，或者以前的某一段 ─────────────────────────

const piece = o => ({ name: o.name || "", at: Number(o.at) || 0, dur: Number(o.dur) || 0, end: (Number(o.at) || 0) + (Number(o.dur) || 0), path: o.path || "", live: !!o.live });

/** mode：live 实时；clip 有人来、有动静的一段；seg 全天录像里的某一刻。变了就 emit("vw") */
class Viewer {
  constructor(sc, d) {
    this.sc = sc; this.d = d; this.m = Monitor.of(d.name); this.p = hub.player(d.name);
    this.mode = "live"; this.e = this.seg = this.got = this.play = null; this.head = 0; this.fail = this.note = "";
    this.playing = false; this.held = ""; this.day = today(); this.recs = {}; this.asking = {};
    this.box = h("div", { class: "clip-v" });   // 放录像的那层，不跟着重画
    sc.leave(() => { this.halt(); clearTimeout(this.idle); this.hold(""); });
    // 上次的画面太旧（或者还没有）：出画面以后留一张，背景、首页小图都用它
    let kept = Date.now() - (devices.st(d.name).snapAt || 0) < 600000;
    sc.on(["live:" + d.name], () => { if (!kept && this.p.hasFrame) { kept = true; this.p.shot(960, 0.8).then(b => b && devices.snapshot(d.name, b)); } });
  }
  changed() { bus.emit("vw"); }
  get records() { return hasRecords(this.d); }
  get past() { return this.mode !== "live" || this.day !== today(); }

  /** 占着直播：full 有声音、清楚；tile 不出声；空 = 放手 */
  hold(use) {
    if (use === this.held || !hasVideo(this.d)) return;
    const was = this.held; this.held = use;
    if (use) hub.acquire(this.d, use);
    if (was) hub.release(this.d, was);
  }
  halt() { if (this.play) this.play.end(); this.play = this.got = null; this.playing = false; this.box.replaceChildren(); }
  live() {
    this.halt(); clearTimeout(this.idle);
    Object.assign(this, { mode: "live", e: null, seg: null, fail: "", note: "", head: 0, day: today() });
    this.hold("full"); this.changed();
  }
  /** 看以前的：直播先不出声，留 45 秒，马上回来不用重新连 */
  leaveLive() {
    if (this.held !== "full") return;
    this.p.setSound(false); this.hold("tile");
    this.idle = setTimeout(() => this.hold(""), 45000);
  }
  begin(mode, x) {
    this.halt(); this.leaveLive();
    Object.assign(this, { mode, e: null, seg: null, fail: "", note: "" }, x);
    this.changed();
  }
  say = s => { this.note = s; this.changed(); };
  show(v) {
    v.addEventListener("loadedmetadata", () => v.classList.toggle("fill", v.videoWidth > v.videoHeight * 1.6));
    this.playing = true; this.box.replaceChildren(v);
    v.play().catch(() => {}); this.changed();
  }

  async playEvent(e) {
    const day = fmt.key(e.at);
    this.begin("clip", { e, head: +e.at, day });
    this.loadDay(day);
    if (!e.video && !e.sound) { this.fail = e.thumb ? "这次只拍了照片，没有录像" : "这次没有录像"; return this.changed(); }
    const got = await this.m.open(e);
    if (this.sc.dead || this.e !== e) { if (got && got.blob) URL.revokeObjectURL(got.url); return; }
    if (!got) { this.fail = this.m.note || "这段打不开"; return this.changed(); }
    this.got = got; this.play = new Scope();
    if (e.sound) {
      this.play.leave(() => { if (got.blob) URL.revokeObjectURL(got.url); });
      return this.show(h("audio", { controls: true, autoplay: true, src: got.url }));
    }
    const v = clipVideo(this.play, got, () => this.m.fetch(e), this.say, l => { this.got = l; this.changed(); }), sub = this.play;
    v.addEventListener("ended", () => {   // 同一次后面还有几段，接着放
      const next = this.visit(e).all.find(x => x.at > e.at && x.video && !x.sound);
      if (!sub.dead && next) this.playEvent(next);
    });
    v.addEventListener("timeupdate", () => { if (!v.seeking) { this.head = +e.at + v.currentTime * 1000; bus.emit("vhead"); } });
    this.show(v);
  }

  async playSegment(s, offset) {
    const head = s.at + offset;
    this.begin("seg", { seg: s, head, day: fmt.key(new Date(s.at)) });
    if (!s.path) {   // 手里的列表是之前拉的，可能已经传好了：重新问一次
      await this.loadDay(this.day, true);
      if (this.sc.dead || this.seg !== s) return;
      s = this.seg = this.segments.find(x => x.name === s.name) || s;
    }
    if (!s.path) { this.fail = s.live ? "这一段还在录，最多再等 10 分钟就能看" : "这一段还在往云盘传，等一会儿再点"; return this.changed(); }
    let url = null;
    try { url = await cloud.streamURL(s.path); } catch { /* 下面说 */ }
    if (this.sc.dead || this.seg !== s) return;
    if (!url) { this.fail = "云盘打不开这一段，再点一下试试"; return this.changed(); }
    const sub = this.play = new Scope();
    this.got = { url };
    const v = clipVideo(sub, { url }, async () => {
      try { const b = await cloud.read(s.path); return b && { url: URL.createObjectURL(b), blob: b }; } catch { return null; }
    }, this.say, l => { this.got = l; });
    v.addEventListener("loadedmetadata", () => { const at = this.head - s.at; if (at > 1000) v.currentTime = Math.min(at / 1000, Math.max(0, (v.duration || Infinity) - 1)); });
    v.addEventListener("timeupdate", () => { if (!v.seeking && v.currentTime > 0) { this.head = s.at + v.currentTime * 1000; bus.emit("vhead"); } });
    v.addEventListener("ended", () => {   // 后面紧接着（隔不到 1 分钟）还有就接着放
      const next = this.segments.find(x => x.at > s.at);
      if (!sub.dead && next && next.at - s.end < 60000) this.playSegment(next, 0);
    });
    this.show(v);
  }
  /** 从这个时间开始看。near：离哪一次有人来不到这么久，就放那一次 */
  async playAt(t, near = 0) {
    const day = fmt.key(new Date(t));
    const hit = this.marks(day).filter(e => Math.abs(e.at - t) <= near).sort((a, b) => Math.abs(a.at - t) - Math.abs(b.at - t))[0];
    if (hit) return this.playEvent(hit);
    const s = this.segments.find(x => x.at <= t && t < x.end) || this.segments.find(x => x.at > t && x.at - t < 600000);
    if (s) return this.playSegment(s, Math.max(0, t - s.at));
    this.begin("seg", { seg: { name: "none" }, head: t, day });
    this.fail = this.asking[day] ? "正在找这个时间的录像…" : "这个时间没有录像"; this.changed();
    if (this.asking[day]) { await this.asking[day]; if (!this.sc.dead && this.head === t && this.seg && this.seg.name === "none") this.playAt(t, near); }
  }

  get segments() { return (this.recs[this.day] || { segments: [] }).segments; }
  /** 问家里电脑这天录了哪些（只有监控、门铃有全天录像） */
  loadDay(day, force) {
    if (this.d.kind !== "camera") return Promise.resolve();
    const r = this.recs[day];
    if (this.asking[day] || !force && r && (day !== today() || Date.now() - r.loaded < 120000)) return this.asking[day] || Promise.resolve();
    return this.asking[day] = relayCall(this.d.name, "timeline", { day }, 25).then(r => {
      if (!r || r.ok === false) return;
      this.recs[day] = { loaded: Date.now(), segments: (r.segments || []).map(piece).sort((a, b) => a.at - b.at),
        events: (r.events || []).map(o => eventOf({ ...o, video: true, uploaded: o.path || "" })) };
      if (Array.isArray(r.days)) this.days = r.days;
    }).finally(() => { delete this.asking[day]; if (!this.sc.dead) bus.emit("vday"); });
  }
  /** 换一天看：时间条和下面的列表换过去，画面等点了再换 */
  openDay(day) {
    if (this.mode !== "live") { this.begin("live", {}); this.hold("full"); }
    this.day = day; this.changed();
    this.loadDay(day); this.m.back(+dayStart(day));
  }
  /** 这天有人来、有动静的，新的在前。时间轴上多出来的（列表里没有的）也算 */
  marks(day) {
    const from = +dayStart(day), to = from + 86400000, list = this.m.events.filter(e => e.at >= from && e.at < to);
    for (const e of (this.recs[day] || { events: [] }).events) if (!list.some(x => x.name === e.name || Math.abs(x.at - e.at) < 3000)) list.push(e);
    return list.sort((a, b) => b.at - a.at);
  }
  /** 这一段属于哪一次 */
  visit(e) { return visitsOf(this.d, this.marks(fmt.key(e.at))).find(v => v.all.some(x => x.name === e.name)) || { d: this.d, e, all: [e], from: +e.at, to: +e.at + e.dur }; }
  /** 删掉这一次：几段一起删 */
  async remove() {
    const e = this.e, all = e ? this.visit(e).all : [], n = all.length;
    if (!e || !await confirmBox(n > 1 ? `删掉这一次的 ${n} 段？` : "删掉这段？", this.d.kind === "camera" ? "会挪进云盘的回收站，30 天内能找回来。" : "会从那台手机上删掉，找不回来。", "删掉")) return;
    for (const x of all) {
      const r = await this.m.del(x);
      if (!isOK(r)) return toast(this.m.note || "没删掉");
      for (const k in this.recs) this.recs[k].events = this.recs[k].events.filter(y => y.name !== x.name);
    }
    toast("删掉了"); if (this.e === e && !this.sc.dead) this.live();
  }
  keep() {
    const g = this.got, e = this.e;
    if (!g) return toast("还没取到，等一下再点");
    const name = `${this.d.name}-${fmt.key(new Date(this.head))}-${fmt.hms(new Date(e ? +e.at : this.seg.at)).replace(/:/g, "")}.${e && e.sound ? "wav" : "mp4"}`;
    sheet("存下来", () => [h("p", { class: "note" }, e ? `${fmt.day(e.at)} ${fmt.hm(e.at)}，${what(e, this.d)}` : `${fmt.day(new Date(this.seg.at))} ${fmt.hm(new Date(this.seg.at))} 开始的一段`), saveRow(g.url, name, g.blob)], { cls: "small" });
  }
}

/** 画面。实时的画布、上次的画面、录像、上面的字和按钮叠在一起。buttons(vw) 给画面上的按钮 */
function stage(vw, buttons) {
  const { sc, d, p } = vw, n = d.name, host = h("div", { class: "stage" });
  host.append(snapImage(sc, n), vw.box, sc.region(["live:" + n, "blip", "vw", "mon"], () => {
    const live = vw.mode === "live";
    host.classList.toggle("on", live && p.hasFrame); host.classList.toggle("past", !live);
    if (!live) return [
      !vw.playing && vw.e && vw.e.thumb && h("img", { class: "snap", src: jpg(vw.e.thumb), alt: "" }),
      !vw.playing && h("div", { class: "stage-note" + (vw.e && vw.e.thumb ? " light" : "") }, vw.fail ? h("p", {}, vw.fail) : [spin(), h("p", {}, vw.m.note || "正在取录像…")]),
      vw.playing && vw.note && h("span", { class: "pill mid" }, vw.note), buttons && buttons(vw)];
    return [
      !p.hasFrame && h("div", { class: "stage-note" }, p.running ? spin() : icon("video"), h("p", {}, p.note || (p.running ? "正在连…" : "没在播")),
        !p.running && btn("再试一次", () => hub.start(n), "glass")),
      blip.name === n && blip.text && h("span", { class: "pill mid" }, blip.text),
      p.soundBlocked && p.hasFrame && !p.muted && h("span", { class: "pill mid low" }, "点一下画面就有声音"),
      buttons && buttons(vw)];
  }, "stage-over"));
  p.mount(host);
  return host;
}

// ───────────────────────── 一天的时间条 ─────────────────────────

/** 针不动，条子左右拖，停在哪儿就从哪儿看。浅蓝 = 有录像，深蓝 = 有人来，中蓝 = 有动静 */
function ribbon(vw, { hour = 48, bar = 30, at: needleAt = 0.73 } = {}) {
  const { sc } = vw, HOUR = 3600000;
  const inner = h("div", { class: "rb-in" }), label = h("b", { class: "rb-at" }), needle = h("i", { class: "rb-needle" });
  const scr = h("div", { class: "rb-scroll", tabindex: "0", role: "slider", "aria-label": "一天的时间条，左右拖，停在哪儿就从哪儿看", "aria-valuemin": "0", "aria-valuemax": "1440" }, inner);
  const el = h("div", { class: "rb", style: `--bar:${bar}px` }, scr, needle, label);
  let user = false, from = 0, timer = 0, w = 0, x0 = 0;
  const zero = () => +dayStart(vw.day), isToday = () => vw.day === today(), end = () => isToday() ? Date.now() : zero() + 86400000;
  const px = ms => (ms - zero()) / HOUR * hour, time = () => zero() + scr.scrollLeft / hour * HOUR;

  const atEnd = () => scr.scrollLeft >= scr.scrollWidth - scr.clientWidth - 2;   // 条子的长度是上次画的时候定的，看以前时不跟着变长

  const draw = () => {
    w = scr.clientWidth; if (!w) return;
    x0 = Math.round(w * needleAt); needle.style.left = label.style.left = x0 + "px";
    inner.style.width = Math.round(w + px(end())) + "px";
    const at = ms => x0 + px(ms), runs = [];
    for (const s of vw.segments) { const l = runs[runs.length - 1]; if (l && s.at - l.end < 60000) l.end = Math.max(l.end, s.end); else runs.push({ at: s.at, end: s.end }); }
    const marks = vw.marks(vw.day);
    inner.replaceChildren(h("i", { class: "rb-track", style: `left:${x0}px;width:${24 * hour}px` }),
      ...runs.map(r => h("i", { class: "rb-rec", style: `left:${at(r.at)}px;width:${Math.max(3, px(Math.min(r.end, end())) - px(r.at))}px` })),
      ...marks.filter(e => !isPerson(e)).concat(marks.filter(isPerson)).map(e => { const i = h("i", { class: "rb-ev" + (isPerson(e) ? " man" : "") + (vw.e && vw.e.name === e.name ? " on" : ""), style: `left:${at(+e.at)}px` }); i.ev = e; return i; }),
      ...Array.from({ length: 13 }, (_, i) => h("span", { style: `left:${x0 + i * 2 * hour}px` }, `${i * 2}:00`)));
    place(false);
  };
  const name = () => {
    const live = vw.mode === "live", t = user ? time() : vw.head;
    label.textContent = !user && live ? isToday() ? "现在" : fmt.day(dayStart(vw.day)) : fmt.hm(new Date(t));
    scr.setAttribute("aria-valuenow", String(Math.round((user || !live ? t - zero() : end() - zero()) / 60000)));
    scr.setAttribute("aria-valuetext", label.textContent);
  };
  /** 看别的日子还没点哪一段时，先停在那天最后一次有事的地方 */
  const rest = () => { const l = vw.marks(vw.day)[0], s = vw.segments[vw.segments.length - 1]; return l ? +l.at : s ? s.end : end(); };
  const place = smooth => {
    if (user || !w) return;
    name();
    const x = px(vw.mode !== "live" ? vw.head : isToday() ? end() : rest());
    if (Math.abs(scr.scrollLeft - x) > 0.5) scr.scrollTo({ left: x, behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto" });
  };

  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (holding) return settle();
      user = false;
      if (Math.abs(scr.scrollLeft - from) < 2) return place(false);
      const t = time();
      if (isToday() && (t > end() - 90000 || atEnd())) vw.live(); else vw.playAt(t, 3 / hour * HOUR);
    }, 260);
  };
  let holding = false, drag = null;
  const start = () => { if (!user) from = scr.scrollLeft; user = true; };
  scr.addEventListener("touchstart", () => { holding = true; start(); }, { passive: true });
  for (const t of ["touchend", "touchcancel"]) scr.addEventListener(t, () => { holding = false; settle(); }, { passive: true });
  scr.addEventListener("wheel", e => {
    start();
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { e.preventDefault(); scr.scrollLeft += e.deltaY; }
    settle();
  }, { passive: false });
  scr.addEventListener("scroll", () => { if (user) { name(); settle(); } }, { passive: true });
  scr.addEventListener("keydown", e => {
    const by = { ArrowLeft: -5, ArrowRight: 5, PageUp: -60, PageDown: 60 }[e.key];
    if (!by) return;
    e.preventDefault(); start(); scr.scrollLeft += by / 60 * hour; name(); settle();
  });
  // 鼠标：按住拖；没拖动就是点
  scr.addEventListener("pointerdown", e => { if (e.pointerType === "mouse" && !e.button) { drag = { x: e.clientX, left: scr.scrollLeft, moved: false }; } });
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", drop);
  sc.leave(() => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", drop); clearTimeout(timer); });
  function move(e) {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 4) return;
    if (!drag.moved) { drag.moved = true; holding = true; start(); el.classList.add("drag"); }
    scr.scrollLeft = drag.left - dx;
  }
  function drop() { if (!drag) return; const m = drag.moved; drag = null; holding = false; el.classList.remove("drag"); if (m) { el.moved = Date.now(); settle(); } }
  scr.addEventListener("click", e => {
    if (Date.now() - (el.moved || 0) < 80) return;
    clearTimeout(timer); user = false;
    if (e.target.ev) return vw.playEvent(e.target.ev);
    const t = zero() + (e.clientX - scr.getBoundingClientRect().left + scr.scrollLeft - x0) / hour * HOUR;
    if (t < zero()) return;
    if (isToday() && t > end() - 90000) vw.live(); else vw.playAt(t, 8 / hour * HOUR);
  });

  let key = "";
  sc.on(["vw", "vday", "mon"], () => {
    const k = [vw.day, vw.e && vw.e.name, vw.segments.length, vw.marks(vw.day).map(e => e.name + isPerson(e)).join()].join("|");
    if (k !== key) { const first = !key; key = k; const same = el.day === vw.day; el.day = vw.day; if (user) return; const x = scr.scrollLeft; draw(); if (same && !first) { scr.scrollLeft = x; place(true); } } else place(true);
  });
  sc.on(["vhead"], () => place(false));
  sc.every(20000, () => { if (vw.mode === "live" && isToday() && !user) draw(); });
  const ro = new ResizeObserver(() => { if (scr.clientWidth !== w) draw(); });
  ro.observe(scr); sc.leave(() => ro.disconnect());
  return el;
}

/** 选哪一天：最近 28 天，左右滑。dots = 有人来过的日子 */
function dayStrip(sel, dots, pick) {
  const el = h("div", { class: "days", role: "group", "aria-label": "哪一天" });
  const d = new Date(); d.setDate(d.getDate() - 27);
  for (let i = 0; i < 28; i++, d.setDate(d.getDate() + 1)) {
    const k = fmt.key(d), on = k === sel;
    el.append(h("button", { type: "button", class: on ? "on" : "", "aria-pressed": String(on), "aria-label": fmt.dayTitle(d) + (dots.has(k) ? "，有人来过" : ""), onclick: () => pick(k) },
      h("small", {}, "日一二三四五六"[d.getDay()]), h("b", {}, d.getDate()), h("i", { class: dots.has(k) ? "dot-on" : "" })));
  }
  requestAnimationFrame(() => { const on = $(".on", el); el.scrollLeft = on ? on.offsetLeft - el.clientWidth + on.offsetWidth * 1.2 : el.scrollWidth; });
  return el;
}

// ───────────────────────── 方向盘、按住说话 ─────────────────────────

function dpad(g, cls = "") {
  const b = (x, y, cls, ic, t) => h("button", { type: "button", class: cls, "aria-label": t, title: t, onclick: () => g.tap(x, y) }, icon(ic));
  const keys = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
  return h("div", { class: "dpad " + cls, role: "group", "aria-label": "转镜头", onkeydown: e => {
    if (keys[e.key]) { e.preventDefault(); if (!e.repeat) g.tap(...keys[e.key]); }
  } }, b(0, 1, "up", "chevron-up", "往上"), b(-1, 0, "left", "chevron-left", "往左"), b(1, 0, "right", "chevron-right", "往右"), b(0, -1, "down", "chevron-down", "往下"), h("i", {}));
}
const STEPS = Object.entries(GIMBAL_STEPS).map(([k, v]) => [k, v[0]]);
const stepSeg = (sc, cls) => sc.region(["prefs"], () => seg(STEPS, pref.get("gimbalStep", "small"), v => pref.set("gimbalStep", v), { name: "一下转多少", cls }));

/** 按住说话（前门门铃）。一个页面只建一个，重画时搬来搬去用同一个 */
function talkButton(sc, d, cls = "") {
  const n = d.name, text = h("span", {}, "按住说话"), bar = h("i", {});
  const b = h("button", { type: "button", class: "talk " + cls, "aria-label": "按住说话", oncontextmenu: e => e.preventDefault() }, icon("mic"), text, bar);
  const start = () => talk.start(n), stop = () => talk.stop();
  b.addEventListener("pointerdown", e => { if (e.button) return; try { b.setPointerCapture(e.pointerId); } catch { /* */ } start(); });
  for (const t of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) b.addEventListener(t, stop);
  b.addEventListener("keydown", e => { if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); start(); } });
  b.addEventListener("keyup", stop);
  let was = talk.phase;
  const show = () => {
    b.classList.toggle("on", talk.phase === "talking"); b.classList.toggle("wait", talk.phase === "connecting");
    text.textContent = { idle: "按住说话", connecting: "正在接通…", talking: "松手结束" }[talk.phase];
    if (was !== "idle" && talk.phase === "idle" && talk.note && talk.dev === n) toast(talk.note);
    was = talk.phase;
  };
  sc.on(["talk"], show); show();
  sc.on(["talkLevel"], () => { bar.style.transform = `scale(${1 + talk.level * 0.5})`; });
  sc.leave(stop);
  return b;
}

// ───────────────────────── 有人来的卡片 ─────────────────────────

/** 有动静那一刻的图。给的是云盘路径就去取；没有图就用录像里的一帧；都没有才画个图标 */
function evPic(e, extra) {
  const el = h("span", { class: "ev-pic" }), none = h("span", { class: "no" }, icon(e.sound ? "audio-lines" : "image"));
  const later = () => { el.prepend(none); if (e.pic || e.video && !e.sound && e.uploaded) whenSeen(el, () => findPic(e).then(x => { if (x) none.replaceWith(x); }).catch(() => {})); };
  if (e.thumb) { const i = h("img", { src: jpg(e.thumb), alt: "", loading: "lazy" }); i.addEventListener("error", () => { i.remove(); later(); }); el.prepend(i); } else later();
  if (extra) el.append(extra);
  return el;
}
const seen = new IntersectionObserver(l => { for (const x of l) if (x.isIntersecting) { seen.unobserve(x.target); const f = x.target.onseen; x.target.onseen = null; if (f) f(); } }, { rootMargin: "120px" });
const whenSeen = (el, f) => { el.onseen = f; seen.observe(el); };
const picURL = new Map();   // 取过的小图，换页回来不用再取
let picLine = [Promise.resolve(), Promise.resolve()], picTurn = 0;   // 一次最多取两张，不和直播抢网
function findPic(e) {
  const k = picTurn++ % 2, run = async () => {
    if (e.pic) {
      if (!picURL.has(e.pic)) { const b = await cloud.read(e.pic).catch(() => null); picURL.set(e.pic, b ? URL.createObjectURL(b) : ""); }
      if (picURL.get(e.pic)) return h("img", { src: picURL.get(e.pic), alt: "" });
    }
    if (!e.video || !e.uploaded) return null;
    const url = await cloud.streamURL(e.uploaded);
    if (!url) return null;
    const v = h("video", { preload: "metadata", playsinline: true, tabindex: "-1", "aria-hidden": "true", src: url + "#t=1" });
    v.muted = true;
    return new Promise(ok => { v.addEventListener("loadeddata", () => ok(v), { once: true }); v.addEventListener("error", () => ok(null), { once: true }); setTimeout(() => ok(null), 15000); });
  };
  return picLine[k] = picLine[k].then(run, run);
}
const isOn = (v, vw) => !!vw.e && v.d.name === vw.d.name && v.all.some(e => e.name === vw.e.name);
/** 小卡片：一次来访一张。who：写上是哪台 */
const evCard = (v, { who, on, run, cls = "" } = {}) => h("button", { type: "button", class: `evc ${cls}` + (on ? " on" : ""), onclick: run, "aria-pressed": on === undefined ? undefined : String(!!on) },
  evPic(v.e, (v.e.video || v.e.sound) && h("span", { class: "len" }, icon("play", "solid"), v.all.length > 1 ? v.all.length + " 段" : howLong(v.e.dur))),
  h("span", { class: "evc-t" }, h("b", {}, fmt.hm(new Date(v.from))), h("span", {}, (who ? devices.title(v.d.name) : "") + what(v.e, v.d))));
/** 大图卡片（动态里人来过） */
const evBig = (v, run) => h("button", { type: "button", class: "evb", onclick: run }, evPic(v.e),
  h("span", { class: "evb-t" }, h("b", {}, fmt.hm(new Date(v.from))), h("span", {}, devices.title(v.d.name) + what(v.e, v.d) + (v.to - v.from > 300000 ? "，到 " + fmt.hm(new Date(v.to)) : ""))),
  (v.e.video || v.e.sound) && h("span", { class: "evb-p" }, icon("play", "solid"), v.all.length > 1 ? v.all.length + " 段" : howLong(v.e.dur) || "看录像"));
/** 收起来的「别的动静」：点一下才列出来 */
const foldBtn = (n, open, run) => btn([open ? "收起别的动静" : `别的动静 ${n} 次`, icon(open ? "chevron-up" : "chevron-down")], run, "block soft fold", { "aria-expanded": String(open) });
/** 「来人 2 次，动静 3 次」，按次数算，不按段数 */
const sum = vs => { const l = vs.map(v => v.e), m = l.filter(isPerson).length; return [m && `来人 ${m} 次`, l.length - m && `动静 ${l.length - m} 次`].filter(Boolean).join("，"); };

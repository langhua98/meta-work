// 小橘云控网页版 · 设备页和它下面的几页：全屏实时、录像回放、移动侦测、门口记录、侦测区域。
"use strict";

const hasVideo = d => d.kind !== "computer";
const feat = (n, a) => (cams.of(n).state.features || []).includes(a);
const href = (...parts) => "#/" + parts.map(encodeURIComponent).join("/");
const firstLine = t => String(t || "").split("\n")[0];

/** 上次画面放进 <img>，变了自动换 */
function snapImage(sc, name) {
  const img = h("img", { class: "snap", alt: "", hidden: true });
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
  toast("截图存好了，「事件」里也有一张");
}
/** 喇叭按钮：没开声音就开，开着就静音 / 取消静音 */
function toggleSound(d) {
  const p = hub.player(d.name);
  if (p.withAudio) return p.setMuted(!p.muted);
  p.setMuted(false); pref.set("sound", true); hub.setSound(d.name, true);
}
const soundIcon = p => p.withAudio && !p.muted ? "volume-2" : "volume-x";
const soundTitle = p => !p.withAudio ? "开声音" : p.muted ? "打开声音" : "静音";

/** 监控夜视 / 门铃补光灯 / 手机手电。回 ok 才算 */
async function toggleTorch(d) {
  const on = !devices.st(d.name).torch;
  if (control.isPending("torch", d.name)) return;
  const r = await control.send("torch", d.name, { on }, cams.bell(d.name) ? 30 : 90);
  if (!isOK(r)) return;
  devices.set(d.name, { torch: on });
  showBlip(d.name, r);
}

// ───────────────────────── 设备页 ─────────────────────────

function devicePage(sc, name) {
  const d = devices.get(name);
  if (!d) return null;
  const cam = d.kind === "camera", c = cams.of(name);
  if (cam) (async () => {
    if (!c.at || Date.now() - c.at > 60000) { c.at = Date.now(); await cams.load(name); }
    if (!sc.dead) gimbal.probe(name);
  })();
  const left = [hasVideo(d) && deviceStage(sc, d), hasVideo(d) && cam && gimbalPad(sc, d), cam && talkButton(sc, d), statsRow(sc, d)];
  const right = [
    sc.region(["cam", "pending", "status", "prefs"], () => controls(d)),
    cam && sc.region(["cam"], () => [cams.has(name, "brightness") && cameraImage(d), feat(name, "settings") && bellSettings(d)]),
    sc.region(["cam", "pending"], () => features(d)),
    sc.region(["events"], () => {
      const all = events.of(name);
      return section("最近", [all.length ? all.slice(0, 4).map(e => eventRow(e)) : h("p", { class: "note pad" }, "还没有记录"),
        all.length > 4 && h("a", { class: "line tap", href: href("events", name) }, h("span", { class: "grow accent" }, "全部记录"), icon("chevron-right", "faint"))]);
    }),
  ];
  return { title: devices.title(name), parent: "#/", body: h("div", { class: hasVideo(d) ? "cols" : "" }, h("div", { class: "col-a" }, left), h("div", { class: "col-b" }, right)),
    actions: [iconBtn("ellipsis", "更多", () => deviceMenu(d))] };
}
function deviceMenu(d, extra = []) {
  menu(devices.title(d.name), [...extra,
    ["检查状态", "refresh-cw", () => control.send("info", d.name, {}, 25)],
    ["编辑", "pencil", () => deviceEditor(d)],
    ["从控制台删除", "trash-2", async () => {
      if (await confirmBox(`从控制台删掉「${devices.title(d.name)}」？`, "只是从这个网页里删掉，那台设备上什么都不会变。", "删除")) {
        devices.remove(d.name); go("#/");
      }
    }, true]]);
}

function deviceStage(sc, d) {
  const n = d.name, p = hub.player(n), host = h("div", { class: "stage" });
  host.append(snapImage(sc, n), sc.region(["live:" + n, "blip"], () => {
    host.classList.toggle("on", p.hasFrame);
    return [
      p.hasFrame && h("span", { class: "pill live" }, "实时"),
      !p.hasFrame && h("div", { class: "stage-note" }, p.running ? spin() : icon("video"),
        h("p", {}, p.note || (p.running ? "连接中…" : "没在播")),
        !p.running && btn("再试一次", () => hub.start(n), "glass")),
      blip.name === n && blip.text && h("span", { class: "pill mid" }, blip.text),
      p.soundBlocked && p.hasFrame && !p.muted && h("span", { class: "pill mid low" }, "点一下画面就有声音"),
      h("div", { class: "stage-btns" },
        iconBtn(soundIcon(p), soundTitle(p), () => toggleSound(d), "glass round"),
        iconBtn("camera", "截图", () => capture(d), "glass round"),
        iconBtn("expand", "全屏看", () => openLive(d), "glass round")),
    ];
  }, "stage-over"));
  hub.acquire(d, "full"); sc.leave(() => hub.release(d, "full"));
  p.mount(host);
  return host;
}

function statsRow(sc, d) {
  const cell = (t, v, cls = "") => h("div", {}, h("small", {}, t), h("b", { class: cls }, v));
  const el = sc.region(["status", "pending", "live:" + d.name], () => {
    const s = devices.st(d.name), p = devices.presence(d.name), ask = control.isPending("info", d.name);
    return [cell("状态", ask ? "检查中" : p.label, ask ? "" : "c-" + p.color),
      cell(s.charging ? "电量 · 充电中" : "电量", s.battery === undefined ? "—" : s.battery + "%", devices.low(d.name) ? "c-red" : ""),
      cell("上次回应", hub.player(d.name).hasFrame ? "刚刚" : s.seen ? fmt.ago(s.seen) : "—")];
  }, "card stats");
  sc.every(30000, el.redraw);
  return el;
}

/** 控制中心那样的圆按钮 */
const tile = (title, ic, run, { on = false, color = "blue", busy = false } = {}) =>
  h("button", { type: "button", class: "tile" + (on ? " on c-" + color : ""), "aria-pressed": on ? "true" : undefined, onclick: run },
    h("span", { class: "disc" }, busy ? spin() : icon(ic)), title);

function controls(d) {
  const n = d.name, cam = d.kind === "camera", c = cams.of(n), st = devices.st(n), bell = cams.bell(n), secs = pref.get("secs", 5);
  const pend = a => control.isPending(a, n), set = k => c.busy.has(k);
  const send = (a, extra, wait) => () => control.send(a, n, extra, wait);
  const make = {
    photo: () => tile("拍照", "camera", send("photo", { lens: "back" }), { busy: pend("photo") }),
    front: () => tile("前摄", "switch-camera", send("photo", { lens: "front" })),
    audio: () => tile(`录音 ${secs} 秒`, "mic", send("audio", { seconds: secs }), { busy: pend("audio") }),
    ring: () => tile(`响铃 ${secs} 秒`, "bell", send("ring", { seconds: secs }), { busy: pend("ring") }),
    torch: () => {
      const [t, ic, color] = bell ? ["补光灯", st.torch ? "lightbulb" : "lightbulb-off", "yellow"]
        : cam ? ["夜视", "moon-star", "indigo"] : ["手电", st.torch ? "flashlight" : "flashlight-off", "yellow"];
      return tile(t, ic, () => toggleTorch(d), { on: !!st.torch, color, busy: pend("torch") });
    },
    led: () => tile("指示灯", c.state.led ? "lightbulb" : "lightbulb-off", () => cams.set(n, { led: !c.state.led }, "led", { led: !c.state.led }),
      { on: !!c.state.led, color: "yellow", busy: set("led") }),
    flip: () => tile("上下翻转", "flip-vertical-2", async () => {
      // 翻转是切一下（一直发 true）；门铃读得到现在翻没翻，监控读不到
      const r = await cams.set(n, { flip: true }, "flip", typeof c.state.flip === "boolean" ? { flip: !c.state.flip } : {});
      if (r && r.ok === true) showBlip(n, r);
    }, { on: c.state.flip === true, busy: set("flip") }),
    quality: () => tile(c.state.hd ? "高清" : "标清", "tv", async () => {
      const r = await cams.set(n, { hd: !c.state.hd }, "hd", { hd: !c.state.hd });
      if (r && r.ok === true) showBlip(n, r);
    }, { on: !!c.state.hd, busy: set("hd") }),
    mirror: () => tile("左右镜像", "flip-horizontal-2", () => cams.set(n, { mirror: true }, "mirror"), { busy: set("mirror") }),
    synctime: () => tile("对时", "history", () => cams.set(n, { sync_time: true }, "sync"), { busy: set("sync") }),
    location: () => tile("定位", "map-pin", send("location"), { busy: pend("location") }),
    vibrate: () => tile("震动", "vibrate", send("vibrate", { ms: 800 }), { busy: pend("vibrate") }),
    info: () => tile("信息", "info", send("info", {}, 25), { busy: pend("info") }),
    update: () => tile("更新", "circle-arrow-down", send("update", {}, 300), { busy: pend("update") }),
  };
  const acts = KINDS[d.kind].actions.filter(a => !cam || cams.has(n, a) || ["torch", "info"].includes(a) && !c.state.features);
  return section("控制", [h("div", { class: "tiles" }, acts.map(a => make[a]())),
    acts.includes("audio") && h("div", { class: "line" }, h("span", { class: "grow" }, "时长"),
      seg([[5, "5 秒"], [10, "10 秒"], [30, "30 秒"], [60, "60 秒"]], secs, v => pref.set("secs", v), { name: "时长" }))],
  cam && (c.state.note || "监控通过家里电脑上的桥接程序控制。夜视红外没人看 60 秒会自动关，省电。翻转、镜像是切换，点一下变一次。对时 = 把家里电脑的时间写进监控（桥接每 6 小时也会自动对一次）。"));
}

function cameraImage(d) {
  const n = d.name, c = cams.of(n);
  const s = (t, k) => slider(t, c.state[k] ?? 50, v => cams.set(n, { [k]: v }, k, { [k]: v }), { busy: c.busy.has(k) });
  return section("画面", [s("亮度", cams.brightKey(n)), s("对比度", "contrast")],
    c.loaded ? "松手就发给监控。默认都是 50。" : "正在读监控现在的设置…（读不到就先显示 50）");
}

function bellSettings(d) {
  const n = d.name, c = cams.of(n), st = c.state;
  const set = (k, v) => cams.set(n, { [k]: v }, k, { [k]: v });
  const flag = (t, k) => onOff(t, st[k], v => set(k, v), { busy: c.busy.has(k) });
  const bar = (t, k, o = {}) => slider(t, st[k], v => set(k, v), { busy: c.busy.has(k), ...o });
  return section("门铃设置", [
    flag("人体侦测", "human_detect"), flag("移动侦测", "motion"), bar("侦测灵敏度", "motion_sens"),
    h("a", { class: "line tap", href: href("d", n, "zones") }, h("span", { class: "grow" }, "侦测区域"), c.busy.has("zones") && spin(),
      h("span", { class: "muted" }, st.zones ? (st.zones.length ? `${st.zones.length} 个框` : "整个画面") : "未知"), icon("chevron-right", "faint")),
    bar("门铃音量", "ring_volume"), bar("门口收音音量", "mic_gain", { max: 200, unit: "%", fallback: 100 }),
    flag("彩色夜视", "color_night"), flag("人形追踪", "track"), flag("追完回原位", "guard"),
  ], c.reply || "人体侦测是总开关，关了不侦测有人来（按门铃不受影响）。追完回原位 = 追踪停下约 10 秒后云台转回原来的位置。门口收音音量是家里电脑转发声音时放大 / 调小（100% = 原样），马上生效。门铃睡着时改的设置下次叫醒自动生效。");
}

function features(d) {
  const n = d.name, cam = d.kind === "camera", bell = cams.bell(n), to = p => () => go(href("d", n, p));
  const rows = [
    cam && bell && feature("门口记录", "有人来时的截图和录像", "door-open", "blue", to("door")),
    (d.kind === "android" || cam && (!bell || cams.has(n, "record"))) && feature("录像回放",
      cam ? (bell ? "有人来录的、全天录像" : "家里电脑录的") : "移动侦测录的，按时间看", "film", "red", to("playback")),
    d.kind === "android" && feature("移动侦测", "开关、灵敏度、区域、提醒", "footprints", "orange", to("monitor")),
    d.kind === "iphone" && feature("云台", "大疆 OM：转动、回中", "move-3d", "purple", () => gimbalSheet(d)),
    d.kind === "android" && feature("查更新", "只看有没有新版本，不装", "refresh-cw", "teal", () => control.send("update", n, { check: true }, 60), control.isPending("update", n)),
    d.kind === "android" && feature("模型测速", "大约 1 分钟", "gauge", "green", () => control.send("bench", n, {}, 180), control.isPending("bench", n)),
  ].filter(Boolean);
  return rows.length ? section("功能", rows) : [];
}

// ───────────────────────── 云台、对讲 ─────────────────────────

function dpad(g) {
  const b = (x, y, cls, ic, t) => h("button", { type: "button", class: cls, "aria-label": t, title: t, onclick: () => g.tap(x, y) }, icon(ic));
  const keys = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
  return h("div", { class: "dpad", role: "group", "aria-label": "云台方向", onkeydown: e => {
    if (keys[e.key]) { e.preventDefault(); if (!e.repeat) g.tap(...keys[e.key]); }
  } }, b(0, 1, "up", "chevron-up", "往上"), b(-1, 0, "left", "chevron-left", "往左"), b(1, 0, "right", "chevron-right", "往右"), b(0, -1, "down", "chevron-down", "往下"));
}
const stepSeg = sc => sc.region(["prefs"], () => seg(Object.entries(GIMBAL_STEPS).map(([k, v]) => [k, v[0]]), pref.get("gimbalStep", "small"),
  v => pref.set("gimbalStep", v), { name: "一下转多少" }));

/** 门铃画面下面的方向键：桥接说能转才有 */
function gimbalPad(sc, d) {
  const g = Gimbal.of(d);
  const box = h("div", { class: "card gimbal" }, dpad(g), h("div", { class: "gimbal-side" },
    h("small", { class: "muted" }, "点一下转一小步，不点就停"), stepSeg(sc),
    sc.region(["gimbal"], () => [g.busy ? h("p", { class: "note" }, spin(), " 转动中…") : g.note && h("p", { class: "note" }, firstLine(g.note)),
      btn("自检", async () => {
        if (await confirmBox("云台自检？", "门铃会自己上下左右转一圈，大约 1 分钟，这会儿别按方向键。", "开始自检", false)) g.run("selfcheck", 60);
      }, "small", { disabled: g.busy })])));
  const show = () => { box.hidden = gimbal.can(d.name) !== true; };
  sc.on(["cam"], show); show();
  return box;
}
/** iPhone 上的大疆 OM */
function gimbalSheet(d) {
  const g = Gimbal.of(d);
  sheet("云台 · " + devices.title(d.name), sc => [
    h("div", { class: "gimbal" }, dpad(g), h("div", { class: "gimbal-side" }, h("small", { class: "muted" }, "点一下转一小步，不点就停"), stepSeg(sc))),
    sc.region(["gimbal"], () => [
      h("div", { class: "row" }, [["回中", "center"], ["连接", "connect"], ["状态", "status"]].map(([t, a]) => btn(t, () => g.run(a), "", { disabled: g.doing > 0 })),
        btn("停", () => g.run("stop"), "danger")),
      g.busy ? h("p", { class: "note" }, spin(), " 等对方回话…") : g.note && h("p", { class: "note pre" }, g.note)]),
    h("p", { class: "foot" }, "大疆 OM 手持云台，要那台 iPhone 上的小橘遥控开着、云台连着。连不上先点「连接」。"),
  ]);
}

/** 按住说话（前门门铃） */
function talkButton(sc, d) {
  const n = d.name, text = h("span", {}, "按住说话"), bar = h("i", {}), note = h("p", { class: "note" });
  const b = h("button", { type: "button", class: "talk", oncontextmenu: e => e.preventDefault() }, icon("mic"), text, bar);
  const start = () => talk.start(n), stop = () => talk.stop();
  b.addEventListener("pointerdown", e => { if (e.button) return; try { b.setPointerCapture(e.pointerId); } catch { /* */ } start(); });
  for (const t of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) b.addEventListener(t, stop);
  b.addEventListener("keydown", e => { if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); start(); } });
  b.addEventListener("keyup", stop);
  const box = h("div", { class: "card pad" }, b, note);
  const show = () => {
    box.hidden = !feat(n, "talk");
    b.classList.toggle("on", talk.phase === "talking");
    text.textContent = { idle: "按住说话", connecting: "正在接通…", talking: "正在说话，松手结束" }[talk.phase];
    note.textContent = talk.phase === "idle" ? talk.note : "";
  };
  sc.on(["cam", "talk"], show); show();
  sc.on(["talkLevel"], () => { bar.style.transform = `scaleX(${talk.level})`; });
  sc.leave(stop);
  return box;
}

// ───────────────────────── 全屏实时 ─────────────────────────

function openLive(d) {
  // 全屏、横屏都要在点击里请求；iPhone 的浏览器不支持网页全屏，那就铺满网页
  const root = document.documentElement;
  if (root.requestFullscreen) root.requestFullscreen().then(() => { openLive.fs = true; return screen.orientation && screen.orientation.lock && screen.orientation.lock("landscape"); }).catch(() => {});
  go(href("d", d.name, "live"));
}
function livePage(sc, name) {
  const d = devices.get(name);
  if (!d || !hasVideo(d)) return null;
  const p = hub.player(name), cam = d.kind === "camera", topics = ["live:" + name, "status", "prefs", "blip", "pending"];
  const pic = h("div", { class: "lf-pic" }), box = h("div", { class: "lf" }, pic);
  let showStats = pref.get("liveStats", false);

  // 捏合 / 滚轮放大，双击还原
  const z = { k: 1, x: 0, y: 0 }, pts = new Map();
  const apply = () => {
    const mx = box.clientWidth * (z.k - 1) / 2, my = box.clientHeight * (z.k - 1) / 2;
    z.x = Math.max(-mx, Math.min(mx, z.x)); z.y = Math.max(-my, Math.min(my, z.y));
    pic.style.transform = `translate(${z.x}px,${z.y}px) scale(${z.k})`;
  };
  const scaleTo = k => { k = Math.max(1, Math.min(6, k)); z.x *= k / z.k; z.y *= k / z.k; z.k = k; if (k === 1) z.x = z.y = 0; apply(); };
  const spread = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  let moved = false, last = 0;
  pic.addEventListener("pointerdown", e => { pic.setPointerCapture(e.pointerId); if (!pts.size) moved = false; pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); });
  pic.addEventListener("pointermove", e => {
    const q = pts.get(e.pointerId);
    if (!q) return wake();
    const dx = e.clientX - q.x, dy = e.clientY - q.y, before = pts.size === 2 ? spread() : 0;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2 && before) { moved = true; scaleTo(z.k * spread() / before); }
    else if (z.k > 1 && (moved || Math.hypot(dx, dy) > 2)) { moved = true; z.x += dx; z.y += dy; apply(); }
  });
  pic.addEventListener("pointercancel", e => pts.delete(e.pointerId));
  pic.addEventListener("pointerup", e => {
    pts.delete(e.pointerId);
    if (moved) return;
    const now = Date.now();
    if (now - last < 300) { last = 0; scaleTo(z.k > 1 ? 1 : 2); } else { last = now; if (box.classList.contains("idle")) wake(); else if (e.pointerType !== "mouse") box.classList.add("idle"); }
  });
  pic.addEventListener("wheel", e => { e.preventDefault(); scaleTo(z.k * Math.exp(-e.deltaY / 300)); }, { passive: false });
  // 4 秒不碰，按钮自己收起来
  let t = 0;
  const wake = () => { box.classList.remove("idle"); clearTimeout(t); t = setTimeout(() => { if (p.hasFrame && !$("dialog[open]")) box.classList.add("idle"); }, 4000); };
  sc.leave(() => clearTimeout(t));
  box.addEventListener("pointerdown", e => { if (!pic.contains(e.target)) wake(); });
  const key = e => { if (e.key === "Escape" && !$("dialog[open]")) back(); else wake(); };
  document.addEventListener("keydown", key); sc.leave(() => document.removeEventListener("keydown", key));

  const torch = async () => {
    if (cam) return toggleTorch(d);
    const on = !devices.st(name).torch;   // 手机的手电：直播占着相机，走直播的调参数
    if (p.running) { devices.set(name, { torch: on }); p.adjust({ torch: on }); } else toggleTorch(d);
  };
  const lens = v => { pref.set("lens", v); if (v === "front") devices.set(name, { torch: false }); p.adjust({ lens: v }); };

  pic.append(snapImage(sc, name));
  box.append(
    sc.region(topics, () => {
      pic.classList.toggle("on", p.hasFrame);
      return [!p.hasFrame && h("div", { class: "stage-note" }, p.running ? spin() : icon("video"), h("p", {}, p.note || "连接中…"),
        !p.running && btn("再试一次", () => hub.start(name), "glass")),
      (p.tip || blip.name === name && blip.text) && h("span", { class: "pill mid" }, p.tip || blip.text)];
    }, "lf-mid"),
    h("div", { class: "lf-top" },
      iconBtn("x", "退出全屏", () => back(), "glass round"),
      h("div", { class: "grow" }, h("b", {}, devices.title(name)), sc.region(["live:" + name, "stat:" + name], () => h("small", {}, p.hasFrame ? "实时 " + clock(Date.now() - p.startedAt) : p.running ? "连接中" : "没在播"))),
      iconBtn("chart-column", "看数据", () => { showStats = !showStats; pref.set("liveStats", showStats); bus.emit("live:" + name); }, "glass round")),
    sc.region(["live:" + name, "stat:" + name], () => showStats && h("div", { class: "lf-stats" }, [
      ["线路", p.route || "—"], ["编码", p.codec || "—"], ["画面", p.canvas.width ? `${p.canvas.width}×${p.canvas.height}` : "—"], ["帧率", `${p.fps} 帧/秒`],
      ["码率", p.kbps >= 1000 ? `${(p.kbps / 1000).toFixed(1)} Mbps` : `${p.kbps} kbps`], ["缓冲", p.withAudio ? `${p.delay} 毫秒` : "没开声音"],
    ].map(([a, b]) => h("div", {}, h("span", {}, a), h("b", {}, b))))),
    sc.region(topics, () => {
      const on = !!devices.st(name).torch, bell = cams.bell(name);
      return [
        iconBtn(soundIcon(p), soundTitle(p), () => toggleSound(d), "bar"),
        h("button", { type: "button", class: "bar" + (on ? " lit" : ""), title: bell ? "补光灯" : cam ? "夜视" : "手电", "aria-label": bell ? "补光灯" : cam ? "夜视" : "手电",
          "aria-pressed": String(on), disabled: !cam && pref.get("lens", "back") === "front", onclick: torch },
        control.isPending("torch", name) ? spin() : icon(bell ? "lightbulb" : cam ? "moon-star" : "flashlight")),
        iconBtn("camera", "截图", () => { capture(d); box.classList.remove("flash"); void box.offsetWidth; box.classList.add("flash"); }, "bar big"),
        !cam && iconBtn("switch-camera", "换镜头", () => lens(pref.get("lens", "back") === "back" ? "front" : "back"), "bar"),
        iconBtn("sliders-horizontal", "画面设置", () => liveSettings(d, lens), "bar"),
      ];
    }, "lf-bar"));
  hub.acquire(d, "full"); sc.leave(() => hub.release(d, "full"));
  p.mount(pic); wake();
  sc.leave(() => { if (openLive.fs && document.fullscreenElement) document.exitFullscreen().catch(() => {}); openLive.fs = false; });
  return { title: devices.title(name), parent: href("d", name), overlay: box };
}
const clock = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return s >= 3600 ? `${Math.floor(s / 3600)}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}` : `${p2(Math.floor(s / 60))}:${p2(s % 60)}`; };

function liveSettings(d, lens) {
  const n = d.name, p = hub.player(n);
  const set = (k, v, sent = { [k]: v }) => { pref.set(k, v); p.adjust(sent); };
  sheet("画面设置", sc => sc.region(["prefs", "live:" + n], () => {
    const sound = h("div", { class: "card" }, toggle("声音", livePrefs.sound, v => { pref.set("sound", v); hub.setSound(n, v); }));
    if (d.kind === "camera") return [sound, h("p", { class: "foot" }, "监控的清晰度和帧率是固定的（1280×720，大约 14 帧/秒）。")];
    return [
      p.tip && h("p", { class: "note" }, p.tip),
      section("镜头", h("div", { class: "line" }, seg([["back", "后置"], ["front", "前置"]], pref.get("lens", "back"), lens, { wide: true, name: "镜头" }))),
      section("画面", [
        h("div", { class: "line" }, seg([[320, "流畅"], [480, "标准"], [640, "高清"], [960, "超清"]], pref.get("width", 480), v => set("width", v), { wide: true, name: "清晰度" })),
        slider("画质", pref.get("quality", 50), v => set("quality", v), { min: 20, max: 85 }),
        slider("帧率", pref.get("fps", 10), v => set("fps", v), { min: 1, max: 15, step: 1, unit: " 帧/秒" }),
        slider("亮度", p.exposure ?? 0, v => { p.exposure = v; p.adjust({ exposure: v }); }, { min: -1, max: 1, step: 0.1, show: v => v ? (v > 0 ? "+" : "") + v.toFixed(1) : "自动" }),
        slider("变焦", p.zoom ?? 0, v => { p.zoom = v; p.adjust({ zoom: v }); }, { max: 1, step: 0.05, show: v => Math.round(v * 100) + "%" }),
      ]),
      section("显示", [toggle("上下翻转", pref.get("flip", false), v => set("flip", v)), toggle("印日期时间", pref.get("stamp", true), v => set("stamp", v))]),
      sound,
      h("div", { class: "card" }, toggle("兼容模式（JPEG）", pref.get("compat", false), v => set("compat", v, { codec: v ? "jpeg" : "h264" }))),
      h("p", { class: "foot" }, "声音和画面同步，按网络情况自动缓冲 0.1～0.6 秒，改声音会重新连接。兼容模式费流量、没那么流畅，H.264 画面不对时才用。"),
    ];
  }));
}

// ───────────────────────── 录像回放 ─────────────────────────

const byDay = (list, at) => {
  const out = [];
  for (const e of list) { const t = fmt.dayTitle(at(e)); if (out.length && out[out.length - 1][0] === t) out[out.length - 1][1].push(e); else out.push([t, [e]]); }
  return out;
};
const piece = o => ({ name: o.name || "", at: Number(o.at) || 0, dur: Number(o.dur) || 0, end: (Number(o.at) || 0) + (Number(o.dur) || 0), path: o.path || "", live: !!o.live });
const dayStart = key => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d); };

function playbackPage(sc, name) {
  const d = devices.get(name);
  if (!d) return null;
  const m = new Monitor(name), cam = d.kind === "camera", today = fmt.key(new Date());
  let tab = "events", sel = null, seg_ = null, fail = "", head = 0, play = null, playing = false;
  let rec = { day: today, segments: [], events: [], days: [today] }, recBusy = false, recLoaded = false, recNote = "";
  const draw = () => bus.emit("pb");
  const stop = () => { if (play) play.end(); play = null; playing = false; video.replaceChildren(); };

  // 放：video 单独一层，不跟着重画
  const video = h("div", { class: "pb-video" });
  const status = s => { note = s; draw(); };
  let note = "";
  const mount = (v, sub) => { playing = true; video.replaceChildren(v); v.play().catch(() => {}); draw(); return sub; };

  async function playEvent(e) {
    stop(); seg_ = null; head = 0; sel = e; fail = ""; note = "";
    if (!e.video && !e.sound) { fail = "这段只有截图，没有录像"; return draw(); }
    draw();
    const got = await m.open(e);
    if (sc.dead || sel !== e) { if (got && got.blob) URL.revokeObjectURL(got.url); return; }
    if (!got) { fail = m.note || "打不开这段"; return draw(); }
    play = new Scope();
    if (e.sound) {
      play.leave(() => { if (got.blob) URL.revokeObjectURL(got.url); });
      mount(h("audio", { controls: true, autoplay: true, src: got.url }));
    } else mount(clipVideo(play, got, () => m.fetch(e), status));
  }
  async function playSegment(s, offset) {
    stop(); sel = null; seg_ = s; fail = ""; note = ""; head = s.at + offset; draw();
    if (!s.path) {   // 手里的列表是之前拉的，可能已经传好了：重新问一次
      await loadDay(rec.day);
      if (sc.dead || seg_ !== s) return;
      const now = rec.segments.find(x => x.name === s.name);
      if (now) s = seg_ = now;
    }
    if (!s.path) { fail = s.live ? "这一段还在录，录完（最多 10 分钟）传上云盘就能看" : "这一段还在往云盘传，等一会儿再点"; return draw(); }
    let url = null;
    try { url = await cloud.streamURL(s.path); } catch { /* 下面说 */ }
    if (sc.dead || seg_ !== s) return;
    if (!url) { fail = "云盘打不开这一段，点刷新再试"; return draw(); }
    const sub = play = new Scope();
    const v = clipVideo(sub, { url }, async () => {
      try { const b = await cloud.read(s.path); return b && { url: URL.createObjectURL(b), blob: b }; } catch { return null; }
    }, status);
    v.addEventListener("loadedmetadata", () => { const at = head - s.at; if (at > 1000) v.currentTime = Math.min(at / 1000, Math.max(0, (v.duration || Infinity) - 1)); });
    v.addEventListener("timeupdate", () => { if (!v.seeking && v.currentTime > 0) { head = s.at + v.currentTime * 1000; moveHead(); } });
    v.addEventListener("ended", () => {   // 后面紧接着（隔不到 1 分钟）还有就接着放
      const next = rec.segments.find(x => x.at > s.at);
      if (!sub.dead && next && next.at - s.end < 60000) playSegment(next, 0);
    });
    mount(v);
  }
  function playAt(t) {
    const s = rec.segments.find(x => x.at <= t && t < x.end) || rec.segments.find(x => x.at > t);
    if (s) return playSegment(s, Math.max(0, t - s.at));
    stop(); sel = null; seg_ = { name: "none" }; head = t; fail = "这个时间以后没有全天录像"; draw();
  }
  async function loadDay(day) {
    if (day !== rec.day) rec = { day, segments: [], events: [], days: rec.days };
    recBusy = true; recNote = ""; draw();
    const r = await relayCall(name, "timeline", { day }, 25, s => { recNote = s; });
    recBusy = false; recLoaded = true;
    if (rec.day !== day) return;
    if (r && r.ok === false) recNote = r.text || "拿不到这天的录像";
    if (r && r.ok !== false) {
      const got = r.day || day;
      rec = { day: got, segments: (r.segments || []).map(piece).sort((a, b) => a.at - b.at), events: (r.events || []).map(piece), days: (r.days || []).slice() };
      if (!rec.days.includes(got)) rec.days.unshift(got);
      scrollTo = true;
    }
    draw();
  }

  // 24 小时时间轴：每小时 76px
  const HOUR = 76, px = ms => ms / 3600000 * HOUR;
  const headEl = h("i", { class: "tl-head" }), scroller = h("div", { class: "tl", tabindex: "0", role: "group", "aria-label": "时间轴，点哪儿就从哪儿放" });
  let scrollTo = true;
  const moveHead = () => { const x = px(head - dayStart(rec.day)); headEl.hidden = !head || x < 0 || x > HOUR * 24; headEl.style.left = x + "px"; };
  const drawTimeline = () => {
    const zero = dayStart(rec.day).getTime(), bar = (p, cls) => h("i", { class: cls, style: `left:${px(p.at - zero)}px;width:${Math.max(3, px(p.dur))}px` });
    scroller.replaceChildren(h("div", { class: "tl-in", style: `width:${HOUR * 24}px`, onclick: e => {
      const b = e.currentTarget.getBoundingClientRect(); playAt(zero + (e.clientX - b.left) / HOUR * 3600000);
    } }, h("div", { class: "tl-track" }, rec.segments.map(s => bar(s, s.path ? "seg-on" : "seg-wait")), rec.events.map(s => bar(s, "ev-on"))),
    Array.from({ length: 24 }, (_, i) => h("span", { style: `left:${i * HOUR}px` }, `${p2(i)}:00`)), headEl));
    moveHead();
    if (!scrollTo || dayBox.hidden) return;
    scrollTo = false;
    const last = rec.segments[rec.segments.length - 1];
    const ref = head > zero ? head : last ? last.end : rec.day === today ? Date.now() : zero;
    requestAnimationFrame(() => { scroller.scrollLeft = Math.max(0, px(ref - zero) - scroller.clientWidth * 0.7); });
  };

  const eventRowOf = e => h("div", { class: "line clip" + (sel === e ? " on" : "") },
    h("button", { type: "button", class: "clip-go", onclick: () => playEvent(e) },
      h("span", { class: "thumb" }, e.thumb ? h("img", { src: "data:image/jpeg;base64," + e.thumb, alt: "" }) : icon(e.sound ? "audio-lines" : "film"),
        h("b", {}, clock(Math.max(1000, e.dur)).replace(/^0/, ""))),
      h("span", { class: "grow titled" }, h("span", {}, h("b", { class: "num" }, fmt.hms(e.at)), " ", e.uploaded && icon("cloud", "inline"),
        h("small", {}, e.labels || (e.sound ? "有声音" : `有动静 ${e.motions} 次`)))),
      m.opening === e.name ? spin() : sel === e && playing && icon("volume-2", "accent")),
    iconBtn("trash-2", "删掉这段", async () => {
      if (await confirmBox("删掉这段录像？", cam ? "会挪进小橘云盘的回收站，30 天内能找回来。" : "那台设备上的这段录像会被删掉。", "删除")) m.del(e);
    }, "round faint"));

  // 时间轴放在不重画的盒子里（重画会把横向滚动的位置丢掉）
  const dayBox = h("div", { class: "day", hidden: true },
    sc.region(["pb"], () => rec.days.map(x => btn(fmt.dayTitle(dayStart(x)), () => {
      if (x !== rec.day) { stop(); seg_ = null; head = 0; }
      loadDay(x);
    }, "chip" + (x === rec.day ? " on" : ""))), "chips"),
    scroller,
    sc.region(["pb"], () => h("p", { class: "note" }, recBusy && !rec.segments.length ? [spin(), " 问家里电脑要这天的录像…"]
      : recNote || (!rec.segments.length && !rec.events.length ? "这天没有录像。"
        : `这天全天录了 ${fmt.mins(Math.floor(rec.segments.reduce((a, s) => a + s.dur, 0) / 60000))} · 有动静 ${rec.events.length} 次`))),
    h("p", { class: "legend" }, h("i", { class: "seg-on" }), "全天录像", h("i", { class: "ev-on" }), "有动静", h("i", { class: "head-on" }), "正在放"),
    h("p", { class: "foot" }, "点时间轴上哪儿就从哪儿放，一段放完自动接下一段。正在录的那 10 分钟要录完、传上云盘才能看；想看现在的画面用实时画面。"));

  const body = [
    h("div", { class: "stage pb" }, video, sc.region(["pb", "mon"], () => {
      if (playing) return note && h("span", { class: "pill mid low" }, note);
      if (seg_) return h("div", { class: "stage-note" }, fail ? h("p", {}, fail) : [spin(), h("p", {}, `取 ${fmt.hms(new Date(head))} 的录像…`)]);
      if (!sel) return h("div", { class: "stage-note" }, icon("film"), h("p", {}, "选一段录像"));
      return [sel.thumb && h("img", { class: "snap", src: "data:image/jpeg;base64," + sel.thumb, alt: "" }),
        h("div", { class: "stage-note" }, fail ? h("p", {}, fail) : [spin(), h("p", {}, m.note || "取录像…")])];
    }, "stage-over")),
    cam && sc.region(["pbtab"], () => h("div", { class: "row" }, seg([["events", "有动静"], ["day", "全天"]], tab, v => {
      tab = v; dayBox.hidden = v !== "day"; if (v === "day") { scrollTo = true; drawTimeline(); }
      bus.emit("pbtab"); if (v === "day" && !recLoaded && !recBusy) loadDay(today);
    }, { wide: true, name: "看哪种" }))),
    dayBox,
    sc.region(["mon", "pb", "pbtab"], () => {
      if (tab === "day") return [];
      if (!m.events.length) return h("div", { class: "empty" }, m.inflight ? [spin(), h("p", {}, "问对方要列表…")] : [icon("film"), h("p", {}, m.note
        || (cam ? "家里电脑还没录到有动静的片段。想看任意时间点，切到「全天」；右上角齿轮是录像设置。" : "打开移动侦测，有动静就会录，录好的都在这里。"))]);
      return [byDay(m.events, e => e.at).map(([t, list]) => section(t, list.map(eventRowOf))),
        m.note && !m.opening && h("p", { class: "note" }, m.note),
        m.more && btn(m.inflight ? "取…" : "更早的…", () => m.loadEvents(true), "block", { disabled: m.inflight > 0 })];
    }),
  ];
  // 时间轴只在数据变了的时候重画（播放时每秒动的只有红线）
  let drawn = null;
  sc.on(["pb"], () => { if (drawn !== rec) { drawn = rec; drawTimeline(); } else moveHead(); });
  drawTimeline(); drawn = rec;
  sc.leave(stop);
  m.loadEvents();
  return { title: "回放 · " + devices.title(name), parent: href("d", name), body: h("div", { class: "narrow" }, body),
    actions: [iconBtn("refresh-cw", "刷新", () => tab === "day" ? loadDay(rec.day) : m.loadEvents()), cam && iconBtn("settings", "录像设置", () => recSettings(d))] };
}

/** 录像设置（家里电脑的桥接录的） */
function recSettings(d) {
  const n = d.name, bell = cams.bell(n);
  let s = { continuous: true, motion: true, sens: 50, pre: 5, post: 15, night: true }, st = {}, loaded = false, note = "", reply = "";
  sheet("录像设置", sc => {
    const el = sc.region([], () => {
      if (!loaded) return h("div", { class: "empty" }, note ? [icon("cloud-off"), h("p", {}, note), btn("再试一次", load)] : [spin(), h("p", {}, "问家里电脑…")]);
      const num = k => Number(st[k]) || 0, flag = (t, k, sub) => toggle(t, s[k], v => save({ [k]: v }), { sub });
      return [
        note && h("p", { class: "note c-red" }, note),
        section("录像", [flag("全天录像", "continuous"), flag("有动静就录", "motion")], bell
          ? "全天录像：门铃会一直醒着，只在插电时录，拔了电自动停；每 10 分钟一段，先存家里电脑再传小橘云盘。没开全天录像时，门铃被人体感应叫醒就录一段 20 秒。"
          : "全天录像每 10 分钟一段，一天大约 5 GB；有动静的另外存一段，动之前几秒也在里面。都存在小橘云盘（Telegram 频道），永久保留，不占家里电脑的硬盘。"),
        reply && h("p", { class: "note" }, reply),
        section("有动静", [slider("灵敏度", s.sens, v => save({ sens: v }), { disabled: !s.motion }),
          stepper(`动之前录 ${s.pre} 秒`, s.pre, 0, 10, 1, v => save({ pre: v }), !s.motion),
          stepper(`动停了再录 ${s.post} 秒`, s.post, 5, 60, 5, v => save({ post: v }), !s.motion)],
        "灵敏度越高，越小的动静也算。画面左上角的时间水印不算；开关灯、夜视切换那一下也不算。"),
        !bell && section("夜视", flag("晚上自动开夜视", "night", st.ir_note),
          "太阳下山 15 分钟后开，日出 15 分钟后关；白天屋里太暗（拉着窗帘）也会开。你手动开关过夜视，就到下次天亮或天黑之前不自动管。"),
        section("现在", [line("录像", st.recording ? "正在录" : "没在录"),
          typeof st.allday_on === "boolean" && line("全天录像", st.allday_on ? "正在录" : "没在录"),
          st.why_not && h("p", { class: "note pad" }, "没在录：" + st.why_not),
          line("今天全天录了", fmt.mins(num("today_minutes"))), line("今天有动静", num("today_events") + " 段"),
          line("等着传云盘", num("pending") ? `${num("pending")} 段（${num("pending_mb").toFixed(1)} MB）` : "没有"),
          st.upload_error && h("p", { class: "note pad c-red" }, st.upload_error)]),
      ];
    });
    const apply = r => {
      if (r.settings) for (const k in s) if (r.settings[k] !== undefined && r.settings[k] !== null) s[k] = r.settings[k];
      if (r.status) st = r.status;
      note = r.ok === false ? r.text || "没成功" : ""; loaded = loaded || r.ok !== false;
    };
    const call = (a, x) => relayCall(n, a, x, 25, t => { note = t; });
    async function load() { note = ""; el.redraw(); const r = await call("rec_get", {}); if (r) apply(r); else note ||= "家里电脑没回答"; el.redraw(); }
    async function save(x) {
      const old = { ...s }; note = ""; Object.assign(s, x); el.redraw();
      const r = await call("rec_set", x);
      if (r) { if (r.ok === false) s = old; apply(r); if (r.ok !== false) reply = r.text || ""; }
      else { s = old; note = "没保存上：" + (note || "家里电脑没回答"); }
      el.redraw();
    }
    load();
    return el;
  });
}

// ───────────────────────── 门口记录（门铃） ─────────────────────────

function doorPage(sc, name) {
  const d = devices.get(name);
  if (!d) return null;
  const m = new Monitor(name);
  const tap = async e => {
    if (m.opening) return;
    if (!e.video && !e.sound) return e.thumb ? thumbSheet(e) : toast("这条没有截图");
    const got = await m.open(e);
    if (got && !sc.dead) playSheet(m, e, got); else if (got && got.blob) URL.revokeObjectURL(got.url);
  };
  const thumbSheet = e => {
    const b = new Blob([b64.dec(e.thumb)], { type: "image/jpeg" }), u = URL.createObjectURL(b);
    sheet(`${fmt.day(e.at)} ${fmt.hms(e.at)}`, s => { s.leave(() => URL.revokeObjectURL(u)); return [h("div", { class: "files" }, media("image", u)), h("p", { class: "note" }, e.labels || "门口有动静"), saveRow(u, `${name}-${e.name}.jpg`, b)]; });
  };
  const body = sc.region(["mon"], () => {
    if (!m.events.length) return h("div", { class: "empty" }, m.inflight ? [spin(), h("p", {}, "正在问家里电脑…")] : [icon("door-open"), h("p", {}, m.note || "还没有记录")]);
    return [m.note && h("p", { class: "note" }, m.note),
      byDay(m.events, e => e.at).map(([t, list]) => section(t, list.map(e => h("div", { class: "line clip" },
        h("button", { type: "button", class: "clip-go", onclick: () => tap(e) },
          h("span", { class: "thumb" }, e.thumb ? h("img", { src: "data:image/jpeg;base64," + e.thumb, alt: "" }) : icon("image"), e.video && h("em", {}, icon("play"))),
          h("span", { class: "grow titled" }, h("span", {}, h("b", { class: "num" }, fmt.hms(e.at)), h("small", {}, e.labels || "门口有动静"),
            e.video && !e.uploaded && h("small", {}, "录像还在家里电脑上，没传完云盘"))),
          m.opening === e.name && spin()),
        iconBtn("trash-2", "删掉这条", async () => { if (await confirmBox("删掉这条记录？", "截图和录像会一起删掉。", "删除")) m.del(e); }, "round faint"))))),
      m.more && btn("更早的…", () => m.loadEvents(true), "block", { disabled: m.inflight > 0 }),
      h("p", { class: "foot" }, "门铃感应到有人、有人按门铃时，家里电脑截一张图、录一段 20 秒的视频记在这里。录像先存在家里电脑，传好云盘后从云盘放。")];
  });
  m.loadEvents();
  return { title: "门口记录", parent: href("d", name), body: h("div", { class: "narrow" }, body), actions: [iconBtn("refresh-cw", "刷新", () => m.loadEvents())] };
}

// ───────────────────────── 门铃的侦测区域 ─────────────────────────

function zonesPage(sc, name) {
  const d = devices.get(name);
  if (!d) return null;
  const c = cams.of(name), pct = v => Math.round(Math.min(1, Math.max(0, v)) * 100);
  const rects = (c.state.zones || []).map(z => ({ x: Math.min(z.x1, z.x2) / 100, y: Math.min(z.y1, z.y2) / 100, w: Math.abs(z.x2 - z.x1) / 100, h: Math.abs(z.y2 - z.y1) / 100 }));
  const ed = boxEditor(3, rects, () => foot.redraw());
  ed.el.classList.add("wait");
  (async () => {
    const b = await hub.player(name).shot() || await blobs.get("snap:" + name);
    if (!b || sc.dead) return;
    const u = URL.createObjectURL(b); sc.leave(() => URL.revokeObjectURL(u));
    ed.img.src = u; ed.el.classList.remove("wait");
  })();
  const foot = sc.region(["cam"], () => {
    const busy = c.busy.has("zones"), n = ed.rects.length;
    return [h("p", { class: "note" }, n ? "只侦测框里的地方。再拖一下可以加框（最多 3 个），点框角上的 × 删掉。" : "现在是整个画面都侦测。在画面上拖一下画一个框，最多 3 个。"),
      h("div", { class: "row between" }, btn("清空（整个画面都侦测）", () => { ed.rects.length = 0; ed.draw(); foot.redraw(); }, "danger", { disabled: !n || busy }),
        btn(busy ? "保存中…" : "保存", async () => {
          const zones = ed.rects.map(r => ({ x1: pct(r.x), y1: pct(r.y), x2: pct(r.x + r.w), y2: pct(r.y + r.h) }));
          const r = await cams.set(name, { zones }, "zones", { zones });
          if (r && r.ok === true && !sc.dead) { toast(firstLine(r.text) || "保存好了"); back(); }
        }, "primary", { disabled: busy }))];
  });
  return { title: "侦测区域", parent: href("d", name), body: h("div", { class: "narrow" }, ed.el, foot) };
}

// ───────────────────────── 移动侦测、声音监听（安卓） ─────────────────────────

function monitorPage(sc, name) {
  const d = devices.get(name);
  if (!d) return null;
  const m = new Monitor(name), s = () => m.s;
  let dirty = false;
  const set = (k, v) => { m.s[k] = v; dirty = true; bus.emit("mon"); };
  const save = async x => { const r = await m.save(x); if (r && r.ok !== false) { dirty = false; bus.emit("mon"); } };
  const saveBtn = t => h("div", { class: "line" }, btn(m.inflight ? "请稍等…" : t, () => save(), dirty ? "primary block" : "block", { disabled: !m.loaded || m.inflight > 0 }));

  const settings = sc.region(["mon"], () => {
    const v = s();
    return [
      section("", [
        toggle("移动侦测", v.on, on => save({ on }), { ic: "footprints", disabled: !m.loaded, busy: m.inflight > 0 && m.listed }),
        m.lines.length > 0 && h("div", { class: "note pad" }, m.lines.map(t => h("div", {}, t))),
        m.note && h("p", { class: "note pad accent pre" }, m.note)],
      "检测在那台安卓手机上跑：有动静就录（包括动静前几秒），先存在那台手机上，再慢慢备份到云盘，同时发 Telegram 提醒。还会认出动的是什么（人、猫、狗、车…），写在提醒和列表里。那台手机要一直插着电。"),
      section("设置", [
        slider("灵敏度", Math.round(v.sensitivity), x => set("sensitivity", x), { min: 1, step: 1 }),
        h("button", { type: "button", class: "line tap", onclick: () => regionSheet(m, () => save()) }, titled(v.regions.length ? `只看 ${v.regions.length} 个区域` : "只看画面的一部分", v.regions.length ? "" : "现在看整个画面"), icon("chevron-right", "faint")),
        toggle("省电侦测", v.eco, x => set("eco", x), { sub: v.eco ? "没动静时相机每秒只看 4 帧、不录像，有动静才开始录（动静前只留几张画面，最多 3 秒）。安卓 0.14 以上。"
          : `编码器一直开着，能录到动静前 ${v.pre} 秒，但费电得多，要一直插着电。` }),
        v.eco && m.hasEngine && h("div", { class: "line col" }, seg([["kotlin", "Kotlin 基准"], ["native", "C++ 省电"], ["ab", "两个对比"]], v.engine, x => set("engine", x), { wide: true, name: "侦测引擎" }),
          h("small", { class: "muted" }, { native: "C++ 超低功耗版：没动静时每秒只看 2 帧，有变化升到 4 帧、连续 3 帧才算，误报少。安卓 0.29 以上。",
            ab: "两个引擎看同一帧，按 C++ 的结果录像，状态里记下两个哪里不一样（用来比漏检和误报）。" }[v.engine] || "原来的版本：没动静时每秒看 4 帧、连续 2 帧算动。")),
        stepper(v.eco ? `动静前留 ${Math.min(v.pre, 3)} 秒画面` : `动静前录 ${v.pre} 秒`, v.pre, 0, 10, 1, x => set("pre", x)),
        stepper(`动静停了再录 ${v.post} 秒`, v.post, 5, 120, 5, x => set("post", x)),
        toggle("录声音", v.audio, x => set("audio", x)),
        toggle("Telegram 提醒（带截图）", v.notify, x => set("notify", x)),
        v.notify && toggle("只在认出人时提醒", v.people, x => set("people", x), { sub: m.objects ? "猫、狗、车这些照样录，只是不发提醒" : "那台手机的安装包不带识别模型（或版本低于 0.12），开了也照常提醒" }),
        v.notify && stepper(`两次提醒至少隔 ${v.cooldown} 分钟`, v.cooldown, 0, 60, 1, x => set("cooldown", x)),
        toggle("慢慢备份到云盘", v.upload, x => set("upload", x)),
        h("div", { class: "line" }, h("span", { class: "grow" }, "镜头"), seg([["back", "后置"], ["front", "前置"]], v.lens, x => set("lens", x), { name: "镜头" })),
        h("div", { class: "line" }, h("span", { class: "grow" }, "清晰度"), seg([[480, "标准"], [640, "高清"], [960, "超清"]], v.width, x => set("width", x), { name: "清晰度" })),
        saveBtn(dirty ? "保存设置（改了还没保存）" : "保存设置")]),
      section("声音监听", [
        toggle("声音监听", v.sound, sound => save({ sound }), { ic: "audio-lines", disabled: !m.loaded || !m.hasSound,
          sub: m.loaded && !m.hasSound ? "那台手机的小橘遥控要更新到安卓 0.41 以上才有。" : "" }),
        m.soundLine && h("p", { class: "note pad" }, m.soundLine),
        m.hasSound && [
          slider("灵敏度", Math.round(v.soundSens), x => set("soundSens", x), { min: 1, step: 1 }),
          stepper(`有声音前留 ${v.soundPre} 秒`, v.soundPre, 0, 10, 1, x => set("soundPre", x)),
          stepper(`安静 ${v.soundPost} 秒后停`, v.soundPost, 5, 120, 5, x => set("soundPost", x)),
          toggle("Telegram 提醒", v.soundNotify, x => set("soundNotify", x), { sub: `录到一段就发一句话（不带录音），两次至少隔 ${v.cooldown} 分钟。` }),
          saveBtn("保存声音监听设置")]],
      "平时只听不录，只算音量；有声音才录一段（只录声音，不开相机），录好的在「录好的」里。冰箱、风扇这种一直响的声音，响一会儿就不算了。麦克风一直开着比较费电，那台手机要一直插着电。"),
    ];
  }, "col-a");

  const list = sc.region(["mon"], () => [
    !m.events.length ? section("录好的", h("p", { class: "note pad" }, m.listed ? "还没有" : m.inflight ? "问对方要列表…" : m.note || "拿不到列表"))
      : byDay(m.events, e => e.at).map(([t, evs], i) => section((i ? "" : "录好的 · ") + t, evs.map(e => h("div", { class: "line clip" },
        h("button", { type: "button", class: "clip-go", onclick: async () => {
          if (m.opening) return;
          const got = await m.open(e);
          if (got && !sc.dead) playSheet(m, e, got); else if (got && got.blob) URL.revokeObjectURL(got.url);
        } },
        h("span", { class: "thumb" }, e.thumb ? h("img", { src: "data:image/jpeg;base64," + e.thumb, alt: "" }) : icon(e.sound ? "audio-lines" : "image")),
        h("span", { class: "grow titled" }, h("span", {}, h("b", { class: "num" }, fmt.hms(e.at)), " ", e.uploaded && icon("cloud", "inline"), e.labels && h("small", { class: "accent" }, e.labels),
          h("small", {}, e.sound ? `声音 · ${Math.round(e.dur / 1000)} 秒` : e.video ? `${Math.round(e.dur / 1000)} 秒 · 动了 ${e.motions} 次` : "只有截图"))),
        m.opening === e.name && spin()),
        iconBtn("trash-2", "删掉这段", async () => { if (await confirmBox("删掉这段？", "那台设备上的这一段会被删掉。", "删除")) m.del(e); }, "round faint"))))),
    m.opening && m.note && h("p", { class: "note accent" }, m.note),
    m.more && btn("更早的…", () => m.loadEvents(true), "block", { disabled: m.inflight > 0 }),
  ], "col-b");
  m.refresh(); m.loadEvents();
  return { title: "移动侦测", parent: href("d", name), body: h("div", { class: "cols" }, settings, list),
    actions: [iconBtn("refresh-cw", "刷新", () => { m.refresh(); m.loadEvents(); })] };
}

/** 安卓侦测只看哪几块：先让对方拍一张，在图上拖方框（最多 4 块） */
function regionSheet(m, save) {
  sheet("只看这些地方", (sc, close) => {
    const note = h("p", { class: "note" }), ed = boxEditor(4, m.s.regions.map(r => ({ ...r })), () => {});
    ed.el.classList.add("wait");
    const take = async () => {
      note.replaceChildren(spin(), " 让对方拍一张…");
      const b = await m.snapshot();
      if (sc.dead) return;
      if (!b) { note.textContent = m.note || "拿不到画面"; return; }
      const u = URL.createObjectURL(b); sc.leave(() => URL.revokeObjectURL(u));
      ed.img.src = u; ed.el.classList.remove("wait");
      note.textContent = "在图上拖出要看的地方（最多 4 块），点 × 删掉。不框 = 看整个画面。";
    };
    take();
    return [ed.el, note, h("div", { class: "row between" }, btn("再拍一张", take), btn("全部清掉", () => { ed.rects.length = 0; ed.draw(); }, "danger"),
      btn("保存", () => { m.s.regions = ed.rects; close(); save(); }, "primary"))];
  });
}

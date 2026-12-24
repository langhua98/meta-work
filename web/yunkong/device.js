// 小橘云控网页版 · 一台设备：画面和时间条、它的设置、全屏、录像设置、看哪些地方、安卓的侦测设置。
"use strict";

// ───────────────────────── 打开一台设备 ─────────────────────────

/** 宽屏（电脑）用左中右三栏，别的用手机那套 */
const desk = matchMedia("(min-width: 1000px) and (min-height: 561px)");

/** 开始看：给了 at 就放那一段，不然看现在的 */
function openViewer(sc, d, at) {
  const vw = new Viewer(sc, d), n = d.name, c = cams.of(n);
  if (d.kind === "camera") (async () => {
    if (!c.at || Date.now() - c.at > 60000) { c.at = Date.now(); await cams.load(n); }
    if (sc.dead) return;
    gimbal.probe(n);
    if (c.state.features ? c.state.features.includes("record") : vw.records) always.keep(n);   // 录像关着的替他打开
  })();
  if (keeps(d)) {
    sc.every(60000, () => { if (document.hidden || !vw.records) return; vw.m.fresh(45000); if (vw.day === today()) vw.loadDay(vw.day); });
    // 说过不记录像的也问一次，也许现在能记了。和打开时不一样了就重画这一页
    const was = vw.records;
    sc.on(["mon"], () => { if (!at && vw.records !== was) route(); });
    vw.m.fresh(20000);
  }
  const find = () => vw.m.events.find(e => e.name === at);
  if (!at) { vw.live(); vw.loadDay(today()); }
  else if (find()) vw.playEvent(find());
  else {
    vw.begin("clip", {});
    vw.m.fresh(0).then(() => { if (sc.dead || vw.mode !== "clip" || vw.e) return; if (find()) vw.playEvent(find()); else { toast("这段找不到了，可能已经删掉"); vw.live(); } });
  }
  return vw;
}

/** 从动态点进来的，返回就回动态 */
const cameFrom = () => { const p = trail[trail.length - 2] || ""; return p.startsWith("#/feed") ? p : "#/"; };

const circ = (ic, title, run, { on, busy, cls = "", expanded } = {}) => h("button", { type: "button", class: `circ ${cls}` + (on ? " on" : ""), title, "aria-label": title,
  "aria-pressed": on === undefined || expanded !== undefined ? undefined : String(!!on), "aria-expanded": expanded === undefined ? undefined : String(expanded), onclick: run }, busy ? spin() : icon(ic));
const wide = (ic, text, run, cls = "", busy) => h("button", { type: "button", class: "wbtn " + cls, onclick: run }, busy ? spin() : ic && icon(ic), text);

/** 画面下面那一排：说话、转镜头、补光灯、截图。看以前的时候换成：回到现在、存到相册、删掉 */
function acts(sc, vw) {
  const { d } = vw, n = d.name, cam = d.kind === "camera", say = cam ? talkButton(sc, d) : null, pend = a => control.isPending(a, n);
  const rest = sc.region(["vw", "cam", "pending", "status", "prefs"], () => {
    const sayable = !vw.past && feat(n, "talk");
    if (say) say.hidden = !sayable;   // 说话的按钮不跟着重画：正按着的时候不能动它
    if (vw.past) return [wide("", "回到现在", () => vw.live(), "soft"), vw.mode !== "live" && [!vw.fail && wide("", saveWord(vw.e && vw.e.sound), () => vw.keep()), vw.mode === "clip" && circ("trash-2", "删掉", () => vw.remove())]];
    const [t, ic] = lamp(d), light = hasLamp(d) && circ(ic, t, () => toggleTorch(d), { on: !!devices.st(n).torch, busy: pend("torch") });
    const open = pref.get("padOpen", false);
    const move = cam ? gimbal.can(n) === true && circ("move", "转镜头", () => pref.set("padOpen", !open), { on: open, expanded: open, cls: "a-move" })
      : d.kind === "iphone" && circ("move", "转镜头", () => gimbalSheet(d));
    if (sayable) return [move, light, circ("camera", "截图", () => capture(d))];
    if (cam) return [wide("camera", "截图", () => capture(d)), move, light];
    return [wide("camera", "拍照", () => ask(sc, d, "photo", { lens: "back" }), "", pend("photo")), move, light,
      circ("bell", "让它响铃", () => ask(sc, d, "ring", { seconds: pref.get("secs", 5) }), { busy: pend("ring") })];
  }, "flat");
  return h("div", { class: "acts" }, say, rest);
}
/** 点开「转镜头」出来的方向盘 */
function padPanel(sc, vw) {
  const { d } = vw, g = Gimbal.of(d);
  if (d.kind !== "camera") return null;
  return sc.region(["prefs", "cam", "vw"], sub => !vw.past && gimbal.can(d.name) === true && pref.get("padOpen", false) && h("div", { class: "pad-box" }, stick(g),
    h("div", { class: "pad-side" }, h("span", {}, "推着就转"), h("small", { class: "muted" }, "推得越多越快，松手就停"), midBtn(g), padNote(sub, g))));
}
const padNote = (sc, g) => sc.region(["gimbal"], () => !g.busy && g.note && !/转好|好了|已|转了/.test(g.note) && h("small", { class: "muted" }, firstLine(g.note)));

/** 发一条指令，把结果拿出来看：照片、录音、位置、文字。只是做一下的（响铃、震动）说一声就行 */
async function ask(sc, d, action, extra = {}, wait) {
  if (control.isPending(action, d.name)) return;
  const r = await control.send(action, d.name, extra, wait);
  if (!isOK(r)) return;
  if (["ring", "vibrate"].includes(action)) return toast(firstLine(r.text) || "好了");
  const e = events.list.find(x => x.target === d.name && x.action === action);
  if (e && !sc.dead) eventSheet(e); else toast(label(action) + "：" + (firstLine(r.text) || "好了"));
}

/** 这天、前一天，谁来过。side：电脑版右边那一栏的窄列表 */
function dayList(sc, vw, side) {
  const { d } = vw, cards = new Map();
  let picking = false, shown = vw.day, most = 8;
  const dots = () => new Set(vw.m.events.filter(isPerson).map(e => fmt.key(e.at)));
  const card = v => {
    let el = cards.get(v.key);
    if (!el) cards.set(v.key, el = evCard(v, { on: false, run: () => vw.playEvent(v.e), cls: side ? "side" : "" }));
    const on = isOn(v, vw);
    el.classList.toggle("on", on); el.setAttribute("aria-pressed", String(on));
    return el;
  };
  const grid = l => h("div", { class: "evs" }, l.map(card)), open = new Set();
  /** 一天的：认得出的在上面，别的动静收起来，点一下才列 */
  const group = (day, l) => {
    const tell = canTell(d), main = tell ? l.filter(v => isKnown(v.e)) : l, rest = tell ? l.filter(v => !isKnown(v.e)) : [], show = open.has(day) || rest.some(v => isOn(v, vw));
    return [main.length ? grid(main.slice(0, most)) : h("p", { class: "nothing" }, day === today() ? "今天没看到有人" : "这天没看到有人"),
      main.length > most && btn(`还有 ${main.length - most} 次`, () => { most += 24; bus.emit("vday"); }, "block soft"),
      rest.length > 0 && foldBtn(rest.length, show, () => { if (show) { open.delete(day); if (rest.some(v => isOn(v, vw))) vw.live(); } else open.add(day); bus.emit("vday"); }), show && grid(rest.slice(0, 60))];
  };
  const visits = day => visitsOf(d, vw.marks(day));
  sc.on(["vw"], () => { if (vw.day !== shown) { shown = vw.day; most = 8; bus.emit("pick"); } });
  return h("div", { class: "day-list" },
    sc.region(["vw", "vday", "mon", "pick"], () => h("div", { class: "day-h" }, h("h2", {}, fmt.dayTitle(dayStart(vw.day))), h("span", { class: "muted" }, side ? sum(visits(vw.day)) : ""),
      h("button", { type: "button", class: "more", "aria-expanded": String(picking), onclick: () => { picking = !picking; if (!picking && vw.day !== today()) vw.live(); bus.emit("pick"); } }, picking ? "收起" : "别的日子", icon(picking ? "chevron-up" : "chevron-right")))),
    sc.region(["pick"], () => picking && dayStrip(vw.day, dots(), k => vw.openDay(k))),
    sc.region(["vw", "vday", "mon", "rec"], () => {
      // 录像没开、停了就照实说，不说成「没人来过」。门铃停的是全天录像，有人来还是会录
      const a = d.kind === "camera" && vw.day === today() ? always.of(d.name) : {};
      const bad = a.state === "off" ? "录像没打开：" + a.note : a.state === "stopped" && !isDoor(d) ? "现在没在录：" + a.note : "";
      const now = visits(vw.day), y = new Date(); y.setDate(y.getDate() - 1);
      const yk = fmt.key(y), before = vw.day === today() ? visits(yk) : [], busy = vw.m.inflight > 0 || !!vw.asking[vw.day];
      return [bad && h("p", { class: "nothing" }, bad), a.state === "off" && btn("再试一次", () => always.keep(d.name, 0), "block soft"),
        now.length ? group(vw.day, now) : !bad && h("p", { class: "nothing" }, a.state === "opening" ? [spin(), " 正在打开录像…"] : a.state === "fresh" ? "录像刚打开，有人来过会列在这里" : busy ? [spin(), " 正在看有没有人来过…"] : vw.m.failed && !vw.m.events.length ? vw.m.note || "没问到，等一会儿再看" : vw.day === today() ? "今天还没人来过" : "这天没人来过，也没动静"),
        before.length > 0 && [h("div", { class: "day-h" }, h("h2", {}, "昨天"), h("span", { class: "muted" }, side ? sum(before) : "")), group(yk, before)],
        h("a", { class: "more all", href: href("feed", d.name) }, "看全部", icon("chevron-right"))];
    }));
}

/** 只有实时画面的摄像头：下面没有录像可列，说一声 */
const onlyLive = () => h("p", { class: "nothing mid" }, "这台只有实时画面，没有录像");

/** 手机上的设备页：画面固定在顶上，下面时间条、按钮、谁来过 */
function devicePage(sc, name, at) {
  const d = devices.get(name);
  if (!d) return null;
  if (!hasVideo(d)) return setPage(sc, name, "#/");
  if (desk.matches) return deskPage(sc, d, at);
  const vw = openViewer(sc, d, at), title = devices.title(name), cam = d.kind === "camera";
  const body = h("div", { class: "dv" },
    h("div", { class: "dv-top" }, h("div", { class: "amb" }, snapImage(sc, name, "amb-img"), h("i", { class: "amb-tint" })),
      h("header", { class: "dv-head" }, iconBtn("chevron-left", "返回", back, "gl"), h("div", { class: "dv-name" }, h("h1", {}, title), sc.region(["status", "live:" + name], () => warnTag(d))),
        iconBtn("sliders-horizontal", title + "的设置", () => go(href("d", name, "set")), "gl")),
      stage(vw, v => v.mode === "live" && h("div", { class: "stage-btns" }, soundBtn(d, v.p), iconBtn("expand", "全屏看", () => openLive(d), "gl"))),
      h("i", { class: "lip" })),
    h("div", { class: "dv-sheet" }, vw.records && ribbon(vw), acts(sc, vw), padPanel(sc, vw),
      vw.records ? dayList(sc, vw) : cam ? onlyLive() : h("div", { class: "pad-x" }, sc.region(["pending", "prefs"], () => phoneTools(sc, d)))));
  return { title, parent: cameFrom(), body, bare: true, tabs: false, dark: true };
}

// ───────────────────────── 电脑版：左边画面，右边谁来过 ─────────────────────────

/** 宽窗口的设备页：画面和按钮在左边，下面能换到别的几台，右边是这一台谁来过 */
function deskPage(sc, d, at) {
  const n = d.name, vw = openViewer(sc, d, at), g = Gimbal.of(d), title = devices.title(n);
  const pic = stage(vw), bottom = acts(sc, vw);
  pic.prepend(h("div", { class: "amb" }, snapImage(sc, n, "amb-img"), h("i", { class: "amb-tint" })));
  pic.append(
    sc.region(["vw", "status", "live:" + n], () => {
      pic.classList.toggle("rewind", vw.past);
      return [h("h1", {}, vw.e ? `${fmt.hm(vw.e.at)} ${title}${what(vw.e, d)}` : title), !vw.e && warnTag(d), h("span", { class: "grow" }),
        vw.mode === "live" && [soundBtn(d, vw.p), iconBtn("expand", "全屏看", () => openLive(d), "gl")],
        !vw.past && iconBtn("sliders-horizontal", title + "的设置", () => go(href("d", n, "set")), "gl")];
    }, "dk-top"),
    sc.region(["cam", "vw"], sub => !vw.past && d.kind === "camera" && gimbal.can(n) === true && [stick(g, "dark"), midBtn(g, "dark")], "dk-pad"), bottom);
  const others = devices.list.filter(x => x.name !== n);
  const main = h("div", { class: "dk-main" }, pic, vw.records && h("div", { class: "dk-rb" }, ribbon(vw, { hour: 62, bar: 42, at: 0.86 })),
    h("div", { class: "dk-rooms" }, others.map(x => roomCard(sc, x))));
  const side = vw.records ? dayList(sc, vw, true) : d.kind === "camera" ? onlyLive() : h("div", {}, sc.region(["pending", "prefs"], () => phoneTools(sc, d)));
  return { title, parent: cameFrom(), body: h("div", { class: "dk" }, main, h("aside", { class: "dk-side", "aria-label": "谁来过" }, side)), bare: true };
}
/** 一台设备的小画面：滚到看得见才播。正常的什么都不写，不对劲才出黄标签 */
function roomCard(sc, d) {
  const n = d.name, p = hub.player(n), pic = h("div", { class: "room-pic" }, h("span", { class: "no" }, icon(KINDS[d.kind].icon)), snapImage(sc, n));
  liveTile(sc, d, pic, () => pic);
  sc.on(["live:" + n], () => pic.classList.toggle("on", p.hasFrame)); pic.classList.toggle("on", p.hasFrame);
  return h("a", { class: "room", href: href("d", n) }, pic, h("i", { class: "shade" }), h("b", {}, devices.title(n)), sc.region(["status", "live:" + n], () => warnTag(d), "room-warn"));
}
/** 首页的小窗：实时画面加名字，点进去控制。正在播的什么都不写，没在播就写画面是多久以前的 */
function winCard(sc, d, wide) {
  const n = d.name, p = hub.player(n), el = roomCard(sc, d);
  el.classList.add("win"); el.classList.toggle("wide", wide);
  el.append(sc.region(["status", "prefs", "live:" + n], () => {
    const at = devices.st(n).snapAt;
    return p.hasFrame ? null : p.running ? spin() : at ? h("small", {}, fmt.ago(at) + "的画面") : null;
  }, "win-r"));
  return el;
}
/** 看得见 + 允许自动播，才接上直播；host() 说画布放哪儿 */
function liveTile(sc, d, watch, host) {
  if (!hasVideo(d)) return;
  let on = false, seen = false;
  const check = () => {
    const want = seen && autoplay(d);
    if (want === on) return;
    on = want;
    if (want) { hub.acquire(d, "tile"); hub.player(d.name).mount(host()); } else hub.release(d, "tile");
  };
  const io = new IntersectionObserver(es => { seen = es[es.length - 1].isIntersecting; check(); }, { rootMargin: "60px" });
  io.observe(watch); sc.on(["prefs", "status"], check);
  sc.leave(() => { io.disconnect(); if (on) hub.release(d, "tile"); });
}

// ───────────────────────── 一台设备的设置 ─────────────────────────

const rowGo = (title, value, run, busy) => h("button", { type: "button", class: "line tap", onclick: run }, h("span", { class: "grow" }, title), busy && spin(), value && h("span", { class: "muted val" }, value), icon("chevron-right", "faint"));
const rowDo = (title, text, run, busy, sub) => h("div", { class: "line" }, titled(title, sub), busy ? spin() : btn(text, run, "small soft"));

/** 安卓、iPhone 能做的别的事 */
function phoneTools(sc, d) {
  const n = d.name, s = pref.get("secs", 5), has = a => KINDS[d.kind].actions.includes(a), pend = a => control.isPending(a, n);
  const t = (a, title, ic, extra, wait) => has(a === "photo" ? "front" : a) && h("button", { type: "button", class: "tile", onclick: () => ask(sc, d, a, extra, wait) }, h("span", { class: "disc" }, pend(a) ? spin() : icon(ic)), title);
  return section("还能让它做", [h("div", { class: "tiles" }, t("photo", "前面拍一张", "switch-camera", { lens: "front" }), t("audio", `录 ${s} 秒音`, "mic", { seconds: s }), t("ring", `响 ${s} 秒`, "bell", { seconds: s }),
    t("location", "在哪里", "map-pin"), t("vibrate", "震一下", "vibrate", { ms: 800 }), t("info", "它怎么样", "info", {}, 25)),
  h("div", { class: "line wrap" }, h("span", { class: "grow" }, "录音、响铃多久"), seg([[5, "5"], [10, "10"], [30, "30"], [60, "60 秒"]], s, v => pref.set("secs", v), { name: "录音、响铃多久" }))]);
}

function setPage(sc, name, parent = href("d", name)) {
  const d = devices.get(name);
  if (!d) return null;
  const n = name, cam = d.kind === "camera", c = cams.of(n), g = Gimbal.of(d), title = devices.title(n);
  if (cam) { if (!c.at || Date.now() - c.at > 15000) { c.at = Date.now(); cams.load(n).then(() => { if (!sc.dead) gimbal.probe(n); }); } else gimbal.probe(n); }

  // 顶上的画面：调了马上看得到
  const p = hub.player(n), pic = h("div", { class: "stage" }, snapImage(sc, n));
  if (hasVideo(d)) {
    liveTile(sc, d, pic, () => pic);
    pic.append(sc.region(["live:" + n, "blip"], () => { pic.classList.toggle("on", p.hasFrame); return [blip.name === n && blip.text && h("span", { class: "pill mid" }, blip.text), !p.hasFrame && p.running && h("div", { class: "stage-note" }, spin())]; }, "stage-over"));
  }
  const set = (k, v) => cams.set(n, { [k]: v }, k, { [k]: v }), has = a => cams.has(n, a), known = a => !!c.state.features && has(a);
  const flag = (t, k, o = {}) => { const v = c.state[k], f = x => (o.set || (x => set(k, x)))(x); return typeof v === "boolean" ? toggle(t, v, f, { busy: c.busy.has(o.busy || k) }) : onOff(t, v, f, { busy: c.busy.has(o.busy || k) }); };
  const bar = (t, k, o = {}) => slider(t, c.state[k], v => set(k, v), { busy: c.busy.has(k), ...o });
  const door = () => feat(n, "settings"), half = () => !door() && !has("mirror");   // 没有「左右翻转」的，翻一下是整个转 180°
  const flip = async () => {   // 翻转是切一下（一直发 true）；门铃读得到现在翻没翻，监控读不到
    const r = await cams.set(n, { flip: true }, "flip", typeof c.state.flip === "boolean" ? { flip: !c.state.flip } : {});
    if (r && r.ok === true) showBlip(n, r);
  };
  const hd = async v => { const r = await cams.set(n, { hd: v }, "hd", { hd: v }); if (r && r.ok === true) showBlip(n, r); };

  const around = () => "镜头会自己上下左右转一圈，大约 20 秒，这会儿先别动摇杆。转完不会回到原来的位置，要用摇杆" + (gimbal.offers(n, "center") ? "或者「回中」" : "") + "转回来。";
  const look = () => [
    has("brightness") && !door() && [bar("亮度", cams.brightKey(n)), bar("对比度", "contrast")],
    known("quality") && flag("更清楚（1080P）", "hd", { set: hd }),
    has("flip") && (typeof c.state.flip === "boolean" ? toggle(half() ? "画面翻转" : "上下翻转", c.state.flip, flip, { busy: c.busy.has("flip"), sub: half() && "倒着装的时候用，画面转 180°" }) : rowDo("上下翻转", "翻一下", flip, c.busy.has("flip"))),
    has("mirror") && !door() && rowDo("左右翻转", "翻一下", () => cams.set(n, { mirror: true }, "mirror"), c.busy.has("mirror")),
    door() && flag("晚上也看彩色", "color_night"),
    has("led") && !door() && flag("机身上的小灯", "led")];
  const body = [
    hasVideo(d) && h("div", { class: "set-pic" }, pic),
    cam && sc.region(["cam"], () => {
      const rows = clean(look());
      return [rows.length > 0 && section("画面", rows, door() || !has("brightness") ? "" : "松手就生效。亮度、对比度平常都是 50。翻转点一下变一次。"),
        door() && section("有人来", [flag("有人来就录", "human_detect"), flag("有动静就录", "motion"), bar("多灵敏", "motion_sens"),
          rowGo("看哪些地方", c.state.zones ? (c.state.zones.length ? `${c.state.zones.length} 个框` : "整个画面") : "", () => go(href("d", n, "zones")), c.busy.has("zones")),
          flag("镜头跟着人转", "track"), flag("跟完转回原位", "guard")], "关掉「有人来就录」以后，有人来不会录；按门铃不受影响。门铃睡着时改的，下次醒来自动生效。「跟完转回原位」要等人走开大约 10 秒。"),
        door() && section("声音", [bar("门铃音量", "ring_volume"), bar("门口收音", "mic_gain", { max: 200, unit: "%", fallback: 100 })], "门口收音：听门口的声音时放大还是调小，100% 是原样，马上生效。"),
        gimbal.offers(n, "selfcheck") && section("转镜头", [sc.region(["gimbal"], () => rowGo("检查镜头转动", "", async () => {
            if (await confirmBox("检查镜头转动？", around(), "开始", false)) { const r = await g.run("selfcheck", 60); if (isOK(r)) toast(firstLine(r.text) || "转好了"); }
          }, g.busy))], "检查的时候，" + around())];
    }),
    d.kind === "android" && section("有人来", rowGo("有人来就录、提醒", "", () => go(href("d", n, "monitor")))),
    (d.kind === "android" || d.kind === "iphone") && sc.region(["pending", "prefs"], () => phoneTools(sc, d)),
    sc.region(["cam", "pending", "status"], () => {
      const s = devices.st(n), pend = a => control.isPending(a, n);
      return section("这台设备", [
        s.battery !== undefined && line("电量", s.battery + "%" + (s.charging ? "，充着电" : "")),
        rowGo("上次回应", pend("info") ? "" : devices.presence(n).id === "noAnswer" ? "刚才没回应" : s.seen ? fmt.ago(s.seen) : "还没问过", () => ask(sc, d, "info", {}, 25), pend("info")),
        rowGo("改名字和口令", "", () => deviceEditor(d)),
        cam && hasRecords(d) && has("record") && rowGo("录像", "", () => recSettings(d)),
        cam && has("synctime") && !door() && rowDo("对时间", "对一下", async () => { const r = await cams.set(n, { sync_time: true }, "sync"); if (isOK(r)) toast("时间对好了"); }, c.busy.has("sync")),
        d.kind === "android" && rowGo("有没有新版本", "", () => ask(sc, d, "update", { check: true }, 60), pend("update")),
        d.kind === "android" && rowGo("装新版本", "", () => ask(sc, d, "update", {}, 300)),
        d.kind === "android" && rowGo("测测认人有多快", "大约 1 分钟", () => ask(sc, d, "bench", {}, 180), pend("bench")),
        rowGo("最近做过的", "", () => go(href("events", n))),
      ], cam ? c.state.note || "通过家里的电脑控制，电脑要开着。" : "");
    }),
    btn("从家里删掉", async () => {
      if (await confirmBox(`从家里删掉「${title}」？`, "只是从这个网页里删掉，那台设备上什么都不会变。", "删掉")) { devices.remove(n); go("#/"); }
    }, "block del"),
  ];
  return { title: hasVideo(d) ? title + "的设置" : title, parent, body: h("div", { class: "narrow" }, body), tabs: false, mid: true };
}

/** iPhone 上的大疆 OM */
function gimbalSheet(d) {
  const g = Gimbal.of(d);
  sheet("转镜头", sc => [
    h("div", { class: "gimbal" }, stick(g)),
    sc.region(["gimbal"], () => [
      h("div", { class: "row" }, [["回中", "center"], ["连接", "connect"], ["看状态", "status"]].map(([t, a]) => btn(t, () => g.run(a), "", { disabled: g.doing > 0 })),
        btn("停", () => g.run("stop"), "danger")),
      g.busy ? h("p", { class: "note" }, spin(), " 等它回话…") : g.note && h("p", { class: "note pre" }, g.note)]),
    h("p", { class: "foot" }, "推着就转，松手就停。用的是大疆手持云台：那台 iPhone 要开着小橘遥控、连着云台。转不动先点「连接」。"),
  ]);
}

// ───────────────────────── 全屏 ─────────────────────────

function openLive(d) {
  // 全屏、横屏都要在点击里请求；iPhone 的浏览器不支持网页全屏，那就铺满网页
  const root = document.documentElement;
  if (root.requestFullscreen) root.requestFullscreen().then(() => { openLive.fs = true; return screen.orientation && screen.orientation.lock && screen.orientation.lock("landscape"); }).catch(() => {});
  go(href("d", d.name, "live"));
}
function livePage(sc, name) {
  const d = devices.get(name);
  if (!d || !hasVideo(d)) return null;
  const p = hub.player(name), cam = d.kind === "camera", topics = ["live:" + name, "status", "prefs", "blip", "pending", "cam"];
  const pic = h("div", { class: "lf-pic" }), view = h("div", { class: "lf-view" }, pic), box = h("div", { class: "lf" + (cam ? "" : " tall") }, snapImage(sc, name, "amb-img"), h("i", { class: "amb-tint" }), view);
  // 捏合 / 滚轮放大，双击还原
  const z = { k: 1, x: 0, y: 0 }, pts = new Map();
  const apply = () => {
    const mx = view.clientWidth * (z.k - 1) / 2, my = view.clientHeight * (z.k - 1) / 2;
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
  const wake = () => { box.classList.remove("idle"); clearTimeout(t); t = setTimeout(() => { if (Gimbal.of(d).pushing) wake(); else if (p.hasFrame && !$("dialog[open]")) box.classList.add("idle"); }, 4000); };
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

  const shot = () => { capture(d); box.classList.remove("flash"); void box.offsetWidth; box.classList.add("flash"); };
  const key2 = (cls, ic, t, run, o = {}) => h("button", { type: "button", class: "lf-key " + cls + (o.on ? " lit" : ""), "aria-label": t, title: t, "aria-pressed": o.on === undefined ? undefined : String(o.on), disabled: !!o.disabled, onclick: run },
    h("span", {}, o.busy ? spin() : icon(ic)), h("b", {}, t));
  const say = talkButton(sc, d, "lf-talk");

  pic.append(snapImage(sc, name));
  view.append(sc.region(topics, () => {
    pic.classList.toggle("on", p.hasFrame);
    return [!p.hasFrame && h("div", { class: "stage-note" }, p.running ? spin() : icon("video"), h("p", {}, p.note || "正在连…"),
      !p.running && btn("再试一次", () => hub.start(name), "glass")),
    (p.tip || blip.name === name && blip.text) && h("span", { class: "pill mid" }, p.tip || blip.text)];
  }, "lf-mid"));
  box.append(
    h("div", { class: "lf-top" }, iconBtn("x", "退出全屏", () => back(), "gl"), h("h1", {}, devices.title(name)),
      iconBtn("sliders-horizontal", "画面设置", () => liveSettings(d, lens), "gl"),
      sc.region(["live:" + name], () => soundBtn(d, p))),
    sc.region(["live:" + name, "stat:" + name, "prefs"], () => pref.get("liveStats", false) && h("div", { class: "lf-stats" }, [
      ["线路", p.route || "—"], ["编码", p.codec || "—"], ["画面", p.canvas.width ? `${p.canvas.width}×${p.canvas.height}` : "—"], ["帧率", `${p.fps} 帧/秒`],
      ["网速", p.kbps >= 1000 ? `${(p.kbps / 1000).toFixed(1)} Mbps` : `${p.kbps} kbps`], ["缓冲", p.withAudio ? `${p.delay} 毫秒` : p.silent ? "没有声音" : "没开声音"],
      ["看了", p.hasFrame ? clock(Date.now() - p.startedAt) : "—"],
    ].map(([a, b]) => h("div", {}, h("span", {}, a), h("b", {}, b))))),
    sc.region(["cam"], () => cam && gimbal.can(name) === true && [stick(Gimbal.of(d), "dark"), midBtn(Gimbal.of(d), "dark")], "lf-pad"),
    h("div", { class: "lf-bar" }, say, sc.region(topics, () => {   // 说话的按钮不跟着重画：正按着的时候不能动它
      const on = !!devices.st(name).torch, [t, ic] = lamp(d), sayable = feat(name, "talk");
      say.hidden = !sayable;
      const light = !hasLamp(d) ? h("span", { class: "lf-key k1" }) : key2("k1", ic, t, torch, { on, busy: control.isPending("torch", name), disabled: !cam && pref.get("lens", "back") === "front" });
      return sayable ? [light, key2("k2", "camera", "截图", shot)]
        : [light, key2("big", "camera", "截图", shot), cam ? h("span", { class: "lf-key k2" }) : key2("k2", "switch-camera", "换镜头", () => lens(pref.get("lens", "back") === "back" ? "front" : "back"))];
    }, "flat")));
  if (cam) { if (!cams.of(name).loaded) cams.load(name); gimbal.probe(name); }
  hub.acquire(d, "full"); sc.leave(() => hub.release(d, "full"));
  p.mount(pic); wake();
  sc.leave(() => { if (openLive.fs && document.fullscreenElement) document.exitFullscreen().catch(() => {}); openLive.fs = false; });
  return { title: devices.title(name), parent: href("d", name), overlay: box };
}

function liveSettings(d, lens) {
  const n = d.name, p = hub.player(n), stats = () => toggle("显示网速和线路", pref.get("liveStats", false), v => pref.set("liveStats", v));
  const set = (k, v, sent = { [k]: v }) => { pref.set(k, v); p.adjust(sent); };
  sheet("画面设置", sc => sc.region(["prefs", "live:" + n], () => {
    const sound = h("div", { class: "card" }, !p.silent && toggle("声音", livePrefs.sound, v => { pref.set("sound", v); hub.setSound(n, v); }), stats());
    if (d.kind === "camera") return [sound, h("p", { class: "foot" }, "两个手指捏合能放大，点两下还原。")];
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
      h("div", { class: "card" }, toggle("兼容模式", pref.get("compat", false), v => set("compat", v, { codec: v ? "jpeg" : "h264" }))),
      h("p", { class: "foot" }, "两个手指捏合能放大，点两下还原。改声音会重新连一下。画面花了、不动的时候再开兼容模式，它更费流量。"),
    ];
  }));
}

// ───────────────────────── 录像设置 ─────────────────────────

/** 录像设置（家里电脑录的）。录像一直开着，这里没有开关，只调怎么录 */
function recSettings(d) {
  const n = d.name, bell = cams.bell(n), a = always.of(n);
  let s = { sens: 50, pre: 5, post: 15, night: null }, st = {}, loaded = false, note = "", reply = "";
  sheet("录像设置", sc => {
    const el = sc.region([], () => {
      if (!loaded) return h("div", { class: "empty" }, note ? [icon("cloud-off"), h("p", {}, note), btn("再试一次", load)] : [spin(), h("p", {}, "问家里电脑…")]);
      const num = k => Number(st[k]) || 0, flag = (t, k, sub) => toggle(t, s[k], v => save({ [k]: v }), { sub });
      return [
        note && h("p", { class: "note c-red" }, note),
        a.state === "off" && [h("p", { class: "note c-red" }, "录像没打开：" + a.note), btn("再试一次", load, "block soft")],
        section("录像", [line("录像", st.recording ? "正在录" : "没在录"),
          typeof st.allday_on === "boolean" && line("全天录像", st.allday_on ? "正在录" : "没在录"),
          st.why_not && h("p", { class: "note pad" }, "没在录：" + st.why_not),
          line("今天全天录了", fmt.mins(num("today_minutes"))), line("今天有动静", num("today_events") + " 段"),
          line("等着传云盘", num("pending") ? `${num("pending")} 段（${num("pending_mb").toFixed(1)} MB）` : "没有"),
          st.upload_error && h("p", { class: "note pad c-red" }, st.upload_error)], "录像一直开着，不用管。" + (bell
          ? "插着电的时候全天录，门铃会一直醒着；每 10 分钟一段，先存家里电脑再传小橘云盘。拔了电，有人来就录一段 20 秒。"
          : "全天录每 10 分钟一段，一天大约 5 GB；有动静的另外存一段，动之前几秒也在里面。都存在小橘云盘（Telegram 频道），永久保留，不占家里电脑的硬盘。")),
        reply && h("p", { class: "note" }, reply),
        section("有动静", [slider("灵敏度", s.sens, v => save({ sens: v })),
          stepper(`动之前录 ${s.pre} 秒`, s.pre, 0, 10, 1, v => save({ pre: v })),
          stepper(`动停了再录 ${s.post} 秒`, s.post, 5, 60, 5, v => save({ post: v }))],
        "灵敏度越高，越小的动静也算。画面左上角的时间水印不算；开关灯、夜视切换那一下也不算。"),
        !bell && typeof s.night === "boolean" && section("夜视", flag("晚上自动开夜视", "night", st.ir_note),
          "太阳下山 15 分钟后开，日出 15 分钟后关；白天屋里太暗（拉着窗帘）也会开。你手动开关过夜视，就到下次天亮或天黑之前不自动管。"),
      ];
    });
    const apply = r => {
      if (r.settings) for (const k in s) if (r.settings[k] !== undefined && r.settings[k] !== null) s[k] = r.settings[k];
      if (r.status) st = r.status;
      note = r.ok === false ? r.text || "没成功" : ""; loaded = loaded || r.ok !== false;
    };
    const call = (a, x) => relayCall(n, a, x, 25, t => { note = t; });
    async function load() { note = ""; el.redraw(); const r = await always.keep(n, 0, t => { note = t; }); if (r) apply(r); else note ||= "家里电脑没回答"; el.redraw(); }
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
    return [h("p", { class: "note" }, n ? "只看框里的地方。再拖一下可以加框（最多 3 个），点框角上的 × 删掉。" : "现在看整个画面。只想看一块地方，就在画面上拖一个框，最多 3 个。"),
      h("div", { class: "row between" }, btn("看整个画面", () => { ed.rects.length = 0; ed.draw(); foot.redraw(); }, "danger", { disabled: !n || busy }),
        btn(busy ? "保存中…" : "保存", async () => {
          const zones = ed.rects.map(r => ({ x1: pct(r.x), y1: pct(r.y), x2: pct(r.x + r.w), y2: pct(r.y + r.h) }));
          const r = await cams.set(name, { zones }, "zones", { zones });
          if (r && r.ok === true && !sc.dead) { toast(firstLine(r.text) || "保存好了"); back(); }
        }, "primary", { disabled: busy }))];
  });
  return { title: "看哪些地方", parent: href("d", name, "set"), body: h("div", { class: "narrow" }, ed.el, foot), tabs: false, mid: true };
}

// ───────────────────────── 移动侦测、声音监听（安卓） ─────────────────────────

function monitorPage(sc, name) {
  const d = devices.get(name);
  if (!d) return null;
  const m = Monitor.of(name), s = () => m.s;
  let dirty = false;
  const set = (k, v) => { m.s[k] = v; dirty = true; bus.emit("mon"); };
  const save = async x => { const r = await m.save(x); if (r && r.ok !== false) { dirty = false; bus.emit("mon"); } };
  const saveBtn = t => h("div", { class: "line" }, btn(m.inflight ? "请稍等…" : t, () => save(), dirty ? "primary block" : "block", { disabled: !m.loaded || m.inflight > 0 }));

  const settings = sc.region(["mon"], () => {
    const v = s();
    return [
      section("有动静", [
        toggle("有动静就录", v.on, on => save({ on }), { disabled: !m.loaded, busy: m.inflight > 0 && m.listed }),
        m.lines.length > 0 && h("div", { class: "note pad" }, m.lines.map(t => h("div", {}, t))),
        m.note && h("p", { class: "note pad accent pre" }, m.note)],
      "那台手机自己看着：有动静就录（前几秒也在里面），先存在手机上，再慢慢传到云盘，同时发 Telegram 提醒。还会认出是人、猫、狗还是车。那台手机要一直插着电。"),
      section("怎么录", [
        slider("灵敏度", Math.round(v.sensitivity), x => set("sensitivity", x), { min: 1, step: 1 }),
        h("button", { type: "button", class: "line tap", onclick: () => regionSheet(m, () => save()) }, titled(v.regions.length ? `只看 ${v.regions.length} 个区域` : "只看画面的一部分", v.regions.length ? "" : "现在看整个画面"), icon("chevron-right", "faint")),
        toggle("省电", v.eco, x => set("eco", x), { sub: v.eco ? "没动静时相机每秒只看 4 帧、不录像，有动静才开始录（动静前只留几张画面，最多 3 秒）。安卓 0.14 以上。"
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
      section("有声音", [
        toggle("有声音就录", v.sound, sound => save({ sound }), { disabled: !m.loaded || !m.hasSound,
          sub: m.loaded && !m.hasSound ? "那台手机的小橘遥控要更新到安卓 0.41 以上才有。" : "" }),
        m.soundLine && h("p", { class: "note pad" }, m.soundLine),
        m.hasSound && [
          slider("灵敏度", Math.round(v.soundSens), x => set("soundSens", x), { min: 1, step: 1 }),
          stepper(`有声音前留 ${v.soundPre} 秒`, v.soundPre, 0, 10, 1, x => set("soundPre", x)),
          stepper(`安静 ${v.soundPost} 秒后停`, v.soundPost, 5, 120, 5, x => set("soundPost", x)),
          toggle("Telegram 提醒", v.soundNotify, x => set("soundNotify", x), { sub: `录到一段就发一句话（不带录音），两次至少隔 ${v.cooldown} 分钟。` }),
          saveBtn("保存")]],
      "平时只听不录，只算音量；有声音才录一段（只录声音，不开相机），录好的在「动态」里也能看到。冰箱、风扇这种一直响的声音，响一会儿就不算了。麦克风一直开着比较费电，那台手机要一直插着电。"),
    ];
  });

  m.refresh();
  return { title: "有人来", parent: href("d", name, "set"), body: h("div", { class: "narrow" }, settings), tabs: false, mid: true,
    actions: [iconBtn("refresh-cw", "刷新", () => m.refresh())] };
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

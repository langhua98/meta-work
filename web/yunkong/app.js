// 小橘云控网页版 · 入口：换页、家里（首页）、动态、设置、指令记录、添加 / 编辑设备。
// 和 iPhone App（ios/）同样的功能、同一套协议。放在 GitHub Pages 上，没有后端，令牌和口令只存在这个浏览器里。
"use strict";

const VERSION = "0.5.0";

// ───────────────────────── 换页（网址 # 后面是哪一页） ─────────────────────────

let page = null;
const trail = [];   // 走过的页，用来判断「返回」是退一步还是去上一级
const go = to => { if (location.hash === to) route(); else location.hash = to; };
const swapTo = to => { trail.pop(); location.replace(to); };
/** 返回上一级：刚从那儿点进来的就退一步（不多占一格历史），直接打开网址的就换过去 */
const back = () => {
  const up = (page && page.parent) || "#/";
  if (trail.length > 1 && (trail[trail.length - 2] || "#/") === up) history.back(); else swapTo(up);
};

function route() {
  const [a = "", name = "", sub = "", arg = ""] = location.hash.replace(/^#\/?/, "").split("/").map(x => { try { return decodeURIComponent(x); } catch { return x; } });
  const here = location.hash || "#/";
  if (trail[trail.length - 2] === here) trail.pop(); else if (trail[trail.length - 1] !== here) trail.push(here);
  const sc = new Scope();
  const made = a === "d" ? sub === "live" ? livePage(sc, name) : sub === "set" ? setPage(sc, name) : sub === "monitor" ? monitorPage(sc, name) : sub === "zones" ? zonesPage(sc, name)
    : devicePage(sc, name, sub === "at" ? arg : "")   // 以前的「录像回放」「门口记录」现在就在设备页里
    : a === "feed" ? feedPage(sc, name) : a === "events" ? eventsPage(sc, name) : a === "settings" ? settingsPage(sc) : homePage(sc);
  if (!made) { sc.end(); swapTo("#/"); return; }
  closeSheets();
  const old = page;
  page = { ...made, sc };
  document.title = made.title === "家里" ? "小橘云控" : `${made.title} · 小橘云控`;
  document.body.classList.toggle("full", !!made.overlay);
  document.body.classList.toggle("notabs", made.tabs === false);
  document.body.classList.toggle("over", !!made.dark);
  const tab = a === "feed" ? "feed" : a === "settings" || a === "events" ? "settings" : "home";
  for (const x of $$("#tabs a")) { const on = x.dataset.tab === tab; x.classList.toggle("on", on); if (on) x.setAttribute("aria-current", "page"); else x.removeAttribute("aria-current"); }
  for (const m of $$("meta[name=theme-color]")) { m.dataset.own ||= m.content; m.content = made.dark || made.overlay ? "#0a1730" : m.dataset.own; }
  $("#app").replaceChildren(...(made.overlay ? [made.overlay] : made.bare ? [made.body] : [
    h("header", { class: "top" + (made.mid ? " mid" : "") }, made.parent && iconBtn("chevron-left", "返回", back, "back"), h("h1", {}, made.title), h("div", { class: "acts-r" }, made.actions || [])),
    h("main", {}, made.body)]));
  // 新的一页先接上直播，旧的再放手：同一台设备在两页之间切换时画面不断
  if (old) old.sc.end();
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);
desk.addEventListener("change", () => { if (!$("dialog[open]")) route(); });   // 窗口拉宽、拉窄：换一套排法

// ───────────────────────── 家里（首页） ─────────────────────────

const tileMode = () => pref.get("tiles", "always");
const autoplay = d => hasVideo(d) && !devices.low(d.name) && (tileMode() === "always" || tileMode() === "wifi" && net.wifi);
const refreshBtn = cls => {
  const b = iconBtn("refresh-cw", "刷新", async () => {
    if (!cfg.token) return go("#/settings");
    b.classList.add("turn");
    for (const d of recorders()) Monitor.of(d.name).fresh(0);
    await devices.discover(); devices.refreshAll(); hub.retryFailed();
    setTimeout(() => b.classList.remove("turn"), 700);
  }, cls);
  return b;
};

function homePage(sc) {
  if (cfg.token) devices.discover();
  const star = starDevice(), key = () => { const s = starDevice(); return `${s ? s.name : ""}|${devices.list.length > 0}`; }, was = key();
  sc.on(["devices"], () => { if (key() !== was) route(); });   // 刚找到设备：换成有画面的样子
  if (!star) {
    const none = !cfg.token ? ["cloud-off", "还没连上小橘云盘", "填好云盘令牌，家里在用的设备会自己出现。", "去填令牌", () => go("#/settings")]
      : !devices.list.length ? ["house", "还没有设备", "家里在用的设备会自己出现，也可以自己添加。", "添加设备", () => deviceEditor()] : null;
    return { title: "家里", actions: [refreshBtn("round"), iconBtn("plus", "添加设备", () => deviceEditor())],
      body: none ? h("div", { class: "empty big" }, icon(none[0]), h("b", {}, none[1]), h("p", {}, none[2]), btn(none[3], none[4], "primary"))
        : h("div", { class: "rooms wrap" }, devices.list.map(d => roomCard(sc, d))) };
  }
  if (desk.matches) return deskPage(sc, star, { home: true });

  // 手机：最上面是刚才来过的人，下面一排是今天的几次和现在
  const n = star.name, p = hub.player(n), rec = recorders();
  let sel = null;   // null = 自动挑最近来的人；"now" = 现在；不然是 [设备, 段名]
  const items = () => {
    const from = +dayStart(today()), all = rec.flatMap(d => Monitor.of(d.name).events.filter(e => e.at >= from && e.thumb).map(e => ({ d, e }))).sort((a, b) => b.e.at - a.e.at);
    const man = all.filter(x => isPerson(x.e)).slice(0, 8);
    return man.concat(all.filter(x => !isPerson(x.e)).slice(0, 8 - man.length)).sort((a, b) => a.e.at - b.e.at);
  };
  const id = x => `${x.d.name}|${x.e.name}`;
  const cur = () => {
    const l = items();
    if (sel === "now") return null;
    return sel && l.find(x => id(x) === sel) || l.filter(x => isPerson(x.e)).pop() || l[l.length - 1] || null;
  };
  const live = h("div", { class: "hero-live" }, snapImage(sc, n)), small = h("span", { class: "shot" }, snapImage(sc, n));
  const hero = h("div", { class: "hero" }), strip = h("div", { class: "strip", role: "group", "aria-label": "今天的几次" });
  let shown = null, sub = null;
  const drawHero = () => {
    const x = cur(), k = x ? id(x) + isPerson(x.e) : "now";
    if (k === shown) return;
    shown = k; if (sub) sub.end(); sub = new Scope();
    const d = x ? x.d : star, name = devices.title(d.name);
    const pic = x ? h("div", { class: "hero-pic" }, h("img", { src: jpg(x.e.thumb), alt: "" })) : live;
    if (x) sharpen(sub, pic, x);
    const time = h("b", { class: "hero-t" }, x ? fmt.hm(x.e.at) : fmt.hm(new Date()));
    if (!x) sub.every(5000, () => { time.textContent = fmt.hm(new Date()); });
    const to = x ? href("d", d.name, "at", x.e.name) : href("d", d.name);
    hero.replaceChildren(pic, h("i", { class: "hero-shade" }), h("a", { class: "hero-a", href: to, "aria-label": x ? `看${name}${fmt.hm(x.e.at)}的录像` : `进去看${name}` }),
      h("div", { class: "hero-in" }, h("div", { class: "grow" }, time, h("span", {}, x ? name + what(x.e, d) : name + "现在的样子")),
        h("span", { class: "hero-go", "aria-hidden": "true" }, x ? [icon("play", "solid"), howLong(x.e.dur) || "看录像"] : "进去看")));
    place();
  };
  /** 画布只有一块：选了「现在」就放大图里，不然放在下面的小图里 */
  const place = () => {
    const big = !cur();
    if (watching && big && p.hasFrame && p.canvas.parentNode === small) p.shot(960, 0.8).then(b => b && devices.snapshot(n, b));   // 画布搬走了，小图留一张
    if (watching) p.mount(big ? live : small);
    lit();
  };
  const thumbs = new Map();
  const nowBtn = h("button", { type: "button", onclick: () => { sel = "now"; draw(); } }, small, h("span", {}, "现在"));
  const draw = () => {
    const l = items(), x = cur();
    const els = l.map(i => {
      const k = `${id(i)}|${i.e.labels}|${i.e.thumb.length}`;
      if (!thumbs.has(k)) thumbs.set(k, h("button", { type: "button", "aria-label": `${fmt.hm(i.e.at)}，${devices.title(i.d.name)}${what(i.e, i.d)}`, onclick: () => { sel = id(i); draw(); } },
        h("span", { class: "shot" }, h("img", { src: jpg(i.e.thumb), alt: "" })), h("span", {}, fmt.hm(i.e.at))));
      const el = thumbs.get(k), on = !!x && id(x) === id(i);
      el.classList.toggle("on", on); el.setAttribute("aria-pressed", String(on));
      return el;
    });
    nowBtn.classList.toggle("on", !x); nowBtn.setAttribute("aria-pressed", String(!x));
    const all = [...els, nowBtn];
    if (all.length !== strip.children.length || all.some((e, i) => strip.children[i] !== e)) {
      strip.replaceChildren(...all); strip.classList.toggle("few", all.length <= 3);
      const on = $(".on", strip); if (on) requestAnimationFrame(() => { strip.scrollLeft = on.offsetLeft - strip.clientWidth / 2 + on.offsetWidth / 2; });
    }
    drawHero();
  };
  let watching = false;
  const check = () => {
    const want = autoplay(star);
    if (want === watching) return;
    watching = want;
    if (want) { hub.acquire(star, "tile"); place(); } else hub.release(star, "tile");
  };
  function lit() { for (const x of [live, small]) x.classList.toggle("on", p.hasFrame && p.canvas.parentNode === x); }
  sc.on(["live:" + n], lit); lit();
  sc.on(["mon"], draw); sc.on(["prefs", "status"], check);
  draw(); check();
  sc.leave(() => { if (sub) sub.end(); if (watching) hub.release(star, "tile"); });
  for (const d of rec) Monitor.of(d.name).fresh(20000);
  sc.every(60000, () => { if (!document.hidden) for (const d of rec) Monitor.of(d.name).fresh(45000); });
  const rooms = sc.region(["devices"], s => { const l = devices.list.filter(d => d.name !== n); return l.length > 0 && h("div", { class: "rooms" }, l.map(d => roomCard(s, d))); });
  return { title: "家里", bare: true, dark: true, body: h("div", { class: "home" }, hero,
    h("header", { class: "home-h" }, h("h1", {}, "家里"), sc.region(["status", "live:" + n], () => warnTag(star)), refreshBtn("gl"), iconBtn("plus", "添加设备", () => deviceEditor(), "gl")),
    h("div", { class: "home-s" }, strip, rooms)) };
}

/** 小图放大会糊：能从云盘边下边放的，取那一段里清楚的一帧盖上去。取不到就还是小图 */
async function sharpen(sc, box, { d, e }) {
  if (!e.video || !e.uploaded || navigator.connection && navigator.connection.saveData) return;
  let url = null;
  try { url = await cloud.streamURL(e.uploaded); } catch { return; }
  if (!url || sc.dead) return;
  const at = /感应|按门铃/.test(e.labels) ? 1 : Math.min(6, Math.max(1, e.dur / 2000));   // 有动静的前几秒还没人
  const v = h("video", { playsinline: true, preload: "auto", tabindex: "-1", "aria-hidden": "true" });
  v.muted = true;
  v.addEventListener("loadeddata", () => { if (Math.abs(v.currentTime - at) < 0.3) v.classList.add("on"); else v.currentTime = Math.min(at, (v.duration || at) / 2); });
  v.addEventListener("seeked", () => v.classList.add("on"));
  sc.leave(() => { v.removeAttribute("src"); v.load(); });
  v.src = `${url}#t=${at}`; box.append(v);
}

// ───────────────────────── 动态：谁来过、哪儿有动静 ─────────────────────────

function feedPage(sc, only) {
  let who = only && devices.get(only) ? only : "", day = today(), dotKey = "";
  const open = new Set(), cards = new Map();
  const list = () => (who ? [devices.get(who)] : recorders()).filter(Boolean), mons = () => list().map(d => Monitor.of(d.name));
  const load = () => { for (const m of mons()) m.fresh(20000); };
  const dots = () => new Set(mons().flatMap(m => m.events.filter(isPerson).map(e => fmt.key(e.at))));
  const pick = k => { day = k; for (const m of mons()) m.back(+dayStart(k), 8); bus.emit("fday", "feed"); };
  const strip = sc.region(["fday"], () => { const d = dots(); dotKey = [...d].join(); return dayStrip(day, d, pick); });
  sc.on(["mon"], () => { if ([...dots()].join() !== dotKey) bus.emit("fday"); });
  const open1 = (d, e) => go(href("d", d.name, "at", e.name));
  const card = (x, big) => {
    const { d, e } = x, k = `${big}|${d.name}|${e.name}|${e.labels}|${e.dur}|${e.thumb.length}`;
    if (!cards.has(k)) cards.set(k, big ? evBig(e, d, () => open1(d, e)) : evCard(e, d, { who: true, cls: "card", run: () => open1(d, e) }));
    return cards.get(k);
  };
  const body = sc.region(["mon", "feed", "devices"], () => {
    const ms = mons(), busy = ms.some(m => m.inflight > 0), more = ms.some(m => m.more);
    // 有的设备只问到昨天，有的问到上周：都问到的那段时间才列出来，免得漏
    const floor = Math.max(0, ...ms.filter(m => m.more && m.events.length).map(m => +m.events[m.events.length - 1].at));
    const to = +dayStart(day) + 86400000;
    const all = list().flatMap(d => Monitor.of(d.name).events.filter(e => e.at < to && e.at >= floor).map(e => ({ d, e }))).sort((a, b) => b.e.at - a.e.at);
    const quiet = list().filter(d => Monitor.of(d.name).failed).map(d => devices.title(d.name));
    const days = byDay(all, x => x.e.at);
    if (!all.some(x => fmt.key(x.e.at) === day)) days.unshift([fmt.dayTitle(dayStart(day)), []]);
    return [
      days.slice(0, 7).map(([t, l]) => {
        const man = l.filter(x => isPerson(x.e)), big = man.length <= 4 ? man : man.slice(0, 1), rest = l.filter(x => !big.includes(x)), most = open.has(t) ? 999 : 12;
        return h("section", { class: "feed-d" }, h("div", { class: "day-h" }, h("h2", {}, t), h("span", { class: "muted" }, sum(l.map(x => x.e)))),
          !l.length && h("p", { class: "nothing" }, busy ? [spin(), " 正在看有没有人来过…"] : !cfg.token ? "先在设置里填云盘令牌" : t === "今天" ? "今天还没人来过，也没动静" : "这天没人来过，也没动静"),
          big.map(x => card(x, true)), rest.length > 0 && h("div", { class: "evs" }, rest.slice(0, most).map(x => card(x, false))),
          rest.length > most && btn(`还有 ${rest.length - most} 次`, () => { open.add(t); bus.emit("feed"); }, "block soft"));
      }),
      quiet.length > 0 && h("p", { class: "note mid" }, `${quiet.join("、")}没回话，它的先没列出来`),
      more && btn(busy ? "正在找…" : "更早的", () => { for (const m of mons()) if (m.more) m.loadEvents(true); }, "block soft", { disabled: busy })];
  }, "feed");
  const filter = sc.region(["feed", "devices"], () => h("button", { type: "button", class: "pick", onclick: () => menu("看哪台的", [["全部设备", who ? "" : "check", () => set("")], ...recorders().map(d => [devices.title(d.name), who === d.name ? "check" : "", () => set(d.name)])]) }, who ? devices.title(who) : "全部设备", icon("chevron-down")));
  const set = v => { who = v; load(); bus.emit("feed", "fday"); };
  load();
  sc.every(60000, () => { if (!document.hidden) load(); });
  return { title: "动态", parent: only ? href("d", only) : undefined, body: [strip, body], actions: filter };
}

// ───────────────────────── 最近做过的（发出去的每条指令的结果） ─────────────────────────

function eventsPage(sc, only) {
  let who = only || "", kind = "";
  const running = sc.region(["pending"], () => control.pending.length ? section("正在做", control.pending.map(p => h("div", { class: "line" }, spin(),
    h("span", { class: "grow titled" }, h("span", {}, `${label(p.action)} · ${devices.title(p.target)}`, h("small", {}, `${p.received ? "它收到了，在做" : "等它回应"} · ${Math.floor((Date.now() - p.started) / 1000)} 秒`))),
    btn("取消", () => control.cancel(p), "small")))) : []);
  sc.every(1000, () => { if (control.pending.length) running.redraw(); });
  const body = sc.region(["events", "devices", "evf"], () => {
    const names = [...new Set(events.list.map(e => e.target).filter(Boolean))];
    const list = events.of(who).filter(e => !kind || e.outcome === kind);
    const chip = (t, on, fn) => btn(t, () => { fn(); bus.emit("evf"); }, "chip" + (on ? " on" : ""), { "aria-pressed": String(on) });
    return [
      h("div", { class: "chips" }, !only && [chip("全部设备", !who, () => { who = ""; }), names.map(n => chip(devices.title(n), who === n, () => { who = n; }))],
        chip("只看没成功", kind === "failed", () => { kind = kind ? "" : "failed"; })),
      list.length ? byDay(list, e => new Date(e.at)).map(([t, l]) => section(t, l.map(e => eventRow(e, !who))))
        : h("div", { class: "empty big" }, icon("list"), h("b", {}, "还没有记录"), h("p", {}, "拍过的照片、录过的音、让设备做过的事都在这里，最多留 300 条，只存在这个浏览器里。"))];
  });
  return { title: "最近做过的", parent: only ? href("d", only, "set") : "#/settings", body: h("div", { class: "narrow" }, running, body), tabs: false, mid: true,
    actions: [iconBtn("trash-2", "清空", async () => {
      const n = events.of(who).length;
      if (n && await confirmBox(who ? `清空「${devices.title(who)}」的 ${n} 条记录？` : `清空全部 ${n} 条记录？`, "里面的照片、录音也会一起删掉，找不回来。", "清空")) events.clear(who);
    })] };
}

// ───────────────────────── 设置 ─────────────────────────

function settingsPage(sc) {
  let checking = false, result = "", ok = false, keep = !sessionStorageHas("yk.token");
  const field = (type, key, ph, name, save) => h("input", { type, placeholder: ph, "aria-label": name, value: store.get(key), autocomplete: "off", autocapitalize: "off", spellcheck: "false",
    onchange: e => save(e.target.value.trim()) });
  const token = field("password", "yk.token", "xa_ 令牌", "云盘令牌", v => { store.set("yk.token", v, keep); result = ""; test.redraw(); });
  const test = sc.region([], () => [
    h("button", { type: "button", class: "line tap accent", disabled: checking || !cfg.token, onclick: check }, icon("radio"), h("span", { class: "grow" }, checking ? "正在试…" : "试一下"), checking && spin()),
    result && h("p", { class: "note pad " + (ok ? "c-green" : "c-orange"), role: "status" }, result)]);
  async function check() {
    checking = true; test.redraw();
    try {
      await cloud.list("/", 1);
      const before = devices.list.length;
      await devices.discover();
      const n = devices.list.length - before;
      ok = true; result = n > 0 ? `连上了，找到 ${n} 台在用的设备，已经放进「家里」` : "连上了";
    } catch (e) { ok = false; result = "连不上：" + why(e); }
    checking = false; test.redraw();
  }
  const modes = [["always", "一直播"], ...(net.known ? [["wifi", "只在 Wi-Fi 下"]] : []), ["off", "不播"]];
  const body = [
    section("小橘云盘", [
      h("label", { class: "line col" }, h("small", { class: "muted" }, "地址"), field("url", "yk.base", DEFAULT_BASE, "云盘地址", v => { store.set("yk.base", v); result = ""; test.redraw(); })),
      h("label", { class: "line col" }, h("small", { class: "muted" }, "令牌"), token),
      toggle("在这台设备上记住令牌", keep, v => { keep = v; store.set("yk.token", token.value.trim(), keep); }, { sub: "关掉的话，关了网页就要重新填" }),
      test], "地址空着就用家里的电脑。令牌在小橘云盘网页的「AI 助手」里建，要有上传权限，不然看不了实时画面。令牌和口令只存在这个浏览器里，别在公用电脑上记住。"),
    section("口令", h("div", { class: "line" }, field("password", "yk.pair", "空着就是 0", "口令", v => store.set("yk.pair", v))),
      "要和设备上填的一样，不一样它不听。哪台的口令不同，就在那台的「改名字和口令」里单独填。监控、门铃没单独填就用 0。"),
    section("首页", sc.region(["prefs", "devices"], () => { const s = starDevice(); return [
      h("button", { type: "button", class: "line tap", onclick: () => menu("首页放大看哪台", devices.list.filter(hasVideo).map(d => [devices.title(d.name), s && s.name === d.name ? "check" : "", () => pref.set("star", d.name)])) },
        h("span", { class: "grow" }, "放大看哪台"), h("span", { class: "muted val" }, s ? devices.title(s.name) : "还没有设备"), icon("chevron-right", "faint")),
      h("div", { class: "line wrap" }, h("span", { class: "grow" }, "小画面自动播"), seg(modes, tileMode(), v => pref.set("tiles", v), { name: "小画面自动播" }))]; }),
      "小画面自动播低清晰度的实时画面，不带声音；离开首页、网页退到后台就停。快没电又没插电的不自动播，省它的电。选「不播」就只显示上次的画面。"
      + (net.known ? "" : "这个浏览器不告诉网页是不是在用 Wi-Fi，所以没有「只在 Wi-Fi 下」。")),
    sc.region(["devices"], () => section("设备", [devices.list.map((d, i) => h("div", { class: "line clip" },
      h("button", { type: "button", class: "clip-go", onclick: () => deviceEditor(d) }, h("span", { class: "sq" }, icon(KINDS[d.kind].icon)), titled(devices.title(d.name), KINDS[d.kind].short + (d.alias ? " · " + d.name : ""))),
      h("button", { type: "button", class: "round faint", "aria-label": `${devices.title(d.name)}往上移`, title: "往上移", disabled: i === 0, onclick: () => devices.move(i, -1) }, icon("arrow-up")),
      h("button", { type: "button", class: "round faint", "aria-label": `${devices.title(d.name)}往下移`, title: "往下移", disabled: i === devices.list.length - 1, onclick: () => devices.move(i, 1) }, icon("arrow-down")))),
    h("button", { type: "button", class: "line tap accent", onclick: () => deviceEditor() }, icon("plus"), h("span", { class: "grow" }, "添加设备"))],
    "点一台可以改名字、口令，也能删掉。按箭头换首页上的顺序。")),
    section("记录", h("a", { class: "line tap", href: "#/events" }, h("span", { class: "grow" }, "最近做过的"), icon("chevron-right", "faint"))),
    section("关于", [line("版本", "网页版 " + VERSION), h("a", { class: "line tap", href: "https://github.com/langhua98/yunkong", target: "_blank", rel: "noopener" }, h("span", { class: "grow" }, "源码（GitHub）"), icon("chevron-right", "faint"))]),
  ];
  return { title: "设置", body: h("div", { class: "narrow" }, body) };
}
const sessionStorageHas = k => { try { return sessionStorage.getItem(k) !== null; } catch { return false; } };

/** 添加（不给 d）/ 编辑设备 */
function deviceEditor(d) {
  let kind = d ? d.kind : "android", name = d ? d.name : "";
  sheet(d ? "编辑设备" : "添加设备", (sc, close) => {
    const input = (ph, value, type = "text") => h("input", { type, placeholder: ph, value, "aria-label": ph, autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
    const nameIn = input("设备名，比如 A、监控", name), alias = input("起个好认的名字，比如 客厅", d ? d.alias : "");
    const pair = input("", d ? store.get("yk.pair." + d.name) : "", "password");
    pair.setAttribute("aria-label", "这台的口令");
    const pick = v => { name = v.trim(); if (!d) kind = guessKind(name); el.redraw(); };
    nameIn.addEventListener("input", () => pick(nameIn.value));
    const el = sc.region([], () => {
      const dup = !d && !!devices.get(name);
      pair.placeholder = kind === "camera" ? "空着就是 0" : "空着就用设置里的口令";
      return [
        dup && h("p", { class: "note c-orange" }, `已经有「${name}」了。`),
        section("类型", Object.entries(KINDS).map(([k, v]) => h("label", { class: "line" }, h("span", { class: "sq" }, icon(v.icon)), h("span", { class: "grow" }, v.title),
          h("input", { type: "radio", name: "kind", checked: k === kind, onchange: () => { kind = k; el.redraw(); } })))),
        h("div", { class: "row between" },
          d ? btn("删掉", async () => { if (await confirmBox(`从家里删掉「${devices.title(d.name)}」？`, "只是从这个网页里删掉，那台设备上什么都不会变。", "删掉")) { devices.remove(d.name); close(); if (location.hash.startsWith("#/d/")) go("#/"); } }, "danger") : h("span"),
          btn(d ? "保存" : "添加", () => {
            const v = { name, alias: alias.value.trim(), kind };
            store.set("yk.pair." + name, pair.value.trim());
            if (d) devices.update(v); else devices.add(v);
            close();
            if (d && location.hash.startsWith("#/d/")) route();
          }, "primary", { disabled: !name || dup }))];
    });
    return [
      !d && h("div", { class: "chips" }, ["A", "B", "C", "D", "监控", "前门"].map(n => btn(n, () => { nameIn.value = n; pick(n); }, "chip", { disabled: !!devices.get(n) }))),
      section("名字", [h("div", { class: "line" }, d ? [h("span", { class: "grow" }, "设备名"), h("span", { class: "muted" }, d.name)] : nameIn), h("div", { class: "line" }, alias)],
        "设备名要和那台设备上填的一样：安卓是 A～D，在它的 App 里选；家里电脑接的监控叫「监控」，门铃叫「前门」。好认的名字随便起，页面上就显示它。"),
      section("口令", h("div", { class: "line" }, pair), "和这台设备上填的一样。各台口令不同时才要单独填。"),
      el];
  });
}

// ───────────────────────── 开始 ─────────────────────────

devices.load(); events.load();
route();

// 小橘云控网页版 · 入口：换页、家里（首页）、动态、设置、指令记录、添加 / 编辑设备。
// 和 iPhone App（ios/）同样的功能、同一套协议。放在 GitHub Pages 上，没有后端，令牌和口令只存在这个浏览器里。
"use strict";

const VERSION = "0.5.7";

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

/** 每台一个小窗，直接播；点进去才是控制。下面是今天谁来过 */
function homePage(sc) {
  if (cfg.token) devices.discover();
  const mode = () => !cfg.token ? "token" : !devices.list.length ? "none" : "wins", was = mode();
  sc.on(["devices"], () => { if (mode() !== was) route(); });
  const actions = [refreshBtn("round"), iconBtn("plus", "添加设备", () => deviceEditor(), "round")];
  if (was !== "wins") {
    const none = was === "token" ? ["cloud-off", "还没连上小橘云盘", "填好云盘令牌，家里在用的设备会自己出现。", "去填令牌", () => go("#/settings")]
      : ["house", "还没有设备", "家里在用的设备会自己出现，也可以自己添加。", "添加设备", () => deviceEditor()];
    return { title: "家里", actions, body: h("div", { class: "empty big" }, icon(none[0]), h("b", {}, none[1]), h("p", {}, none[2]), btn(none[3], none[4], "primary")) };
  }
  // 单数的时候第一台占一整行，下面两台一行，正好排满；只有一两台就都占一整行
  const wins = sc.region(["devices"], s => { const l = devices.list; return l.map((d, i) => winCard(s, d, l.length < 3 || i === 0 && l.length % 2 === 1)); }, "wins");
  const cards = new Map(), rec = recorders;
  const visits = sc.region(["mon", "devices"], () => {
    const l = rec().flatMap(d => visitsOf(d, Monitor.of(d.name).events.filter(e => fmt.key(e.at) === today()))).sort((a, b) => b.from - a.from);
    if (!l.length) return null;
    // 首页只放认得出的，来人的排前面；光线、树影那些去「动态」里看
    const good = l.filter(v => isKnown(v.e)), show = good.filter(v => isPerson(v.e)).concat(good.filter(v => !isPerson(v.e))).slice(0, 4);
    return [h("div", { class: "day-h" }, h("h2", {}, "今天"), h("span", { class: "muted" }, sum(l)), h("a", { class: "more", href: "#/feed" }, "看全部", icon("chevron-right"))),
      show.length ? h("div", { class: "evs" }, show.map(v => {
        if (!cards.has(v.key)) cards.set(v.key, evCard(v, { who: true, cls: "card", run: () => go(href("d", v.d.name, "at", v.e.name)) }));
        return cards.get(v.key);
      })) : h("p", { class: "nothing" }, "今天没看到有人")];
  }, "feed-d");
  for (const d of rec()) Monitor.of(d.name).today(20000);
  sc.every(60000, () => { if (!document.hidden) for (const d of rec()) Monitor.of(d.name).today(45000); });
  return { title: "家里", actions, body: [wins, visits] };
}

// ───────────────────────── 动态：谁来过、哪儿有动静 ─────────────────────────

function feedPage(sc, only) {
  let who = only && devices.get(only) ? only : "", day = today(), dotKey = "";
  const open = new Set(), cards = new Map();
  const list = () => (who ? [devices.get(who)] : recorders()).filter(Boolean), mons = () => list().map(d => Monitor.of(d.name));
  const load = () => { for (const m of mons()) m.today(20000); };
  const dots = () => new Set(mons().flatMap(m => m.events.filter(isPerson).map(e => fmt.key(e.at))));
  const pick = k => { day = k; for (const m of mons()) m.back(+dayStart(k), 8); bus.emit("fday", "feed"); };
  const strip = sc.region(["fday"], () => { const d = dots(); dotKey = [...d].join(); return dayStrip(day, d, pick); });
  sc.on(["mon"], () => { if ([...dots()].join() !== dotKey) bus.emit("fday"); });
  const open1 = v => () => go(href("d", v.d.name, "at", v.e.name));
  const card = (v, big) => {
    const k = big + "|" + v.key;
    if (!cards.has(k)) cards.set(k, big ? evBig(v, open1(v)) : evCard(v, { who: true, cls: "card", run: open1(v) }));
    return cards.get(k);
  };
  const body = sc.region(["mon", "feed", "devices"], () => {
    const ms = mons(), busy = ms.some(m => m.inflight > 0), more = ms.some(m => m.more);
    // 有的设备只问到昨天，有的问到上周：都问到的那段时间才列出来，免得漏
    const floor = Math.max(0, ...ms.filter(m => m.more && m.events.length).map(m => +m.events[m.events.length - 1].at));
    const to = +dayStart(day) + 86400000;
    const all = list().flatMap(d => visitsOf(d, Monitor.of(d.name).events.filter(e => e.at < to && e.at >= floor))).sort((a, b) => b.from - a.from);
    const quiet = list().filter(d => Monitor.of(d.name).failed).map(d => devices.title(d.name)), blind = list().filter(d => !canTell(d));
    const days = byDay(all, v => new Date(v.from));
    if (!all.some(v => fmt.key(new Date(v.from)) === day)) days.unshift([fmt.dayTitle(dayStart(day)), []]);
    return [
      days.slice(0, 7).map(([t, l]) => {
        // 只看一台、那台又认不出人：动静直接列。不然认得出的在上面，别的动静收起来
        const flat = who && blind.length, main = flat ? l : l.filter(v => isKnown(v.e)), other = flat ? [] : l.filter(v => !isKnown(v.e)), show = open.has("fold" + t);
        const man = main.filter(v => isPerson(v.e)), big = man.length <= 4 ? man : man.slice(0, 1), rest = main.filter(v => !big.includes(v)), most = open.has(t) ? 999 : 12;
        const deaf = [...new Set(other.map(v => v.d))].filter(d => blind.includes(d)).map(d => devices.title(d.name));
        return h("section", { class: "feed-d" }, h("div", { class: "day-h" }, h("h2", {}, t), h("span", { class: "muted" }, sum(l))),
          !main.length && h("p", { class: "nothing" }, busy ? [spin(), " 正在看有没有人来过…"] : !cfg.token ? "先在设置里填云盘令牌" : (t === "今天" ? "今天" : "这天") + (l.length ? "没看到有人" : "没人来过，也没动静")),
          big.map(v => card(v, true)), rest.length > 0 && h("div", { class: "evs" }, rest.slice(0, most).map(v => card(v, false))),
          rest.length > most && btn(`还有 ${rest.length - most} 次`, () => { open.add(t); bus.emit("feed"); }, "block soft"),
          other.length > 0 && foldBtn(other.length, show, () => { if (show) open.delete("fold" + t); else open.add("fold" + t); bus.emit("feed"); }),
          show && [deaf.length > 0 && h("p", { class: "note" }, `${deaf.join("、")}还认不出人，它的动静都在这里`), h("div", { class: "evs" }, other.slice(0, 60).map(v => card(v, false)))]);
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
    section("首页", sc.region(["prefs"], () => h("div", { class: "line wrap" }, h("span", { class: "grow" }, "小窗自动播"), seg(modes, tileMode(), v => pref.set("tiles", v), { name: "小窗自动播" }))),
      "小窗自动播低清晰度的实时画面，不带声音；离开首页、网页退到后台就停。快没电又没插电的不自动播，省它的电。选「不播」就只显示上次的画面。"
      + (net.known ? "" : "这个浏览器不告诉网页是不是在用 Wi-Fi，所以没有「只在 Wi-Fi 下」。")),
    sc.region(["devices"], () => section("设备", [devices.list.map((d, i) => h("div", { class: "line clip" },
      h("button", { type: "button", class: "clip-go", onclick: () => deviceEditor(d) }, h("span", { class: "sq" }, icon(KINDS[d.kind].icon)), titled(devices.title(d.name), KINDS[d.kind].short + (d.alias ? " · " + d.name : ""))),
      h("button", { type: "button", class: "round faint", "aria-label": `${devices.title(d.name)}往上移`, title: "往上移", disabled: i === 0, onclick: () => devices.move(i, -1) }, icon("arrow-up")),
      h("button", { type: "button", class: "round faint", "aria-label": `${devices.title(d.name)}往下移`, title: "往下移", disabled: i === devices.list.length - 1, onclick: () => devices.move(i, 1) }, icon("arrow-down")))),
    h("button", { type: "button", class: "line tap accent", onclick: () => deviceEditor() }, icon("plus"), h("span", { class: "grow" }, "添加设备"))],
    "点一台可以改名字、口令，也能删掉。按箭头换首页上的顺序，排第一的那个小窗最大。")),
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

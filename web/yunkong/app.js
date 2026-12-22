// 小橘云控网页版 · 入口：换页、控制台、事件、设置、添加 / 编辑设备。
// 和 iPhone App（ios/）同样的功能、同一套协议。放在 GitHub Pages 上，没有后端，令牌和口令只存在这个浏览器里。
"use strict";

const VERSION = "0.4.1";

// ───────────────────────── 换页（网址 # 后面是哪一页） ─────────────────────────

let page = null;
const trail = [];   // 走过的页，用来判断「返回」是退一步还是去上一级
const go = to => { if (location.hash === to) route(); else location.hash = to; };
const swapTo = to => { trail.pop(); location.replace(to); };
/** 返回上一级：刚从那儿点进来的就退一步（不多占一格历史），直接打开网址的就换过去 */
const back = () => {
  const up = (page && page.parent) || "#/";
  if (trail.length > 1 && trail[trail.length - 2] === up) history.back(); else swapTo(up);
};

function route() {
  const [a = "", name = "", sub = ""] = location.hash.replace(/^#\/?/, "").split("/").map(x => { try { return decodeURIComponent(x); } catch { return x; } });
  const here = location.hash || "#/";
  if (trail[trail.length - 2] === here) trail.pop(); else if (trail[trail.length - 1] !== here) trail.push(here);
  const sc = new Scope();
  const made = a === "d" ? ({ "": devicePage, live: livePage, playback: playbackPage, monitor: monitorPage, door: doorPage, zones: zonesPage }[sub] || (() => null))(sc, name)
    : a === "events" ? eventsPage(sc, name) : a === "settings" ? settingsPage(sc) : consolePage(sc);
  if (!made) { sc.end(); swapTo("#/"); return; }
  closeSheets();
  const old = page;
  page = { ...made, sc };
  document.title = made.title === "控制台" ? "小橘云控" : `${made.title} · 小橘云控`;
  document.body.classList.toggle("full", !!made.overlay);
  const tab = a === "events" && !name ? "events" : a === "settings" ? "settings" : "console";
  for (const x of $$("#tabs a")) { const on = x.dataset.tab === tab; x.classList.toggle("on", on); if (on) x.setAttribute("aria-current", "page"); else x.removeAttribute("aria-current"); }
  $("#app").replaceChildren(...(made.overlay ? [made.overlay] : [
    h("header", { class: "top" }, made.parent && iconBtn("chevron-left", "返回", back, "round back"), h("h1", {}, made.title), h("div", { class: "acts" }, made.actions || [])),
    h("main", {}, made.body)]));
  // 新的一页先接上直播，旧的再放手：同一台设备在两页之间切换时画面不断
  if (old) old.sc.end();
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);

// ───────────────────────── 控制台 ─────────────────────────

const tileMode = () => pref.get("tiles", "always");
const autoplay = d => hasVideo(d) && !devices.low(d.name) && (tileMode() === "always" || tileMode() === "wifi" && net.wifi);

function consolePage(sc) {
  if (cfg.token) devices.discover();
  const summary = sc.region(["devices", "status", "pending", ...devices.list.map(d => "live:" + d.name)], () => {
    const all = devices.list, who = id => all.filter(d => devices.presence(d.name).id === id).length;
    const low = all.filter(d => devices.low(d.name)).length;
    const chip = (t, ic, color) => h("span", { class: "chip" }, icon(ic, "c-" + color), t);
    return all.length ? [chip(`${who("online")}/${all.length} 在线`, "radio", who("online") ? "green" : "gray"),
      who("noAnswer") > 0 && chip(`${who("noAnswer")} 台没回应`, "triangle-alert", "orange"),
      low > 0 && chip(`${low} 台电量低`, "battery-low", "red"),
      control.pending.length > 0 && chip(`${control.pending.length} 条在执行`, "hourglass", "blue")] : [];
  }, "chips");
  sc.every(30000, summary.redraw);
  const grid = sc.region(["devices"], sub => devices.list.length ? h("div", { class: "grid" }, devices.list.map(d => deviceCard(sub, d)))
    : !cfg.token ? h("div", { class: "empty big" }, icon("cloud-off"), h("b", {}, "还没连上小橘云盘"), h("p", {}, "填好云盘令牌就能控制设备，在用的设备会自动出现。"), btn("去设置", () => go("#/settings"), "primary"))
      : h("div", { class: "empty big" }, icon("layout-grid"), h("b", {}, "还没有设备"), h("p", {}, "在用的设备会自动从云盘找出来，也可以自己添加。"), btn("添加设备", () => deviceEditor(), "primary")));
  const running = sc.region(["pending"], () => control.pending.length ? section("正在执行", control.pending.map(p => h("div", { class: "line" }, spin(),
    h("span", { class: "grow titled" }, h("span", {}, `${label(p.action)} · ${devices.title(p.target)}`, h("small", {}, `${p.received ? "对方收到了，在做" : "等对方回应"} · ${Math.floor((Date.now() - p.started) / 1000)} 秒`))),
    btn("取消", () => control.cancel(p), "small")))) : []);
  sc.every(1000, () => { if (control.pending.length) running.redraw(); });
  const refresh = iconBtn("refresh-cw", "刷新：找新设备、问每台的状态", async () => {
    if (!cfg.token) return go("#/settings");
    refresh.classList.add("turn");
    await devices.discover(); devices.refreshAll(); hub.retryFailed();
    setTimeout(() => refresh.classList.remove("turn"), 700);
  });
  return { title: "控制台", body: [summary, grid, running], actions: [refresh, iconBtn("plus", "添加设备", () => deviceEditor())] };
}

function deviceCard(sc, d) {
  let watching = false, seen = false;
  const n = d.name, p = hub.player(n), k = KINDS[d.kind], pic = h("div", { class: "stage tile-pic k-" + k.color });
  pic.append(h("div", { class: "kind" }, icon(k.icon)), snapImage(sc, n));
  const over = sc.region(["status", "pending", "live:" + n, "prefs"], () => {
    const s = devices.st(n), pr = devices.presence(n), ask = control.isPending("info", n);
    pic.classList.toggle("on", p.hasFrame);
    return [h("span", { class: "pill" }, ask ? spin() : h("i", { class: "led c-" + pr.color }), ask ? "检查中" : pr.label),
      h("div", { class: "corner" },
        s.torch && d.kind === "camera" && h("span", { class: "pill" }, icon(cams.bell(n) ? "lightbulb" : "moon-star")),
        s.battery !== undefined && h("span", { class: "pill" + (devices.low(n) ? " c-red" : "") }, icon(s.charging ? "battery-charging" : devices.low(n) ? "battery-low" : "battery"), s.battery + "%")),
      p.hasFrame ? h("span", { class: "pill live" }, "实时")
        : p.running ? h("span", { class: "pill live-wait" }, spin(), "连接中")
          : watching && p.note ? h("span", { class: "pill live-wait why" }, firstLine(p.note)) : null];
  }, "stage-over");
  sc.every(30000, () => over.redraw());
  pic.append(over);
  // 滚到看得见才播，看不见就放手
  const check = () => {
    const want = seen && autoplay(d);
    if (want === watching) return;
    watching = want;
    if (want) { hub.acquire(d, "tile"); p.mount(pic); } else hub.release(d, "tile");
  };
  if (hasVideo(d)) {
    const io = new IntersectionObserver(es => { seen = es[es.length - 1].isIntersecting; check(); }, { rootMargin: "80px" });
    io.observe(pic); sc.on(["prefs", "status"], check);
    sc.leave(() => { io.disconnect(); if (watching) hub.release(d, "tile"); });
  }
  return h("article", { class: "dev" }, pic, h("div", { class: "dev-foot" },
    h("a", { class: "dev-link", href: href("d", n) }, h("b", {}, devices.title(n)), h("small", {}, `${k.short}${d.alias ? " · " + n : ""}`)),
    iconBtn("ellipsis", devices.title(n) + "：更多", () => deviceMenu(d, k.actions.includes("photo") ? [["拍照", "camera", () => control.send("photo", n, { lens: "back" })]] : []), "round faint")));
}

// ───────────────────────── 事件 ─────────────────────────

function eventsPage(sc, only) {
  let who = only || "", kind = "";
  const body = sc.region(["events", "devices", "evf"], () => {
    const names = [...new Set(events.list.map(e => e.target).filter(Boolean))];
    const list = events.of(who).filter(e => !kind || e.outcome === kind);
    const chip = (t, on, fn) => btn(t, () => { fn(); bus.emit("evf"); }, "chip" + (on ? " on" : ""), { "aria-pressed": String(on) });
    return [
      h("div", { class: "chips" }, !only && [chip("全部设备", !who, () => { who = ""; }), names.map(n => chip(devices.title(n), who === n, () => { who = n; }))],
        chip("只看没成功", kind === "failed", () => { kind = kind ? "" : "failed"; })),
      list.length ? byDay(list, e => new Date(e.at)).map(([t, l]) => section(t, l.map(e => eventRow(e, !who))))
        : h("div", { class: "empty big" }, icon("list"), h("b", {}, "没有事件"), h("p", {}, "发出去的指令、收到的照片和录音都记在这里，最多留 300 条。只存在这个浏览器里。"))];
  });
  return { title: only ? `${devices.title(only)} 的记录` : "事件", parent: only && href("d", only), body: h("div", { class: "narrow" }, body),
    actions: [iconBtn("trash-2", "清空", async () => {
      const n = events.of(who).length;
      if (n && await confirmBox(who ? `清空「${devices.title(who)}」的 ${n} 条记录？` : `清空全部 ${n} 条事件？`, "里面的照片、录音也会一起删掉，找不回来。", "清空")) events.clear(who);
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
      ok = true; result = n > 0 ? `连上了，找到 ${n} 台在用的设备，已经放进控制台` : "连上了";
    } catch (e) { ok = false; result = "连不上：" + why(e); }
    checking = false; test.redraw();
  }
  const modes = [["always", "一直播"], ...(net.known ? [["wifi", "只在 Wi-Fi 下"]] : []), ["off", "不播"]];
  const body = [
    section("小橘云盘", [
      h("label", { class: "line col" }, h("small", { class: "muted" }, "地址"), field("url", "yk.base", DEFAULT_BASE, "云盘地址", v => { store.set("yk.base", v); result = ""; test.redraw(); })),
      h("label", { class: "line col" }, h("small", { class: "muted" }, "令牌"), token),
      toggle("在这台设备上记住令牌", keep, v => { keep = v; store.set("yk.token", token.value.trim(), keep); }, { sub: "关掉的话，关了网页就要重新填" }),
      test], "地址空着就用家里电脑。令牌要有上传权限（实时画面要连直播通道），在小橘云盘网页「AI 助手」里建。令牌和口令只存在这个浏览器里，别在公用电脑上记住。"),
    section("通用配对口令", h("div", { class: "line" }, field("password", "yk.pair", "空着 = 0", "通用配对口令", v => store.set("yk.pair", v))),
      "要和被控端填的一样，不一样它会拒绝。哪台设备的口令不一样，就在那台设备的「编辑」里单独填；监控没单独填就用 0（家里电脑桥接的默认）。"),
    section("控制台", sc.region(["prefs"], () => h("div", { class: "line wrap" }, h("span", { class: "grow" }, "小图实时画面"), seg(modes, tileMode(), v => pref.set("tiles", v), { name: "小图实时画面" }))),
      "控制台上每台设备的小图自动播低清晰度的实时画面（不带声音）；离开控制台、网页退到后台就停。电量低、没插电的设备不自动播，省它的电。选「不播」就只显示上次的画面。"
      + (net.known ? "" : "这个浏览器不告诉网页是不是在用 Wi-Fi，所以没有「只在 Wi-Fi 下」。")),
    sc.region(["devices"], () => section("设备", [devices.list.map((d, i) => h("div", { class: "line clip" },
      h("button", { type: "button", class: "clip-go", onclick: () => deviceEditor(d) }, h("span", { class: "sq " + KINDS[d.kind].color }, icon(KINDS[d.kind].icon)), titled(devices.title(d.name), `${KINDS[d.kind].short} · 信箱名 ${d.name}`)),
      h("button", { type: "button", class: "round faint", "aria-label": `${devices.title(d.name)}往上移`, title: "往上移", disabled: i === 0, onclick: () => devices.move(i, -1) }, icon("arrow-up")),
      h("button", { type: "button", class: "round faint", "aria-label": `${devices.title(d.name)}往下移`, title: "往下移", disabled: i === devices.list.length - 1, onclick: () => devices.move(i, 1) }, icon("arrow-down")))),
    h("button", { type: "button", class: "line tap accent", onclick: () => deviceEditor() }, icon("plus"), h("span", { class: "grow" }, "添加设备"))],
    "控制台里卡片的顺序，按箭头换位置。点一台可以改名字、口令，也能删掉。")),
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
    const nameIn = input("设备名（比如 A、监控）", name), alias = input("显示名（可以不填，比如「客厅」）", d ? d.alias : "");
    const pair = input("", d ? store.get("yk.pair." + d.name) : "", "password");
    pair.setAttribute("aria-label", "这台的配对口令");
    const pick = v => { name = v.trim(); if (!d) kind = guessKind(name); el.redraw(); };
    nameIn.addEventListener("input", () => pick(nameIn.value));
    const el = sc.region([], () => {
      const dup = !d && !!devices.get(name);
      pair.placeholder = kind === "camera" ? "空着 = 0" : "空着 = 用设置里的通用口令";
      return [
        dup && h("p", { class: "note c-orange" }, `控制台里已经有「${name}」了。`),
        section("类型", Object.entries(KINDS).map(([k, v]) => h("label", { class: "line" }, h("span", { class: "sq " + v.color }, icon(v.icon)), h("span", { class: "grow" }, v.title),
          h("input", { type: "radio", name: "kind", checked: k === kind, onchange: () => { kind = k; el.redraw(); } })))),
        h("div", { class: "row between" },
          d ? btn("删除", async () => { if (await confirmBox(`从控制台删掉「${devices.title(d.name)}」？`, "只是从这个网页里删掉，那台设备上什么都不会变。", "删除")) { devices.remove(d.name); close(); if (location.hash.startsWith("#/d/")) go("#/"); } }, "danger") : h("span"),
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
        "设备名要和被控端填的一样：法莉娅（安卓）是 A～D，在它的 App 里选；家里电脑接的监控叫「监控」，门铃叫「前门」。"),
      section("这台的配对口令", h("div", { class: "line" }, pair), "和这台被控端填的一样。各台口令不同时在这里单独填。"),
      el];
  });
}

// ───────────────────────── 开始 ─────────────────────────

devices.load(); events.load();
route();

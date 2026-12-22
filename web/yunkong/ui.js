// 小橘云控网页版 · 界面小部件：建元素、局部重画、弹窗、表单行、放录像。
"use strict";

/** h("button", {class, onclick, …}, 孩子…)。文字一律当纯文本，不会当 HTML */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value" || k === "checked" || k === "disabled") el[k] = v;
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...clean(kids));
  return el;
}
const clean = kids => [kids].flat(9).filter(x => x !== null && x !== undefined && x !== false && x !== "");
function icon(name, cls = "") {
  const t = document.createElement("template");
  t.innerHTML = `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
  return t.content.firstChild;
}
const spin = () => h("span", { class: "spin", role: "status", "aria-label": "请稍等" });
const btn = (text, onclick, cls = "", attrs = {}) => h("button", { type: "button", class: cls, onclick, ...attrs }, text);
const iconBtn = (name, title, onclick, cls = "round") => h("button", { type: "button", class: cls, title, "aria-label": title, onclick }, icon(name));

// 手指按着的时候不重画（重画会把正按着的按钮换掉，点了没反应；滑块也会跳），松开再补
const press = {
  down: false, later: new Set(),
  up() {
    if (!this.down) return;
    this.down = false;
    setTimeout(() => { if (this.down) return; const l = [...this.later]; this.later.clear(); l.forEach(f => f()); }, 60);   // 等 click 先到
  },
};
document.addEventListener("pointerdown", () => { press.down = true; }, true);
for (const t of ["pointerup", "pointercancel", "blur"]) window.addEventListener(t, () => press.up(), true);

/** 一页 / 一个弹窗 / 一块的生命周期：离开时把订阅、计时器、直播都收掉 */
class Scope {
  constructor() { this.dead = false; this.outs = []; }
  leave(fn) { this.outs.push(fn); }
  end() { if (this.dead) return; this.dead = true; for (const f of this.outs.splice(0).reverse()) f(); }
  on(topics, fn) { for (const t of topics) this.leave(bus.on(t, () => { if (!this.dead) fn(); })); }
  every(ms, fn) { const t = setInterval(fn, ms); this.leave(() => clearInterval(t)); }
  /** 一块会自己重画的地方：topics 有变化就用 fn(子范围) 的结果换掉里面的东西 */
  region(topics, fn, cls = "") {
    const el = h("div", { class: cls });
    let sub = null;
    const draw = () => {
      if (this.dead) return;
      if (press.down && sub) { press.later.add(draw); return; }
      const old = sub, all = () => $$("button,input,select,a", el);
      const at = el.contains(document.activeElement) ? all().indexOf(document.activeElement) : -1;
      sub = new Scope();
      el.replaceChildren(...clean(fn(sub)));
      if (old) old.end();
      if (at >= 0 && all()[at]) all()[at].focus({ preventScroll: true });
    };
    this.on(topics, draw);
    this.leave(() => sub && sub.end());
    draw();
    el.redraw = draw;
    return el;
  }
}

// ───────────────────────── 提示、弹窗 ─────────────────────────

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.classList.add("on");
  // 有弹窗开着时放进弹窗里，不然会被它盖住
  const top = $$("dialog[open]").pop();
  (top || document.body).append(t);
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("on"), 3200);
}

/** 弹窗。build(范围, 关掉) 返回内容 */
function sheet(title, build, { onclose, cls = "" } = {}) {
  const sc = new Scope();
  const dlg = h("dialog", { class: "sheet " + cls, "aria-label": title });
  const close = () => { if (dlg.open) dlg.close(); };
  dlg.addEventListener("close", () => {
    if (dlg.contains($("#toast"))) document.body.append($("#toast"));
    sc.end(); dlg.remove(); if (onclose) onclose();
  });
  let onBack = false;   // 从里面按住拖到外面松手（拖滑块）不算点外面
  dlg.addEventListener("pointerdown", e => { onBack = e.target === dlg; });
  dlg.addEventListener("click", e => { if (e.target === dlg && onBack) close(); });
  dlg.append(h("div", { class: "sheet-in" },
    h("div", { class: "sheet-head" }, h("b", {}, title), iconBtn("x", "关闭", close)),
    h("div", { class: "sheet-body" }, build(sc, close))));
  document.body.append(dlg);
  dlg.showModal();
  return close;
}
/** 换页时把开着的弹窗都关掉 */
const closeSheets = () => { for (const d of $$("dialog[open]")) d.close(); };

function confirmBox(title, text, ok, danger = true) {
  return new Promise(res => {
    let yes = false;
    sheet(title, (sc, close) => [
      h("p", { class: "note" }, text),
      h("div", { class: "row end" }, btn("取消", close),
        btn(ok, () => { yes = true; close(); }, danger ? "danger fill" : "primary")),
    ], { cls: "small", onclose: () => res(yes) });
  });
}
/** 菜单：[[字, 图标, 做什么, 是不是删除]] */
function menu(title, items) {
  sheet(title, (sc, close) => h("div", { class: "menu" }, items.filter(Boolean).map(([t, i, fn, danger]) =>
    h("button", { type: "button", class: danger ? "danger" : "", onclick: () => { close(); fn(); } }, i && icon(i), t))), { cls: "small" });
}

// ───────────────────────── 列表和表单 ─────────────────────────

const section = (title, kids, foot, cls = "") => h("section", { class: "sec " + cls },
  title && h("h2", {}, title), h("div", { class: "card" }, kids), foot && h("p", { class: "foot" }, foot));
const line = (title, value) => h("div", { class: "line" }, h("span", { class: "grow" }, title), h("span", { class: "muted val" }, value));
const titled = (title, sub, ic) => h("span", { class: "grow titled" }, ic && icon(ic), h("span", {}, title, sub && h("small", {}, sub)));

function toggle(title, value, set, { sub, ic, disabled, busy } = {}) {
  return h("label", { class: "line" }, titled(title, sub, ic), busy && spin(),
    h("input", { type: "checkbox", class: "switch", role: "switch", checked: !!value, disabled: !!disabled || !!busy, onchange: e => set(e.target.checked) }));
}
function seg(options, value, set, { disabled, name, wide } = {}) {
  return h("div", { class: "seg" + (wide ? " wide" : ""), role: "group", "aria-label": name }, options.map(([v, t]) =>
    h("button", { type: "button", class: v === value ? "on" : "", "aria-pressed": String(v === value), disabled: !!disabled,
      onclick: () => { if (v !== value) set(v); } }, t)));
}
/** 开 / 关两段；value 是 undefined = 不知道，两边都不选 */
const onOff = (title, value, set, { ic, busy } = {}) => h("div", { class: "line" }, titled(title, "", ic), busy && spin(),
  seg([[true, "开"], [false, "关"]], value, set, { disabled: busy, name: title }));
function stepper(title, value, min, max, step, set, disabled) {
  const b = (t, v, ok) => h("button", { type: "button", "aria-label": t === "−" ? "减少" : "增加", disabled: !!disabled || !ok,
    onclick: () => set(Math.min(max, Math.max(min, v))) }, t);
  return h("div", { class: "line" }, h("span", { class: "grow" }, title),
    h("span", { class: "stepper" }, b("−", value - step, value > min), b("＋", value + step, value < max)));
}
/** 滑块：拖的时候只改数字，松手才 set。value 没有 = 显示「未知」 */
function slider(title, value, set, { min = 0, max = 100, step = 5, unit = "", fallback = 50, ic, busy, disabled, show } = {}) {
  const text = v => show ? show(v) : `${v}${unit}`;
  const num = h("span", { class: "muted num" }, value === null || value === undefined ? "未知" : text(value));
  return h("div", { class: "line col" },
    h("div", { class: "head" }, titled(title, "", ic), busy && spin(), num),
    // min / max / step 要写在 value 前面：h() 按顺序设，反过来 value 会被默认范围截断
    h("input", { type: "range", min, max, step, "aria-label": title, disabled: !!busy || !!disabled, value: value ?? fallback,
      oninput: e => { num.textContent = text(Number(e.target.value)); }, onchange: e => set(Number(e.target.value)) }));
}

/** 设置 App 那样的一行：彩色方块图标 + 标题 + 小字 */
const feature = (title, sub, ic, color, go, busy) => h("button", { type: "button", class: "line tap", onclick: go },
  h("span", { class: "sq " + color }, icon(ic)), titled(title, sub), busy ? spin() : icon("chevron-right", "faint"));

const EV_ICON = { ok: ["check", "green"], failed: ["x", "red"], note: ["info", "gray"] };
function eventRow(e, showDevice) {
  const [ic, color] = EV_ICON[e.outcome] || EV_ICON.note;
  const i = e.files.findIndex(f => f.kind === "image");
  const pic = i >= 0 ? h("img", { class: "ev-pic", alt: "" }) : null;
  if (pic) blobs.url(events.key(e, i)).then(u => { if (u) pic.src = u; else pic.remove(); });
  return h("button", { type: "button", class: "line tap ev", onclick: () => eventSheet(e) },
    h("span", { class: "dot " + color }, icon(ic)),
    h("span", { class: "grow titled" }, h("span", {},
      h("b", {}, label(e.action)), showDevice && e.target && h("span", { class: "muted" }, " · " + devices.title(e.target)),
      h("small", { class: "two" }, e.text))),
    pic, h("small", { class: "muted num" }, fmt.hm(new Date(e.at))));
}
function eventSheet(e) {
  sheet(label(e.action), (sc, close) => {
    const files = h("div", { class: "files" });
    e.files.forEach(async (f, i) => {
      const box = h("div", {}); files.append(box);
      const u = await blobs.url(events.key(e, i));
      if (!u) { box.append(h("p", { class: "note" }, `${f.name}（浏览器里没存下来）`)); return; }
      box.append(media(f.kind, u), saveRow(u, `${e.target}-${f.name}`, await blobs.get(events.key(e, i))));
    });
    return [files,
      h("div", { class: "card" }, e.target && line("设备", devices.title(e.target)), line("时间", fmt.full(new Date(e.at))),
        line("结果", { ok: "成功", failed: "没成功", note: "提示" }[e.outcome] || "")),
      h("pre", { class: "card text" }, e.text),
      h("div", { class: "row between" }, btn("删掉这条", () => { events.remove(e); close(); }, "danger"),
        btn("复制文字", () => navigator.clipboard.writeText(e.text).then(() => toast("复制好了"), () => toast("复制不了"))))];
  });
}
function media(kind, url) {
  if (kind === "image") return h("img", { src: url, alt: "照片" });
  if (kind === "audio") return h("audio", { src: url, controls: true });
  if (kind === "video") return h("video", { src: url, controls: true, playsinline: true });
  return h("p", { class: "note" }, "这种文件在这里看不了，可以下载");
}
/** 下载、分享（手机上「分享」里能存到相册） */
function saveRow(url, name, blob) {
  const file = blob && new File([blob], name, { type: blob.type });
  const can = file && navigator.canShare && navigator.canShare({ files: [file] });
  return h("div", { class: "row end" },
    can && btn("分享 / 存相册", () => navigator.share({ files: [file] }).catch(() => {})),
    h("a", { class: "button", href: url, download: name, target: "_blank", rel: "noopener" }, "下载"));
}
function saveBlob(blob, name) {
  const u = URL.createObjectURL(blob);
  h("a", { href: u, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(u), 60000);
}

// ───────────────────────── 放录像 / 录音 / 截图 ─────────────────────────

/** 放这段的 <video>：中转地址 20 秒放不起来或者出错，就从云盘整段下了再放。say 显示进度，onlocal 告诉外面换成了本地的 */
function clipVideo(sc, got, refetch, say, onlocal = () => {}) {
  const v = h("video", { controls: true, playsinline: true, autoplay: true });
  let fell = !!got.blob;
  const fall = async () => {
    if (sc.dead) return;
    if (fell) { say("这段放不了"); return; }
    fell = true; v.pause();
    say("中转放不了，改从云盘下载（会慢一些）…");
    const local = await refetch();
    if (sc.dead) { if (local) URL.revokeObjectURL(local.url); return; }
    if (!local) return say("云盘也取不到");
    sc.leave(() => URL.revokeObjectURL(local.url));
    say(""); v.src = local.url; onlocal(local); v.play().catch(() => {});
  };
  if (got.blob) sc.leave(() => URL.revokeObjectURL(got.url));
  v.addEventListener("canplay", () => { if (!sc.dead) say(""); });
  v.addEventListener("error", fall);
  if (!got.blob) {
    say("从中转播放…");
    const t = setTimeout(() => { if (v.readyState < 2 && !fell) fall(); }, 20000);
    sc.leave(() => clearTimeout(t));
  }
  sc.leave(() => { v.pause(); v.removeAttribute("src"); v.load(); });
  v.src = got.url;
  return v;
}
/** 弹窗里放一段（移动侦测、门口记录用） */
function playSheet(mon, e, got) {
  sheet(`${fmt.day(e.at)} ${fmt.hms(e.at)}${e.labels ? " · " + e.labels : ""}`, sc => {
    const status = h("p", { class: "note" }), name = `${mon.dev}-${e.name}.${e.sound ? "wav" : e.video ? "mp4" : "jpg"}`;
    const save = h("div", {}, saveRow(got.url, name, got.blob));
    let el;
    if (e.video && !e.sound) {
      el = clipVideo(sc, got, () => mon.fetch(e), s => { status.textContent = s; }, l => save.replaceChildren(saveRow(l.url, name, l.blob)));
    } else {
      el = media(e.sound ? "audio" : "image", got.url);
      if (e.sound) el.autoplay = true;
      if (got.blob) sc.leave(() => URL.revokeObjectURL(got.url));
    }
    return [h("div", { class: "files" }, el), status, save];
  });
}

/** 在图上拖方框：最多 max 个，坐标 0~1；change 每次变了都叫 */
function boxEditor(max, rects, change) {
  const img = h("img", { alt: "画面", draggable: "false" }), layer = h("div", { class: "boxes" });
  let from = null, now = null;
  const css = r => `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`;
  const ed = { el: h("div", { class: "box-ed" }, img, layer), img, rects,
    draw() {
      layer.replaceChildren(...ed.rects.map((r, i) => h("div", { class: "box", style: css(r) },
        h("button", { type: "button", "aria-label": `删掉第 ${i + 1} 个框`, onpointerdown: e => e.stopPropagation(),
          onclick: () => { ed.rects.splice(i, 1); ed.draw(); change(); } }, icon("x")))),
        ...(now ? [h("div", { class: "box", style: css(now) })] : []));
    } };
  const at = e => {
    const b = layer.getBoundingClientRect(), c = v => Math.min(1, Math.max(0, v));
    return [c((e.clientX - b.left) / b.width), c((e.clientY - b.top) / b.height)];
  };
  layer.addEventListener("pointerdown", e => {
    if (ed.rects.length >= max) return toast(`最多 ${max} 个框`);
    layer.setPointerCapture(e.pointerId); from = at(e);
  });
  layer.addEventListener("pointermove", e => {
    if (!from) return;
    const [x, y] = at(e);
    now = { x: Math.min(x, from[0]), y: Math.min(y, from[1]), w: Math.abs(x - from[0]), h: Math.abs(y - from[1]) };
    ed.draw();
  });
  const end = ok => () => {
    if (!from) return;
    if (ok && now && now.w > 0.03 && now.h > 0.03) ed.rects.push(now);
    from = now = null; ed.draw(); change();
  };
  layer.addEventListener("pointerup", end(true));
  layer.addEventListener("pointercancel", end(false));
  ed.draw();
  return ed;
}

// What the pages of this mod draw alike. `ui` is what gpui gives, `t` the theme.

// Strong enough under a white sheep, in light and dark themes.
const COLORS = { cyan: "#1b8a7e", orange: "#c8653a", blue: "#3f74d9", purple: "#7461e0", green: "#2f8f55", pink: "#c24f84" };
export const COLOR_NAMES = Object.keys(COLORS);
export const fill = (name) => COLORS[name];

/** A bot's own color, else one that its id always gets. */
export function colorOf(bot) {
  const own = bot?.color ?? "";
  if (COLORS[own]) return COLORS[own];
  if (/^#[0-9a-f]{6}$/i.test(own)) return own;
  let hash = 0;
  for (const char of bot?.id ?? "") hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return COLORS[COLOR_NAMES[hash % COLOR_NAMES.length]];
}

/** The bot's sheep. It sleeps while the bot has no terminal, and a dot says what the bot is at. */
export function avatar(ui, t, bot, word, size, under = t.chrome) {
  const { div, h_flex, svg } = ui;
  const mark = { working: t.working, blocked: t.blocked, done: t.done }[word], dot = Math.max(8, Math.round(size / 3.4));
  const asleep = word === "off" || word === "offline";
  return div().relative().flex_none().size(size)
    .child(h_flex().size(size).rounded(Math.round(size * 0.32)).bg(colorOf(bot)).items_center().justify_center()
      .when(asleep, (el) => el.opacity(0.72))
      .child(svg(`mods/bots/${asleep ? "asleep" : "awake"}.svg`).size(Math.round(size * 0.8)).text_color("#ffffff")))
    .when(Boolean(mark), (el) => el.child(div().absolute().right(-3).bottom(-3).size(dot + 4).rounded(dot).p(2).bg(under)
      .child(div().size(dot).rounded(dot).bg(mark ?? t.dim)
        .when(word === "working", (inner) => inner.loop("opacity", { from: 0.45, to: 1, period: 1200 })))));
}

/** A switch. What it turns on is said in `label`, for those who cannot see it. */
export function toggle(ui, t, id, on, label, onClick, { color = t.accent, off = false } = {}) {
  return ui.h_flex().id(id).flex_none().w(32).h(18).p(2).rounded(9).bg(on ? color : t.input).role("switch").accessibility_label(`${label}: ${on ? "on" : "off"}`).tooltip(label)
    .when(on, (el) => el.justify_end())
    .when(off, (el) => el.opacity(0.5))
    .when(!off, (el) => el.cursor_pointer().on_click(onClick))
    .child(ui.div().size(14).rounded(7).bg("#ffffff"));
}

/** A small rounded button with an icon or an element before its words. It stands out from a page and from what is raised on it. */
export function pill(ui, t, id, { icon, mark, label, tip, on = false, more = false, onClick }) {
  const { div, h_flex, svg } = ui;
  return h_flex().id(id).flex_none().h(26).max_w(220).px(9).gap(6).items_center().rounded(13).text_size(12).role("button")
    .text_color(on ? t.foreground : t.muted).bg(on ? t.selected : t.hover).cursor_pointer().hover((s) => s.bg(t.selected).text_color(t.foreground))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .on_click(onClick)
    .when(Boolean(mark), (el) => el.child(mark))
    .when(Boolean(icon), (el) => el.child(svg(icon).size(13).flex_none()))
    .child(div().min_w(0).truncate().child(label))
    .when(more, (el) => el.child(svg("mods/workspace-chrome/chevron-down.svg").size(11).flex_none()));
}

/**
 * A list of choices over the page, below what opens it, with `{ heading }`
 * between them where they are of several kinds. `menus` is where the page keeps
 * which one is open: a press beside the list closes it, and must not open it
 * again when that press is on what opened it.
 */
export function dropdown(ui, t, menus, id, trigger, choices, { width = 250 } = {}) {
  const { div, h_flex, v_flex, svg, Popup } = ui;
  const close = (cx) => { menus.open = null; menus.closed = { id, at: Date.now() }; cx.notify(); };
  const open = menus.open === id;
  const head = (text) => text ? div().flex_none().px(9).pt(7).pb(3).text_size(11).text_color(t.dim).child(text) : div().flex_none().h(1).mx(9).my(5).bg(t.border);
  const row = (one) => h_flex().id(`${id}-${one.key}`).flex_none().min_h(32).px(9).py(5).gap(9).items_center().rounded(7).role("menu_item").text_color(t.foreground)
    .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { close(cx); one.pick(cx); })
    .when(Boolean(one.mark), (el) => el.child(one.mark))
    .when(Boolean(one.icon), (el) => el.child(svg(one.icon).size(14).flex_none().text_color(t.muted)))
    .child(v_flex().flex_1().min_w(0)
      .child(div().truncate().text_size(12.5).child(one.label))
      .when(Boolean(one.note), (el) => el.child(div().text_size(11).text_color(t.dim).child(one.note))))
    .when(Boolean(one.on), (el) => el.child(svg("mods/workspace-chrome/check.svg").size(13).flex_none().text_color(t.accent)));
  return Popup.new(`${id}-popup`, trigger).when(open, (el) => el.content(v_flex().id(`${id}-list`).w(width).max_h(340).overflow_y_scroll().p(5).rounded(11)
    .border_1().border_color(t.border).bg(t.popover).role("menu").on_mouse_down_out((_e, cx) => close(cx))
    .children(choices.map((one) => "heading" in one ? head(one.heading) : row(one)))));
}

/** Opens a dropdown, or closes it. */
export function flip(menus, id, cx) {
  if (menus.closed?.id === id && Date.now() - menus.closed.at < 250) return;
  menus.open = menus.open === id ? null : id;
  cx.notify();
}

/** Where something is written to a bot: the text, what goes with it, and the button that sends it. */
export function desk(ui, t, { id, state, left = [], hint = "", busy = "", off, label, onSend }) {
  const { div, h_flex, v_flex, svg, Textarea } = ui;
  return v_flex().flex_none().w_full().max_w(780).rounded(16).border_1().border_color(t.input).bg(t.raised).pt(3).pb(8)
    .child(Textarea.new(state).w_full().px(14).py(9).text_size(13.5).text_color(t.foreground))
    .child(h_flex().pl(9).pr(8).gap(6).items_center()
      .children(left)
      .child(div().flex_1().min_w(0).truncate().px(4).text_size(11).text_color(t.dim).child(busy || hint))
      .child(h_flex().id(id).flex_none().size(28).rounded(14).items_center().justify_center().role("button").accessibility_label(label).tooltip(label)
        .bg(off ? t.input : t.solid).text_color(off ? t.dim : t.solid_foreground)
        .when(!off, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click(onSend))
        .child(svg("mods/bots/send.svg").size(15))));
}

/** How long ago that was, in as few letters as a list has room for. */
export function ago(at, now = Date.now()) {
  const s = (now - Date.parse(at ?? "")) / 1000;
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return s < 86400 * 30 ? `${Math.floor(s / 86400)}d` : `${Math.floor(s / 86400 / 30)}mo`;
}

/** When something is due, said from now. */
export function until(at, now = Date.now()) {
  const s = (Date.parse(at ?? "") - now) / 1000;
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "now";
  if (s < 3600) return `in ${Math.round(s / 60)}m`;
  return s < 86400 ? `in ${Math.round(s / 3600)}h` : `in ${Math.round(s / 86400)}d`;
}

const parts = (path) => String(path ?? "").replace(/\\/g, "/").replace(/\/+$/, "").split("/");
/** The last part of a path, `~` for the person's own folder. */
export const folderName = (path, home) => (path && home && parts(path).join("/") === parts(home).join("/") ? "~" : parts(path).pop());
/** A path with the person's own folder as `~`. */
export function tilde(path, home) {
  const [p, h] = [parts(path).join("/"), parts(home).join("/")];
  return h && (p === h || p.startsWith(`${h}/`)) ? `~${p.slice(h.length)}` : p;
}
/** The same where there is little room: its end says most. */
export function brief(path, home, room = 30) {
  const whole = tilde(path, home);
  if (whole.length <= room) return whole;
  const names = parts(whole);
  let end = names.pop();
  while (names.length && end.length + names.at(-1).length + 3 <= room) end = `${names.pop()}/${end}`;
  return `…/${end}`;
}

// What the pages of this mod draw alike. `ui` is what gpui gives, `t` the theme.

/** No line of a chat is longer, however wide the window is. */
export const WIDE = 780;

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

const rgb = (color) => /^#[0-9a-f]{6}/i.test(color ?? "") ? [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)) : null;
/** How light a color is, 0 to 1. */
const light = (color) => { const [r, g, b] = rgb(color) ?? []; return (r * 299 + g * 587 + b * 114) / 255000; };
/** The theme as the pages take it. One can have dark terminals in light windows: then the pages lie on what the windows are made of. */
export const legible = (t) => Math.abs(light(t.background) - light(t.foreground)) < 0.3 ? { ...t, background: t.surface, input: blend(t.surface, t.foreground, 0.35) } : t;

/** A color between two, `share` of the way from the first. */
export function blend(from, to, share) {
  const [a, b] = [rgb(from), rgb(to)];
  return a && b ? `#${a.map((v, i) => Math.round(v + (b[i] - v) * share).toString(16).padStart(2, "0")).join("")}` : from;
}
// What stands out of the page a little: bubbles, cards, round buttons. Solid
// and not see-through, so that a chat can pass under it.
export const card = (t) => blend(t.background, t.foreground, 0.065);
export const edge = (t) => blend(t.background, t.foreground, 0.1);
export const lit = (t) => blend(t.background, t.foreground, 0.13);

/** The bot's sheep. It sleeps while the bot has no terminal, and a dot says what the bot is at. */
export function avatar(ui, t, bot, word, size, under = t.canvas) {
  const { div, h_flex, svg } = ui;
  const mark = { working: t.working, blocked: t.blocked, done: t.done }[word], dot = Math.max(7, Math.round(size / 4.2));
  const asleep = word === "off" || word === "offline";
  return div().relative().flex_none().size(size)
    .child(h_flex().size(size).rounded(size / 2).bg(colorOf(bot)).items_center().justify_center()
      .when(asleep, (el) => el.opacity(0.72))
      .child(svg(`mods/bots/${asleep ? "asleep" : "awake"}.svg`).size(Math.round(size * 0.72)).text_color("#ffffff")))
    .when(Boolean(mark), (el) => el.child(div().absolute().right(-1).bottom(-1).size(dot + 4).rounded(dot).p(2).bg(under)
      .child(div().size(dot).rounded(dot).bg(mark ?? t.dim)
        .when(word === "working", (inner) => inner.loop("opacity", { from: 0.45, to: 1, period: 1200 })))));
}

/** Several bots as one picture: the first two, one over the other. */
export function herd(ui, t, bots, size, under = t.canvas) {
  const { div, h_flex, svg } = ui, one = Math.round(size * 0.7);
  if (!bots.length) return h_flex().size(size).flex_none().rounded(size / 2).bg(card(t)).items_center().justify_center().child(svg("mods/workspace-chrome/layers.svg").size(Math.round(size * 0.5)).text_color(t.muted));
  return div().relative().flex_none().size(size)
    .child(div().absolute().top(0).right(0).child(avatar(ui, t, bots[1] ?? bots[0], "idle", one)))
    .child(div().absolute().bottom(-2).left(-2).p(2).rounded(one).bg(under).child(avatar(ui, t, bots[0], "idle", one)));
}

const press = (_e, cx) => cx.stop_propagation();

/** A round button that is only its icon. It may lie in a row that moves the window. */
export function round(ui, t, id, icon, label, onClick, { size = 32, glyph = Math.round(size * 0.47), on = false, solid = false, bare = false, off = false } = {}) {
  const { h_flex, svg } = ui;
  return h_flex().id(id).relative().flex_none().size(size).rounded(size / 2).items_center().justify_center().role("button").accessibility_label(label).tooltip(label)
    .text_color(solid ? t.solid_foreground : on ? t.foreground : t.muted).when(!bare || on, (el) => el.bg(solid ? t.solid : on ? lit(t) : card(t)))
    .when(off, (el) => el.opacity(0.4))
    .when(!off, (el) => el.cursor_pointer().hover((s) => solid ? s.opacity(0.85) : s.bg(lit(t)).text_color(t.foreground)).on_click(onClick))
    .on_mouse_down("left", press)
    .child(svg(icon).size(glyph).flex_none());
}

/** The name over cards, and what can be done with all of them. */
export function label(ui, t, text, end = []) {
  const { div, h_flex } = ui;
  return h_flex().flex_none().px(11).gap(8).items_center().text_size(12).text_color(t.muted).child(div().flex_1().min_w(0).truncate().child(text)).children(end);
}

/** A word at the end of a section's name that does something. */
export const link = (ui, t, id, text, onClick) => ui.div().id(id).flex_none().text_size(12).text_color(t.muted).cursor_pointer().role("button").hover((s) => s.text_color(t.foreground)).on_click(onClick).child(text);

/** A soft card. */
export const plate = (ui, t) => ui.v_flex().flex_none().w_full().rounded(13).bg(card(t)).border_1().border_color(edge(t));

/** A line of a card with something to fill in or to choose: what it is, then `values`. */
export function line(ui, t, name, ...values) {
  const { div, h_flex } = ui;
  return h_flex().flex_none().min_h(46).px(14).py(8).gap(12).items_center()
    .child(div().flex_none().w(88).text_size(12.5).text_color(t.muted).child(name)).child(h_flex().flex_1().min_w(0).flex_wrap().gap(6).items_center().children(values));
}
/** What is to know about the line over it, below its values: those begin at `at`. */
export const under = (ui, t, text, bad = false, at = 114) => ui.div().pl(at).pr(14).pb(12).text_size(12).line_height("17px").text_color(bad ? t.blocked : t.muted).child(text);

/** A line in a card: a mark, what it is, more about it below, and what is at its end. */
export function entry(ui, t, id, { icon, mark, color = t.muted, title, note, noteColor = t.muted, end = [], onClick, tip }) {
  const { div, h_flex, v_flex, svg } = ui;
  return h_flex().id(id).flex_none().w_full().min_h(48).px(12).py(8).gap(11).items_center().rounded(13)
    .when(Boolean(onClick), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick)).when(Boolean(tip), (el) => el.tooltip(tip))
    .when(Boolean(icon), (el) => el.child(svg(icon).size(15).flex_none().text_color(color))).when(Boolean(mark), (el) => el.child(mark))
    .child(v_flex().flex_1().min_w(0).gap(1)
      .child(div().truncate().text_size(13).text_color(t.foreground).child(title))
      .when(Boolean(note), (el) => el.child(div().truncate().text_size(12).text_color(noteColor).child(note))))
    .children(end);
}
export const chevron = (ui, t) => ui.svg("mods/workspace-chrome/chevron-right.svg").size(14).flex_none().text_color(t.dim);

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
    .text_color(on ? t.foreground : t.muted).bg(on ? t.selected : t.hover).cursor_pointer().hover((s) => s.bg(t.selected).text_color(t.foreground)).on_mouse_down("left", press)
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
  const row = (one) => h_flex().id(`${id}-${one.key}`).flex_none().min_h(32).px(9).py(5).gap(9).items_center().rounded(9).role("menu_item").text_color(t.foreground)
    .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { close(cx); one.pick(cx); })
    .when(Boolean(one.mark), (el) => el.child(one.mark))
    .when(Boolean(one.icon), (el) => el.child(svg(one.icon).size(14).flex_none().text_color(t.muted)))
    .child(v_flex().flex_1().min_w(0)
      .child(div().truncate().text_size(12.5).child(one.label))
      .when(Boolean(one.note), (el) => el.child(div().text_size(11).text_color(t.dim).child(one.note))))
    .when(Boolean(one.on), (el) => el.child(svg("mods/workspace-chrome/check.svg").size(13).flex_none().text_color(t.accent)));
  return Popup.new(`${id}-popup`, trigger).when(open, (el) => el.content(v_flex().id(`${id}-list`).w(width).max_h(340).overflow_y_scroll().p(5).rounded(14)
    .border_1().border_color(edge(t)).bg(t.popover).shadow_lg().role("menu").on_mouse_down_out((_e, cx) => close(cx))
    .children(choices.map((one) => "heading" in one ? head(one.heading) : row(one)))));
}

/** Opens a dropdown, or closes it. */
export function flip(menus, id, cx) {
  if (menus.closed?.id === id && Date.now() - menus.closed.at < 250) return;
  menus.open = menus.open === id ? null : id;
  cx.notify();
}

/** Enter that sends has put a line break at the cursor as well: takes it out again. */
export function unbreak(state) {
  const text = state.value(), at = state.selected_range().start;
  if (text[at - 1] !== "\n") return;
  state.set_value(text.slice(0, at - 1) + text.slice(at));
  state.set_selected_range({ start: at - 1, end: at - 1 });
}

/**
 * Where something is written to: one line that grows, a button before it and
 * one that sends. With `left`, what goes with the text is in a row below it.
 */
export function desk(ui, t, { id, state, before, left = [], busy = "", off, label, onSend, words = "", stop }) {
  const { div, h_flex, v_flex, Textarea } = ui;
  const text = div().relative().flex_1().min_w(0)
    // The field's own words are the same for every bot.
    .when(Boolean(words) && !state.value(), (el) => el.child(div().absolute().left(6).right(6).top(9).truncate().text_size(14).line_height("20px").text_color(t.dim).child(words)))
    .child(Textarea.new(state).w_full().px(6).py(9).text_size(14).line_height("20px").text_color(t.foreground));
  const send = stop && off ? round(ui, t, `${id}-stop`, "mods/bots/stop.svg", "Stop", stop, { size: 28, glyph: 12, solid: true })
    : round(ui, t, id, "mods/bots/send.svg", label, onSend, { size: 28, glyph: 15, solid: !off, off });
  const frame = v_flex().flex_none().w_full().max_w(WIDE).rounded(20).border_1().border_color(edge(t)).bg(card(t)).shadow_md();
  if (!left.length) {
    return frame.child(h_flex().pl(before ? 6 : 10).pr(6).gap(4).items_end().children(before ? [div().pb(6).child(before)] : []).child(text).child(div().pb(5).child(send)));
  }
  return frame.child(h_flex().px(9).pt(3).child(text))
    .child(h_flex().pl(9).pr(6).pb(6).gap(6).items_end().child(h_flex().flex_1().min_w(0).flex_wrap().gap(6).items_center().children(left)
      .when(Boolean(busy), (el) => el.child(div().px(4).text_size(12).text_color(t.muted).child(busy)))).child(send));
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

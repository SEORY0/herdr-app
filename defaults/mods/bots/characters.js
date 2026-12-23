// What a bot looks like: a plain shape in one color, and two eyes that say what it is at. It
// bobs while it works, looks at a pointer that is on it, and hops or nods when it is pressed,
// written to or done. `ui` is what gpui gives, `t` the theme. The shapes are drawn in shapes/*.svg.
//
// A bot can work or wait for hours, so little goes on by itself. A loop of a position, or a move
// that begins later, builds the whole view again for each frame: only one at work has loops. The
// others make a short move now and then, when the view is drawn anyway.

// In hundredths of a character's size: where the middle between its eyes is, and how
// far they go from there to a side and up or down.
const SHAPES = {
  circle: [50, 48, 14, 13], square: [50, 48, 14, 13], pill: [50, 50, 18, 8], egg: [50, 52, 9, 12],
  triangle: [50, 63, 10, 7], diamond: [50, 50, 11, 9], drop: [50, 60, 9, 10], leaf: [50, 50, 12, 11],
  dome: [50, 53, 15, 9], clover: [50, 50, 14, 12], star: [50, 55, 7, 6], heart: [50, 43, 13, 9],
};
export const SHAPE_NAMES = Object.keys(SHAPES);
// What a bot gets by its id: more shapes or colors must not change those of anybody's bots.
const GIVEN_SHAPES = SHAPE_NAMES.slice(0, 12);

// Each color as a character's body, and stronger for what has white on it, such as a switch.
const COLORS = {
  cyan: ["#2fb5a4", "#1b8a7e"], orange: ["#ee8152", "#c8653a"], blue: ["#5b93f5", "#3f74d9"],
  purple: ["#9a86f8", "#7461e0"], green: ["#52b873", "#2f8f55"], pink: ["#ee72a8", "#c24f84"],
  red: ["#e85f5c", "#c4423f"], brown: ["#b48562", "#8a6145"], yellow: ["#f2c14b", "#96700f"],
  grey: ["#98a2ad", "#66717c"], white: ["#f1f0eb", "#7b7d84"],
};
export const COLOR_NAMES = Object.keys(COLORS);
const GIVEN_COLORS = COLOR_NAMES.slice(0, 6);
export const fill = (name) => COLORS[name]?.[1];

function hashOf(text, seed) {
  let hash = seed;
  for (const char of text) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return hash;
}
/** Its own color as `#rrggbb` or as a word of the list, else the word that its id always gets. */
function paintOf(bot) {
  const own = bot?.color ?? "";
  return Object.hasOwn(COLORS, own) || /^#[0-9a-f]{6}$/i.test(own) ? own : GIVEN_COLORS[hashOf(bot?.id ?? "", 0) % GIVEN_COLORS.length];
}
export const colorOf = (bot) => fill(paintOf(bot)) ?? paintOf(bot);
/** Its own shape, else the one that its id always gets. A newer app may know shapes that this one doesn't. */
export function shapeOf(bot) {
  const own = bot?.shape ?? "";
  // Not the hash of the color: with it each color would go with two shapes only.
  return Object.hasOwn(SHAPES, own) ? own : GIVEN_SHAPES[(hashOf(bot?.id ?? "", 7) >>> 5) % GIVEN_SHAPES.length];
}

const INK = "#17191e", PAPER = "#ffffff";
// A theme's own color can be written in other ways: then something in between.
const rgb = (hex) => (/^#[0-9a-f]{6}/i.test(hex) ? [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) : [128, 128, 128]);
function mix(from, to, part) {
  const end = rgb(to);
  return `#${rgb(from).map((v, i) => Math.round(v + (end[i] - v) * part).toString(16).padStart(2, "0")).join("")}`;
}
const bright = (hex) => rgb(hex).reduce((sum, v, i) => sum + (v / 255) ** 2.2 * [0.2126, 0.7152, 0.0722][i], 0);
/** How well two colors can be told apart: 1 is not at all. */
const apart = (a, b) => { const [low, high] = [bright(a), bright(b)].sort((x, y) => x - y); return (high + 0.05) / (low + 0.05); };
/** A body's color on the page `under`: white on white would not be seen. */
function bodyOn(color, under) {
  let body = color;
  for (let part = 0.1; apart(body, under) < 1.2 && part < 0.6; part += 0.1) body = mix(color, bright(under) > 0.4 ? INK : PAPER, part);
  return body;
}

// How far its eyes are apart, and how wide and high they are, in hundredths of its size.
const GAP = 27, LOOKS = { calm: [13, 23], curious: [14, 26], busy: [13, 16.5], asking: [15.5, 28], waking: [13, 15] };
const ASLEEP = ["off", "offline"];
// Where it looks by itself, a while each.
const GLANCES = [[0, 0], [0.7, 0.1], [0, 0], [-0.7, 0], [0.45, -0.6], [0, 0.2], [-0.4, 0.5], [0.8, -0.2]];
const GLANCE_MS = 3000, GLAD_MS = 900, POINTER_MS = 6000;
// What the pictures did last, by bot and size. A view draws itself again now and then
// as it is, so nothing here needs a timer of its own.
const lives = new Map();
// The drawing of a view that is under way: its theme object is new each time.
let pass = { t: null };

/** The bot moves up (-1) or down (1) and back. Two boxes go against each other, one of them later: `turn` says where they are. */
function leap(life, way) {
  if (life.turn) { life.first = -life.sign === way ? "outer" : "inner"; life.turn = 0; }
  else { life.sign = way; life.first = "outer"; life.turn = 1; }
}

function lifeOf(key, bot, word, now) {
  const heard = bot?.last?.from === "user" ? bot.last.at : null, worn = `${shapeOf(bot)} ${paintOf(bot)}`, slot = Math.floor(now / GLANCE_MS);
  let life = lives.get(key);
  if (!life) lives.set(key, life = { word, heard, worn, slot, turn: 0, sign: -1, first: "outer", glance: 0, blink: 0, glad: 0, over: false, gaze: [0, 0], at: 0 });
  if (life.worn !== worn || (life.word !== word && ["working", "blocked", "done"].includes(word))) leap(life, -1);
  else if (heard && heard !== life.heard) leap(life, 1);
  Object.assign(life, { word, worn, heard: heard ?? life.heard });
  if (life.slot !== slot) {
    life.slot = slot;
    // Now one of them does something and then another, not all in the same moment.
    const what = hashOf(key, slot);
    if (word === "blocked") leap(life, -1);
    else if (what % 3 === 0) life.glance = (what >>> 5) % GLANCES.length;
    else if (what % 3 === 1) life.blink ^= 1;
  }
  return life;
}

/** Where to look for a pointer that is so far from the middle, in few steps: each one draws the view again. */
export function gazeAt(dx, dy, size) {
  const far = Math.hypot(dx, dy), step = Math.PI / 8;
  if (far < size * 0.12) return [0, 0];
  const pull = far > size * 0.3 ? 1 : 0.6, angle = Math.round(Math.atan2(dy, dx) / step) * step;
  return [Math.cos(angle) * pull, Math.sin(angle) * pull].map((v) => Math.round(v * 100) / 100 || 0);
}

/** The pointer moves on it. */
function watch(life, here, size, e, cx) {
  const { x, y, width, height } = e.bounds, gaze = gazeAt(e.position.x - x - width / 2, e.position.y - y - height / 2, size), now = Date.now();
  const same = life.over && String(gaze) === String(life.gaze) && now - life.at < POINTER_MS;
  Object.assign(life, { over: true, gaze, at: now });
  if (!same) again(here, cx);
}
/** Draws the view again, but not for each step of the pointer. */
function again(here, cx) {
  if (here.asked) return;
  here.asked = true;
  const wait = 80 - (Date.now() - here.at);
  if (wait > 0) cx.timer.after(wait, (cx) => cx.notify()); else cx.notify();
}

/** A bot's character, `size` wide and high, on the color `under`. Those that are not `live` just sit there: in lists there are many of them. */
export function character(ui, t, bot, word, size, under = t.canvas, live = size >= 30) {
  const { div, svg } = ui, now = Date.now(), u = size / 100;
  if (pass.t !== t) pass = { t, at: now, asked: false, drawn: new Set() };
  const here = pass, key = `bots-face-${bot?.id ?? ""}-${size}`;
  // Two with the same ids would pull at each other.
  const life = live && !here.drawn.has(key) ? lifeOf(key, bot, word, now) : null;
  if (life) here.drawn.add(key);

  // One that rests there is no longer of interest. Nobody says so when a page goes away under it, either.
  const over = Boolean(life?.over) && now - life.at < POINTER_MS;
  const asleep = ASLEEP.includes(word), glad = (life?.glad ?? 0) > now;
  const name = shapeOf(bot), [x, y, rx, ry] = SHAPES[name];
  let body = bodyOn(COLORS[paintOf(bot)]?.[0] ?? paintOf(bot), under);
  const ink = bright(body) > 0.13 ? INK : PAPER;
  // It fades into the page while it sleeps, but not so far that its eyes are hard to see.
  if (asleep) body = mix(body, under, 0.3);
  const layer = () => div().absolute().left(0).top(0).size(size), box = (part) => (life ? layer().id(`${key}-${part}`) : layer());

  // Where it looks: at the pointer on it, at its work, or around.
  const busy = word === "working" && !over && !glad;
  const own = busy ? [0, 0.8] : asleep ? [0, 0.4] : word === "unknown" ? [0.8, -0.7] : word === "blocked" || !life ? [0, 0] : GLANCES[life.glance];
  const [gx, gy] = over ? life.gaze : own;

  const look = glad || (word === "done" && !over) ? "glad" : asleep ? "asleep" : word === "starting" ? "waking" : word === "blocked" ? "asking" : over ? "curious" : busy ? "busy" : "calm";
  const eye = (side) => {
    // The one that is turned away gets narrower, as on a ball.
    const away = 1 - 0.24 * Math.max(0, side * gx), middle = x + side * GAP / 2 * (1 - 0.06 * Math.abs(gx));
    // One that wakes up opens one eye first, and so does a sleeping one that the pointer is on.
    const shut = look === "glad" || (look === "asleep" && !over) || (["asleep", "waking"].includes(look) && side < 0);
    if (shut) {
      const w = 21 * u, h = w * 14 / 24;
      return svg(`mods/bots/shapes/eye-${look === "glad" ? "happy" : "closed"}.svg`).absolute().left(middle * u - w / 2).top((y + (look === "glad" ? -1 : 3)) * u - h / 2).w(w).h(h).text_color(ink);
    }
    // One that asks something looks at you with one eye wide open.
    const [wide, high] = LOOKS[look] ?? LOOKS.waking, small = look === "asking" && side < 0 ? 0.62 : 1, w = wide * away * Math.sqrt(small) * u, h = high * small * u;
    const one = div().absolute().left(middle * u - w / 2).top(y * u - h / 2).w(w).h(h).rounded(w / 2).bg(ink).overflow_hidden();
    if (!life) return one;
    // A lid that goes over the eye, down one time and up the next: a blink without a second drawing.
    return ["left", "top", "width", "height"].reduce((el, side) => el.transition(side, 140), one.id(`${key}-eye${side}`))
      .child(div().id(`${key}-lid${side}`).absolute().left(-1).top(life.blink ? h * 1.1 : -h * 1.1).w(w + 2).h(h).bg(body).transition("top", { duration: 170, easing: "linear" }));
  };
  const eyes = [eye(-1), eye(1)];
  // At work it bobs, and its eyes go along the lines of what it reads. Not all of them in step.
  const pace = 1 + hashOf(bot?.id ?? "", 3) % 5 * 0.07;
  const face = box("gaze").left(gx * rx * u).top(gy * ry * u).when(Boolean(life), (el) => el.transition("left", 180).transition("top", 180))
    .children(busy ? [layer().loop("left", { from: -0.8 * rx * u, to: 0.8 * rx * u, period: 2600 * pace }).children(eyes)] : eyes);

  let whole = layer().child(svg(`mods/bots/shapes/${name}.svg`).absolute().left(0).top(0).size(size).text_color(body)).child(face);
  if (life) {
    const by = life.sign * 9 * u, soon = { duration: 150, easing: "ease-out" }, later = { duration: 190, delay: 150, easing: "ease-in" };
    const inner = box("inner").top(life.turn ? -by : 0).transition("top", life.first === "inner" ? soon : later).child(whole);
    whole = box("outer").top(life.turn ? by : 0).transition("top", life.first === "outer" ? soon : later).child(inner);
  }
  if (word === "working") whole = layer().loop("top", { from: -3 * u, to: 3 * u, period: 1300 * pace }).child(whole);

  const mark = { working: t.working, blocked: t.blocked, done: t.done }[word], dot = Math.min(18, Math.max(6, Math.round(size / 3.9)));
  return div().relative().flex_none().size(size)
    .when(Boolean(life), (el) => el.id(key)
      .on_mouse_move((e, cx) => watch(life, here, size, e, cx))
      .on_hover((on, cx) => { if (!on && life.over) { life.over = false; again(here, cx); } })
      .on_mouse_down("left", (_e, cx) => {
        leap(life, -1);
        if (!asleep) { life.glad = Date.now() + GLAD_MS; cx.timer.after(GLAD_MS + 20, (cx) => cx.notify()); }
        cx.notify();
      }))
    .child(whole)
    .when(Boolean(mark), (el) => el.child(div().absolute().right(-3).bottom(-3).size(dot + 4).rounded(dot).p(2).bg(under)
      .child(div().size(dot).rounded(dot).bg(mark ?? t.dim)
        .when(word === "working", (inner) => inner.loop("opacity", { from: 0.45, to: 1, period: 1200 })))));
}

/** Its shape alone and a little larger: in the page's color it parts a character from what is behind it. */
export const rim = (ui, bot, size, color) => ui.svg(`mods/bots/shapes/${shapeOf(bot)}.svg`).absolute().left(-2).top(-2).size(size + 4).text_color(color);

// Choosing

const another = (names, now) => { const rest = names.filter((name) => name !== now); return rest[Math.floor(Math.random() * rest.length)]; };

/** All that `bot` can look like. `choose({ shape, color }, cx)` gets what the person chose, one of them or both. */
function choices(ui, t, id, bot, choose, under) {
  const { div, h_flex, v_flex } = ui, shape = shapeOf(bot), color = paintOf(bot);
  const press = (el, name, change) => el.flex_none().cursor_pointer().role("button").accessibility_label(name).tooltip(name).on_click((_e, cx) => choose(change(), cx));
  const shapes = SHAPE_NAMES.map((name) => press(h_flex().id(`${id}-${name}`), name, () => ({ shape: name })).size(42).rounded(11).items_center().justify_center()
    .when(name === shape, (el) => el.bg(t.selected)).when(name !== shape, (el) => el.hover((s) => s.bg(t.hover)))
    .child(character(ui, t, { shape: name, color }, "idle", 28, under, false)));
  const colors = COLOR_NAMES.map((name) => press(div().id(`${id}-${name}`), name, () => ({ color: name })).size(20).rounded(10).border_2().border_color(name === color ? t.foreground : "#00000000").when(name === color, (el) => el.p(2))
    .child(div().size_full().rounded(10).bg(bodyOn(COLORS[name][0], under))));
  return v_flex().flex_none().w(252).gap(8)
    .child(h_flex().flex_wrap().children(shapes))
    .child(h_flex().px(2).justify_between().children(colors))
    .child(press(h_flex().id(`${id}-surprise`), "Surprise me", () => ({ shape: another(SHAPE_NAMES, shape), color: another(COLOR_NAMES, color) }))
      .h(28).mt(2).rounded(14).items_center().justify_center().bg(t.hover).text_size(12.5).text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground)).child("Surprise me"));
}

/** For a bot that is still to be made: how it will look, and beside it what to choose from. */
export function chooser(ui, t, id, bot, choose, under) {
  return ui.h_flex().flex_none().flex_wrap().gap(22).py(6).items_center().child(character(ui, t, bot, "idle", 92, under)).child(choices(ui, t, id, bot, choose, under));
}

// What was chosen for a bot and is not on its way to the daemon yet.
const chosen = new Map();

/** The picture of a bot, on a page about it. A press opens what to choose from, and what is chosen is kept at once. */
export function picker(host, ui, t, bot, word, size, under) {
  const { div, v_flex, Popup } = ui, { menus } = host, id = `bots-look-${bot.id}`;
  const choose = (change, cx) => {
    let kept = { shape: bot.shape, color: bot.color };
    Object.assign(bot, change); // to be seen before the daemon says it
    chosen.set(bot.id, { ...chosen.get(bot.id), ...change });
    host.act(cx, `look:${bot.id}`, async () => {
      // One at a time, and also what is chosen meanwhile.
      while (chosen.has(bot.id)) {
        const next = chosen.get(bot.id);
        chosen.delete(bot.id);
        try {
          await host.botd(["bot", "update", bot.id, ...Object.entries(next).flatMap(([key, value]) => [`--${key}`, value])]);
        } catch (e) {
          // Such as a program from before there were shapes.
          chosen.delete(bot.id);
          Object.assign(bot, kept);
          throw e;
        }
        kept = { ...kept, ...next };
        if (!chosen.has(bot.id)) await host.overview();
      }
    });
  };
  // It lies where a press can move the window.
  const trigger = div().id(id).flex_none().cursor_pointer().role("button").accessibility_label(`Change how ${bot.name} looks`).tooltip("Change how it looks").on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => {
    // The press that closed it was on the picture.
    if (menus.closed?.id === id && Date.now() - menus.closed.at < 250) return;
    menus.open = menus.open === id ? null : id;
    cx.notify();
  }).child(character(ui, t, bot, word, size, under));
  return Popup.new(`${id}-popup`, trigger).anchor("top_center").when(menus.open === id, (el) => el.content(v_flex().id(`${id}-list`).mt(6).p(10).rounded(14).border_1().border_color(mix(t.background, t.foreground, 0.1)).bg(t.popover).shadow_lg()
    .on_mouse_down_out((_e, cx) => { Object.assign(menus, { open: null, closed: { id, at: Date.now() } }); host.notice = null; cx.notify(); })
    .child(choices(ui, t, id, bot, choose, t.popover))
    // Over the panel there is no other place to say that it was not taken.
    .when(Boolean(host.part === "tabs" && host.notice?.bad), (list) => list.child(div().w(252).pt(8).px(2).text_size(12).line_height("17px").text_color(t.blocked).child(host.notice.text)))));
}

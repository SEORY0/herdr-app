import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import * as characters from "../defaults/mods/bots/characters.js";
import { herd } from "../defaults/mods/bots/look.js";

const { COLOR_NAMES, SHAPE_NAMES, character, chooser, colorOf, fill, gazeAt, picker, shapeOf } = characters as any;

// Elements that keep what they were told, without pretending to be native GPUI layout.
function element(first?: any): any {
  const node: any = { first, children: [], moves: {} };
  const el: any = new Proxy(node, { get: (_, method: string) => {
    if (method === "node") return node;
    return (...args: any[]) => {
      if (method === "when") { if (args[0]) args[1](el); }
      else if (method === "child" || method === "content") node.children.push(args[0]?.node ?? args[0]);
      else if (method === "children") node.children.push(...args[0].map((child: any) => child?.node ?? child));
      else if (method === "transition" || method === "loop") node.moves[`${method} ${args[0]}`] = args[1];
      else node[method] = method.startsWith("on_") ? args.at(-1) : args[0] ?? true;
      return el;
    };
  } });
  return el;
}
const ui = { div: element, svg: element, h_flex: element, v_flex: element, Popup: { new: (_id: string, trigger: any) => element().child(trigger) } };
const all = (node: any): any[] => [node, ...(node?.children ?? []).flatMap(all)];
const part = (nodes: any[], name: string) => nodes.find((node) => node?.id?.endsWith?.(`-${name}`));

// The app's own themes, as the window shows them. A view gets a new object each time that it is drawn.
const DARK = { chrome: "#101114", background: "#17191d", popover: "#25272b", working: "#e3b341", blocked: "#f0715c", done: "#6aa1ff" };
const LIGHT = { chrome: "#f1f1ee", background: "#ffffff", popover: "#ffffff", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const draw = (bot: any, word = "idle", size = 84, t: any = { ...DARK }, under = t.background) => all(character(ui, t, bot, word, size, under).node);
const body = (nodes: any[]) => nodes.find((node) => SHAPE_NAMES.some((name: string) => node.first === `mods/bots/shapes/${name}.svg`));
const eyes = (nodes: any[]) => nodes.filter((node) => node.overflow_hidden || /\/eye-/.test(node.first ?? ""));
/** What its eyes are, from left to right: an arc, or how high they are open. */
const looks = (nodes: any[]) => eyes(nodes).map((node) => node.first ? node.first.match(/eye-(\w+)/)[1] : node.h);

let now = Date.parse("2026-01-10T00:00:00Z");
const pass = (ms: number) => setSystemTime(new Date(now += ms));
beforeEach(() => pass(60_000));
afterAll(() => setSystemTime());

function context() {
  const cx: any = { asked: 0, timers: [] as Function[], notify() { cx.asked += 1; }, timer: { after: (_ms: number, f: Function) => { cx.timers.push(f); } } };
  return cx;
}

test("a bot looks as its id says until somebody chooses, and a look that is not known here changes nothing", () => {
  // Written down here: more shapes or colors must not change anybody's bots.
  const names = ["noa", "mori", "ada", "ivy", "reviewer"].map((id) => ({ id }));
  expect(names.map(shapeOf)).toEqual(["drop", "leaf", "square", "dome", "triangle"]);
  expect(names.map(colorOf)).toEqual(["cyan", "orange", "cyan", "blue", "pink"].map(fill));
  expect([shapeOf({ id: "noa", shape: "star" }), colorOf({ id: "noa", color: "red" }), colorOf({ id: "noa", color: "#12ab9F" })]).toEqual(["star", fill("red"), "#12ab9F"]);
  for (const odd of ["comet", "constructor", "", null]) expect([shapeOf({ id: "noa", shape: odd }), colorOf({ id: "noa", color: odd })]).toEqual(["drop", fill("cyan")]);
  // Among many, each of the twelve shapes is there in each of the six colors.
  const many = Array.from({ length: 2000 }, (_, i) => ({ id: `bot-${i}` }));
  expect(new Set(many.map((bot) => `${shapeOf(bot)} ${colorOf(bot)}`)).size).toBe(72);
});

test("each shape has a drawing of its own that takes the color it is given", async () => {
  const folder = new URL("../defaults/mods/bots/shapes/", import.meta.url), drawn = await readdir(folder);
  expect(drawn.sort()).toEqual([...SHAPE_NAMES, "eye-closed", "eye-happy"].map((name) => `${name}.svg`).sort());
  for (const name of drawn) {
    const svg = await readFile(new URL(name, folder), "utf8");
    expect(svg).toContain('"currentColor"');
    expect(svg).not.toMatch(/#[0-9a-f]{3}|rgb|url\(|<image/i);
  }
  // Those are the words that nightherd-botd takes: is_word in config.rs.
  expect([...SHAPE_NAMES, ...COLOR_NAMES].filter((name) => !/^[a-z]{1,16}$/.test(name))).toEqual([]);
});

test("each picture that a mod takes from this one is there", async () => {
  const mods = new URL("../defaults/mods/", import.meta.url), named = new Set<string>();
  for (const mod of ["bots", "sheet-side", "sheet-tabs"]) for (const file of (await readdir(new URL(`${mod}/`, mods))).filter((name) => name.endsWith(".js"))) {
    for (const [, name] of (await readFile(new URL(`${mod}/${file}`, mods), "utf8")).matchAll(/"mods\/bots\/([\w-]+)\.svg"/g)) named.add(`${name}.svg`);
  }
  expect(named.has("awake.svg")).toBe(true); // what stands for the bots elsewhere
  expect((await readdir(new URL("bots/", mods))).filter((name) => name.endsWith(".svg")).sort()).toEqual([...named].sort());
});

const light = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
function contrast(a: string, b: string) {
  const [low, high] = [light(a), light(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

test("the eyes stand out on each color, and each color on both themes", () => {
  for (const { chrome, background, popover } of [DARK, LIGHT]) for (const under of [chrome, background, popover]) for (const color of [...COLOR_NAMES, "#000000", "#ffffff"]) {
    // Less so while it sleeps: then it fades into the page.
    for (const [word, eyesOn, onPage] of [["idle", 4.5, 1.2], ["off", 3, 1.1]] as const) {
      const nodes = draw({ id: "seen", shape: "circle", color }, word, 22, { ...DARK }, under), on = body(nodes).text_color, [eye] = eyes(nodes);
      expect(contrast(eye.bg ?? eye.text_color, on)).toBeGreaterThan(eyesOn);
      expect(contrast(on, under)).toBeGreaterThan(onPage);
    }
  }
});

test("its eyes and the dot say what it is at, whatever its size", () => {
  for (const size of [16, 22, 28, 84]) {
    const at = (word: string) => draw({ id: `at-${word}` }, word, size), [calm, same] = looks(at("idle"));
    expect(same).toBe(calm);
    for (const word of ["off", "offline"]) expect(looks(at(word))).toEqual(["closed", "closed"]);
    expect(looks(at("done"))).toEqual(["happy", "happy"]);
    // One eye is open first, one that asks is wide open, and one that reads is narrow.
    expect([looks(at("starting"))[0], looks(at("starting"))[1] < calm]).toEqual(["closed", true]);
    expect([looks(at("blocked"))[0] < calm, looks(at("blocked"))[1] > calm]).toEqual([true, true]);
    expect(looks(at("working")).every((high) => high < calm)).toBe(true);
    const dots = (word: string) => at(word).map((node) => node.bg).filter((color) => [DARK.working, DARK.blocked, DARK.done].includes(color));
    expect(["working", "blocked", "done", "idle", "starting", "unknown", "off", "offline"].map(dots)).toEqual([[DARK.working], [DARK.blocked], [DARK.done], [], [], [], [], []]);
  }
});

test("only a bot at work moves by itself", () => {
  for (const word of ["working", "blocked", "done", "idle", "starting", "unknown", "off", "offline"]) for (const size of [22, 84]) {
    const nodes = draw({ id: `still-${word}` }, word, size);
    const loops = nodes.flatMap((node) => Object.keys(node.moves ?? {}).filter((move) => move.startsWith("loop")).map((move) => [move, node.children.length]));
    // It bobs, it reads, and its dot fades: without children, for the scene does that one alone.
    expect(loops.sort()).toEqual(word === "working" ? [["loop left", 2], ["loop opacity", 0], ["loop top", 1]] : []);
    expect(nodes.some((node) => node.frames)).toBe(false);
    // A move that waits first has the view drawn all that time: only a jump may, on its way back.
    if (size === 84) expect(nodes.filter((node) => Object.values(node.moves).some((move: any) => move?.delay)).map((node) => node.id.split("-").at(-1))).toEqual(["inner"]);
    // In a list there are many: those have nothing that listens.
    else expect(nodes.filter((node) => node.id || Object.keys(node).some((key) => key.startsWith("on_")))).toEqual([]);
  }
  // A little, as large as it is, and not all in step.
  const bob = (id: string, size: number) => draw({ id }, "working", size).map((node) => node.moves?.["loop top"]).find(Boolean);
  for (const size of [18, 34, 62]) expect([bob("noa", size).to, bob("noa", size).from].map((by) => Math.round(by / size * 100))).toEqual([3, -3]);
  expect(new Set(["noa", "mori", "ada", "ivy", "rex"].map((id) => bob(id, 34).period)).size).toBeGreaterThan(2);
});

test("its eyes follow the pointer that is on it, and the view is drawn again only when they go elsewhere", () => {
  expect([gazeAt(40, 0, 84), gazeAt(40, 4, 84), gazeAt(0, -40, 84), gazeAt(-38, 37, 84), gazeAt(4, 4, 84)]).toEqual([[1, 0], [1, 0], [0, -1], [-0.71, 0.71], [0, 0]]);
  expect(gazeAt(15, 0, 84)[0]).toBeLessThan(gazeAt(40, 0, 84)[0]);

  const bot = { id: "eyes" }, cx = context();
  let nodes = draw(bot);
  const at = (x: number, y: number) => ({ position: { x, y }, bounds: { x: 500, y: 100, width: 84, height: 84 } });
  const gaze = () => [part(nodes, "gaze").left, part(nodes, "gaze").top].map(Math.sign);
  const point = (x: number, y: number) => {
    pass(100);
    nodes[0].on_mouse_move(at(x, y), cx);
    nodes = draw(bot);
    return gaze();
  };
  // Where else in the window the pointer goes is nothing to it.
  expect(nodes[0].on_window_mouse_move).toBeUndefined();
  const [calm] = looks(nodes);
  expect([point(580, 142), cx.asked]).toEqual([[1, 0], 1]);
  expect([point(582, 146), cx.asked]).toEqual([[1, 0], 1]);
  expect([point(542, 180), cx.asked]).toEqual([[0, 1], 2]);
  expect([point(543, 143), cx.asked]).toEqual([[0, 0], 3]);
  expect(looks(nodes)[0]).toBeGreaterThan(calm);
  // It leaves: its eyes are its own again.
  nodes[0].on_hover(true, cx);
  expect(cx.asked).toBe(3);
  pass(100);
  nodes[0].on_hover(false, cx);
  nodes = draw(bot);
  expect([looks(nodes)[0], cx.asked]).toEqual([calm, 4]);
  // It rests there, or the page went away under it.
  expect([point(580, 142), looks(nodes)[0] > calm]).toEqual([[1, 0], true]);
  pass(7000);
  expect(looks(draw(bot))[0]).toBe(calm);

  // Several steps of the pointer within a moment are one drawing.
  nodes = draw(bot);
  for (const x of [502, 542, 580]) nodes[0].on_mouse_move(at(x, 170), cx);
  expect([cx.asked, cx.timers.length]).toEqual([5, 1]);

  // One at work reads on, and looks up when the pointer is on it. It bobs all the same.
  const loops = () => draw(bot, "working").flatMap((node) => Object.keys(node.moves ?? {}).filter((move) => /^loop (left|top)/.test(move))).sort();
  nodes[0].on_hover(false, cx);
  expect(loops()).toEqual(["loop left", "loop top"]);
  nodes = draw(bot, "working");
  nodes[0].on_mouse_move(at(542, 142), cx);
  expect(loops()).toEqual(["loop top"]);
});

/** Where it goes first, up (-1) or down (1). After that it has to come back. */
function jump(before: any[], after: any[]) {
  const [first, then] = ["outer", "inner"].map((name) => ({ by: part(after, name).top - part(before, name).top, wait: part(after, name).moves["transition top"].delay ?? 0 })).sort((a, b) => a.wait - b.wait);
  expect(first.by + then.by).toBe(0);
  return Math.sign(first.by);
}

test("it hops when it is pressed, begins, is done or asks, and nods at a message", () => {
  const bot: any = { id: "alive", last: { from: "user", at: "1" } }, cx = context();
  let nodes = draw(bot);
  const next = (word = "idle") => { const before = nodes; nodes = draw(bot, word); return jump(before, nodes); };
  expect(next()).toBe(0);
  nodes[0].on_mouse_down({}, cx);
  expect([next(), looks(nodes), cx.asked]).toEqual([-1, ["happy", "happy"], 1]);
  pass(1000);
  cx.timers.shift()(cx);
  expect([next(), looks(nodes)[0] > 0, cx.asked]).toEqual([0, true, 2]);

  bot.last = { from: "user", at: "2" };
  expect([next(), next()]).toEqual([1, 0]);
  bot.last = { from: "alive", at: "3" }; // its own answer
  expect(next()).toBe(0);
  expect([next("working"), next("working"), next("blocked"), next("done"), next("idle"), next("off")]).toEqual([-1, 0, -1, -1, 0, 0]);
  bot.shape = "heart";
  expect(next("off")).toBe(-1);
  // One that sleeps is not glad about a press.
  nodes[0].on_mouse_down({}, cx);
  expect([next("off"), looks(nodes)]).toEqual([-1, ["closed", "closed"]]);
  // One that waits for the person hops now and then, whenever the view is drawn anyway.
  next("blocked");
  pass(3000);
  expect([next("blocked"), next("blocked")]).toEqual([-1, 0]);
});

test("of the same picture twice in a view only one is alive", () => {
  const t = { ...DARK }, bot = { id: "twice" }, [one, two, small] = [84, 84, 34].map((size) => draw(bot, "blocked", size, t));
  expect([one, two, small].map((nodes) => Boolean(nodes[0].id))).toEqual([true, false, true]);
  const ids = [...one, ...two, ...small].map((node) => node.id).filter(Boolean);
  expect(new Set(ids).size).toBe(ids.length);
  expect(looks(two)).toEqual(looks(one));
  expect(Boolean(draw(bot, "blocked")[0].id)).toBe(true);
});

test("of two bots that stand for a room the one in front has a rim of the page's color", () => {
  const nodes = all((herd as any)(ui, { ...DARK }, [{ id: "one", shape: "star" }, { id: "two", shape: "heart" }, { id: "three" }], 34, "#101010").node).filter((node) => /shapes\/(?!eye)/.test(node.first ?? ""));
  expect(nodes.map((node) => [node.first, node.text_color === "#101010"])).toEqual([["mods/bots/shapes/heart.svg", false], ["mods/bots/shapes/star.svg", true], ["mods/bots/shapes/star.svg", false]]);
  expect(nodes[1].size).toBeGreaterThan(nodes[2].size);
});

/** A page with the picture of `bot` on it, whose view does one thing of a kind at a time, as main.js does. */
function page(bot: any) {
  const cx = context(), doing = new Set();
  const host: any = {
    part: "tabs", menus: {}, calls: [], looked: 0, notice: null, answer: async () => {},
    botd: async (args: string[]) => { host.calls.push(args); await host.answer(); }, overview: async () => { host.looked += 1; },
    act(_cx: any, name: string, work: Function) {
      if (doing.has(name)) return;
      doing.add(name);
      host.notice = null;
      host.work = work(cx).catch((e: Error) => { host.notice = { text: e.message, bad: true }; }).finally(() => doing.delete(name));
    },
  };
  const nodes = () => all(picker(host, ui, { ...DARK }, bot, "idle", 84, DARK.background).node);
  return { host, cx, nodes, find: (id: string) => nodes().find((node) => node?.id === id), press: (id: string) => nodes().find((node) => node?.id === id).on_click({}, cx) };
}

test("a press on the picture opens what to choose from, and a choice is seen at once and kept", async () => {
  const bot = { id: "ada", name: "Ada", shape: "circle", color: "blue" }, { host, cx, nodes, find, press } = page(bot);
  expect(find("bots-look-ada-star")).toBeUndefined();
  press("bots-look-ada");
  expect(nodes().filter((node) => node?.role === "button").map((node) => node.accessibility_label)).toEqual(["Change how Ada looks", ...SHAPE_NAMES, ...COLOR_NAMES, "Surprise me"]);
  press("bots-look-ada-star");
  expect([bot.shape, body(nodes()).first]).toEqual(["star", "mods/bots/shapes/star.svg"]);
  // Chosen while the first one is on its way: that goes after it, in one.
  for (const name of ["heart", "red", "egg"]) press(`bots-look-ada-${name}`);
  await host.work;
  expect(host.calls).toEqual([["bot", "update", "ada", "--shape", "star"], ["bot", "update", "ada", "--shape", "egg", "--color", "red"]]);
  expect([host.looked, host.notice]).toEqual([1, null]);

  // A press beside the list closes it. If it is one on the picture, that does not open it again.
  find("bots-look-ada-list").on_mouse_down_out({}, cx);
  press("bots-look-ada");
  expect(find("bots-look-ada-star")).toBeUndefined();
  pass(1000);
  press("bots-look-ada");
  expect(find("bots-look-ada-star")).toBeDefined();
  press("bots-look-ada");
  expect(find("bots-look-ada-star")).toBeUndefined();
});

test("a look that is not taken goes back to what the bot has, and the list says why", async () => {
  const bot: any = { id: "bob", name: "Bob", color: "blue" }, { host, cx, nodes, find, press } = page(bot);
  const told = () => nodes().filter((node) => node.children?.includes("unknown option --shape")).length;
  press("bots-look-bob");
  let answers = 0;
  host.answer = async () => { if (answers++) throw new Error("unknown option --shape"); };
  press("bots-look-bob-red");
  press("bots-look-bob-star");
  expect([bot.shape, bot.color]).toEqual(["star", "red"]);
  await host.work;
  expect([bot.shape, bot.color, told()]).toEqual([undefined, "red", 1]);
  // And the next choice does not send it again.
  host.answer = async () => {};
  press("bots-look-bob-pink");
  await host.work;
  expect([host.calls.at(-1), told()]).toEqual([["bot", "update", "bob", "--color", "pink"], 0]);
  // It is not there any more when the list is opened again.
  host.answer = async () => { throw new Error("unknown option --shape"); };
  press("bots-look-bob-egg");
  await host.work;
  expect(told()).toBe(1);
  // In the panel and in a dialog it is said below the page.
  expect(["panel", null, "tabs"].map((part) => (host.part = part, told()))).toEqual([0, 0, 1]);
  find("bots-look-bob-list").on_mouse_down_out({}, cx);
  pass(1000);
  press("bots-look-bob");
  expect(told()).toBe(0);
});

test("Surprise me is always another look", async () => {
  const bot = { id: "cy", name: "Cy" }, { host, press } = page(bot);
  press("bots-look-cy");
  for (let i = 0; i < 40; i++) {
    const before = [shapeOf(bot), colorOf(bot)];
    press("bots-look-cy-surprise");
    await host.work;
    expect([shapeOf(bot) === before[0], colorOf(bot) === before[1], host.calls.at(-1).length]).toEqual([false, false, 7]);
  }
});

test("a new bot is made with the look that was chosen in its form", async () => {
  const cx = context(), draft: any = { id: "dee", shape: null, color: null };
  const nodes = () => all(chooser(ui, { ...DARK }, "look", draft, (change: object) => Object.assign(draft, change), DARK.background).node);
  const picture = () => body(nodes()).first;
  expect(picture()).toBe(`mods/bots/shapes/${shapeOf({ id: "dee" })}.svg`);
  for (const name of ["heart", "yellow"]) nodes().find((node) => node?.id === `look-${name}`).on_click({}, cx);
  expect([picture(), draft]).toEqual(["mods/bots/shapes/heart.svg", { id: "dee", shape: "heart", color: "yellow" }]);

  // The part of the view that makes it, with nothing of the app behind it.
  const main = await readFile(new URL("../defaults/mods/bots/main.js", import.meta.url), "utf8");
  const names = [...main.matchAll(/^import \{ (.*) \} from .*;$/gm)].flatMap(([, list]) => list.split(", "));
  const Bots = new Function(...names, `${main.replace(/^import .*;\r?\n/gm, "").replace("export default class Bots", "class Bots")}; return Bots;`)(...names.map((name) => (name === "View" ? class {} : () => null)));
  const calls: string[][] = [], input = (text: string) => ({ value: () => text });
  for (const look of [{ shape: "heart", color: "yellow" }, { shape: null, color: null }]) {
    const view = { form: "bot", newId: input("dee"), newName: input(""), newAbout: input(""), newModel: input(""), library: [], draft: { harness: "claude", members: [], autonomy: "ask", packs: [], ...look } };
    await new Promise<void>((done) => Object.assign(Object.create(Bots.prototype), view, { act: (_cx: any, _name: string, work: Function) => work(cx).then(done), botd: async (args: string[]) => { calls.push(args); }, overview() {}, rouse() {}, select() {}, converse() {} }).create(cx));
  }
  expect(calls).toEqual([["bot", "create", "dee", "--harness", "claude", "--shape", "heart", "--color", "yellow"], ["bot", "create", "dee", "--harness", "claude"]]);
});

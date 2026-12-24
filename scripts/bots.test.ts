import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import * as transcript from "../defaults/mods/bots/transcript.js";
import * as clientModule from "../defaults/mods/bots/client.js";
import * as automations from "../defaults/mods/bots/automations.js";
import * as diffModule from "../defaults/mods/bots/diff.js";
import * as homeModule from "../defaults/mods/bots/home.js";
import * as library from "../defaults/mods/bots/library.js";
import * as looks from "../defaults/mods/bots/look.js";
import * as storeModule from "../defaults/mods/bots/store.js";

const { clock, complete, fromChannel, fromRoom, hints, items, notices, segments, squeeze, typing, unread } = transcript as any;
const { client, places } = clientModule as any;
const { lookout } = storeModule as any;
const mods = new URL("../defaults/mods/", import.meta.url);
const read = (path: string) => readFile(new URL(path, mods), "utf8");
const bare = (source: string) => source.replace(/^import .*;\r?\n/gm, "").replace(/^export (default )?/gm, "");
const manifest = JSON.parse(await read("bots/mod.json"));
const shipped = JSON.parse(await readFile(new URL("../defaults/layouts/main.json", import.meta.url), "utf8"));

// main.js gets its window from the test. Its other files need none, and are taken as it imports them.
const source = await read("bots/main.js");
const files: Record<string, any> = {};
for (const [, names, file] of source.matchAll(/^import \{ (.*) \} from "\.\/(.*)";\r?$/gm)) {
  const module = await import(new URL(`bots/${file}`, mods).href);
  for (const name of names.split(", ")) files[name] = module[name];
}
// The button of the terminals' sidebar, which leads back to the bots.
const views = bare(await read("sheet-side/sidebar.js")) + bare(await read("sheet-side/views.js"));

// Element descriptions: they run conditional builders and keep text and clicks,
// without pretending to be native GPUI layout.
function element(): any {
  const node: any = { id: "", children: [] };
  const el: any = new Proxy(node, { get: (_, method) => {
    if (method === "node") return node;
    return (...args: any[]) => {
      if (method === "id") node.id = args[0];
      if (method === "on_click") node.click = args[0];
      if (method === "on_hover") node.point = args[0];
      if (method === "on_size_change") node.resize = args[0];
      if (method === "child" || method === "content") node.children.push(args[0]?.node ?? args[0]);
      if (method === "children") node.children.push(...args[0].map((child: any) => child?.node ?? child));
      if (method === "when" && args[0]) args[1](el);
      return el;
    };
  } });
  return el;
}
const textOf = (node: any): string => typeof node === "string" ? node : (node?.children ?? []).map(textOf).filter(Boolean).join(" ").trim();
function find(node: any, id: string): any {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function field() {
  const on: Record<string, Function> = {};
  let value = "", at = 0;
  const cx = { notify() {}, spawn(work: Function) { return work(cx); } };
  return {
    value: () => value, focus() {}, blur() {}, set_auto_grow() {},
    set_value(next: string) { value = next; at = next.length; },
    /** What a person does: only that tells the mod of a change. */
    type(next: string) { this.set_value(next); on.change?.({}, cx); },
    selected_range: () => ({ start: at, end: at }),
    set_selected_range(range: { start: number }) { at = range.start; },
    on(event: string, handler: Function) { on[event] = handler; },
    emit: (event: string, e: unknown, cx: unknown) => on[event]?.(e, cx),
  };
}

const ok = (body: object) => ({ code: 0, stdout: JSON.stringify({ ok: true, ...body }), stderr: "" });
const no = (code: string, error: string) => ({ code: 1, stdout: JSON.stringify({ ok: false, code, error }), stderr: "" });
const ada = { id: "ada", name: "Ada", harness: "claude", model: "opus", message_count: 2, queue: { queued: 1, delivering: 0 }, open_choices: 0 };
const bob = { id: "bob", name: "Bob", harness: "codex", message_count: 0, queue: { queued: 0, delivering: 0 }, open_choices: 0 };
const design = { id: "design", name: "Design", members: ["ada", "bob"], default_host: "ada", max_hops: 3, max_replies_per_turn: 5, message_count: 1 };
const colors = { background: "#131315", canvas: "#0e0e10", surface: "#1b1b1e", foreground: "#ededef", muted: "#9b9ba3", dim: "#6d6d76" };

type Options = {
  answers?: Record<string, any>; look?: object; platform?: object; layout?: object; terminals?: any[]; panes?: any[]; data?: Record<string, any>; agents?: any[];
  spaces?: any[]; programs?: any[]; folder?: string | null;
};

/** A window, what its copies of the mod share, and a nightherd-botd that answers from `answers`, by the command's first words. `look` is what it says of itself at one look. */
function open_window(options: Options = {}) {
  const root = options.layout ? structuredClone(options.layout) : null;
  const node = (id: string, from: any = root): any => {
    if (from?.id === id) return from;
    for (const child of from?.children ?? []) {
      const found = node(id, child);
      if (found) return found;
    }
    return null;
  };
  const it: any = {
    node, terminals: options.terminals ?? [], panes: options.panes ?? [], calls: [], effects: [], area: { y: 0, height: 0, content: 0 }, // where every scroll area is
    look: { bots: [ada, bob], rooms: [design], routines: [], tasks: [], channels: [], waiting: [], problems: [], autostart: null, settings: { coding: { agent: "claude", agents: ["claude", "codex"], autonomy: "ask", projects: [], packs: [], cloud: false } }, ...options.look },
    answers: {
      status: ok({ version: "0" }), overview: () => ok(it.look), activity: ok({ activity: [], more: false }), history: ok({ entries: [] }), "room history": ok({ room: design, messages: [] }),
      "routine list": () => ok({ routines: it.look.routines }), "routine notices": ok({ notices: [] }), "task list": ok({ tasks: [] }), "library list": ok({ packs: [] }), ...options.answers,
    },
  };
  const data = it.data = new Map<string, any>(Object.entries(options.data ?? {})), soon: any[] = [], beats: Function[] = [];
  const cx = it.cx = {
    notify() {}, stop_propagation() {}, write_to_clipboard: (text: string) => it.effects.push(["copy", text]), open_url: (url: string) => it.effects.push(["open_url", url]),
    spawn: (work: Function) => work(cx),
    timer: {
      after(ms: number, f: Function) {
        const one = { f, cancel() { one.f = () => {}; } };
        if (ms <= 200) soon.push(one);
        return one;
      },
      every: (_ms: number, f: Function) => { beats.push(f); },
    },
  } as any;
  /** Until nothing that is due or answered is left. */
  it.settle = async () => {
    do {
      for (const one of soon.splice(0)) one.f(cx);
      await new Promise((done) => setTimeout(done));
    } while (soon.length);
  };
  it.run = (name: string, args: any) => {
    it.effects.push([name, args]);
    const at = node(args?.stack ?? args?.id);
    if (name === "layout.select") at.active = args.child;
    if (name === "layout.show" || name === "layout.hide") at.hidden = name === "layout.hide";
    if (name === "layout.resize") at.size = { px: args.px };
    // The app brings what a pane shows to the front, and with it the view of the tabs.
    if (name === "agent.focus" && root && it.panes.some((pane: any) => pane.terminal === args.terminal)) {
      node("center").active = "work";
      node("work-view").active = "main";
    }
  };
  it.globals = {
    ...files, everyone: lookout(), View: class {}, div: element, svg: element, image: element, h_flex: element, v_flex: element, PathBuilder: { fill: element }, Background: { linear_gradient() {} }, globalThis: { window: { paint_path: element } },
    InputState: { new: field }, TextareaState: { new: field }, Input: { new: element }, Textarea: { new: element }, Popup: { new: (_id: string, trigger: any) => element().child(trigger) },
    TextView: { markdown: (_id: string, text: string) => element().child(text) },
    ScrollHandle: { new: () => ({ offset: () => ({ y: it.area.y }), viewport_size: () => ({ height: it.area.height }), content_size: () => ({ height: it.area.content }), scroll_to_item: (i: number) => it.effects.push(["scroll", i]) }) },
    exec: async (command: string, args: string[]) => {
      it.calls.push(args.slice(1));
      const key = Object.keys(it.answers).filter((k) => args.slice(1).join(" ").startsWith(k)).sort((a, b) => b.length - a.length)[0];
      const answer = typeof it.answers[key] === "function" ? await it.answers[key](args.slice(1), command) : it.answers[key];
      if (!answer) throw new Error(`unexpected ${args.join(" ")}`);
      return answer;
    },
    hc: async (args: string[]) => { it.effects.push(["hc", ...args]); return { code: 0, stdout: args.includes("interrupt") ? '{"outcome":"interrupted"}' : "$ screen\n", stderr: "" }; },
    home: () => "/home/me", terminals: () => it.terminals, agents: () => options.agents ?? [], panes: () => it.panes, spaces: () => options.spaces ?? [], focused: () => null, layout: () => root, theme: () => colors, settings: () => ({ zoom: 1, font_family: "Mono" }),
    window: () => options.platform ?? { platform: "linux", visible: true }, knownAgents: async () => options.programs ?? [{ key: "claude", name: "Claude Code", installed: true }, { key: "codex", name: "Codex", installed: true }], pickFolder: async () => options.folder === undefined ? "/work/shop" : options.folder, nextCommand: () => new Promise(() => {}),
    run: it.run, notify: (n: object) => it.effects.push(["notify", n]), openOverlay: (o: object) => it.effects.push(["openOverlay", o]), closeOverlay: (id: string) => it.effects.push(["closeOverlay", id]),
    shared: (key: string) => data.get(key) ?? null, setShared: (key: string, value: any) => { data.set(key, value); },
  };
  /** Each copy's timer that comes every second, in turn. */
  it.beat = async () => { for (const beat of beats) beat(cx); await it.settle(); };
  return it;
}

/** A copy of the mod, as a tab or a dialog has it, or as one part of the default layout; alone in a window unless `window` says in which. */
async function open(options: Options & { props?: object; window?: any; checking?: boolean } = {}) {
  const w = options.window ?? open_window(options);
  const globals = { ...w.globals, props: () => options.props ?? {}, checking: () => Boolean(options.checking) };
  const Bots = new Function(...Object.keys(globals), `${bare(source)}; return Bots;`)(...Object.values(globals));
  const view = new Bots();
  view.init({}, w.cx);
  await w.settle();
  const draw = () => view.render(w.cx).node;
  const click = async (id: string) => {
    const target = find(draw(), id);
    if (!target?.click) throw new Error(`nothing to click at ${id}`);
    target.click({}, w.cx);
    await w.settle();
  };
  return Object.assign(Object.create(w), { view, draw, click, window: w, text: (id?: string) => textOf(id ? find(draw(), id) : draw()) });
}

/** The default layout's parts of the mod, all in one window. */
async function shell(options: Options = {}) {
  const w = open_window({ layout: shipped, ...options }), parts: Record<string, any> = {};
  for (const part of ["foot", "side", "head", "page", "tabs", "panel", "crew", "work", "over"]) parts[part] = await open({ window: w, props: { part } });
  const { botsSwitch } = new Function(...Object.keys(w.globals), `${views}; return { botsSwitch };`)(...Object.values(w.globals));
  // What one of them does shows in the others at their next look at it.
  const settle = async () => { for (let i = 0; i < 3; i++) { for (const part of Object.values(parts)) part.draw(); await w.settle(); } };
  await settle();
  const press = async (part: string, id: string) => { await parts[part].click(id); await settle(); };
  const back = async () => { find(botsSwitch(colors, false, "#222222").node, "sheet-bots").click({}, w.cx); await settle(); };
  // Some seconds later: the lists are asked for again.
  const later = async () => { w.globals.everyone.at = 0; for (let i = 0; i < 3; i++) await w.beat(); await settle(); };
  return Object.assign(w, { parts, settleAll: settle, press, back, later, says: () => textOf(botsSwitch(colors, false, "#222222").node), text: (part: string, id?: string) => parts[part].text(id), showing: () => [w.node("center").active, w.node("work-view").active, w.node("bot-work-body").active] });
}

test("the manifest stays out of layouts and opens from the palette", () => {
  expect(manifest.place).toBe("none");
  expect(manifest.palette.map((p: any) => p.command)).toEqual(["mod.open", "tab.new"]);
});

test("tool calls are split from Markdown, other code blocks stay in it", () => {
  expect(segments("Look:\n```tool bash\nls -la\n```\nand\n```js\nlet a;\n```")).toEqual([
    { tool: null, text: "Look:" }, { tool: "bash", text: "ls -la" }, { tool: null, text: "and\n```js\nlet a;\n```" },
  ]);
  expect(segments("~~~tool_result: read\n```\nx\n```\n~~~")).toEqual([{ tool: "read", text: "```\nx\n```" }]);
  // Inside another block it is text about a tool call; toolbox is no tool call.
  expect(segments("````md\n```tool a\nb\n```\n````")).toHaveLength(1);
  expect(segments("```toolbox\nb\n```")[0].tool).toBeNull();
  expect(segments("```tool a\nnever closed")).toEqual([{ tool: "a", text: "never closed" }]);
  expect(segments(undefined)).toEqual([]);
});

test("a terminal's screen is squeezed to what it says", () => {
  expect(squeeze(`\n> hi${"\n  ".repeat(20)}\n${"─".repeat(200)}\n❯ \n${"-".repeat(60)}\n\n`)).toBe(`\n> hi\n\n\n${"─".repeat(48)}\n❯ \n${"-".repeat(60)}`);
  expect(squeeze("a\n\n\nb")).toBe("a\n\n\nb");
});

test("a bot's log becomes one item per message with its delivery steps", () => {
  const message = { message_id: "m1", bot: "ada", from: "user", kind: "message", state: "queued" };
  const list = items([
    { event: "delivered", at: "t0", message: { ...message, message_id: "m0", state: "delivered" } },
    { event: "queued", at: "t1", message: { ...message, text: "hi" } },
    { event: "sent", at: "t2", message: { ...message, message_id: "m2", bot: "bob", from: "ada", kind: "dm", text: "psst" } },
    { event: "retrying", at: "t3", message: { ...message, last_error: "boom" } },
    { event: "delivered", at: "t4", message: { ...message, state: "delivered" } },
  ]);
  expect(list.map((i: any) => [i.from, i.to, i.text, i.state, i.outgoing])).toEqual([
    ["user", "ada", "hi", "delivered", false], ["ada", "bob", "psst", "queued", true],
  ]);
  expect(list[0].steps.map((s: any) => [s.event, s.error])).toEqual([["queued", null], ["retrying", "boom"], ["delivered", null]]);
  expect(list[0].error).toBeNull();
});

test("a bot's answers are in its chat as its own bubbles", async () => {
  const entries = [
    { event: "queued", at: "t1", message: { message_id: "m1", bot: "ada", from: "user", kind: "message", state: "queued", text: "hi" } },
    { event: "delivered", at: "t2", message: { message_id: "m1", bot: "ada", from: "user", kind: "message", state: "delivered" } },
    { event: "replied", at: "t3", message: { message_id: "m2", bot: "user", from: "ada", kind: "reply", state: "delivered", text: "**Hello**\n```tool bash\nls\n```" } },
  ];
  expect(items(entries).map((i: any) => [i.from, i.to, i.outgoing])).toEqual([["user", "ada", false], ["ada", "user", true]]);
  const s = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  const answer = textOf(find(s.draw(), "bots-msg-out-m2"));
  // Nothing about a delivery, which it never had, or about who says it to whom: only the two talk here.
  expect(answer).toBe("**Hello** Tool: bash");
});

test("a room's message shows its own words, not the context around them", () => {
  const context = JSON.stringify({ message: { text: "```\nfenced\n``` @ada" }, recent_messages: [] }, null, 2);
  const text = `[herdr room design] You are @ada.\n\`\`\`json\n${context}\n\`\`\`\nTo answer, run this`;
  const message = { kind: "room", client_id: "room:design:msg:m1:to:ada", text };
  expect(fromRoom(message)).toEqual({ room: "design", text: "```\nfenced\n``` @ada" });
  expect(fromRoom({ ...message, text: "odd" })).toEqual({ room: "design", text: "odd" });
  expect(fromRoom({ kind: "message", text })).toBeNull();
});

test("mentions are offered and completed where they are typed", () => {
  const names = ["ada", "bob", "everyone"];
  expect(typing("ask @a", 6)).toEqual({ start: 4, query: "a" });
  expect(typing("me@a", 4)).toBeNull();
  expect(hints(names, "ask @b", 6)).toEqual(["bob"]);
  expect(hints(names, "ask", 3)).toEqual(names);
  expect(hints(names, "@", 1)).toEqual(names);
  expect(complete("ask @b now", 6, "bob")).toEqual({ text: "ask @bob now", cursor: 9 });
  expect(complete("ask", 3, "ada")).toEqual({ text: "ask @ada ", cursor: 9 });
});

test("loop guards and strangers are put in words", () => {
  const targets = [{ bot: "ada", state: "queued" }, { bot: "bob", state: "blocked", reason: "hop_limit" }];
  expect(notices({ targets, mentions: { unknown: ["zed"] } }, design)).toEqual([
    "Loop guard: @bob not asked, the hop limit of 3 is reached", "Not in this room: @zed",
  ]);
  expect(notices({ targets: [{ bot: "bob", state: "blocked", reason: "turn_limit" }] }, design)[0]).toContain("replies per turn (5)");
  expect(notices({}, design)).toEqual([]);
  expect(unread(5, 3)).toBe(2);
  expect(unread(1, 3)).toBe(0);
  expect(clock("nonsense")).toBe("");
});

test("the client looks where nightherd-botd may be and keeps the daemon's codes", async () => {
  const tried: string[] = [];
  let reply: any = ok({ bots: [] });
  const botd = client(async (command: string, args: string[]) => {
    tried.push(command);
    if (command !== "/h/.local/bin/nightherd-botd") throw new Error(`herdr.exec: cannot start ${command}: program not found`);
    expect(args[0]).toBe("--json");
    if (reply instanceof Error) throw reply;
    return reply;
  }, places("/h"));
  await botd(["bot", "list"]);
  await botd(["bot", "list"]);
  expect(tried).toEqual(["nightherd-botd", "/h/.local/bin/nightherd-botd", "/h/.local/bin/nightherd-botd"]);
  for (const [answer, code] of [
    [no("not_found", "no bot"), "not_found"], [{ code: 101, stdout: "", stderr: "panic" }, "bad_answer"], [new Error("timed out"), "no_answer"],
  ] as const) {
    reply = answer;
    await expect(botd(["bot", "list"])).rejects.toMatchObject({ code });
  }
  const none = client(async () => { throw new Error("cannot start: No such file or directory"); }, places("/h"));
  await expect(none(["status"])).rejects.toMatchObject({ code: "missing" });
});

test("the list shows live status, harness, queue and what is new", async () => {
  const terminals = [
    { address: "t1", state: "live", status: "working", labels: { "herdr.bot": "ada" } },
    { address: "vps/t2", state: "live", status: "idle", labels: { "herdr.bot": "bob" } }, // another machine's bob
  ];
  const s = await open({ terminals, data: { "bots.seen": { "bot:ada": 1, "room:design": 1, "bot:gone": 4 } } });
  const row = find(s.draw(), "bots-bot:ada");
  expect(textOf(row)).toContain("Ada working claude · opus 1 queued 1");
  expect(textOf(find(s.draw(), "bots-bot:bob"))).toBe("Bob not running codex");
  expect(textOf(find(s.draw(), "bots-room:design"))).toBe("Design ada, bob");
  await s.click("bots-bot:ada");
  // Seen now, and what is gone is forgotten.
  expect(s.data.get("bots.seen")).toEqual({ "bot:ada": 2, "bot:bob": 0, "room:design": 1 });
  // The first time ever nothing counts as new.
  expect(textOf(find((await open()).draw(), "bots-bot:ada"))).toBe("Ada not running claude · opus 1 queued");
});

test("what one view showed is not new in another, and only what is on screen counts as shown", async () => {
  const tab = await open({ props: { bot: "ada" }, data: { "bots.seen": { "bot:ada": 1 } } });
  const other = await open({ window: tab.window });
  const label = () => textOf(find(other.draw(), "bots-bot:ada"));
  // Not drawn yet: its tab is behind another one.
  expect(label()).toEndWith("queued 1");
  tab.draw();
  tab.view.tick(tab.cx, false);
  await tab.settle();
  expect(tab.data.get("bots.seen")["bot:ada"]).toBe(2);
  expect(label()).toEndWith("queued");
  // A view that looked earlier doesn't take the count back.
  tab.data.set("bots.seen", { ...tab.data.get("bots.seen"), "bot:ada": 3 });
  tab.draw();
  tab.view.tick(tab.cx, false);
  await tab.settle();
  expect(tab.data.get("bots.seen")["bot:ada"]).toBe(3);
});

test("a chat stays at its end until the person scrolls up", async () => {
  const said = (n: number) => ok({ room: design, messages: Array.from({ length: n }, (_, i) => ({ seq: i, from: "ada", text: `${i}`, at: "t", deliveries: [] })) });
  const s = await open({ props: { room: "design" }, answers: { "room history": said(9) } });
  const look = async (area: object) => {
    s.effects.length = 0;
    Object.assign(s.area, area);
    s.view.tick(s.cx, false);
    await s.settle();
    return s.effects.filter(([what]) => what === "scroll");
  };
  // To what is under the last message, which can be taller than the chat.
  expect(find(s.draw(), "bots-log-room:design").children).toHaveLength(10);
  expect(await look({ y: 500, height: 500, content: 1000 })).toEqual([["scroll", 9]]);
  s.answers["room history"] = said(10);
  expect(await look({})).toEqual([["scroll", 10]]);
  // The composer or the screen took some of its height.
  expect(await look({ height: 300 })).toEqual([["scroll", 10]]);
  expect(await look({ y: 700 })).toEqual([["scroll", 10]]);
  // A message was laid out later.
  expect(await look({ content: 1200 })).toEqual([["scroll", 10]]);
  expect(await look({ y: 900 })).toEqual([["scroll", 10]]);
  // Something was opened, and a look came before it was laid out.
  s.view.toggle("steps-m1", s.cx);
  expect(await look({})).toEqual([]);
  s.view.scroll.held = 0;
  expect(await look({ content: 1300 })).toEqual([]);
  expect(await look({ y: 700, content: 1000 })).toEqual([["scroll", 10]]);
  // Scrolled up, also in between a change of its size and the next look.
  expect(await look({ y: 200, height: 250 })).toEqual([]);
  s.answers["room history"] = said(11);
  expect(await look({ height: 500 })).toEqual([]);
  expect(await look({ y: 700, height: 300 })).toEqual([["scroll", 11]]);
  // What the person sends is shown, wherever they were.
  expect(await look({ y: 100 })).toEqual([]);
  s.answers["room send"] = ok({ message: {} });
  s.view.composer.type("@ada hi");
  await s.click("bots-send");
  expect(s.effects).toContainEqual(["scroll", 11]);
});

test("a daemon that is down, missing or broken is said, not thrown", async () => {
  const off = await open({ answers: { status: no("not_running", "daemon is not running"), "core ensure": ok({ started: true }) } });
  expect(off.text()).toContain("The daemon is offline");
  expect(textOf(find(off.draw(), "bots-bot:ada"))).toContain("daemon offline");
  off.answers.status = ok({});
  await off.click("bots-daemon");
  expect(off.calls).toContainEqual(["core", "ensure"]);
  expect(off.text()).not.toContain("offline");

  const missing = await open({ answers: { status: () => { throw new Error("herdr.exec: cannot start nightherd-botd: program not found"); } } });
  expect(missing.text()).toContain("nightherd-botd is not installed");
  expect(find(missing.draw(), "bots-daemon")).toBeNull();

  const broken = await open({ props: { bot: "ada" }, answers: { overview: { code: 101, stdout: "", stderr: "it panicked" }, history: no("io", "disk full") } });
  expect(broken.text()).toContain("it panicked");

  const log = await open({ props: { bot: "ada" }, answers: { history: no("io", "disk full") } });
  expect(log.text()).toContain("Couldn't load the messages: disk full");
});

test("nightherd check starts nothing", async () => {
  const s = await open({ checking: true });
  expect(s.calls).toEqual([]);
  expect(s.text()).toContain("Looking…");
});

test("a chat shows messages with foldable tool calls and delivery steps", async () => {
  const message = { message_id: "m1", bot: "ada", from: "user", kind: "message" };
  const entries = [
    { event: "queued", at: "2026-01-01T00:00:00Z", message: { ...message, text: "Run **it**\n```tool bash\nls\n```", state: "queued" } },
    { event: "failed", at: "2026-01-01T00:00:01Z", message: { ...message, state: "failed", last_error: "boom" } },
  ];
  const s = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  expect(s.text()).toContain("Run **it**");
  expect(s.text()).toContain("Tool: bash");
  expect(s.text()).toContain("Failed: boom");
  expect(s.text()).not.toContain("Gave up");
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).not.toContain("ls");
  await s.click("bots-tool-in-m1-1");
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toContain("ls");
  await s.click("bots-steps-in-m1");
  expect(s.text()).toContain("Gave up: boom");
  expect(s.effects).toContainEqual(["scroll", 1]);
});

test("a blocked bot asks for an answer in its terminal; peeking reads its screen", async () => {
  const terminals = [{ address: "t1", state: "live", status: "error", labels: { "herdr.bot": "ada" } }];
  const s = await open({ props: { bot: "ada", overlay: "o1" }, terminals });
  expect(s.text()).toContain("Ada needs you");
  await s.click("bots-respond");
  expect(s.effects.slice(-2)).toEqual([["closeOverlay", "o1"], ["terminal.peek", { terminal: "t1" }]]);
  await s.click("bots-peek");
  expect(s.effects).toContainEqual(["hc", "read", "t1"]);
  expect(textOf(find(s.draw(), "bots-screen"))).toContain("$ screen");
  await s.click("bots-peek");
  expect(find(s.draw(), "bots-screen")).toBeNull();
  const shown = await open({ props: { bot: "ada" }, terminals, panes: [{ terminal: "t1" }] });
  await shown.click("bots-terminal");
  expect(shown.effects.at(-1)).toEqual(["agent.focus", { terminal: "t1" }]);
});

test("a send that got no answer is repeated under the same key, and the draft kept", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { send: () => { throw new Error("timed out"); } } });
  s.view.composer.type("--help me");
  await s.click("bots-send");
  expect(s.text()).toContain("timed out");
  expect(s.view.composer.value()).toBe("--help me");
  s.answers.send = ok({ message: {} });
  await s.click("bots-send");
  const sent = s.calls.filter((c) => c[0] === "send");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0].slice(0, 3)).toEqual(["send", "ada", "--client-id"]);
  expect(sent[0].slice(-2)).toEqual(["--", "--help me"]);
  expect(s.view.composer.value()).toBe("");
  s.view.composer.type("--help me");
  await s.click("bots-send");
  expect(s.calls.filter((c) => c[0] === "send")[2][3]).not.toBe(sent[0][3]);
});

test("what is sent shows at once and in order, while the next is written", async () => {
  const entries: object[] = [], under: { logged: Function; answered: Function }[] = [];
  const s = await open({ props: { bot: "ada" }, answers: {
    history: () => ok({ entries }),
    // Slow, as on a busy machine.
    send: (args: string[]) => new Promise((done) => under.push({
      logged: () => entries.push({ event: "queued", at: new Date().toISOString(), message: { message_id: `m${entries.length}`, client_id: args[3], bot: "ada", from: "user", kind: "message", state: "queued", text: args.at(-1) } }),
      answered: () => done(ok({ message: {} })),
    })),
  } });
  const say = async (text: string) => { s.view.composer.type(text); s.view.composer.emit("submit", {}, s.cx); await s.settle(); };
  const bubbles = () => { const all: string[] = []; const walk = (el: any) => { if (/^bots-msg-/.test(el?.id ?? "")) all.push(textOf(el)); for (const child of el?.children ?? []) walk(child); }; walk(s.draw()); return all; };
  await say("안녕하세요");
  expect(s.view.composer.value()).toBe("");
  expect(bubbles()).toEqual(["안녕하세요 Sending…"]);
  await say("하나 더");
  s.view.composer.type("그리고");
  // The second waits for the first, so that they arrive as they were said.
  expect(s.calls.filter((c) => c[0] === "send")).toHaveLength(1);
  expect(bubbles()).toEqual(["안녕하세요 Sending…", "하나 더 Sending…"]);
  under[0].logged();
  under[0].answered();
  await s.settle();
  expect(bubbles()).toEqual(["안녕하세요 Queued", "하나 더 Sending…"]);
  // The log can have it before the answer is there: then it is not shown twice.
  under[1].logged();
  await s.view.converse();
  expect(bubbles()).toEqual(["안녕하세요 Queued", "하나 더 Queued"]);
  under[1].answered();
  await s.settle();
  // Nor is it gone afterwards, and what is being written stays.
  expect(bubbles()).toEqual(["안녕하세요 Queued", "하나 더 Queued"]);
  expect(s.calls.filter((c) => c[0] === "send").map((c) => c.at(-1))).toEqual(["안녕하세요", "하나 더"]);
  expect(s.view.composer.value()).toBe("그리고");
});

test("what did not get out is back where it was written, before what was written since", async () => {
  let fail: Function = () => {};
  const s = await open({ props: { bot: "ada" }, answers: { send: () => new Promise((_done, no) => { fail = () => no(new Error("timed out")); }) } });
  const say = async (text: string) => { s.view.composer.type(text); await s.click("bots-send"); };
  await say("one");
  await say("two");
  s.view.composer.type("thr");
  fail();
  await s.settle();
  // The second did not try its luck without the first.
  expect(s.calls.filter((c) => c[0] === "send")).toHaveLength(1);
  expect(s.view.composer.value()).toBe("one\n\ntwo\n\nthr");
  expect(s.text()).toContain("timed out");
  expect(s.text()).not.toContain("Sending…");
  // With another chat open meanwhile it is in its own one, and the person is told whose it is.
  await s.view.composer.set_value("");
  await say("for ada");
  s.view.show({ kind: "bot", id: "bob" }, s.cx);
  s.view.composer.type("for bob");
  fail();
  await s.settle();
  expect(s.view.composer.value()).toBe("for bob");
  expect(s.text()).toContain("Not sent to Ada: timed out");
  s.view.select({ kind: "bot", id: "ada" });
  expect(s.view.composer.value()).toBe("for ada");
});

test("what got there is not brought back when only the answer did not come", async () => {
  for (const [at, list, answer] of [[{ bot: "ada" }, "history", "entries"], [{ room: "design" }, "room history", "messages"]] as const) {
    const log: object[] = [];
    const s = await open({ props: at, answers: {
      [list]: () => ok({ [answer]: log, room: design }),
      [answer === "entries" ? "send" : "room send"]: async (args: string[]) => {
        const message = { message_id: "m1", client_id: args[args.indexOf("--client-id") + 1], bot: "ada", from: "user", kind: "message", state: "queued", text: args.at(-1), created_at: new Date().toISOString() };
        log.push(answer === "entries" ? { event: "queued", at: message.created_at, message } : message);
        throw new Error("timed out");
      },
    } });
    s.view.composer.type("Look at it");
    await s.click("bots-send");
    expect(s.view.composer.value()).toBe("");
    expect(s.text()).toContain("Look at it");
    expect(s.text()).not.toContain("timed out");
    expect(s.text()).not.toContain("Sending…");
  }
});

test("Enter sends without the line break it types; with Shift it is one", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { send: ok({}) } });
  s.view.composer.type("one\ntwo");
  s.view.composer.set_selected_range({ start: 4 });
  s.view.composer.emit("submit", { shift: true }, s.cx);
  await s.settle();
  expect(s.calls.some((c: string[]) => c[0] === "send")).toBe(false);
  s.view.composer.emit("submit", { shift: false }, s.cx);
  await s.settle();
  expect(s.calls.find((c) => c[0] === "send")!.at(-1)).toBe("onetwo");
});

test("each chat keeps its draft, and a late answer never lands in another one", async () => {
  let release: Function = () => {};
  const entries = [{ event: "queued", at: "", message: { message_id: "m", bot: "ada", from: "user", kind: "message", state: "queued", text: "for ada" } }];
  const s = await open();
  s.answers.history = (args: string[]) => args[1] === "ada" ? new Promise((done) => { release = () => done(ok({ entries })); }) : ok({ entries: [] });
  s.view.show({ kind: "bot", id: "ada" }, s.cx);
  s.view.composer.type("draft for ada");
  s.view.show({ kind: "bot", id: "bob" }, s.cx);
  expect(s.view.composer.value()).toBe("");
  release();
  await s.settle();
  expect(s.text()).not.toContain("for ada");
  expect(s.text()).toContain("Nothing said yet.");
  s.view.select({ kind: "bot", id: "ada" });
  expect(s.view.composer.value()).toBe("draft for ada");
});

test("a room shows who was reached and who the loop guard stopped, and sends with mentions", async () => {
  const messages = [
    { message_id: "m1", from: "user", hop: 0, text: "hello", created_at: "", to_default_host: true, mentions: {}, targets: [{ bot: "ada", state: "delivered" }] },
    { message_id: "m2", from: "ada", hop: 3, text: "@bob @zed @user?", created_at: "", mentions: { user: true, unknown: ["zed"] }, targets: [{ bot: "bob", state: "blocked", reason: "hop_limit" }] },
  ];
  const s = await open({ props: { room: "design" }, answers: { "room history": ok({ room: design, messages }), "room send": ok({}) } });
  // That all went well is said only to who asks.
  expect(s.text("bots-msg-m1")).toBe("hello");
  find(s.draw(), "bots-msg-m1").point(true, s.cx);
  await s.click("bots-steps-m1");
  expect(s.text("bots-msg-m1")).toContain("To the host, for it mentions nobody @ada delivered");
  const second = s.text("bots-msg-m2");
  expect(second).toStartWith("Ada @bob @zed @user?");
  expect(second).toContain("Loop guard: @bob not asked");
  expect(second).toContain("Not in this room: @zed");
  s.view.composer.type("please @b");
  expect(find(s.draw(), "bots-hint-ada")).toBeNull();
  await s.click("bots-hint-bob");
  expect(s.view.composer.value()).toBe("please @bob ");
  await s.click("bots-send");
  const sent = s.calls.find((c) => c[1] === "send")!;
  expect(sent.slice(0, 4)).toEqual(["room", "send", "design", "--client-id"]);
  expect(sent.at(-1)).toBe("please @bob");
});

test("stopping a member takes back its queue and ends its turn where it can", async () => {
  const terminals = [{ address: "t1", state: "live", status: "working", labels: { "herdr.bot": "ada" } }];
  const answers = { "room stop": ok({ cancelled: ["m1", "m2"] }) };
  const s = await open({ props: { room: "design" }, terminals, answers });
  await s.click("bots-stop-ada");
  expect(s.calls).toContainEqual(["room", "stop", "design", "ada"]);
  expect(s.effects).toContainEqual(["hc", "--json", "interrupt", "t1"]);
  expect(s.text()).toContain("@ada: 2 waiting messages taken back. Its turn has ended.");
  await s.click("bots-stop-bob"); // nothing under way
  expect(s.effects.filter(([what]: string[]) => what === "hc")).toHaveLength(1);
});

test("members join and leave from the room", async () => {
  const cy = { ...bob, id: "cy", name: "Cy" };
  const s = await open({ props: { room: "design" }, look: { bots: [ada, bob, cy] }, answers: { "room join": ok({}), "room leave": no("not_found", "not a member") } });
  await s.click("bots-join-cy");
  expect(s.calls).toContainEqual(["room", "join", "design", "cy"]);
  await s.click("bots-leave-bob");
  expect(s.text()).toContain("not a member");
});

test("bots and rooms are made from their forms", async () => {
  const s = await open({ answers: { "bot create": ok({ bot: {} }), "room create": ok({ room: {} }) } });
  await s.click("bots-new-bot");
  s.view.newId.type("not an id");
  expect(s.text()).toContain("Use 1 to 64 letters");
  expect(find(s.draw(), "bots-create").click).toBeUndefined();
  s.view.newId.type("bob");
  s.view.newModel.type("gpt");
  await s.click("bots-harness-codex");
  await s.click("bots-create");
  expect(s.calls).toContainEqual(["bot", "create", "bob", "--harness", "codex", "--model", "gpt"]);
  expect(s.view.selected).toEqual({ kind: "bot", id: "bob" });

  // What it is called where it is mentioned comes from its name.
  await s.click("bots-new-bot");
  s.view.newName.type("Tidy Up!");
  expect(s.text()).toContain("It is @tidy-up where it is mentioned.");
  s.view.newName.type("Ada");
  expect(s.text()).toContain("It is @ada-2 where it is mentioned.");

  await s.click("bots-new-room");
  s.view.newId.type("design");
  await s.click("bots-pick-ada");
  await s.click("bots-pick-bob");
  await s.click("bots-host-bob");
  await s.click("bots-pick-bob"); // and out again: no host either
  await s.click("bots-create");
  expect(s.calls).toContainEqual(["room", "create", "design", "--member", "ada"]);
  expect(s.view.selected).toEqual({ kind: "room", id: "design" });
});

test("a diff shows what changed with a little around it", () => {
  const { diff } = diffModule as any;
  const show = (a: string | null, b: string | null) => diff(a, b).map((l: any) => l.kind === "skip" ? `(${l.count})` : `${{ gone: "-", new: "+", same: " " }[l.kind as "new"]}${l.text}`);
  expect(show("a\nb\nc\nd\ne\nf\n", "a\nb\nc\nd\nX\nf\n")).toEqual(["(2)", " c", " d", "-e", "+X", " f"]);
  expect(show("", "one\ntwo\n")).toEqual(["+one", "+two"]);
  expect(show("one\n", null)).toEqual(["-one"]);
  expect(show("a\nb\n", "b\na\n")).toEqual(["-a", " b", "+a"]);
  expect(show("same", "same\n")).toEqual(["(1)"]);
});

const page = {
  "soul show": ok({ text: "Be **kind**.", limit_bytes: 12000, held: false }),
  "memory show": ok({ text: "- Likes tea\n", limit_bytes: 12000, held: false }),
  "skill list": ok({ skills: [{ name: "diff", description: "Read a diff" }], held: ["odd"], problems: [{ id: "Bad", error: "invalid skill name" }] }),
  // Older than what the history shows, and still waiting.
  "change list": (args: string[]) => ok({ changes: args.includes("--pending") ? [{ id: "c-2", state: "pending" }] : [{ id: "c-3", state: "pending", subject: "memory", from: "ada" }, { id: "c-1", state: "applied", subject: "memory", from: "[user]", updated_at: "2026-01-01T00:00:00Z" }] }),
  "change show": ok({ change: { id: "c-2", state: "pending", subject: "memory", from: "ada", append: "Uses just", before: "- Likes tea\n", after: "- Likes tea\n- Uses just\n", findings: [{ risk: "injection", rule: "new_identity", line: 1 }] } }),
};

test("the memory page shows what a bot is told and what waits for the person", async () => {
  const s = await open({ props: { bot: "ada" }, look: { bots: [{ ...ada, pending_changes: 1 }] }, answers: { ...page, "change approve": ok({}), "change undo": no("conflict", "memory changed since") } });
  expect(textOf(find(s.draw(), "bots-bot:ada"))).toContain("to review");
  expect(textOf(find(s.draw(), "bots-tab-memory"))).toBe("Memory · 1 waiting");
  await s.click("bots-tab-memory");
  for (const text of ["Waiting for you · 1", "Ada suggests this: it changes MEMORY.md", "+ - Uses just", "gives it another identity", "Be **kind**.", "Read a diff", "odd is held back", "Bad can't be used", "Applied"]) {
    expect(s.text()).toContain(text);
  }
  expect(find(s.draw(), "bots-send")).toBeNull();
  await s.click("bots-approve-c-2");
  expect(s.calls).toContainEqual(["change", "approve", "ada", "c-2"]);
  await s.click("bots-undo-c-1");
  expect(s.text()).toContain("memory changed since");
  await s.click("bots-tab-chat");
  expect(find(s.draw(), "bots-send")).not.toBeNull();
  // Another chat opens as a chat.
  await s.click("bots-tab-memory");
  await s.click("bots-room:design");
  expect(find(s.draw(), "bots-send")).not.toBeNull();
});

test("persona, memory and skills are edited in place, and an edit survives a refresh", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { ...page, "memory write": no("io", "disk full"), "skill write": ok({}), "skill show": ok({ text: "---\nname: diff\n---\nLook." }), "skill delete": ok({}) } });
  await s.click("bots-tab-memory");
  await s.click("bots-edit-memory");
  expect(find(s.draw(), "bots-save").click).toBeUndefined(); // nothing changed yet
  s.view.page.area.type("--new\n");
  s.view.tick(s.cx, true);
  await s.settle();
  await s.click("bots-save");
  expect(s.calls).toContainEqual(["memory", "write", "ada", "--", "--new\n"]);
  expect(s.text()).toContain("disk full");
  expect(s.view.page.area.value()).toBe("--new\n"); // still there to try again
  s.answers["memory write"] = ok({});
  await s.click("bots-save");
  expect(find(s.draw(), "bots-save")).toBeNull();

  await s.click("bots-skill-diff");
  expect(s.text()).toContain("Look.");
  await s.click("bots-edit-skill-diff");
  s.view.page.area.type("---\nname: other\n---\n");
  await s.click("bots-save");
  expect(s.calls.findLast((c) => c[0] === "skill" && c[1] === "write")![3]).toBe("diff");
  s.calls.length = 0;
  await s.click("bots-delete-skill-diff");
  expect(s.calls).toContainEqual(["skill", "delete", "ada", "diff"]);
  await s.click("bots-new-skill");
  s.view.page.area.type("---\nname: \"tidy-up\"\ndescription: x\n---\n");
  await s.click("bots-save");
  expect(s.calls.find((c) => c[1] === "write" && c[0] === "skill")!.slice(0, 4)).toEqual(["skill", "write", "ada", "tidy-up"]);
});

test("a late or failed look at the memory page changes nothing the person sees", async () => {
  const terminals = [{ address: "t1", state: "live", status: "idle", labels: { "herdr.bot": "ada" } }];
  const s = await open({ props: { bot: "ada" }, terminals, answers: { ...page } });
  await s.click("bots-tab-memory");
  const memory = s.answers["memory show"];
  let late = (_answer: any) => {};
  s.answers["memory show"] = () => new Promise((done) => { late = done; });
  const old = s.view.page.load();
  while (!s.calls.slice(-1)[0].includes("memory")) await Promise.resolve();
  s.answers["memory show"] = ok({ text: "The newest.", limit_bytes: 8192 });
  await s.view.page.load();
  late(memory);
  await old;
  expect(s.text()).toContain("The newest.");

  // An editor opened while a look fails is still there, and clicking its bot again keeps it.
  await s.click("bots-edit-memory");
  s.view.page.area.type("half a tho");
  s.answers["memory show"] = no("io", "gone");
  await s.view.page.load();
  expect(s.text()).toContain("Couldn't load it: gone");
  await s.click("bots-bot:ada");
  expect(find(s.draw(), "bots-save")).not.toBeNull();
  expect(s.view.page.area.value()).toBe("half a tho");
  await s.click("bots-peek");
  expect(textOf(find(s.draw(), "bots-screen"))).toContain("$ screen");
});

test("what the daemon asks by itself is one quiet line in the chat", async () => {
  const entries = [{ event: "queued", at: "2026-01-01T00:00:00Z", message: { message_id: "m1", bot: "ada", from: "[herdr]", kind: "reflection", state: "queued", text: "[herdr memory check] long text" } }];
  const s = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toStartWith("Asked what is worth remembering · queued");
});

const job = { id: "s-1", bot: "ada", title: "Read the logs", state: "blocked", created_at: "2026-01-01T00:00:00Z" };

test("subagents are listed under their bot, and one that needs the person leads to its terminal", async () => {
  const over = { ...job, id: "s-0", title: "Old one", state: "failed", error: "its program ended without a report" };
  const s = await open({
    terminals: [{ address: "t8", state: "live", status: "blocked", labels: { "herdr.task": "s-1" } }],
    look: { tasks: [job] },
    answers: {
      "task list": (args: string[]) => ok({ tasks: [job, over], more: args.includes("50") }),
      "task show": ok({ task: { ...over, text: "Read **them**", report: "Nothing there." } }), "task stop": ok({}), "task start": ok({}),
    },
  });
  expect(textOf(find(s.draw(), "bots-sub-s-1"))).toBe("Read the logs needs you");
  await s.click("bots-sub-s-1");
  expect(textOf(find(s.draw(), "bots-tab-tasks"))).toBe("Subagents · 1");
  expect(s.text()).toContain("its program ended without a report");
  expect(find(s.draw(), "bots-task-stop-s-0")).toBeNull();
  await s.click("bots-task-s-0");
  expect(s.text()).toContain("Read **them**");
  expect(s.text()).toContain("Nothing there.");
  await s.click("bots-tasks-older");
  expect(s.calls).toContainEqual(["task", "list", "--bot", "ada", "--all", "--limit", "100"]);
  expect(find(s.draw(), "bots-tasks-older")).toBeNull();
  await s.click("bots-task-open-s-1");
  expect(s.effects.at(-1)).toEqual(["terminal.peek", { terminal: "t8" }]);
  await s.click("bots-task-stop-s-1");
  expect(s.calls).toContainEqual(["task", "stop", "s-1"]);
  expect(find(s.draw(), "bots-task-start").click).toBeUndefined();
  s.view.page.job.type("--look here");
  await s.click("bots-task-start");
  expect(s.calls).toContainEqual(["task", "start", "--bot", "ada", " --look here"]);
  expect(s.view.page.job.value()).toBe("");
});

test("a subagent's report is in the chat in its own words", async () => {
  const text = `[herdr subagent] The subagent you started failed.\n\`\`\`json\n${JSON.stringify({ id: "s-1", title: "Logs", state: "failed", report: null, error: "gone" }, null, 2)}\n\`\`\``;
  const entries = [{ event: "queued", at: "2026-01-01T00:00:00Z", message: { message_id: "m1", bot: "ada", from: "s-1", kind: "task", state: "queued", text } }];
  const s = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toStartWith("Logs Subagent");
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toContain("**Failed**: gone");
  // Somebody else than the person has a card and no bubble.
  const dm = [{ ...entries[0], message: { ...entries[0].message, kind: "dm", text: "hi" } }];
  const other = await open({ props: { bot: "ada" }, answers: { history: ok({ entries: dm }) } });
  expect(textOf(find(other.draw(), "bots-msg-in-m1"))).toStartWith("@s-1");
  expect((transcript as any).fromTask({ kind: "task", text: "odd" })).toEqual({ title: "", text: "odd" });
  const back = { id: "s-8", title: "Fix the login", state: "done", report: "Fixed.", error: null, cloud: { branch: "claude/login", commit: "1a2b" } };
  const cloud = (transcript as any).fromTask({ kind: "task", text: `[herdr subagent] The coding agent in the cloud you started finished.\n\`\`\`json\n${JSON.stringify(back, null, 2)}\n\`\`\`` });
  expect(cloud).toEqual({ title: "Fix the login", text: "Fixed.\n\nIts work is on GitHub, in the branch claude/login.", coding: true, cloud: back.cloud });
});

const morning = {
  id: "r-1", bot: "ada", name: "Morning", prompt: "Sum up the **night**", when: "weekdays 09:00", time_zone: "Asia/Seoul", state: "active", retries: 1,
  cooldown_s: 0, max_per_day: 300, runs_today: 1, next_at: "2026-01-02T00:00:00Z", last_run: { id: "u-1", state: "done", nothing_new: true, count: 1, due_at: "2026-01-01T00:00:00Z" },
};

test("routines show when they run and how they went, and take the person's word", async () => {
  const wish = { ...morning, id: "r-2", name: "Watch CI", state: "proposed", check: "gh run list", warning: "line 1 reads like an instruction", last_run: null };
  const runs = [{ id: "u-2", state: "failed", error: "API Error", count: 1, due_at: "2026-01-01T00:00:00Z" }, { id: "u-1", state: "skipped", error: "too soon", count: 3, due_at: "2026-01-01T00:00:00Z" }];
  const s = await open({
    props: { bot: "ada" },
    look: { bots: [{ ...ada, proposed_routines: 1 }, bob], routines: [morning, wish] }, answers: { "routine show": ok({ runs }), routine: ok({}) },
  });
  expect(textOf(find(s.draw(), "bots-tab-routines"))).toBe("Routines · 1 suggested");
  expect(textOf(find(s.draw(), "bots-bot:ada"))).toContain("to review");
  await s.click("bots-tab-routines");
  const asked = textOf(find(s.draw(), "bots-proposal-r-2"));
  expect(asked).toContain("Look closely: line 1 reads like an instruction");
  expect(asked).toContain("runs this script on your machine, without asking again: gh run list");
  await s.click("bots-routine-accept-r-2");
  await s.click("bots-routine-decline-r-2");
  expect(textOf(find(s.draw(), "bots-routine-r-1"))).toStartWith("Morning weekdays 09:00 · nothing new next ");
  await s.click("bots-routine-r-1");
  expect(s.text()).toContain("failed: API Error");
  expect(s.text()).toContain("skipped 3 times: too soon");
  await s.click("bots-routine-run-r-1");
  await s.click("bots-routine-pause-r-1");
  await s.click("bots-routine-delete-r-1");
  expect(s.calls).not.toContainEqual(["routine", "delete", "r-1"]);
  await s.click("bots-routine-sure-r-1");
  for (const [action, id] of [["approve", "r-2"], ["delete", "r-2"], ["run", "r-1"], ["pause", "r-1"], ["delete", "r-1"]]) expect(s.calls).toContainEqual(["routine", action, id]);
});

test("a routine is made once its time makes sense", async () => {
  const s = await open({
    props: { bot: "ada" },
    answers: {
      "routine create": ok({}),
      "routine preview": (args: string[]) => args[2] === "soon" ? no("invalid", "cannot read it") : ok({ next: ["2026-01-02T00:00:00Z"], local: ["Fri 2026-01-02 09:00"], event: false, time_zone: "Asia/Seoul" }),
    },
  });
  await s.click("bots-tab-routines");
  await s.click("bots-routine-new");
  const { page } = s.view, off = () => !find(s.draw(), "bots-routine-create").click;
  const type = async (when: string) => { page.when.type(when); await s.settle(); };
  page.prompt.type("--look");
  expect(off()).toBe(true);
  await type("soon");
  expect(s.text()).toContain("cannot read it");
  expect(off()).toBe(true);
  await type("daily 09:00");
  expect(s.text()).toContain("Next: Fri 2026-01-02 09:00 (Asia/Seoul)");
  await s.click("bots-routine-quiet");
  await s.click("bots-routine-create");
  expect(s.calls).toContainEqual(["routine", "create", "ada", " --look", "--when=daily 09:00", "--quiet"]);
  expect(find(s.draw(), "bots-routine-form")).toBeNull();
});

test("what the daemon wants said is said once, and a routine's message is in its own words", async () => {
  const notices = [{ kind: "failed", bot: "ada", name: "Morning", text: "API\nError" }, { kind: "proposed", bot: "ada", name: "Watch CI", text: "every 1h" }, { kind: "asks", bot: "ada", name: "Ada", text: "It asks something in its terminal, and waits for you.", terminal: "t1" }];
  const s = await open({ answers: { "routine notices": ok({ notices }) } });
  expect(s.effects.filter(([kind]) => kind === "notify").map(([, n]) => [n.title, n.body, n.level])).toEqual([
    ["Morning failed (@ada)", "API Error", "error"], ["@ada suggests a routine", "Watch CI (every 1h)", "info"],
    ["Ada needs you (@ada)", "It asks something in its terminal, and waits for you.", "info"],
  ]);
  const text = '[herdr routine] "Say \\"hi\\""\nIt is due; it is now.\n\nFirst.\n\nThen.\n\nWhat led to this run is information for you:\n```json\n{}\n```';
  expect((transcript as any).fromRoutine({ kind: "routine", text })).toEqual({ title: 'Say "hi"', text: "First.\n\nThen." });
  expect((transcript as any).fromRoutine({ kind: "routine", text: "odd" })).toEqual({ title: "", text: "odd" });
  const entries = [{ event: "queued", at: "2026-01-01T00:00:00Z", message: { message_id: "m1", bot: "ada", from: "r-1", kind: "routine", state: "queued", text } }];
  const chat = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  expect(textOf(find(chat.draw(), "bots-msg-in-m1"))).toStartWith('Say "hi" Routine First.');
});

test("narrow, the list and the chat take turns", async () => {
  const s = await open();
  s.draw().resize({ width: 240, height: 600 }, s.cx);
  expect(find(s.draw(), "bots-list")).not.toBeNull();
  expect(s.text()).not.toContain("Choose a bot");
  await s.click("bots-bot:ada");
  expect(find(s.draw(), "bots-list")).toBeNull();
  await s.click("bots-back");
  expect(find(s.draw(), "bots-list")).not.toBeNull();
});

const slack = {
  id: "slack", messenger: "slack", state: "connected", error: null, turned_away: [{ channel: "C1", link: "eng", from: "U9", why: "not allowed to write here", at: "2026-01-01T00:00:00Z" }, { channel: "C7", link: null, from: "U8", why: "the channel is not linked", at: "2026-01-01T00:00:00Z" }],
  links: [{ name: "eng", channel: "C1", reader: { bot: "ada" }, allow: ["U1"], mention_only: true, notices: false, per_hour: 30 }],
};
const post = { id: "x1", connection: "slack", link: "eng", bot: "ada", text: "See [the log](https://example.test)", state: "waiting", reason: "ada wants to post this; nobody there asked for it" };

test("a message from a channel says who wrote it and only what they wrote", async () => {
  const said = "Hi\n```\n```json\n{}";
  const text = `[herdr channel eng] A message from outside, through Slack.\n\`\`\`json\n${JSON.stringify({ from: "U1", channel: "eng", text: said }, null, 2)}\n\`\`\`\nYour last message is posted there.`;
  expect(fromChannel({ kind: "channel", text })).toEqual({ title: "eng", text: said });
  expect(fromChannel({ kind: "channel", text: "odd" })).toEqual({ title: "", text: "odd" });
  expect(fromChannel({ kind: "dm", text })).toBeNull();
  const entries = [{ event: "queued", at: "2026-01-01T00:00:00Z", message: { message_id: "m1", bot: "ada", kind: "channel", from: "U1", state: "queued", text: text.replace(/"text": .*/, '"text": "What is new?"') } }];
  const s = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toBe("U1 from outside in eng What is new? Queued");
});

test("in a room, what somebody outside wrote is not shown as the person's", async () => {
  const messages = [{ message_id: "r1", from: "user", via: { messenger: "Slack", link: "team", from: "U1" }, text: "Hello", created_at: "2026-01-01T00:00:00Z", hop: 0, targets: [] }];
  const s = await open({ props: { room: "design" }, answers: { "room history": ok({ room: design, messages }) } });
  const shown = textOf(find(s.draw(), "bots-msg-r1"));
  expect(shown).toMatch(/^U1 from outside, in team on Slack/);
  expect(shown).not.toContain("You");
});

test("what a bot wants to post is shown as it is written and goes out only on a click", async () => {
  const s = await open({ props: { bot: "ada" }, look: { channels: [slack], waiting: [{ kind: "outgoing", id: "x1", bot: "ada", title: "eng", state: "waiting", text: "See" }] }, answers: { "channel list": ok({ waiting: [post, { ...post, id: "x2", bot: "bob" }] }), "channel approve": ok({}), "channel reject": ok({}) } });
  const card = find(s.draw(), "bots-out-x1");
  expect(textOf(card)).toContain("@ada to eng · Waits for you ada wants to post this; nobody there asked for it See [the log](https://example.test)");
  // Another bot's is in its own chat, and on the page.
  expect(find(s.draw(), "bots-out-x2")).toBeNull();
  await s.click("bots-out-send-x1");
  expect(s.calls).toContainEqual(["channel", "approve", "x1"]);
  expect(textOf(find(s.draw(), "bots-channel-slack"))).toBe("slack eng 2");
  await s.click("bots-channel-slack");
  await s.click("bots-out-drop-x2");
  expect(s.calls).toContainEqual(["channel", "reject", "x2"]);
});

test("channels show their links, who was not let in, and take a click twice before they are gone", async () => {
  const s = await open({ look: { channels: [slack] }, answers: { "channel allow": ok({}), "channel unlink": ok({}), "channel link": ok({}) } });
  await s.click("bots-channel-slack");
  expect(textOf(find(s.draw(), "bots-link-eng"))).toBe("eng → @ada C1 · only from U1 · when the app is mentioned · 30 an hour at most Unlink");
  await s.click("bots-turned-allow-slack-0");
  expect(s.calls).toContainEqual(["channel", "allow", "eng", "U1,U9"]);
  await s.click("bots-unlink-eng");
  expect(s.calls.some((c) => c[1] === "unlink")).toBe(false);
  await s.click("bots-sure-unlink-eng");
  expect(s.calls).toContainEqual(["channel", "unlink", "eng"]);
  // The ids of who was not let in are filled in; who reads it is for the person to say.
  await s.click("bots-turned-link-slack-1");
  expect(find(s.draw(), "bots-link-create").click).toBeUndefined();
  await s.click("bots-reader-room-design");
  await s.click("bots-link-mentions");
  await s.click("bots-link-create");
  expect(s.calls).toContainEqual(["channel", "link", "C7", "--on=slack", "--room=design", "--allow=U8", "--mention-only"]);
  expect(find(s.draw(), "bots-link-form")).toBeNull();
});

test("without a messenger the page says how to connect one, and asks for no token", async () => {
  const s = await open();
  await s.click("bots-new-channel");
  expect(s.text()).toContain("nightherd-botd channel connect slack");
  expect(s.text()).toContain("Not connected to a messenger");
  s.look.channels = [{ ...slack, state: "error", error: "Slack says invalid_auth", links: [], turned_away: null }];
  await s.view.overview();
  expect(s.text("bots-connection-slack")).toStartWith("slack cannot connect · Slack says invalid_auth");
});

// The default layout: the bots and the terminals are two views, with one button in each that leads to the other.

const fix = { id: "s-1", bot: "ada", title: "Fix the parser", state: "running", harness: "claude", coding: true, created_at: "2026-01-01T00:00:00Z" };
const ofJob = { address: "t8", state: "live", status: "working", labels: { "herdr.task": "s-1" } };
const ofBot = (id: string, address: string, status: string) => ({ address, state: "live", status, labels: { "herdr.bot": id } });
const chat = (id: string) => ({ "bots.at": { kind: "bot", id, t: 1 } });
const moves = (w: any) => w.effects.filter(([name]: string[]) => name === "layout.select" || name === "agent.focus");

test("one button leads from a chat to the terminal where the bot's job goes on, and one at the same place back to that chat", async () => {
  const w = await shell({ look: { tasks: [fix] }, terminals: [ofJob], data: chat("ada") });
  expect(w.showing()).toEqual(["home", "main", "bot-terminal"]);
  expect(w.text("foot", "bots-switch")).toBe("herdr Fix the parser");
  await w.parts.foot.click("bots-switch");
  // The terminal is chosen when what shows it is in front, and gets no tab or pane for that.
  expect(moves(w)).toEqual([
    ["layout.select", { stack: "work-view", child: "bot-work" }], ["layout.select", { stack: "bot-work-body", child: "bot-terminal" }],
    ["layout.select", { stack: "center", child: "work" }], ["agent.focus", { terminal: "t8" }],
  ]);
  await w.settleAll();
  expect(w.showing()).toEqual(["work", "bot-work", "bot-terminal"]);
  expect(w.effects.some(([name]: string[]) => /^(tab|pane|terminal)\./.test(name))).toBe(false);
  expect(w.text("work")).toContain("Fix the parser Claude Code · working");
  expect(w.text("crew", "bots-crew-s-1")).toBe("Fix the parser");
  // Back to the bot it is about, whatever was open there before.
  w.data.set("bots.at", { kind: "page", id: "home", t: 2 });
  expect(w.says()).toBe("Bots Chat with Ada");
  await w.back();
  expect(w.showing()[0]).toBe("home");
  expect(w.text("head", "bots-whose")).toBe("Ada");
  expect(w.text("page", "bots-job-s-1")).toBe("Fix the parser Claude Code · working Watch");
});

test("with nothing new to see the button leads to the terminals as they were left", async () => {
  const w = await shell({ data: chat("bob") });
  expect(w.text("foot", "bots-switch")).toBe("herdr Terminals and files");
  await w.press("foot", "bots-switch");
  expect(moves(w)).toEqual([["layout.select", { stack: "center", child: "work" }]]);
  expect(w.says()).toBe("Bots Chats and routines");
  await w.back();
  expect(w.data.get("bots.at")).toEqual(chat("bob")["bots.at"]);
});

test("what a bot did itself is led to until it was looked at", async () => {
  const last = { from: "ada", text: "Done.", at: new Date(Date.now() + 60000).toISOString() };
  const w = await shell({ look: { bots: [{ ...ada, last }, bob] }, terminals: [ofBot("ada", "t1", "idle")], data: chat("ada") });
  expect(w.text("foot", "bots-switch")).toBe("herdr What Ada did");
  await w.press("foot", "bots-switch");
  expect(w.showing()).toEqual(["work", "bot-work", "bot-terminal"]);
  expect(moves(w).at(-1)).toEqual(["agent.focus", { terminal: "t1" }]);
  await w.back();
  expect(w.text("foot", "bots-switch")).toBe("herdr Terminals and files");
});

test("a terminal that has a tab is shown there", async () => {
  const w = await shell({ look: { tasks: [fix] }, terminals: [ofJob], panes: [{ terminal: "t8" }], data: chat("ada") });
  await w.press("foot", "bots-switch");
  expect(w.showing().slice(0, 2)).toEqual(["work", "main"]);
  expect(w.data.has("bots.watch")).toBe(false);
});

test("when a job's terminal closes, what came of it takes its place, and no other terminal does", async () => {
  const report = ok({ task: { ...fix, state: "done", report: "Fixed **both**.", updated_at: "2026-01-01T00:00:00Z" } });
  const w = await shell({ look: { tasks: [fix] }, terminals: [ofJob, ofBot("ada", "t1", "idle")], answers: { "task show": report }, data: chat("ada") });
  await w.press("foot", "bots-switch");
  w.effects.length = 0;
  w.terminals.shift();
  w.look.tasks = [];
  await w.later();
  expect(w.showing()).toEqual(["work", "bot-work", "bot-work-over"]);
  expect(w.effects.some(([name]: string[]) => name === "agent.focus")).toBe(false);
  expect(w.text("over")).toMatch(/^Fix the parser Claude Code is done · .* Fixed \*\*both\*\*\. Look at Ada Open the chat$/);
  await w.press("over", "bots-over-own");
  expect(w.showing()[2]).toBe("bot-terminal");
  expect(moves(w).at(-1)).toEqual(["agent.focus", { terminal: "t1" }]);
});

test("its key leads from one view to the other, and what it is opened for is shown in its place", async () => {
  const w = await shell({ data: chat("ada") });
  await open({ window: w, props: { overlay: "o1" } });
  expect(w.showing()[0]).toBe("work");
  await open({ window: w, props: { overlay: "o2" } });
  expect(w.showing()[0]).toBe("home");
  await w.press("foot", "bots-switch");
  await open({ window: w, props: { overlay: "o3", bot: "bob" } });
  await w.settleAll();
  expect(w.showing()[0]).toBe("home");
  expect(w.text("head", "bots-whose")).toBe("Bob");
  expect(w.effects.filter(([name]: string[]) => name === "closeOverlay").map(([, id]: string[]) => id)).toEqual(["o1", "o2", "o3"]);
});

test("what the sidebar chose is what the page, the row over it and the panel show", async () => {
  const w = await shell({ look: { bots: [bob, { ...ada, primary: true }] } });
  // Before the first choice it is the main bot.
  expect(w.text("head", "bots-whose")).toBe("Ada");
  await w.press("side", "bots-side-bot-bob");
  expect(w.text("head", "bots-whose")).toBe("Bob");
  expect(w.text("page")).toContain("Write to Bob");
  expect(w.text("tabs")).toBe("Bob Activity Library Memory Changes Files");
  expect(find(w.parts.panel.draw(), "bots-about-bob")).not.toBeNull();
  await w.press("side", "bots-side-room-design");
  expect(w.text("panel", "bots-room-design")).toStartWith("In this room Ada host · not running Bob not running");
  await w.press("foot", "bots-first");
  expect(w.text("head")).toBe("Overview Automations Channels");
  expect(find(w.parts.page.draw(), "bots-home")).not.toBeNull();
});

test("a job given on the first page goes to the chosen bot, whose chat opens", async () => {
  const w = await shell({ answers: { send: ok({}) }, data: { "bots.at": { kind: "page", id: "home", t: 1 }, "bots.who": { bot: "bob" } } });
  w.parts.page.view.page.job.type("Look at the logs");
  await w.press("page", "bots-job");
  const sent = w.calls.find((c: string[]) => c[0] === "send");
  expect([sent[1], sent.at(-1)]).toEqual(["bob", "Look at the logs"]);
  expect(w.text("head", "bots-whose")).toBe("Bob");
});

test("what waits for the person is on the first page with its answers, and both buttons say so", async () => {
  const wish = { kind: "routine", id: "r-2", bot: "ada", title: "Watch CI", when: "every 1h", text: "Look at CI" };
  const w = await shell({ look: { waiting: [wish] }, terminals: [ofBot("bob", "t2", "blocked")], answers: { "routine approve": ok({}) }, data: { "bots.at": { kind: "page", id: "home", t: 1 } } });
  await w.later();
  expect(w.text("page")).toContain("2 things need you");
  expect(w.text("foot", "bots-switch")).toBe("herdr 1 needs you");
  expect(w.says()).toBe("Bots 2 need you");
  await w.press("page", "bots-need-yes-r-2");
  expect(w.calls).toContainEqual(["routine", "approve", "r-2"]);
  await w.press("page", "bots-need-open-terminal:bob");
  expect(w.showing()).toEqual(["work", "bot-work", "bot-terminal"]);
  expect(moves(w).at(-1)).toEqual(["agent.focus", { terminal: "t2" }]);
});

test("a bot at work is watched and stopped from its chat", async () => {
  const w = await shell({ terminals: [ofBot("ada", "t1", "working")], data: chat("ada") });
  await w.press("page", "bots-send-stop");
  expect(w.effects).toContainEqual(["hc", "--json", "interrupt", "t1"]);
  expect(w.text("page")).toContain("Its turn has ended.");
  // With something written, the same button sends it.
  w.parts.page.view.composer.type("And then?");
  expect(find(w.parts.page.draw(), "bots-send-stop")).toBeNull();
  await w.press("page", "bots-working");
  expect(w.showing()).toEqual(["work", "bot-work", "bot-terminal"]);
});

test("the two sidebars are one: what is done to it in a view is so in the other", async () => {
  const w = await shell({ data: chat("ada") }), size = (id: string) => w.node(id).size.px;
  w.run("layout.resize", { id: "bots-sidebar", px: 300 });
  await w.settleAll();
  expect(size("sidebar")).toBe(300);
  w.run("layout.resize", { id: "sidebar", px: 240 });
  await w.settleAll();
  expect(size("bots-sidebar")).toBe(240);
  expect(find(w.parts.head.draw(), "bots-switch")).toBeNull();
  w.run("layout.hide", { id: "sidebar" });
  await w.settleAll();
  expect(w.node("bots-sidebar").hidden).toBe(true);
  // Then the button is over the page.
  await w.press("head", "bots-switch");
  expect(w.showing()[0]).toBe("work");
});

test("the panel is beside a chat where there is room for both, unless the person says otherwise", async () => {
  const w = await shell({ data: chat("ada") }), shown = () => !w.node("home-panel").hidden;
  const wide = async (width: number) => { find(w.parts.head.draw(), "bots-head").resize({ width }, w.cx); await w.settleAll(); };
  await wide(900);
  expect(shown()).toBe(true);
  await wide(900 - 320);
  expect(shown()).toBe(true);
  await w.press("head", "bots-whose");
  expect(shown()).toBe(false);
  await wide(900);
  expect(shown()).toBe(false);
  await w.press("head", "bots-panel");
  await wide(300);
  expect(shown()).toBe(false);
  await w.press("head", "bots-panel");
  expect(shown()).toBe(true);
});

test("a rail widens to what the sidebar was, in both views", async () => {
  const w = await shell({ data: { layout: "main", [JSON.stringify(["sidebar.width", "main"])]: 300 } });
  expect(find(w.parts.side.draw(), "bots-widen")).toBeNull();
  for (const id of ["bots-sidebar", "sidebar"]) w.node(id).size = { px: 44 };
  await w.settleAll();
  // Whom there is and the way to the terminals stay in reach.
  expect(find(w.parts.side.draw(), "bots-side-bot-ada")).not.toBeNull();
  expect(find(w.parts.foot.draw(), "bots-switch")).not.toBeNull();
  await w.press("side", "bots-widen");
  expect(["bots-sidebar", "sidebar"].map((id) => w.node(id).size.px)).toEqual([300, 300]);
});

test("a terminal kept as a tab is shown there from then on", async () => {
  const w = await shell({ look: { tasks: [fix] }, terminals: [ofJob], data: chat("ada") });
  await w.press("foot", "bots-switch");
  await w.parts.work.click("bots-work-keep");
  expect(w.effects).toContainEqual(["terminal.keep", { terminal: "t8" }]);
  w.panes.push({ terminal: "t8" });
  await w.settleAll();
  expect(w.showing().slice(0, 2)).toEqual(["work", "main"]);
  await w.back();
  w.effects.length = 0;
  await w.press("foot", "bots-switch");
  expect(moves(w)[0]).toEqual(["agent.focus", { terminal: "t8" }]);
  expect(w.showing().slice(0, 2)).toEqual(["work", "main"]);
});

test("where the system draws no buttons for the window they are at its upper right, once", async () => {
  const w = await shell({ data: chat("ada") }), has = (part: string) => Boolean(find(w.parts[part].draw(), "bots-close"));
  expect([has("head"), has("tabs")]).toEqual([false, false]);
  const again = await shell({ data: chat("ada"), platform: { platform: "windows", visible: true, buttons: true, maximized: false } });
  const there = (part: string) => Boolean(find(again.parts[part].draw(), "bots-close"));
  // The panel beside a chat reaches to that corner.
  again.data.set("bots.panel", true);
  await again.settleAll();
  expect([there("head"), there("tabs")]).toEqual([false, true]);
  again.data.set("bots.panel", false);
  await again.settleAll();
  expect(there("head")).toBe(true);
  expect(again.node("home-panel").hidden).toBe(true);
  await again.parts.head.click("bots-close");
  expect(again.effects.at(-1)[0]).toBe("window.close");
});

test("a job for the coding agent goes to a project of the person", async () => {
  const coding = { agent: "codex", agents: ["claude", "codex"], autonomy: "ask", projects: ["/work/shop", "/work/site"] };
  const s = await open({ props: { bot: "ada" }, look: { settings: { coding } }, answers: { "task start": ok({}), "settings set": ok({}) } });
  await s.click("bots-tab-tasks");
  s.view.page.job.type("Fix the parser");
  expect(find(s.draw(), "bots-task-where")).toBeNull();
  await s.click("bots-task-coding");
  expect(s.text("bots-task-where")).toBe("shop");
  expect(s.text("bots-task-setup")).toBe("Codex");
  await s.click("bots-task-start");
  expect(s.calls).toContainEqual(["task", "start", "--bot", "ada", "--coding", "--cwd", "/work/shop", "Fix the parser"]);
  // Who does it, and how far it goes, is changed right there.
  await s.click("bots-task-setup");
  await s.click("bots-coding-who-jobs");
  await s.click("bots-coding-who-jobs-claude");
  expect(s.calls).toContainEqual(["settings", "set", "coding-agent", "claude"]);
  await s.click("bots-coding-drop-jobs-0");
  expect(s.calls).toContainEqual(["settings", "set", "projects", "/work/site"]);
});

test("a routine that was suggested is filled in and can be turned on at once", async () => {
  const next = ok({ local: ["Fri 2026-01-02 09:00"], event: false, time_zone: "Asia/Seoul" });
  const w = await shell({ answers: { "routine preview": next, "routine create": ok({}) }, data: { "bots.at": { kind: "page", id: "automations", make: "bob", template: 0, t: 1 } } });
  expect(w.text("page")).toContain("Next: Fri 2026-01-02 09:00 (Asia/Seoul)");
  await w.press("page", "bots-routine-create");
  const made = w.calls.find((c: string[]) => c[0] === "routine" && c[1] === "create");
  expect(made[2]).toBe("bob");
  expect(made).toContain("--name=Morning summary");
});

test("paths, times and branches are said in few letters", () => {
  const { ago, brief, colorOf, folderName, tilde, until, COLOR_NAMES, fill } = looks as any;
  const { branchFor } = homeModule as any;
  const now = Date.parse("2026-01-10T00:00:00Z"), at = (s: number) => new Date(now + s * 1000).toISOString();
  expect([-5, -90, -7200, -86400 * 3, -86400 * 90].map((s) => ago(at(s), now))).toEqual(["now", "1m", "2h", "3d", "3mo"]);
  expect([5, 90, 7200, 86400 * 3].map((s) => until(at(s), now))).toEqual(["now", "in 2m", "in 2h", "in 3d"]);
  expect([ago(null), until("odd")]).toEqual(["", ""]);
  expect([folderName("/home/me/", "/home/me"), folderName("/home/me/app", "/home/me"), folderName("C:\\work\\app", "C:\\work")]).toEqual(["~", "app", "app"]);
  expect([tilde("/home/me/app", "/home/me"), tilde("/home/mean", "/home/me")]).toEqual(["~/app", "/home/mean"]);
  expect(brief("/home/me/app", "/home/me")).toBe("~/app");
  expect(brief("/home/me/one/quite/long/path/to/some/app", "/home/me", 20)).toBe("…/path/to/some/app");
  expect(branchFor("Fix the  login, please! And more words", "ab12")).toBe("fix-the-login-please-and-ab12");
  expect(branchFor("로그인 고치기", "ab12")).toBe("로그인-고치기-ab12");
  expect(branchFor("!!!", "ab12")).toBe("job-ab12");
  // A bot without a color of its own always gets the same one.
  expect(colorOf({ id: "ada" })).toBe(colorOf({ id: "ada", color: "no such" }));
  expect(COLOR_NAMES.map(fill)).toContain(colorOf({ id: "ada" }));
  expect(colorOf({ id: "ada", color: "pink" })).toBe(fill("pink"));
});

test("one look is shared, and a late one takes nothing back", async () => {
  const shared = lookout();
  let release: Function = () => {};
  const slow = async ([word]: string[]) => word === "overview" ? new Promise((done) => { release = () => done({ bots: [{ id: "old" }] }); }) : {};
  const first = shared.look(slow);
  await Promise.resolve();
  expect(shared.due()).toBe(false); // somebody looks already
  await shared.look(async ([word]: string[]) => word === "overview" ? { bots: [{ id: "new" }] } : {});
  release();
  await first;
  expect(shared.bots.map((bot: any) => bot.id)).toEqual(["new"]);
  const { version } = shared;
  await shared.look(async ([word]: string[]) => word === "overview" ? { bots: [{ id: "new" }] } : {});
  expect(shared.version).toBe(version); // it says the same: nothing to draw anew
  // With something under way it is looked at more often.
  const later = (s: number) => shared.due(Date.now() + s * 1000);
  expect([later(3), later(9)]).toEqual([false, true]);
  shared.tasks = [{ id: "s-1" }];
  expect(later(3)).toBe(true);
});

test("a daemon or a program from before is told apart from a broken one", async () => {
  const says = async (code: string) => {
    const shared = lookout();
    await shared.look(async ([word]: string[]) => { if (word === "overview") throw Object.assign(new Error("odd"), { code }); return {}; });
    return shared.daemon;
  };
  expect(await says("unknown_op")).toEqual({ state: "old" });
  expect(await says("usage")).toEqual({ state: "outdated" });
  expect(await says("io")).toEqual({ state: "error", error: "odd" });
  const old = await open({ answers: { overview: no("unknown_op", "unknown op"), "core ensure": ok({}) } });
  expect(old.text()).toContain("The daemon is from before the last update");
  await old.click("bots-daemon");
  expect(old.calls).toContainEqual(["core", "ensure", "--restart"]);
  // One that knows nothing of coding work is from before it.
  const early = await open({ look: { settings: { keep_awake: "off", keep_awake_supported: true } } });
  expect(early.text()).toContain("The daemon is from before the last update");
});

const at = (kind: string, id: string, more: object = {}) => ({ "bots.at": { kind, id, t: 1 }, ...more });
const said = (s: { effects: any[] }, what: string) => s.effects.filter(([name]) => name === what);

test("a layout without a place for the bots opens them as a dialog", async () => {
  const alone = await open({ props: { part: "side" }, layout: { id: "root", children: [] } });
  await alone.click("bots-side-room-design");
  expect(alone.effects.at(-1)).toEqual(["openOverlay", { mod: "bots", kind: "dialog", width: 980, height: 0.85, props: { room: "design" } }]);
});

test("the dialog leads to the page where the layout has one, and stays where it names a daemon of its own", async () => {
  const s = await open({ props: { overlay: "o1", bot: "ada" }, layout: shipped });
  expect(said(s, "closeOverlay")).toEqual([["closeOverlay", "o1"]]);
  expect(s.data.get("bots.at")).toMatchObject({ kind: "bot", id: "ada" });
  expect(s.calls).toEqual([]);
  const other = await open({ props: { overlay: "o1", bot: "ada", command: "/x/botd" }, layout: shipped });
  expect(said(other, "closeOverlay")).toEqual([]);
  expect(find(other.draw(), "bots-send")).not.toBeNull();
});

test("the daemon starts with the window once, and not when the person said no", async () => {
  // Without a daemon the lists still come, from the files.
  const answers = { status: no("not_running", "daemon is not running"), "core ensure": ok({ started: true }) };
  const ensured = (s: { calls: string[][] }) => s.calls.filter(([word]) => word === "core").length;
  const s = await open({ props: { part: "side" }, layout: shipped, answers });
  expect(ensured(s)).toBe(1);
  s.view.tick(s.cx, true); // stopped again since, on purpose
  await s.settle();
  expect(ensured(s)).toBe(1);
  expect(ensured(await open({ props: { part: "side" }, layout: shipped, answers, data: { "bots.autostart": false } }))).toBe(0);
  expect(ensured(await open({ props: { part: "side" }, layout: shipped, answers, look: { bots: [] } }))).toBe(0);
  expect(ensured(await open({ answers }))).toBe(0); // the dialog only says so
});

test("a bot whose program says nothing is starting, and then needs the person", async () => {
  const terminals = [{ address: "t1", state: "live", status: null, labels: { "herdr.bot": "ada" } }];
  const s = await open({ terminals });
  expect(s.view.status("ada")).toBe("starting");
  const { now } = Date;
  try {
    Date.now = () => now() + 60000;
    expect(s.view.status("ada")).toBe("blocked");
  } finally {
    Date.now = now;
  }
  // Without a message waiting, or with a program of the person's own, nothing is known.
  expect((await open({ terminals: [{ ...terminals[0], labels: { "herdr.bot": "bob" } }] })).view.status("bob")).toBe("unknown");
  // What it did was read here: its terminal needs no look.
  const done = [{ ...terminals[0], status: "done" }];
  expect((await open({ terminals: done, data: { "bots.seen": { "bot:ada": 2 } }, props: { bot: "bob" } })).view.status("ada")).toBe("idle");
  expect((await open({ terminals: done, data: { "bots.seen": { "bot:ada": 1 } }, props: { bot: "bob" } })).view.status("ada")).toBe("done");
});

test("a job goes to a bot, to a program in a tab, or to one in a worktree of its own", async () => {
  const programs = [{ key: "claude", name: "Claude Code", icon: "c.svg", run: ["claude"], installed: true }, { key: "grok", name: "Grok", icon: "g.svg", run: ["grok"], installed: false }];
  const spaces = [{ id: "s1", active: true, folder: "/home/me/app", machine: null }];
  const s = await open({ programs, spaces, answers: { send: ok({}) } });
  expect(find(s.draw(), "bots-job").click).toBeUndefined(); // nothing to do yet
  s.view.page.job.type("--look here");
  await s.click("bots-job");
  expect(s.calls.find(([word]: string[]) => word === "send")!.slice(-2)).toEqual(["--", "--look here"]);
  expect(find(s.draw(), "bots-log-bot:ada")).not.toBeNull();

  const agent = await open({ programs, spaces, data: { "bots.who": { agent: "claude" } } });
  await agent.click("bots-who");
  expect(agent.text("bots-who-list")).toBe("Bots, which keep at it Ada Bob Agents, for one job in a tab Claude Code New bot…");
  agent.view.page.job.type("Fix the login");
  await agent.click("bots-job");
  expect(agent.effects.at(-1)).toEqual(["tab.new", { space: "s1", folder: "/home/me/app", argv: ["claude"], task: "Fix the login", focus: false }]);
  expect(agent.text()).toContain("Claude Code is on it in app.");
  await agent.click("bots-apart");
  agent.view.page.job.type("Fix the login");
  await agent.click("bots-job");
  const [, { mod, props }] = said(agent, "openOverlay")[0];
  expect([mod, props.action, props.folder, props.argv, props.task, props.focus]).toEqual(["worktree", "new", "/home/me/app", ["claude"], "Fix the login", false]);
  expect(props.branch).toMatch(/^fix-the-login-[a-z0-9]{1,4}$/);
});

test("the first page shows what waits for the person, what goes on and what was done", async () => {
  const waiting = [
    { kind: "change", id: "c-1", bot: "ada", title: "memory", text: "Uses just", at: null }, { kind: "routine", id: "r-9", bot: "bob", title: "Watch CI", when: "every 1h", text: "Look at it" },
    { kind: "outgoing", id: "x1", bot: "ada", title: "eng", text: "Hello", state: "waiting" },
  ];
  const done = [
    { kind: "run", id: "u-1", bot: "ada", routine: "r-1", title: "Morning", state: "done", nothing_new: true, at: null }, { kind: "task", id: "s-0", bot: "bob", title: "Old one", state: "failed", text: "gone" },
  ];
  const agents = [{ address: "t7", status: "blocked", title: "Which one?", program: { name: "Codex" }, space_name: "app" }, { address: "t1", status: "blocked", title: "its own", program: { name: "Claude Code" } }];
  const s = await open({
    agents, terminals: [ofBot("ada", "t1", "blocked"), { address: "t7", state: "live", status: "blocked", labels: {} }],
    look: { waiting, tasks: [{ id: "s-2", bot: "bob", title: "Read the logs", state: "running" }] },
    answers: { activity: ok({ activity: done, more: true }), "change approve": ok({}), "routine approve": ok({}), "channel list": ok({ connections: [], waiting: [] }) },
  });
  expect(s.text()).toContain("5 things need you");
  // Ada's terminal is told of once, as hers.
  expect(["terminal:ada", "t7", "c-1", "r-9", "x1"].map((id) => s.text(`bots-need-${id}`))).toEqual([
    "Ada needs you Asks something in its terminal Open", "Codex needs you Which one? · app Open", "Ada wants to change MEMORY.md Uses just Look Allow",
    "Bob suggests a routine: Watch CI every 1h · Look at it Look Turn on", "Ada wants to post in eng Hello Look",
  ]);
  await s.click("bots-need-open-t7");
  expect(s.effects.at(-1)).toEqual(["terminal.peek", { terminal: "t7" }]);
  await s.click("bots-need-yes-c-1");
  await s.click("bots-need-yes-r-9");
  expect(s.calls).toContainEqual(["change", "approve", "ada", "c-1"]);
  expect(s.calls).toContainEqual(["routine", "approve", "r-9"]);
  expect(s.text("bots-going-s-2")).toBe("Read the logs Subagent · working");
  expect(s.text("bots-past-u-1")).toBe("Morning: nothing new");
  expect(s.text("bots-past-s-0")).toBe("Old one failed gone");
  await s.click("bots-past-more");
  expect(s.calls).toContainEqual(["activity", "--limit", "42"]);
  await s.click("bots-past-s-0");
  expect(s.text("bots-tab-tasks")).toBe("Subagents · 1");
});

test("the automations page says what goes on by itself, and begins new ones", async () => {
  const s = await open({ look: { routines: [morning], settings: { keep_awake: "working", keep_awake_supported: true, coding: { autonomy: "ask", projects: [], packs: [], cloud: false, agents: [] } }, autostart: { supported: true, enabled: false } }, answers: { settings: ok({}), autostart: ok({}), routine: ok({}), "routine show": ok({ runs: [] }), "routine preview": ok({ next: [], local: [], event: true, time_zone: "UTC" }) } });
  await s.click("bots-page-automations");
  expect(s.text("bots-background")).toContain("Bots work in the background");
  await s.click("bots-background-login");
  await s.click("bots-background-awake-always");
  await s.click("bots-background-along");
  expect(s.calls).toContainEqual(["autostart", "on"]);
  expect(s.calls).toContainEqual(["settings", "set", "keep-awake", "always"]);
  expect(s.data.get("bots.autostart")).toBe(false);
  expect(s.text("bots-card-r-1")).toMatch(/^Morning Ada · weekdays 09:00 · /);
  find(s.draw(), "bots-routine-switch-r-1").click({}, s.cx);
  await s.settle();
  expect(s.calls).toContainEqual(["routine", "pause", "r-1"]);
  await s.click("bots-card-r-1");
  expect(find(s.draw(), "bots-routines-all")).not.toBeNull();
  await s.click("bots-routines-all");
  // One to begin with fills the form in, and starts nothing.
  await s.click("bots-template-1");
  expect([s.view.page.name.value(), s.view.page.when.value()]).toEqual(["A second look at my changes", "every 2h"]);
  expect(s.calls.some((c: string[]) => c[1] === "create")).toBe(false);
  await s.click("bots-routine-create");
  expect(s.calls.find((c: string[]) => c[1] === "create")!.slice(0, 3)).toEqual(["routine", "create", "ada"]);
  expect((automations as any).TEMPLATES.every((one: any) => one.name && one.when && one.text)).toBe(true);
});

test("beside a chat a bot is changed in place, and works by itself only in a folder that was chosen", async () => {
  const answers = { "bot update": ok({}), "bot start": ok({}) }, look = { bots: [{ ...ada, autonomy: "ask", directory: "/b/ada" }, bob] }, terminals = [ofBot("ada", "t1", "working")];
  const s = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "ada", { "bots.tab": "setup" }), look, answers, terminals, folder: null });
  await s.click("bots-about-name");
  s.view.page.fields.name.set_value("Ada L.");
  s.view.page.fields.name.emit("submit", {}, s.cx);
  await s.settle();
  expect(s.calls).toContainEqual(["bot", "update", "ada", "--name=Ada L."]);
  // The picture over it all is what its looks are chosen from.
  const over = await open({ props: { part: "tabs" }, layout: shipped, data: at("bot", "ada"), look, answers, terminals });
  await over.click("bots-look-ada");
  await over.click("bots-look-ada-pink");
  expect(over.calls).toContainEqual(["bot", "update", "ada", "--color", "pink"]);
  // They are among what is set up as well: a dialog has no picture over its page.
  const dialog = await open({ props: { bot: "ada" }, look, answers, terminals });
  await dialog.click("bots-tab-setup");
  for (const one of [s, dialog]) {
    await one.click("bots-look-ada");
    await one.click("bots-look-ada-star");
    expect(one.calls).toContainEqual(["bot", "update", "ada", "--shape", "star"]);
  }
  // Asked for a folder, the person changed their mind.
  expect(s.text("bots-autonomy-about")).toBe("Asks first");
  await s.click("bots-autonomy-about");
  s.calls.length = 0;
  await s.click("bots-autonomy-about-auto");
  expect(s.calls.some((c: string[]) => c[1] === "update")).toBe(false);

  const chosen = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "ada", { "bots.tab": "setup" }), look, answers, terminals, folder: "/home/me/app" });
  await chosen.click("bots-autonomy-about");
  await chosen.click("bots-autonomy-about-auto");
  expect(chosen.calls).toContainEqual(["bot", "update", "ada", "--cwd", "/home/me/app", "--autonomy", "auto"]);
  // It goes on as it was until its next start.
  await chosen.click("bots-about-restart");
  expect(chosen.calls).toContainEqual(["bot", "start", "ada", "--restart"]);
  expect(find(chosen.draw(), "bots-about-restart")).toBeNull();
  const beside = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "ada"), look, answers, terminals });
  await beside.click("bots-about-new-routine");
  expect(beside.data.get("bots.at")).toMatchObject({ kind: "page", id: "automations", make: "ada" });
  const page = await open({ props: { part: "page" }, layout: shipped, data: Object.fromEntries(beside.data), look, answers });
  expect(find(page.draw(), "bots-routine-form")).not.toBeNull();
});

test("the press that closes a list of choices does not open it again", () => {
  const { flip } = looks as any, cx = { notify() {} }, menus: any = {};
  flip(menus, "a", cx);
  expect(menus.open).toBe("a");
  Object.assign(menus, { open: null, closed: { id: "a", at: Date.now() } }); // pressed beside the list, on what opened it
  flip(menus, "a", cx);
  expect(menus.open).toBeNull();
  flip(menus, "b", cx); // what opens another list was pressed
  expect(menus.open).toBe("b");
  Object.assign(menus, { open: null, closed: { id: "a", at: Date.now() - 1000 } });
  flip(menus, "a", cx);
  expect(menus.open).toBe("a");
});

test("the names over the panel lead to what is known, and to the files beside it", async () => {
  const w = await shell({ look: { bots: [{ ...ada, pending_changes: 2 }, bob] }, data: chat("ada") });
  expect(w.text("tabs")).toBe("Ada Activity Library Memory 2 Changes Files");
  // The names are another copy: a shared value is all that comes from there.
  for (const [press, id] of [["bots-beside-memory", "bots-memory-ada"], ["bots-setup", "bots-setup-ada"], ["bots-beside-about", "bots-about-ada"]]) {
    await w.press("tabs", press);
    expect(find(w.parts.panel.draw(), id)).not.toBeNull();
  }
  await w.press("panel", "bots-about-jobs");
  expect(find(w.parts.panel.draw(), "bots-tasks-ada")).not.toBeNull();
  await w.press("tabs", "bots-beside-changes");
  expect(w.node("home-panel-body").active).toBe("home-changes");
  await w.press("tabs", "bots-beside-memory");
  expect(w.node("home-panel-body").active).toBe("home-details");
});

test("a new bot gets a folder before it works on its own", async () => {
  const s = await open({ folder: "/home/me/app", answers: { "bot create": ok({ bot: {} }) } });
  await s.click("bots-new-bot");
  s.view.newId.type("cy");
  s.view.newAbout.type("--tests");
  await s.click("bots-new-edits");
  expect(s.text()).toContain("Choose where it works first");
  expect(find(s.draw(), "bots-create").click).toBeUndefined();
  await s.click("bots-new-folder");
  await s.click("bots-create");
  expect(s.calls).toContainEqual(["bot", "create", "cy", "--harness", "claude", "--about=--tests", "--cwd", "/home/me/app", "--autonomy", "edits"]);
});

const grok = { key: "grok", name: "Grok", icon: "g.svg", run: ["grok"], installed: true };
/** What is known with a main bot and a coding agent. */
const withMain = (more: object = {}) => ({ bots: [ada, { ...bob, primary: true }], settings: { keep_awake: "off", keep_awake_supported: true, primary: "bob", coding: { agent: "grok", autonomy: "edits", projects: ["/home/me/app"], packs: [], cloud: false, agents: ["claude", "codex", "grok"], ...more } } });

test("the main bot comes first, and one is asked for until there is one", async () => {
  const s = await open({ props: { part: "side" }, layout: shipped, look: withMain() });
  expect(s.view.bots.map((bot: any) => bot.id)).toEqual(["bob", "ada"]);
  const home = await open({ answers: { settings: ok({}) } });
  expect(home.text("bots-main")).toContain("Choose your main bot");
  await home.click("bots-main-bob");
  expect(home.calls).toContainEqual(["settings", "set", "primary", "bob"]);
  expect(home.data.get("bots.who")).toEqual({ bot: "bob" });
  await home.click("bots-main-later");
  expect(find(home.draw(), "bots-main")).toBeNull();
  expect(find((await open({ look: withMain() })).draw(), "bots-main")).toBeNull();
});

test("the first bot becomes the main one unless the person says otherwise", async () => {
  const none = { look: { bots: [], rooms: [] }, answers: { "bot create": ok({ bot: {} }), settings: ok({}) } };
  const s = await open(none);
  await s.click("bots-main-new");
  expect(s.view.newId.value()).toBe("assistant");
  s.look.bots = [{ ...bob, id: "assistant" }];
  await s.click("bots-create");
  expect(s.calls.filter(([word]: string[]) => word === "bot" || word === "settings")).toEqual([["bot", "create", "assistant", "--harness", "claude"], ["settings", "set", "primary", "assistant"]]);
  const not = await open(none);
  await not.click("bots-new-bot");
  await not.click("bots-new-main");
  await not.click("bots-create");
  expect(not.calls.some(([word]: string[]) => word === "settings")).toBe(false);
  // With bots there already it is for the person to say.
  const later = await open();
  await later.click("bots-new-bot");
  expect(later.view.newId.value()).toBe("");
  expect(later.view.draft.main).toBe(false);
});

test("what bots ask each other reads as questions and answers", async () => {
  const text = `[herdr answer] @bob answered.\n\`\`\`json\n${JSON.stringify({ bot: "bob", asked: "Green?", answer: "All **green**.", error: null }, null, 2)}\n\`\`\``;
  const { fromAnswer } = transcript as any;
  expect(fromAnswer({ kind: "answer", text })).toEqual({ title: "Green?", text: "All **green**." });
  expect(fromAnswer({ kind: "answer", text: text.replace('"All **green**."', "null").replace('"error": null', '"error": "gone"') }).text).toBe("**No answer**: gone");
  expect(fromAnswer({ kind: "answer", text: "odd" })).toEqual({ title: "", text: "odd" });
  expect(fromAnswer({ kind: "dm", text })).toBeNull();
  const entry = (id: string, more: object) => ({ event: "queued", at: "2026-01-01T00:00:00Z", message: { message_id: id, bot: "ada", kind: "dm", state: "queued", ...more } });
  const entries = [entry("m1", { bot: "bob", from: "ada", kind: "question", text: "Green?" }), entry("m2", { from: "bob", kind: "answer", text }), entry("m3", { from: "bob", kind: "question", text: "Who is on call?" })];
  entries[0].event = "sent";
  const s = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  expect(["out-m1", "in-m2", "in-m3"].map((id) => s.text(`bots-msg-${id}`))).toEqual(["Asked Bob Green?", "Bob answered Green? All **green**. Queued", "Bob asks Who is on call? Queued"]);
});

// A question with options as the daemon records it, and what the person did about it.
const named = [{ label: "Noa" }, { label: "Assistant", description: "Says what it is" }, { label: "Night watch" }], CALL = "What should I be called?";
const asks = (id: string, more: object = {}, at = "2026-12-22T04:59:00.000Z") =>
  ({ event: "replied", at, message: { message_id: id, bot: "user", from: "ada", kind: "choice", state: "delivered", text: CALL, choice: { options: named, ...more } } });
const picks = (id: string, places: number[], at = "2026-12-22T05:00:00.000Z") =>
  ({ event: "queued", at, message: { message_id: `a-${id}`, client_id: id, bot: "ada", from: "user", kind: "choice", state: "queued", text: places.map((n) => named[n].label).join(", ") || "Skipped", choice: { options: named, question: CALL, ...(places.length ? { picked: places } : {}) } } });
const words = (event: string, id: string, text: string, kind = "message", at = "2026-12-22T05:01:00.000Z") =>
  ({ event, at, message: { message_id: id, bot: event === "replied" ? "user" : "ada", from: event === "replied" ? "ada" : "user", kind, state: event === "replied" ? "delivered" : event, text } });
const waitsFor = (id: string, at = "2026-12-22T04:59:00.000Z") => ({ kind: "choice", id, bot: "ada", title: "", text: CALL, at });

test("a question with options and what was picked of them are one item", () => {
  const there = { event: "delivered", at: "2026-12-22T05:00:02.000Z", message: { message_id: "a-q1", client_id: "q1", bot: "ada", from: "user", kind: "choice", state: "delivered" } };
  const all = items([asks("q1"), picks("q1", [2]), there]), [one] = all;
  expect(all).toHaveLength(1);
  expect([one.id, one.text, one.choice.picked, one.state, one.steps.map((s: any) => s.event)]).toEqual(["out-q1", CALL, [2], "delivered", ["asked", "picked", "delivered"]]);
  // The question is on an older page: the answer says all of it.
  const [alone] = items([picks("q1", [2]), there]);
  expect([alone.id, alone.from, alone.text, alone.choice.options, alone.choice.picked, alone.state]).toEqual(["out-q1", "ada", CALL, named, [2], "delivered"]);
  expect(items([asks("q1"), picks("q1", [])])[0].choice.picked).toEqual([]);
  // What the person writes answers all that was asked before it, and what a routine or the bot says answers nothing.
  const talk = items([asks("q1"), asks("q2"), words("queued", "m1", "[herdr routine]", "routine"), words("replied", "m2", "Done", "reply"), asks("q3"), picks("q3", [0]), words("queued", "m3", "Neither"), asks("q4")]);
  expect(talk.filter((i: any) => i.choice).map((i: any) => [i.choice.id, i.choice.over, transcript.waits(i)])).toEqual([["q1", true, false], ["q2", true, false], ["q3", false, false], ["q4", false, true]]);
});

test("a question is a card with a letter for each option, and what was picked stays in it", async () => {
  let entries: any[] = [words("queued", "m0", "Hello"), asks("q1")], daemon: Function = () => {};
  const s = await open({ props: { bot: "ada" }, answers: { history: () => ok({ entries }), "choice answer": () => new Promise((done) => { daemon = done; }) } });
  expect(s.text("bots-choice-q1")).toBe(`${CALL} A Noa B Assistant Says what it is C Night watch Skip`);
  expect(s.text()).toContain("Or answer in your own words");
  find(s.draw(), "bots-msg-out-q1").point(true, s.cx);
  await s.click("bots-copy-out-q1");
  expect(s.effects.at(-1)).toEqual(["copy", `${CALL}\n\nA. Noa\nB. Assistant\nC. Night watch`]);

  await s.click("bots-option-q1-C");
  expect(s.calls.at(-1)).toEqual(["choice", "answer", "q1", "C", "--bot", "ada"]);
  // It shows before the daemon took it, and is given once.
  expect(s.text("bots-choice-q1")).toBe(`${CALL} C Night watch`);
  expect(s.text("bots-msg-out-q1")).toContain("Your answer: Sending…");
  expect(find(s.draw(), "bots-option-q1-C").click).toBeUndefined();
  entries = [...entries, picks("q1", [2])];
  daemon(ok({ duplicate: false }));
  await s.settle();
  expect(s.text("bots-choice-q1")).toBe(`${CALL} C Night watch`);
  expect(s.text("bots-msg-out-q1")).toContain("Your answer: Queued");
  expect(s.text()).toContain("Write to Ada");
});

test("a question can be passed over, answered in own words, and have several answers", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { "choice answer": ok({}), "choice skip": ok({}), history: ok({ entries: [
    asks("q0"), words("queued", "m1", "Call yourself what you like"), asks("q1"), picks("q1", []), asks("q2", { several: true }), { ...asks("q3"), message: { ...asks("q3").message, trail: { chain: 0, outside: true } } },
  ] }) } });
  expect(s.text("bots-choice-q0")).toBe(`${CALL} Answered in your own words`);
  expect(s.text("bots-choice-q1")).toBe(`${CALL} Skipped`);
  expect(s.text("bots-choice-q2")).toBe(`${CALL} Pick as many as you like. A Noa B Assistant Says what it is C Night watch Send Skip`);
  // The person is told where somebody outside may have led the bot to ask.
  expect(s.text("bots-choice-q3")).toContain("after a message from outside");
  // Nothing is sent before something is picked, and a second press takes it back.
  expect(find(s.draw(), "bots-choice-send-q2").click).toBeUndefined();
  for (const letter of ["C", "B", "A", "B"]) await s.click(`bots-option-q2-${letter}`);
  expect(s.calls.some(([word]: string[]) => word === "choice")).toBe(false);
  await s.click("bots-choice-send-q2");
  expect(s.calls).toContainEqual(["choice", "answer", "q2", "A", "C", "--bot", "ada"]);
  await s.click("bots-choice-skip-q3");
  expect(s.calls).toContainEqual(["choice", "skip", "q3", "--bot", "ada"]);
  expect(s.text("bots-choice-q3")).toBe(`${CALL} Skipped`);
});

test("an answer that did not go leaves the question open, and one that was given elsewhere shows", async () => {
  let entries: any[] = [asks("q1")];
  const s = await open({ props: { bot: "ada" }, answers: { history: () => ok({ entries }), "choice skip": no("io", "disk full"), "choice answer": () => { entries = [asks("q1"), picks("q1", [0])]; return no("conflict", "this was answered already: Noa"); } } });
  await s.click("bots-choice-skip-q1");
  expect(s.text("bots-choice-q1")).toEndWith("C Night watch Skip");
  expect(s.text()).toContain("disk full");
  await s.click("bots-option-q1-B");
  expect(s.text("bots-choice-q1")).toBe(`${CALL} A Noa`);
  expect(s.text()).toContain("this was answered already: Noa");
});

test("a question waits on the first page and in the sidebar, and is found however much was said since", async () => {
  const since = Array.from({ length: 250 }, (_, i) => words("replied", `r${i}`, `Run ${i}`, "routine", new Date(Date.parse("2026-12-22T06:00:00Z") + i * 60000).toISOString())), all = [words("queued", "m0", "Hello"), asks("q1"), ...since];
  const w = await shell({ look: { waiting: [waitsFor("q1")] }, answers: { history: (args: string[]) => ok({ entries: all.slice(-Number(args.at(-1))) }) } });
  await w.later();
  expect(w.says()).toContain("1");
  expect(w.text("side", "bots-side-bot-ada")).toContain(`Ada ${CALL}`);
  expect(w.text("page", "bots-need-q1")).toMatch(new RegExp(`^Ada asks ${CALL.replace("?", "\\?")} .* Answer$`));
  await w.press("page", "bots-need-answer-q1");
  expect(w.calls.filter(([word]: string[]) => word === "history").at(-1)).toEqual(["history", "ada", "--limit", "400"]);
  // To the question, and not to the end.
  expect(said(w, "scroll").at(-1)).toEqual(["scroll", 1]);
  expect(w.text("page", "bots-choice-q1")).toContain("A Noa");

  // Opened from the sidebar the chat is at its end, which says that something waits further up.
  const s = await open({ props: { bot: "ada" }, look: { waiting: [waitsFor("q1")] }, answers: { history: (args: string[]) => ok({ entries: all.slice(-Number(args.at(-1))) }) } });
  expect(s.text("bots-unanswered")).toBe(`Ada still waits for your answer ${CALL} Show`);
  await s.click("bots-unanswered-show");
  expect(said(s, "scroll").at(-1)).toEqual(["scroll", 1]);
  // In sight, answered, or so new that the next look brings it: nothing to say.
  for (const [entries, at] of [[all.slice(0, 5)], [[asks("q1"), picks("q1", [0]), ...since.slice(0, 9)]], [since.slice(0, 9), "2026-12-23T09:00:00.000Z"]] as any) {
    const calm = await open({ props: { bot: "ada" }, look: { waiting: [waitsFor("q1", at)] }, answers: { history: ok({ entries }) } });
    expect(find(calm.draw(), "bots-unanswered")).toBeNull();
  }
});

test("the person is told of a question unless its chat is before them", async () => {
  const notices = [{ kind: "asks", bot: "ada", name: "Ada", text: CALL, choice: "q1" }, { kind: "asks", bot: "ada", name: "Ada", text: "Trust this folder?" }];
  const told = async (options: object) => said(await open({ answers: { "routine notices": ok({ notices }) }, ...options }), "notify").map(([, n]) => [n.title, n.body]);
  const question = ["Ada asks (@ada)", CALL], terminal = ["Ada needs you (@ada)", "Trust this folder?"];
  expect(await told({})).toEqual([question, terminal]);
  expect(await told({ props: { bot: "bob" } })).toEqual([question, terminal]);
  expect(await told({ props: { bot: "ada" } })).toEqual([terminal]);
  // Their chat is open in a window behind another program's.
  expect(await told({ props: { bot: "ada" }, platform: { platform: "macos", visible: true, active: false } })).toEqual([question, terminal]);
});

test("coding work names who does it, and is started in a project", async () => {
  const task = { id: "s-7", bot: "ada", title: "Fix the login", state: "blocked", coding: true, harness: "grok" };
  const answers = { "task start": ok({}) }, look = { ...withMain(), tasks: [task] };
  const terminals = [{ address: "t9", state: "live", status: null, labels: { "herdr.task": "s-7" } }];
  const list = async (state: string) => (await open({ props: { part: "side" }, layout: shipped, programs: [grok], look: { ...look, tasks: [{ ...task, state }] }, answers })).text("bots-side-bot-ada");
  expect(await list("running")).toBe("Ada Grok · Fix the login");
  expect(await list("blocked")).toBe("Ada Grok needs you");
  const page = await open({ props: { part: "page" }, layout: shipped, data: at("bot", "ada"), programs: [grok], look, answers, terminals });
  expect(page.text("bots-job-s-7")).toBe("Fix the login Grok · needs you Respond");
  // It is answered where it is asked, in the view of the terminals.
  await page.click("bots-job-open-s-7");
  expect([page.node("center").active, page.effects.at(-1)]).toEqual(["work", ["agent.focus", { terminal: "t9" }]]);

  const jobs = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "ada", { "bots.tab": "jobs" }), programs: [grok], look, answers });
  jobs.view.page.job.type("Fix the signup");
  await jobs.click("bots-task-coding");
  await jobs.click("bots-task-start");
  expect(jobs.calls).toContainEqual(["task", "start", "--bot", "ada", "--coding", "--cwd", "/home/me/app", "Fix the signup"]);
  // Without a folder there is nothing to start in.
  const nowhere = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "ada", { "bots.tab": "jobs" }), look: withMain({ projects: [] }), answers });
  nowhere.view.page.job.type("Fix the signup");
  await nowhere.click("bots-task-coding");
  expect(find(nowhere.draw(), "bots-task-start").click).toBeUndefined();
});

test("who does coding work, how far and where is chosen beside a bot", async () => {
  const s = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "bob", { "bots.tab": "setup" }), programs: [grok], folder: "/home/me/site", look: withMain(), answers: { settings: ok({}) } });
  expect(s.text("bots-coding-who-about")).toBe("Grok");
  await s.click("bots-coding-who-about");
  await s.click("bots-coding-who-about-codex");
  await s.click("bots-coding-far-about");
  await s.click("bots-coding-far-about-auto");
  await s.click("bots-coding-add-about");
  await s.click("bots-coding-drop-about-0");
  await s.click("bots-about-main");
  expect(s.calls.filter((c: string[]) => c[0] === "settings")).toEqual([
    ["settings", "set", "coding-agent", "codex"], ["settings", "set", "coding-autonomy", "auto"], ["settings", "set", "projects", "/home/me/app", "/home/me/site"], ["settings", "set", "projects", "none"], ["settings", "set", "primary", "none"],
  ]);
  // They are the same for all, and beside each of them say so.
  const other = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "ada", { "bots.tab": "setup" }), programs: [grok], look: withMain() });
  expect(other.text()).toContain("Coding work, for all bots Done by Grok");
});

test("coding work can go to the cloud, where Claude Code does it", async () => {
  const look = withMain(), answers = { "task start": ok({}), settings: ok({}) };
  const setup = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "bob", { "bots.tab": "setup" }), programs: [grok], look, answers });
  await setup.click("bots-coding-cloud-about");
  expect(setup.calls).toContainEqual(["settings", "set", "coding-cloud", "on"]);
  const jobs = await open({ props: { part: "panel" }, layout: shipped, data: at("bot", "ada", { "bots.tab": "jobs" }), programs: [grok], look, answers });
  jobs.view.page.job.type("Fix the signup");
  await jobs.click("bots-task-coding");
  await jobs.click("bots-task-setup");
  expect(find(jobs.draw(), "bots-coding-who-jobs")).not.toBeNull();
  await jobs.click("bots-task-cloud");
  // Who does it here, and how far that goes, does not matter there.
  expect([find(jobs.draw(), "bots-task-setup"), find(jobs.draw(), "bots-coding-who-jobs")]).toEqual([null, null]);
  expect(jobs.text()).toContain("It has what you pushed to GitHub");
  await jobs.click("bots-task-start");
  expect(jobs.calls).toContainEqual(["task", "start", "--bot", "ada", "--cloud", "--cwd", "/home/me/app", "Fix the signup"]);
});

test("a job in the cloud is followed without a terminal, and leaves its branch", async () => {
  const task = { id: "s-8", bot: "ada", title: "Fix the login", state: "running", coding: true, harness: "claude", cloud: { from_branch: "main", begun: true, handed: true } };
  let now: any = { ...task, text: "Fix it", report: null };
  const w = await shell({ data: chat("ada"), terminals: [ofBot("ada", "t1", "idle")], look: { tasks: [task] }, answers: { "task show": () => ok({ task: now }), "task list": () => ok({ tasks: [now] }), "task stop": ok({}) } });
  expect(w.text("side", "bots-side-bot-ada")).toBe("Ada In the cloud · Fix the login");
  expect(w.text("page", "bots-job-s-8")).toBe("Fix the login Claude in the cloud · working Details");
  // The way to the terminals does not lead to it: there is none.
  expect(w.parts.foot.view.next()).toBeNull();
  w.terminals[0].status = "working";
  expect(w.text("side", "bots-side-bot-ada")).toBe("Ada Working…");
  expect(w.parts.foot.view.next()).toMatchObject({ bot: { id: "ada" }, word: "working" });
  await w.press("page", "bots-job-open-s-8");
  expect(w.showing()).toEqual(["work", "bot-work", "bot-work-over"]);
  expect(w.text("over")).toContain("It goes on in the cloud. What comes of it shows here.");
  await w.press("over", "bots-over-away");
  expect(w.effects.at(-1)).toEqual(["open_url", "https://claude.ai/code"]);
  // To stop it here is to wait no more.
  expect(w.text("work", "bots-work-stop")).toBe("Stop waiting");
  await w.press("work", "bots-work-stop");
  expect(w.calls).toContainEqual(["task", "stop", "s-8"]);
  now = { ...now, state: "done", report: "Fixed.", cloud: { ...task.cloud, branch: "claude/login" }, updated_at: "2026-01-01T00:00:00Z" };
  w.look.tasks = [];
  await w.later();
  expect(w.text("over")).toContain("Claude in the cloud is done");
  expect(w.text("over")).toContain("Its work is on GitHub, in the branch claude/login.");
  expect(find(w.parts.over.draw(), "bots-over-away")).toBeNull();
});

test("the picture of a bot that asks something in its chat looks for the person", async () => {
  const look = { waiting: [{ kind: "choice", id: "q1", bot: "ada", title: "", text: "Which name?" }] };
  for (const [status, word] of [["idle", "blocked"], ["done", "blocked"], ["working", "working"]]) {
    expect((await open({ look, terminals: [ofBot("ada", "t1", status)] })).view.mood("ada")).toBe(word);
  }
  const { view } = await open({ look });
  expect(["ada", "bob"].map((id) => view.mood(id))).toEqual(["blocked", "off"]);
});

test("the sidebar says of each bot what it is at, or else what was said last", async () => {
  const last = { from: "user", text: "Look at the\ntests", at: "2026-01-01T00:00:00Z" };
  const w = await shell({ look: { bots: [{ ...ada, last }, { ...bob, last: { ...last, from: "bob", text: "All green" } }] }, terminals: [ofBot("ada", "t1", "working")] });
  expect(w.text("side", "bots-side-bot-ada")).toBe("Ada Working…");
  expect(w.text("side", "bots-side-bot-bob")).toBe("Bob All green");
  expect(w.text("side", "bots-side-room-design")).toBe("Design Ada, Bob");
  w.terminals.length = 0;
  expect(w.text("side", "bots-side-bot-ada")).toBe("Ada You: Look at the tests");
});

test("a daemon that knows nothing of coding work, of its skills or of the cloud has to start again", async () => {
  const coding = { autonomy: "ask", projects: [], agents: [] };
  for (const more of [{}, { coding }, { coding: { ...coding, packs: [] } }]) {
    const s = await open({ look: { settings: { keep_awake: "off", keep_awake_supported: true, ...more } } });
    expect(s.text()).toContain("The daemon is from before the last update");
  }
  // Nor does one that says nothing of questions with options.
  const { open_choices, ...early } = ada;
  expect((await open({ look: { bots: [early] } })).text()).toContain("The daemon is from before the last update");
  expect((await open()).text()).not.toContain("The daemon is from before the last update");
});

// Two packs of the app's library, one of them for coding work too.
const everyday = { id: "everyday", title: "Everyday", about: "Day by day.", by: "Nightherd", license: "Apache-2.0", coding: false, skills: [{ name: "decide", description: "Settle a question" }, { name: "triage", description: "Sort what came in" }] };
const pstack = {
  id: "pstack", title: "pstack", about: "Rigorous.", by: "Lauren Tan", license: "MIT", source: "https://example.com/pstack", coding: true, cost: "Takes longer.", quiet: "principle-", start: { skill: "poteto-mode", when: "work that is not trivial" },
  skills: ["how", "poteto-mode", "principle-fix-root-causes", "show-me-your-work"].map((name) => ({ name, description: `About ${name}`, on_request: true })),
};
const shelf = { "library list": ok({ packs: [everyday, pstack] }) };
const reads = { ...ada, packs: ["everyday", "of-a-newer-app"] };
const usable = ok({ skills: [{ name: "deploy", description: "Ship it" }], packs: [{ id: "everyday", title: "Everyday", skills: everyday.skills }, { id: "pstack", title: "pstack", skills: pstack.skills }] });

test("with dark terminals in a light window the pages, and a switch that is off, can still be seen", () => {
  const light = { background: "#ffffff", surface: "#f3f3f3", foreground: "#1c1c1c", input: "#e2e2e2" };
  expect((looks as any).legible(light)).toBe(light);
  const mixed = (looks as any).legible({ ...light, background: "#1e1e1e", input: "#2c2c2c" });
  expect(mixed.background).toBe("#f3f3f3");
  expect(mixed.input).toBe((looks as any).blend("#f3f3f3", "#1c1c1c", 0.35));
});

test("a skill is found by what is typed after a slash, and nothing written is lost", () => {
  const { beginWith, naming, offers, told } = library as any;
  expect([naming("/", 1), naming("/de", 3), naming(" /de", 4), naming("/de what", 3)]).toEqual(["", "de", "de", "de"]);
  // Past its name, in a path, or later in the message it is no skill's.
  expect([naming("/de what", 8), naming("/usr/bin", 8), naming("see /de", 7), naming("", 0)]).toEqual([null, null, null, null]);
  expect(beginWith("/de", "decide", 3)).toBe("/decide ");
  expect(beginWith("/dewhat now", "decide", 3)).toBe("/decide what now");
  expect(beginWith("what now", "decide")).toBe("/decide what now");
  expect(beginWith("/triage what now", "decide")).toBe("/decide what now");
  expect(beginWith("/usr/bin is full", "decide")).toBe("/decide /usr/bin is full");
  const all = [{ name: "principle-how-to", quiet: true }, { name: "show-me" }, { name: "how" }, { name: "decide" }];
  expect(offers(all, "").map((one: any) => one.name)).toEqual(["show-me", "how", "decide"]);
  expect(offers(all, "HO").map((one: any) => one.name)).toEqual(["how", "show-me", "principle-how-to"]);
  expect(told("---\nname: a\ndescription: b\n---\n\nDo it.\n\n---\nMore.\n")).toBe("Do it.\n\n---\nMore.");
  expect(told("No head.")).toBe("No head.");
  // Its name stands over it already.
  expect(told("---\nname: a\n---\n\n# How to do it\n\nDo it.\n\n# More\n")).toBe("Do it.\n\n# More");
});

test("a slash at the start of a message offers what the bot can use, and a press puts it in", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { ...shelf, "skill list": usable } });
  const names = () => (find(s.draw(), "bots-slash")?.children ?? []).map((row: any) => row.id.slice("bots-slash-".length));
  s.view.composer.type("what now");
  expect(names()).toEqual([]);
  expect(s.calls.some(([word]: string[]) => word === "skill")).toBe(false);
  s.view.composer.type("/");
  await s.settle();
  // What the others lead to is only there for who looks for it.
  expect(names()).toEqual(["deploy", "decide", "triage", "how", "poteto-mode", "show-me-your-work", "library"]);
  s.view.composer.type("/fix");
  expect(names()).toEqual(["principle-fix-root-causes", "library"]);
  s.view.composer.type("/no-such");
  expect(names()).toEqual([]);
  s.view.composer.type("/de");
  expect(names()).toEqual(["deploy", "decide", "poteto-mode", "library"]);
  await s.click("bots-slash-decide");
  expect(s.view.composer.value()).toBe("/decide ");
  expect(names()).toEqual([]);
  // It was asked once, and is written as if typed: it stays when another chat was looked at.
  expect(s.calls.filter(([word]: string[]) => word === "skill")).toEqual([["skill", "list", "ada"]]);
  expect(s.view.drafts.get("bot:ada")).toBe("/decide ");
  // Rooms have mentions, and no skills.
  await s.click("bots-room:design");
  s.view.composer.type("/de");
  expect(names()).toEqual([]);
});

test("a pack that was switched on is offered at the next slash", async () => {
  const s = await open({ props: { bot: "ada" }, look: { bots: [{ ...ada, packs: [] }, bob] }, answers: { ...shelf, "skill list": ok({ skills: [], packs: [] }) } });
  const names = async (text: string) => { s.view.composer.type(text); await s.settle(); return find(s.draw(), "bots-slash").children.map((row: any) => row.id.slice("bots-slash-".length)); };
  expect(await names("/")).toEqual(["library"]);
  s.answers["skill list"] = usable;
  s.look.bots = [{ ...ada, packs: ["everyday", "pstack"] }, bob];
  await s.view.overview();
  expect(await names("/tr")).toEqual(["triage", "library"]);
});

test("Enter takes the skill that is offered first, and sends once a whole name is there", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { ...shelf, "skill list": usable, send: ok({}) } });
  const enter = async (text: string) => {
    s.view.composer.type(text);
    await s.settle();
    const marked = (find(s.draw(), "bots-slash")?.children ?? []).filter((row: any) => textOf(row).endsWith(" Enter")).map((row: any) => row.id);
    s.view.composer.type(`${text}\n`); // the key breaks the line before anybody hears of it
    s.view.composer.emit("submit", { shift: false }, s.cx);
    await s.settle();
    return marked;
  };
  const sent = () => s.calls.filter(([word]: string[]) => word === "send").map((c: string[]) => c.at(-1));
  expect(await enter("/de")).toEqual(["bots-slash-deploy"]);
  expect([s.view.composer.value(), sent()]).toEqual(["/deploy ", []]);
  expect(await enter("/deploy")).toEqual([]);
  // Nothing fits, or it is no name of a skill: a message like any other.
  await enter("/no-such");
  await enter("/deploy to staging");
  expect(sent()).toEqual(["/deploy", "/no-such", "/deploy to staging"]);
});

test("what goes with a message begins one with a skill, and keeps what is written", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { ...shelf, "skill list": usable } });
  s.view.composer.type("/triage what came in");
  await s.click("bots-plus");
  await s.click("bots-plus-skill");
  expect(s.text("bots-slash")).toStartWith("/deploy Ship it Enter /decide");
  await s.click("bots-slash-decide");
  expect(s.view.composer.value()).toBe("/decide what came in");
  // A daemon without a library has no skills to begin with.
  const none = await open({ props: { bot: "ada" } });
  await none.click("bots-plus");
  expect(find(none.draw(), "bots-plus-skill")).toBeNull();
});

test("a bot without skills is led to the library", async () => {
  const w = await shell({ data: chat("ada"), answers: { ...shelf, "skill list": ok({ skills: [], packs: [] }) } });
  w.parts.page.view.composer.type("/");
  await w.settleAll();
  expect(w.text("page", "bots-slash")).toContain("It has no skills yet");
  await w.press("page", "bots-slash-library");
  expect(find(w.parts.panel.draw(), "bots-library-ada")).not.toBeNull();
  expect(w.data.get("bots.panel")).toBe(true);
});

test("the library switches packs, shows what is in them, and begins a message with a skill", async () => {
  const list = ok({ skills: [{ name: "triage", description: "Its own way" }], held: ["odd"], problems: [{ id: "Bad", error: "invalid skill name" }], packs: [] });
  const answers = { ...shelf, "skill list": list, "skill show": ok({ text: "---\nname: triage\n---\nMine." }), "library show": ok({ text: "---\nname: decide\n---\nWeigh it." }), "bot update": ok({}) };
  const w = await shell({ data: { ...chat("ada"), "bots.tab": "library" }, look: { bots: [reads, bob] }, answers }), says = () => w.text("panel"), at = (id: string) => find(w.parts.panel.draw(), id);
  for (const text of ["Its own way", "odd is held back", "Bad can't be used: invalid skill name", "Everyday", "By Nightherd · Apache-2.0", "By Lauren Tan · MIT", "Takes longer.", "it begins with poteto-mode"]) expect(says()).toContain(text);
  expect(says()).not.toContain("Settle a question");
  await w.press("panel", "bots-library-by-pstack");
  expect(w.effects.filter(([name]: string[]) => name === "open_url")).toEqual([["open_url", "https://example.com/pstack"]]);
  expect(at("bots-library-by-everyday").click).toBeUndefined();
  // The others stay, also one that this window does not know.
  await w.press("panel", "bots-library-switch-pstack");
  await w.press("panel", "bots-library-switch-everyday");
  expect(w.calls.filter(([word, verb]: string[]) => word === "bot" && verb === "update")).toEqual([["bot", "update", "ada", "--packs=everyday,of-a-newer-app,pstack"], ["bot", "update", "ada", "--packs=of-a-newer-app"]]);
  await w.press("panel", "bots-library-fold-everyday");
  await w.press("panel", "bots-library-everyday-decide");
  expect(w.calls).toContainEqual(["library", "show", "everyday", "decide"]);
  expect(says()).toContain("Weigh it.");
  expect(says()).not.toContain("name: decide");
  // Its own of the same name is the one it uses.
  await w.press("panel", "bots-library-everyday-triage");
  expect(textOf(at("bots-library-everyday-triage"))).toContain("its own is used");
  expect(at("bots-library-use-triage")).toBeNull();
  await w.press("panel", "bots-library-own-triage");
  expect(w.calls).toContainEqual(["skill", "show", "ada", "triage"]);
  // One of a pack that is off can be read, but not used.
  await w.press("panel", "bots-library-fold-pstack");
  expect(at("bots-library-pack-pstack").children.map((child: any) => child.id).filter(Boolean)).toEqual(["bots-library-fold-pstack", "bots-library-fold-pstack/more"]);
  expect(at("bots-library-pstack-principle-fix-root-causes")).toBeNull();
  await w.press("panel", "bots-library-fold-pstack/more");
  await w.press("panel", "bots-library-pstack-principle-fix-root-causes");
  expect(at("bots-library-use-principle-fix-root-causes")).toBeNull();

  await w.press("panel", "bots-library-use-decide");
  expect(w.data.get("bots.at")).toMatchObject({ kind: "bot", id: "ada", skill: "decide" });
  expect(w.parts.page.view.composer.value()).toBe("/decide ");
  // What was shown last is not begun again by a window that opens later.
  w.data.set("bots.at", { ...w.data.get("bots.at"), t: Date.now() - 60000 });
  expect((await open({ window: w, props: { part: "page" } })).view.composer.value()).toBe("");
  await w.press("panel", "bots-library-edit-triage");
  expect(w.data.get("bots.tab")).toBe("memory");
});

test("in the dialog the library is one of a bot's pages, and leads back to its chat", async () => {
  const s = await open({ props: { bot: "ada" }, look: { bots: [reads, bob] }, answers: { ...shelf, "skill list": ok({ skills: [], packs: [] }), "library show": ok({ text: "Weigh it." }) } });
  s.view.composer.type("what now");
  await s.click("bots-tab-library");
  expect(s.text()).toContain("None yet. Ask it to save what went well");
  await s.click("bots-library-fold-everyday");
  await s.click("bots-library-everyday-decide");
  await s.click("bots-library-use-decide");
  expect(find(s.draw(), "bots-library-ada")).toBeNull();
  expect(s.view.composer.value()).toBe("/decide what now");
});

test("coding work and a new bot get the packs that the person chose", async () => {
  const s = await open({ layout: shipped, props: { part: "panel" }, data: { ...chat("bob"), "bots.tab": "setup" }, look: withMain({ packs: ["pstack", "of-a-newer-app"] }), answers: { ...shelf, settings: ok({}) } });
  expect(s.text("bots-coding-skills-about")).toBe("pstack");
  await s.click("bots-coding-skills-about");
  expect(find(s.draw(), "bots-coding-skills-about-everyday")).toBeNull();
  await s.click("bots-coding-skills-about-pstack");
  expect(s.calls).toContainEqual(["settings", "set", "coding-packs", "of-a-newer-app"]);

  const form = await open({ answers: { ...shelf, "bot create": ok({ bot: {} }) } });
  await form.click("bots-new-bot");
  form.view.newId.type("cy");
  expect(form.text()).not.toContain("pstack: Takes longer.");
  await form.click("bots-new-pack-pstack");
  expect(form.text()).toContain("pstack: Takes longer.");
  await form.click("bots-create");
  expect(form.calls).toContainEqual(["bot", "create", "cy", "--harness", "claude", "--packs=everyday,pstack"]);
});

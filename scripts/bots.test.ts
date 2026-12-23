import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import * as about from "../defaults/mods/bots/about.js";
import * as automations from "../defaults/mods/bots/automations.js";
import * as channels from "../defaults/mods/bots/channels.js";
import * as clientModule from "../defaults/mods/bots/client.js";
import * as coding from "../defaults/mods/bots/coding.js";
import * as diffModule from "../defaults/mods/bots/diff.js";
import * as head from "../defaults/mods/bots/head.js";
import * as homeModule from "../defaults/mods/bots/home.js";
import * as library from "../defaults/mods/bots/library.js";
import * as look from "../defaults/mods/bots/look.js";
import * as memory from "../defaults/mods/bots/memory.js";
import * as routines from "../defaults/mods/bots/routines.js";
import * as side from "../defaults/mods/bots/side.js";
import * as store from "../defaults/mods/bots/store.js";
import * as subagents from "../defaults/mods/bots/subagents.js";
import * as transcript from "../defaults/mods/bots/transcript.js";

const { clock, complete, fromChannel, fromRoom, hints, items, notices, segments, squeeze, typing, unread } = transcript as any;
const { client, places } = clientModule as any;
const files: Record<string, any> = { about, automations, channels, client: clientModule, coding, head, home: homeModule, library, look, memory, routines, side, store, subagents, transcript };
const main = await readFile(new URL("../defaults/mods/bots/main.js", import.meta.url), "utf8");
// What the view takes from the mod's other files. What the app gives it is stood in for below.
const own = Object.fromEntries([...main.matchAll(/^import \{ (.*) \} from "\.\/(.*)\.js";$/gm)]
  .flatMap(([, names, file]) => names.split(", ").map((name) => [name, files[file][name]])));
const source = main.replace(/^import .*;\r?\n/gm, "").replace("export default class Bots", "class Bots");
const manifest = JSON.parse(await readFile(new URL("../defaults/mods/bots/mod.json", import.meta.url), "utf8"));

// Element descriptions: they run conditional builders and keep text and clicks,
// without pretending to be native GPUI layout.
function element(first?: any): any {
  const node: any = { id: "", children: [], first };
  const el: any = new Proxy(node, { get: (_, method) => {
    if (method === "node") return node;
    return (...args: any[]) => {
      if (method === "id") node.id = args[0];
      if (method === "on_click") node.click = args[0];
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

function field(cx: any) {
  const on: Record<string, Function> = {};
  let value = "", at = 0;
  return {
    value: () => value, focus() {}, blur() {}, set_auto_grow() {},
    set_value(next: string) { value = next; at = next.length; on.change?.({}, cx); },
    selected_range: () => ({ start: at, end: at }),
    set_selected_range(range: { start: number }) { at = range.start; },
    on(event: string, handler: Function) { on[event] = handler; },
    emit: (event: string, e: unknown, cx: unknown) => on[event]?.(e, cx),
  };
}

const ok = (body: object) => ({ code: 0, stdout: JSON.stringify({ ok: true, ...body }), stderr: "" });
const no = (code: string, error: string) => ({ code: 1, stdout: JSON.stringify({ ok: false, code, error }), stderr: "" });
const ada = { id: "ada", name: "Ada", harness: "claude", model: "opus", message_count: 2, queue: { queued: 1, delivering: 0 } };
const bob = { id: "bob", name: "Bob", harness: "codex", message_count: 0, queue: { queued: 0, delivering: 0 } };
const design = { id: "design", name: "Design", members: ["ada", "bob"], default_host: "ada", max_hops: 3, max_replies_per_turn: 5, message_count: 1 };

type Options = {
  answers?: Record<string, any>; props?: object; terminals?: any[]; agents?: any[]; panes?: any[]; seen?: object; data?: Map<string, any>; checking?: boolean;
  layout?: any; spaces?: any[]; programs?: any[]; folder?: string | null; store?: any;
};

/** The mod with a nightherd-botd that answers from `answers`, by the command's first words. */
async function open(options: Options = {}) {
  const answers: Record<string, any> = {
    status: ok({ version: "0" }), "bot list": ok({ bots: [ada, bob], problems: [] }), "room list": ok({ rooms: [design], problems: [] }), "task list": ok({ tasks: [] }), "routine list": ok({ routines: [] }), "routine notices": ok({ notices: [] }),
    "channel list": ok({ connections: [], waiting: [] }), history: ok({ entries: [] }), "room history": ok({ room: design, messages: [] }), activity: ok({ activity: [], more: false }), "library list": ok({ packs: [] }), ...options.answers,
  };
  const calls: string[][] = [], effects: any[] = [], tasks: Promise<unknown>[] = [], timers: Function[] = [];
  // The one look, made of the lists, so that a test names only what it is about.
  answers.overview ??= async () => {
    const said: any = { settings: { keep_awake: "working", keep_awake_supported: true, primary: null, coding: { autonomy: "ask", projects: [], packs: [], agents: ["claude", "codex", "grok"] } }, autostart: { supported: true, enabled: false }, problems: [], waiting: [], ...options.answers?.looked };
    for (const [list, key, name] of [["bot list", "bots", "bots"], ["room list", "rooms", "rooms"], ["routine list", "routines", "routines"], ["task list", "tasks", "tasks"], ["channel list", "connections", "channels"]]) {
      const answer = typeof answers[list] === "function" ? await answers[list](list.split(" ")) : answers[list];
      if (answer.code) return answer;
      const body = JSON.parse(answer.stdout);
      said[name] = body[key];
      said.problems.push(...body.problems ?? []);
      said.waiting.push(...(body.waiting ?? []).map((out: any) => ({ kind: "outgoing", id: out.id, bot: out.bot, title: out.link, text: out.text, state: out.state })));
    }
    return ok(said);
  };
  const area = { y: 0, height: 0, content: 0 }; // where every scroll area is
  const data = options.data ?? new Map<string, any>(options.seen ? [["bots.seen", options.seen]] : []);
  const exec = async (command: string, args: string[]) => {
    calls.push(args.slice(1));
    const key = Object.keys(answers).filter((k) => args.slice(1).join(" ").startsWith(k)).sort((a, b) => b.length - a.length)[0];
    const answer = typeof answers[key] === "function" ? await answers[key](args.slice(1), command) : answers[key];
    if (!answer) throw new Error(`unexpected ${args.join(" ")}`);
    return answer;
  };
  let listens = false; // whether what was just begun waits for the next command, and so never ends
  const cx: any = {
    notify() {}, open_url(url: string) { effects.push(["open_url", url]); },
    spawn(work: Function) { listens = false; const task = Promise.resolve(work(cx)); if (!listens) tasks.push(task); return task; },
    timer: { after: (_ms: number, f: Function) => { timers.push(f); }, every() {} },
  };
  const globals: Record<string, any> = {
    ...own, everyone: options.store ?? (store as any).lookout(), View: class {}, div: element, svg: element, image: element, h_flex: element, v_flex: element,
    InputState: { new: () => field(cx) }, TextareaState: { new: () => field(cx) }, Input: { new: element }, Textarea: { new: element }, Popup: { new: (_id: string, trigger: any) => element().child(trigger) },
    TextView: { markdown: (_id: string, text: string) => element().child(text) },
    ScrollHandle: { new: () => ({ offset: () => ({ y: area.y }), viewport_size: () => ({ height: area.height }), content_size: () => ({ height: area.content }), scroll_to_item: (i: number) => effects.push(["scroll", i]) }) },
    exec, hc: async (args: string[]) => { effects.push(["hc", ...args]); return { code: 0, stdout: "$ screen\n", stderr: "" }; },
    home: () => "/home/me", terminals: () => options.terminals ?? [], agents: () => options.agents ?? [], panes: () => options.panes ?? [], spaces: () => options.spaces ?? [], focused: () => null,
    layout: () => options.layout ?? null, knownAgents: async () => options.programs ?? [], pickFolder: async () => options.folder ?? null, nextCommand: () => { listens = true; return new Promise(() => {}); },
    openOverlay: (what: object) => effects.push(["openOverlay", what]),
    run: (...args: any[]) => { effects.push(args); }, theme: () => ({}), props: () => options.props ?? {}, settings: () => ({ zoom: 1, font_family: "Mono" }),
    notify: (n: object) => effects.push(["notify", n]),
    window: () => ({ platform: "linux", visible: true }), checking: () => Boolean(options.checking), closeOverlay: (id: string) => effects.push(["closeOverlay", id]),
    shared: (key: string) => data.get(key) ?? null, setShared: (key: string, value: any) => { data.set(key, value); },
  };
  const Bots = new Function(...Object.keys(globals), `${source}; return Bots;`)(...Object.values(globals));
  const view = new Bots();
  // With what a drawing put off until after it.
  const settle = async () => { while (timers.length || tasks.length) await (timers.shift()?.(cx) ?? tasks.shift()); };
  view.init({}, cx);
  await settle();
  const draw = () => view.render(cx).node;
  const click = async (id: string) => {
    const target = find(draw(), id);
    if (!target?.click) throw new Error(`nothing to click at ${id}`);
    target.click({}, cx);
    await settle();
  };
  return { view, cx, calls, effects, answers, data, area, settle, draw, click, text: () => textOf(draw()) };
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
  expect(answer).toStartWith("@ada");
  expect(answer).toContain("**Hello** Tool: bash");
  // Nothing about a delivery, which it never had, or about whom it is to.
  expect(answer).not.toContain("Delivered");
  expect(answer).not.toContain("@user");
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
  const s = await open({ terminals, seen: { "bot:ada": 1, "room:design": 1, "bot:gone": 4 } });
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
  const tab = await open({ props: { bot: "ada" }, seen: { "bot:ada": 1 } });
  const other = await open({ data: tab.data });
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
  s.view.composer.set_value("@ada hi");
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

  const broken = await open({ props: { bot: "ada" }, answers: { "bot list": { code: 101, stdout: "", stderr: "it panicked" }, history: no("io", "disk full") } });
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
  s.view.composer.set_value("--help me");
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
  s.view.composer.set_value("--help me");
  await s.click("bots-send");
  expect(s.calls.filter((c) => c[0] === "send")[2][3]).not.toBe(sent[0][3]);
});

test("Ctrl+Enter sends without the line break it types; Enter alone does not send", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { send: ok({}) } });
  s.view.composer.set_value("one\ntwo");
  s.view.composer.set_selected_range({ start: 4 });
  s.view.composer.emit("submit", { secondary: false }, s.cx);
  await s.settle();
  expect(s.calls.some((c) => c[0] === "send")).toBe(false);
  s.view.composer.emit("submit", { secondary: true }, s.cx);
  await s.settle();
  expect(s.calls.find((c) => c[0] === "send")!.at(-1)).toBe("onetwo");
});

test("each chat keeps its draft, and a late answer never lands in another one", async () => {
  let release: Function = () => {};
  const entries = [{ event: "queued", at: "", message: { message_id: "m", bot: "ada", from: "user", kind: "message", state: "queued", text: "for ada" } }];
  const s = await open();
  s.answers.history = (args: string[]) => args[1] === "ada" ? new Promise((done) => { release = () => done(ok({ entries })); }) : ok({ entries: [] });
  s.view.show({ kind: "bot", id: "ada" }, s.cx);
  s.view.composer.set_value("draft for ada");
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
  const first = textOf(find(s.draw(), "bots-msg-m1")), second = textOf(find(s.draw(), "bots-msg-m2"));
  expect(first).toContain("You to the default host");
  expect(first).toContain("@ada delivered");
  expect(second).toContain("@ada hop 3 · for you");
  expect(second).toContain("Loop guard: @bob not asked");
  expect(second).toContain("Not in this room: @zed");
  s.view.composer.set_value("please @b");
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
  const hidden = await open({ props: { room: "design" }, terminals, answers });
  await hidden.click("bots-stop-ada");
  expect(hidden.calls).toContainEqual(["room", "stop", "design", "ada"]);
  expect(hidden.effects).toContainEqual(["terminal.peek", { terminal: "t1" }]);
  expect(hidden.text()).toContain("@ada: 2 waiting messages taken back. Press Esc");
  const shown = await open({ props: { room: "design" }, terminals, answers, panes: [{ terminal: "t1" }] });
  await shown.click("bots-stop-ada");
  expect(shown.effects).toContainEqual(["terminal.send_key", { keys: "escape", terminal: "t1" }]);
  await shown.click("bots-stop-bob"); // nothing under way
  expect(shown.effects.filter((e) => e[0] === "terminal.send_key")).toHaveLength(1);
});

test("members join and leave from the room", async () => {
  const cy = { ...bob, id: "cy", name: "Cy" };
  const s = await open({ props: { room: "design" }, answers: { "bot list": ok({ bots: [ada, bob, cy] }), "room join": ok({}), "room leave": no("not_found", "not a member") } });
  await s.click("bots-join-cy");
  expect(s.calls).toContainEqual(["room", "join", "design", "cy"]);
  await s.click("bots-leave-bob");
  expect(s.text()).toContain("not a member");
});

test("bots and rooms are made from their forms", async () => {
  const s = await open({ answers: { "bot create": ok({ bot: {} }), "room create": ok({ room: {} }) } });
  await s.click("bots-new-bot");
  s.view.newId.set_value("not an id");
  expect(s.text()).toContain("Use 1 to 64 letters");
  expect(find(s.draw(), "bots-create").click).toBeUndefined();
  s.view.newId.set_value("bob");
  s.view.newModel.set_value("gpt");
  await s.click("bots-harness-codex");
  await s.click("bots-create");
  expect(s.calls).toContainEqual(["bot", "create", "bob", "--harness", "codex", "--model", "gpt"]);
  expect(s.view.selected).toEqual({ kind: "bot", id: "bob" });

  await s.click("bots-new-room");
  s.view.newId.set_value("design");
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
  const s = await open({ props: { bot: "ada" }, answers: { ...page, "bot list": ok({ bots: [{ ...ada, pending_changes: 1 }] }), "change approve": ok({}), "change undo": no("conflict", "memory changed since") } });
  expect(textOf(find(s.draw(), "bots-bot:ada"))).toContain("to review");
  expect(textOf(find(s.draw(), "bots-tab-memory"))).toBe("Memory · 1 waiting");
  await s.click("bots-tab-memory");
  for (const text of ["Waiting for you (1)", "Ada suggests this: it changes MEMORY.md", "+ - Uses just", "gives it another identity", "Be **kind**.", "Read a diff", "odd is held back", "Bad can't be used", "Applied"]) {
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
  s.view.page.area.set_value("--new\n");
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
  s.view.page.area.set_value("---\nname: other\n---\n");
  await s.click("bots-save");
  expect(s.calls.findLast((c) => c[0] === "skill" && c[1] === "write")![3]).toBe("diff");
  s.calls.length = 0;
  await s.click("bots-delete-skill-diff");
  expect(s.calls).toContainEqual(["skill", "delete", "ada", "diff"]);
  await s.click("bots-new-skill");
  s.view.page.area.set_value("---\nname: \"tidy-up\"\ndescription: x\n---\n");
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
  s.view.page.area.set_value("half a tho");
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
    answers: {
      "task list": (args: string[]) => ok(args.includes("--all") ? { tasks: [job, over], more: args.includes("50") } : { tasks: [job] }),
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
  s.view.page.job.set_value("--look here");
  await s.click("bots-task-start");
  expect(s.calls).toContainEqual(["task", "start", "--bot", "ada", " --look here"]);
  expect(s.view.page.job.value()).toBe("");
});

test("a subagent's report is in the chat in its own words", async () => {
  const text = `[herdr subagent] The subagent you started failed.\n\`\`\`json\n${JSON.stringify({ id: "s-1", title: "Logs", state: "failed", report: null, error: "gone" }, null, 2)}\n\`\`\``;
  const entries = [{ event: "queued", at: "2026-01-01T00:00:00Z", message: { message_id: "m1", bot: "ada", from: "s-1", kind: "task", state: "queued", text } }];
  const s = await open({ props: { bot: "ada" }, answers: { history: ok({ entries }) } });
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toStartWith("Subagent Logs");
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toContain("**Failed**: gone");
  const dm = [{ ...entries[0], message: { ...entries[0].message, kind: "dm", text: "hi" } }];
  const other = await open({ props: { bot: "ada" }, answers: { history: ok({ entries: dm }) } });
  expect(textOf(find(other.draw(), "bots-msg-in-m1"))).toStartWith("@s-1");
  expect((transcript as any).fromTask({ kind: "task", text: "odd" })).toEqual({ title: "", text: "odd" });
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
    answers: { "bot list": ok({ bots: [{ ...ada, proposed_routines: 1 }, bob] }), "routine list": ok({ routines: [morning, wish] }), "routine show": ok({ runs }), routine: ok({}) },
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
      "routine list": ok({ routines: [] }), "routine create": ok({}),
      "routine preview": (args: string[]) => args[2] === "soon" ? no("invalid", "cannot read it") : ok({ next: ["2026-01-02T00:00:00Z"], local: ["Fri 2026-01-02 09:00"], event: false, time_zone: "Asia/Seoul" }),
    },
  });
  await s.click("bots-tab-routines");
  await s.click("bots-routine-new");
  const { page } = s.view, off = () => !find(s.draw(), "bots-routine-create").click;
  const type = async (when: string) => { page.when.set_value(when); page.preview(s.cx); await s.settle(); };
  page.prompt.set_value("--look");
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
  expect(textOf(find(chat.draw(), "bots-msg-in-m1"))).toStartWith('Routine Say "hi"');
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
  expect(textOf(find(s.draw(), "bots-msg-in-m1"))).toMatch(/^U1 from outside, in eng .*What is new\? Queued$/);
});

test("in a room, what somebody outside wrote is not shown as the person's", async () => {
  const messages = [{ message_id: "r1", from: "user", via: { messenger: "Slack", link: "team", from: "U1" }, text: "Hello", created_at: "2026-01-01T00:00:00Z", hop: 0, targets: [] }];
  const s = await open({ props: { room: "design" }, answers: { "room history": ok({ room: design, messages }) } });
  const shown = textOf(find(s.draw(), "bots-msg-r1"));
  expect(shown).toMatch(/^U1 from outside, in team on Slack/);
  expect(shown).not.toContain("You");
});

test("what a bot wants to post is shown as it is written and goes out only on a click", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { "channel list": ok({ connections: [slack], waiting: [post, { ...post, id: "x2", bot: "bob" }] }), "channel approve": ok({}), "channel reject": ok({}) } });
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
  const s = await open({ answers: { "channel list": ok({ connections: [slack], waiting: [] }), "channel allow": ok({}), "channel unlink": ok({}), "channel link": ok({}) } });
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
  s.answers["channel list"] = ok({ connections: [{ ...slack, state: "error", error: "Slack says invalid_auth", links: [], turned_away: null }], waiting: [] });
  await s.view.overview();
  expect(textOf(find(s.draw(), "bots-connection-slack"))).toContain("slack · cannot connect");
  expect(s.text()).toContain("Slack says invalid_auth");
});

test("paths, times and branches are said in few letters", () => {
  const { ago, brief, colorOf, folderName, tilde, until, COLOR_NAMES, fill } = look as any;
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
  const shared = (store as any).lookout();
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
    const shared = (store as any).lookout();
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
});

// The default layout, as far as the parts of this mod look at it.
const frame = (active = "home", more: object = {}) => ({ id: "root", children: [
  { id: "sidebar", size: { px: 268 }, ...more },
  { id: "center", active, children: [{ id: "work" }, { id: "home", children: [{ id: "home-panel", hidden: true, children: [{ id: "home-panel-body", active: "home-details", children: [{ id: "home-details" }, { id: "home-changes" }] }] }] }] },
] });
const working = [{ address: "t1", state: "live", status: "working", labels: { "herdr.bot": "ada" } }];
const at = (kind: string, id: string, more: object = {}) => new Map<string, any>([["bots.at", { kind, id, t: 1 }], ...Object.entries(more)]);
const said = (s: { effects: any[] }, what: string) => s.effects.filter(([name]) => name === what);

test("in the default layout the sidebar chooses and the page follows", async () => {
  const last = { from: "user", text: "Look at the tests", at: new Date().toISOString() };
  const answers = { "bot list": ok({ bots: [{ ...ada, last }, { ...bob, last: { ...last, from: "bob", text: "All green" } }] }) };
  const list = await open({ props: { part: "side" }, layout: frame("work"), answers, terminals: working });
  expect(textOf(find(list.draw(), "bots-side-bot-ada"))).toContain("Working…");
  expect(textOf(find(list.draw(), "bots-side-bot-bob"))).toContain("All green");
  expect(textOf(find(list.draw(), "bots-side-room-design"))).toContain("@ada, @bob");
  await list.click("bots-side-bot-ada");
  expect(list.data.get("bots.at")).toMatchObject({ kind: "bot", id: "ada" });
  // The terminals were in front of it.
  expect(list.effects.at(-1)).toEqual(["layout.select", { stack: "center", child: "home" }]);

  const page = await open({ props: { part: "page" }, layout: frame(), data: list.data, answers });
  expect(find(page.draw(), "bots-log-bot:ada")).not.toBeNull();
  expect(page.calls).toContainEqual(["history", "ada", "--limit", "200"]);
  // Whose chat it is says the row over the page.
  expect(find(page.draw(), "bots-tab-chat")).toBeNull();
  const row = await open({ props: { part: "head" }, layout: frame(), data: list.data, answers, terminals: working });
  expect(textOf(find(row.draw(), "bots-whose"))).toBe("Ada working");
  await row.click("bots-stop");
  expect(row.effects).toContainEqual(["terminal.peek", { terminal: "t1" }]);
});

test("narrow, the sidebar keeps a mark for each, and a layout without a place for them opens the dialog", async () => {
  const rail = await open({ props: { part: "side" }, layout: frame("home", { size: { px: 74 } }) });
  expect(rail.text()).toBe("");
  expect(find(rail.draw(), "bots-side-bot-ada")).not.toBeNull();
  const alone = await open({ props: { part: "side" }, layout: { id: "root", children: [] } });
  await alone.click("bots-side-room-design");
  expect(alone.effects.at(-1)).toEqual(["openOverlay", { mod: "bots", kind: "dialog", width: 980, height: 0.85, props: { room: "design" } }]);
});

test("the dialog leads to the page where the layout has one", async () => {
  const s = await open({ props: { overlay: "o1", bot: "ada" }, layout: frame("work") });
  expect(s.effects).toEqual([["closeOverlay", "o1"], ["layout.select", { stack: "center", child: "home" }]]);
  expect(s.data.get("bots.at")).toMatchObject({ kind: "bot", id: "ada" });
  expect(s.calls).toEqual([]);
  // One that names its own daemon is about that one.
  const other = await open({ props: { overlay: "o1", bot: "ada", command: "/x/botd" }, layout: frame() });
  expect(other.effects).toEqual([["scroll", 0]]);
  expect(find(other.draw(), "bots-send")).not.toBeNull();
});

test("the daemon starts with the window once, and not when the person said no", async () => {
  const answers = { status: no("not_running", "daemon is not running"), "core ensure": ok({ started: true }) };
  const ensured = (s: { calls: string[][] }) => s.calls.filter(([word]) => word === "core").length;
  const s = await open({ props: { part: "side" }, layout: frame(), answers });
  expect(ensured(s)).toBe(1);
  s.view.tick(s.cx, true); // stopped again since, on purpose
  await s.settle();
  expect(ensured(s)).toBe(1);
  expect(ensured(await open({ props: { part: "side" }, layout: frame(), answers, data: new Map([["bots.autostart", false]]) }))).toBe(0);
  expect(ensured(await open({ props: { part: "side" }, layout: frame(), answers: { ...answers, "bot list": ok({ bots: [] }) } }))).toBe(0);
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
  expect((await open({ terminals: done, seen: { "bot:ada": 2 }, props: { bot: "bob" } })).view.status("ada")).toBe("idle");
  expect((await open({ terminals: done, seen: { "bot:ada": 1 }, props: { bot: "bob" } })).view.status("ada")).toBe("done");
});

test("a job goes to a bot, to a program in a tab, or to one in a worktree of its own", async () => {
  const programs = [{ key: "claude", name: "Claude Code", icon: "c.svg", run: ["claude"], installed: true }, { key: "grok", name: "Grok", icon: "g.svg", run: ["grok"], installed: false }];
  const spaces = [{ id: "s1", active: true, folder: "/home/me/app", machine: null }];
  const s = await open({ programs, spaces, answers: { send: ok({}) } });
  expect(find(s.draw(), "bots-job").click).toBeUndefined(); // nothing to do yet
  s.view.page.job.set_value("--look here");
  await s.click("bots-job");
  expect(s.calls.find(([word]) => word === "send")!.slice(-2)).toEqual(["--", "--look here"]);
  expect(find(s.draw(), "bots-log-bot:ada")).not.toBeNull();

  const agent = await open({ programs, spaces, data: new Map<string, any>([["bots.who", { agent: "claude" }]]) });
  await agent.click("bots-who");
  expect(textOf(find(agent.draw(), "bots-who-list"))).toBe("Bots, which keep at it Ada Bob Agents, for one job in a tab Claude Code New bot…");
  agent.view.page.job.set_value("Fix the login");
  await agent.click("bots-job");
  expect(agent.effects.at(-1)).toEqual(["tab.new", { space: "s1", folder: "/home/me/app", argv: ["claude"], task: "Fix the login", focus: false }]);
  expect(agent.text()).toContain("Claude Code is on it in app.");
  await agent.click("bots-apart");
  agent.view.page.job.set_value("Fix the login");
  await agent.click("bots-job");
  const [, { mod, props }] = said(agent, "openOverlay")[0];
  expect([mod, props.action, props.folder, props.argv, props.task, props.focus]).toEqual(["worktree", "new", "/home/me/app", ["claude"], "Fix the login", false]);
  expect(props.branch).toMatch(/^fix-the-login-[a-z0-9]{1,4}$/);
});

test("the home page shows what waits for the person, what goes on and what was done", async () => {
  const waiting = [
    { kind: "change", id: "c-1", bot: "ada", title: "memory", text: "Uses just", at: null }, { kind: "routine", id: "r-9", bot: "bob", title: "Watch CI", when: "every 1h", text: "Look at it" },
    { kind: "outgoing", id: "x1", bot: "ada", title: "eng", text: "Hello", state: "waiting" },
  ];
  const done = [
    { kind: "run", id: "u-1", bot: "ada", routine: "r-1", title: "Morning", state: "done", nothing_new: true, at: null }, { kind: "task", id: "s-0", bot: "bob", title: "Old one", state: "failed", text: "gone" },
  ];
  const agents = [{ address: "t7", status: "blocked", title: "Which one?", program: { name: "Codex" }, space_name: "app" }, { address: "t1", status: "blocked", title: "its own", program: { name: "Claude Code" } }];
  const s = await open({
    agents, terminals: [{ ...working[0], status: "blocked" }, { address: "t7", state: "live", status: "blocked", labels: {} }],
    answers: {
      looked: { waiting }, "task list": ok({ tasks: [{ id: "s-2", bot: "bob", title: "Read the logs", state: "running" }] }), activity: ok({ activity: done, more: true }), "change approve": ok({}), "routine approve": ok({}),
    },
  });
  expect(s.text()).toContain("5 things need you");
  // Ada's terminal is told of once, as hers.
  expect(["terminal:ada", "t7", "c-1", "r-9", "x1"].map((id) => textOf(find(s.draw(), `bots-need-${id}`)))).toEqual([
    "Ada needs you Asks something in its terminal Open", "Codex needs you Which one? · app Open", "Ada wants to change MEMORY.md Uses just Look Allow",
    "Bob suggests a routine: Watch CI every 1h · Look at it Look Turn on", "Ada wants to post in eng Hello Look",
  ]);
  await s.click("bots-need-open-t7");
  expect(s.effects.at(-1)).toEqual(["terminal.peek", { terminal: "t7" }]);
  await s.click("bots-need-yes-c-1");
  await s.click("bots-need-yes-r-9");
  expect(s.calls).toContainEqual(["change", "approve", "ada", "c-1"]);
  expect(s.calls).toContainEqual(["routine", "approve", "r-9"]);
  expect(textOf(find(s.draw(), "bots-going-s-2"))).toBe("Read the logs working");
  expect(textOf(find(s.draw(), "bots-past-u-1"))).toBe("Morning: nothing new");
  expect(textOf(find(s.draw(), "bots-past-s-0"))).toBe("Old one failed gone");
  await s.click("bots-past-more");
  expect(s.calls).toContainEqual(["activity", "--limit", "42"]);
  await s.click("bots-past-s-0");
  expect(textOf(find(s.draw(), "bots-tab-tasks"))).toBe("Subagents · 1");
});

test("the automations page says what goes on by itself, and begins new ones", async () => {
  const s = await open({ answers: { "routine list": ok({ routines: [morning] }), settings: ok({}), autostart: ok({}), routine: ok({}), "routine show": ok({ runs: [] }), "routine preview": ok({ next: [], local: [], event: true, time_zone: "UTC" }) } });
  await s.click("bots-page-automations");
  expect(textOf(find(s.draw(), "bots-background"))).toContain("Bots work in the background");
  await s.click("bots-background-login");
  await s.click("bots-background-awake-always");
  await s.click("bots-background-along");
  expect(s.calls).toContainEqual(["autostart", "on"]);
  expect(s.calls).toContainEqual(["settings", "set", "keep-awake", "always"]);
  expect(s.data.get("bots.autostart")).toBe(false);
  expect(textOf(find(s.draw(), "bots-card-r-1"))).toMatch(/^Ada Morning weekdays 09:00 · /);
  find(s.draw(), "bots-routine-switch-r-1").click({}, { ...s.cx, stop_propagation() {} });
  await s.settle();
  expect(s.calls).toContainEqual(["routine", "pause", "r-1"]);
  await s.click("bots-card-r-1");
  expect(find(s.draw(), "bots-routines-all")).not.toBeNull();
  await s.click("bots-routines-all");
  // One to begin with fills the form in, and starts nothing.
  await s.click("bots-template-1");
  expect([s.view.page.name.value(), s.view.page.when.value()]).toEqual(["A second look at my changes", "every 2h"]);
  expect(s.calls.some((c) => c[1] === "create")).toBe(false);
  await s.click("bots-routine-create");
  expect(s.calls.find((c) => c[1] === "create")!.slice(0, 3)).toEqual(["routine", "create", "ada"]);
  expect((automations as any).TEMPLATES.every((one: any) => one.name && one.when && one.text)).toBe(true);
});

test("beside a chat a bot is changed in place, and works by itself only in a folder that was chosen", async () => {
  const answers = { "bot update": ok({}), "bot start": ok({}), "bot list": ok({ bots: [{ ...ada, autonomy: "ask", directory: "/b/ada" }, bob] }) };
  const s = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "ada"), answers, terminals: working });
  await s.click("bots-about-name");
  s.view.page.fields.name.set_value("Ada L.");
  s.view.page.fields.name.emit("submit", {}, s.cx);
  await s.settle();
  expect(s.calls).toContainEqual(["bot", "update", "ada", "--name=Ada L."]);
  await s.click("bots-color-pink");
  expect(s.calls).toContainEqual(["bot", "update", "ada", "--color", "pink"]);
  // Asked for a folder, the person changed their mind.
  expect(textOf(find(s.draw(), "bots-autonomy-about"))).toBe("Asks first");
  await s.click("bots-autonomy-about");
  s.calls.length = 0;
  await s.click("bots-autonomy-about-auto");
  expect(s.calls.some((c) => c[1] === "update")).toBe(false);

  const chosen = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "ada"), answers, terminals: working, folder: "/home/me/app" });
  await chosen.click("bots-autonomy-about");
  await chosen.click("bots-autonomy-about-auto");
  expect(chosen.calls).toContainEqual(["bot", "update", "ada", "--cwd", "/home/me/app", "--autonomy", "auto"]);
  // It goes on as it was until its next start.
  await chosen.click("bots-about-restart");
  expect(chosen.calls).toContainEqual(["bot", "start", "ada", "--restart"]);
  expect(find(chosen.draw(), "bots-about-restart")).toBeNull();
  await chosen.click("bots-about-new-routine");
  expect(chosen.data.get("bots.at")).toMatchObject({ kind: "page", id: "automations", make: "ada" });
  const page = await open({ props: { part: "page" }, layout: frame(), data: chosen.data, answers });
  expect(find(page.draw(), "bots-routine-form")).not.toBeNull();
});

test("the press that closes a list of choices does not open it again", () => {
  const { flip } = look as any, cx = { notify() {} }, menus: any = {};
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
  const s = await open({ props: { part: "tabs" }, layout: frame(), data: at("bot", "ada"), answers: { "bot list": ok({ bots: [{ ...ada, pending_changes: 2 }] }) } });
  expect(textOf(find(s.draw(), "bots-tabs"))).toBe("About Memory 2 Library Jobs Changes Files");
  await s.click("bots-beside-memory");
  expect(s.data.get("bots.tab")).toBe("memory");
  await s.click("bots-beside-changes");
  expect(s.effects.at(-1)).toEqual(["layout.select", { stack: "home-panel-body", child: "home-changes" }]);
});

test("the panel follows the names over it", async () => {
  const s = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "ada") });
  expect(find(s.draw(), "bots-about-ada")).not.toBeNull();
  for (const [tab, id] of [["memory", "bots-memory-ada"], ["jobs", "bots-tasks-ada"], ["about", "bots-about-ada"]]) {
    // The names are another copy: this is all that comes from there.
    s.data.set("bots.tab", tab);
    s.draw();
    await s.settle();
    expect(find(s.draw(), id)).not.toBeNull();
  }
});

test("a new bot gets a folder before it works on its own", async () => {
  const s = await open({ folder: "/home/me/app", answers: { "bot create": ok({ bot: {} }) } });
  await s.click("bots-new-bot");
  s.view.newId.set_value("cy");
  s.view.newAbout.set_value("--tests");
  await s.click("bots-new-edits");
  expect(s.text()).toContain("Choose where it works first");
  expect(find(s.draw(), "bots-create").click).toBeUndefined();
  await s.click("bots-new-folder");
  await s.click("bots-create");
  expect(s.calls).toContainEqual(["bot", "create", "cy", "--harness", "claude", "--about=--tests", "--cwd", "/home/me/app", "--autonomy", "edits"]);
});

const grok = { key: "grok", name: "Grok", icon: "g.svg", run: ["grok"], installed: true };
/** Settings with a main bot and a coding agent, as the overview has them. */
const chose = (more: object = {}) => ({ settings: { keep_awake: "off", keep_awake_supported: true, primary: "bob", coding: { agent: "grok", autonomy: "edits", projects: ["/home/me/app"], packs: [], agents: ["claude", "codex", "grok"], ...more } } });
const withMain = { "bot list": ok({ bots: [ada, { ...bob, primary: true }] }), looked: chose() };

test("the main bot comes first, and one is asked for until there is one", async () => {
  const s = await open({ props: { part: "side" }, layout: frame(), answers: withMain });
  expect(s.view.bots.map((bot: any) => bot.id)).toEqual(["bob", "ada"]);
  const home = await open({ answers: { settings: ok({}) } });
  expect(textOf(find(home.draw(), "bots-main"))).toContain("Choose your main bot");
  await home.click("bots-main-bob");
  expect(home.calls).toContainEqual(["settings", "set", "primary", "bob"]);
  expect(home.data.get("bots.who")).toEqual({ bot: "bob" });
  await home.click("bots-main-later");
  expect(find(home.draw(), "bots-main")).toBeNull();
  expect(find((await open({ answers: withMain })).draw(), "bots-main")).toBeNull();
});

test("the first bot becomes the main one unless the person says otherwise", async () => {
  const answers = { "bot list": ok({ bots: [] }), "room list": ok({ rooms: [] }), "bot create": ok({ bot: {} }), settings: ok({}) };
  const s = await open({ answers });
  await s.click("bots-main-new");
  expect(s.view.newId.value()).toBe("assistant");
  s.answers["bot list"] = ok({ bots: [{ ...bob, id: "assistant" }] });
  await s.click("bots-create");
  expect(s.calls.filter(([word]) => word !== "status" && word !== "overview" && word !== "history").slice(-3)).toEqual([["bot", "create", "assistant", "--harness", "claude"], ["settings", "set", "primary", "assistant"], ["routine", "notices"]]);
  const not = await open({ answers });
  await not.click("bots-new-bot");
  await not.click("bots-new-main");
  await not.click("bots-create");
  expect(not.calls.some(([word]) => word === "settings")).toBe(false);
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
  expect(textOf(find(s.draw(), "bots-msg-out-m1"))).toMatch(/^@ada asks @bob .*Green\?$/);
  expect(textOf(find(s.draw(), "bots-msg-in-m2"))).toMatch(/^@bob answers: Green\? .*All \*\*green\*\*\. Queued$/);
  expect(textOf(find(s.draw(), "bots-msg-in-m3"))).toMatch(/^@bob asks .*Who is on call\? Queued$/);
});

test("coding work names who does it, and is started in a project", async () => {
  const task = { id: "s-7", bot: "ada", title: "Fix the login", state: "blocked", coding: true, harness: "grok" };
  const answers = { "task list": ok({ tasks: [task] }), "task start": ok({}), looked: chose() };
  const terminals = [{ address: "t9", state: "live", status: null, labels: { "herdr.task": "s-7" } }];
  const list = await open({ props: { part: "side" }, layout: frame(), programs: [grok], answers });
  expect(textOf(find(list.draw(), "bots-side-bot-ada"))).toContain("Grok · Fix the login");
  const chat = await open({ props: { part: "page" }, layout: frame(), data: at("bot", "ada"), programs: [grok], answers, terminals });
  expect(textOf(find(chat.draw(), "bots-job-s-7"))).toBe("Fix the login Grok · needs you Respond");
  find(chat.draw(), "bots-job-open-s-7").click({}, { ...chat.cx, stop_propagation() {} });
  expect(chat.effects.at(-1)).toEqual(["terminal.peek", { terminal: "t9" }]);

  const jobs = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "ada", { "bots.tab": "jobs" }), programs: [grok], answers });
  jobs.view.page.job.set_value("Fix the signup");
  await jobs.click("bots-task-coding");
  await jobs.click("bots-task-start");
  expect(jobs.calls).toContainEqual(["task", "start", "--bot", "ada", "--coding", "--cwd", "/home/me/app", "Fix the signup"]);
  // Without a folder there is nothing to start in.
  const nowhere = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "ada", { "bots.tab": "jobs" }), answers: { ...answers, looked: chose({ projects: [] }) } });
  nowhere.view.page.job.set_value("Fix the signup");
  await nowhere.click("bots-task-coding");
  expect(find(nowhere.draw(), "bots-task-start").click).toBeUndefined();
});

test("who does coding work, how far and where is chosen beside the main bot", async () => {
  const s = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "bob"), programs: [grok], folder: "/home/me/site", answers: { ...withMain, settings: ok({}) } });
  expect(textOf(find(s.draw(), "bots-coding-who-about"))).toBe("Grok");
  await s.click("bots-coding-who-about");
  await s.click("bots-coding-who-about-codex");
  await s.click("bots-coding-far-about");
  await s.click("bots-coding-far-about-auto");
  await s.click("bots-coding-add-about");
  await s.click("bots-coding-drop-about-0");
  await s.click("bots-about-main");
  expect(s.calls.filter((c) => c[0] === "settings")).toEqual([
    ["settings", "set", "coding-agent", "codex"], ["settings", "set", "coding-autonomy", "auto"], ["settings", "set", "projects", "/home/me/app", "/home/me/site"], ["settings", "set", "projects", "none"], ["settings", "set", "primary", "none"],
  ]);
  // Only the main bot has them: they are the same for all.
  expect(find((await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "ada"), answers: withMain })).draw(), "bots-coding-who-about")).toBeNull();
});

test("a daemon that knows nothing of coding work, or of its skills, has to start again", async () => {
  for (const more of [{}, { coding: { autonomy: "ask", projects: [], agents: [] } }]) {
    const s = await open({ answers: { looked: { settings: { keep_awake: "off", keep_awake_supported: true, ...more } }, "core ensure": ok({}) } });
    expect(s.text()).toContain("The daemon is from before the last update");
  }
});

// Two packs of the app's library, one of them for coding work too.
const everyday = { id: "everyday", title: "Everyday", about: "Day by day.", by: "Nightherd", license: "Apache-2.0", coding: false, skills: [{ name: "decide", description: "Settle a question" }, { name: "triage", description: "Sort what came in" }] };
const pstack = {
  id: "pstack", title: "pstack", about: "Rigorous.", by: "Lauren Tan", license: "MIT", source: "https://example.com/pstack", coding: true, cost: "Takes longer.", quiet: "principle-", start: { skill: "poteto-mode", when: "work that is not trivial" },
  skills: ["how", "poteto-mode", "principle-fix-root-causes", "show-me-your-work"].map((name) => ({ name, description: `About ${name}`, on_request: true })),
};
const shelf = { "library list": ok({ packs: [everyday, pstack] }) };
const reads = { ...ada, packs: ["everyday", "of-a-newer-app"] };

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
});

test("a slash at the start of a message offers what the bot can use, and a press puts it in", async () => {
  const list = ok({ skills: [{ name: "deploy", description: "Ship it" }], packs: [{ id: "everyday", title: "Everyday", skills: everyday.skills }, { id: "pstack", title: "pstack", skills: pstack.skills }] });
  const s = await open({ props: { bot: "ada" }, answers: { ...shelf, "skill list": list } });
  const names = () => (find(s.draw(), "bots-slash")?.children ?? []).map((row: any) => row.id.slice("bots-slash-".length));
  s.view.composer.set_value("what now");
  expect(names()).toEqual([]);
  expect(s.calls.some(([word]) => word === "skill")).toBe(false);
  s.view.composer.set_value("/");
  await s.settle();
  // What the others lead to is only there for who looks for it.
  expect(names()).toEqual(["deploy", "decide", "triage", "how", "poteto-mode", "show-me-your-work", "library"]);
  s.view.composer.set_value("/fix");
  expect(names()).toEqual(["principle-fix-root-causes", "library"]);
  s.view.composer.set_value("/no-such");
  expect(names()).toEqual([]);
  s.view.composer.set_value("/de");
  expect(names()).toEqual(["deploy", "decide", "poteto-mode", "library"]);
  await s.click("bots-slash-decide");
  expect(s.view.composer.value()).toBe("/decide ");
  expect(names()).toEqual([]);
  // It was asked once, and is written as if typed: it stays when another chat was looked at.
  expect(s.calls.filter(([word]) => word === "skill")).toEqual([["skill", "list", "ada"]]);
  expect(s.view.drafts.get("bot:ada")).toBe("/decide ");
  // Rooms have mentions, and no skills.
  await s.click("bots-room:design");
  s.view.composer.set_value("/de");
  expect(names()).toEqual([]);
});

test("a bot without skills is led to the library", async () => {
  const s = await open({ props: { part: "page" }, layout: frame(), data: at("bot", "ada"), answers: { ...shelf, "skill list": ok({ skills: [], packs: [] }) } });
  s.view.composer.set_value("/");
  await s.settle();
  expect(textOf(find(s.draw(), "bots-slash"))).toContain("It has no skills yet");
  await s.click("bots-slash-library");
  expect([s.data.get("bots.tab"), s.data.get("bots.panel")]).toEqual(["library", true]);
});

test("the library switches packs, shows what is in them, and begins a message with a skill", async () => {
  const list = ok({ skills: [{ name: "triage", description: "Its own way" }], held: ["odd"], problems: [{ id: "Bad", error: "invalid skill name" }], packs: [] });
  const answers = { ...shelf, "bot list": ok({ bots: [reads, bob] }), "skill list": list, "skill show": ok({ text: "---\nname: triage\n---\nMine." }), "library show": ok({ text: "---\nname: decide\n---\nWeigh it." }), "bot update": ok({}) };
  const s = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "ada", { "bots.tab": "library" }), answers });
  for (const text of ["Its own way", "odd is held back", "Bad can't be used: invalid skill name", "Everyday", "By Nightherd · Apache-2.0", "By Lauren Tan · MIT", "Takes longer.", "it begins with poteto-mode"]) expect(s.text()).toContain(text);
  expect(s.text()).not.toContain("Settle a question");
  await s.click("bots-library-by-pstack");
  expect(s.effects.at(-1)).toEqual(["open_url", "https://example.com/pstack"]);
  expect(find(s.draw(), "bots-library-by-everyday").click).toBeUndefined();
  // The others stay, also one that this window does not know.
  await s.click("bots-library-switch-pstack");
  await s.click("bots-library-switch-everyday");
  expect(s.calls.filter(([word, verb]) => word === "bot" && verb === "update")).toEqual([["bot", "update", "ada", "--packs=everyday,of-a-newer-app,pstack"], ["bot", "update", "ada", "--packs=of-a-newer-app"]]);
  await s.click("bots-library-fold-everyday");
  await s.click("bots-library-everyday-decide");
  expect(s.calls).toContainEqual(["library", "show", "everyday", "decide"]);
  expect(s.text()).toContain("Weigh it.");
  expect(s.text()).not.toContain("name: decide");
  // Its own of the same name is the one it uses.
  await s.click("bots-library-everyday-triage");
  expect(textOf(find(s.draw(), "bots-library-everyday-triage"))).toContain("its own is used");
  expect(find(s.draw(), "bots-library-use-triage")).toBeNull();
  await s.click("bots-library-own-triage");
  expect(s.calls).toContainEqual(["skill", "show", "ada", "triage"]);
  // One of a pack that is off can be read, but not used.
  await s.click("bots-library-fold-pstack");
  expect(find(s.draw(), "bots-library-pack-pstack").children.map((child: any) => child.id).filter(Boolean)).toEqual(["bots-library-fold-pstack", "bots-library-fold-pstack/more"]);
  expect(find(s.draw(), "bots-library-pstack-principle-fix-root-causes")).toBeNull();
  await s.click("bots-library-fold-pstack/more");
  await s.click("bots-library-pstack-principle-fix-root-causes");
  expect(find(s.draw(), "bots-library-use-principle-fix-root-causes")).toBeNull();

  await s.click("bots-library-use-decide");
  expect(s.data.get("bots.at")).toMatchObject({ kind: "bot", id: "ada", skill: "decide" });
  const page = await open({ props: { part: "page" }, layout: frame(), data: s.data, answers });
  expect(page.view.composer.value()).toBe("/decide ");
  // What was shown last is not begun again by a window that opens later.
  s.data.set("bots.at", { ...s.data.get("bots.at"), t: Date.now() - 60000 });
  expect((await open({ props: { part: "page" }, layout: frame(), data: s.data, answers })).view.composer.value()).toBe("");
  await s.click("bots-library-edit-triage");
  expect(s.data.get("bots.tab")).toBe("memory");
});

test("in the dialog the library is one of a bot's pages, and leads back to its chat", async () => {
  const s = await open({ props: { bot: "ada" }, answers: { ...shelf, "bot list": ok({ bots: [reads, bob] }), "skill list": ok({ skills: [], packs: [] }), "library show": ok({ text: "Weigh it." }) } });
  s.view.composer.set_value("what now");
  await s.click("bots-tab-library");
  expect(s.text()).toContain("None yet. Ask it to save what went well");
  await s.click("bots-library-fold-everyday");
  await s.click("bots-library-everyday-decide");
  await s.click("bots-library-use-decide");
  expect(find(s.draw(), "bots-library-ada")).toBeNull();
  expect(s.view.composer.value()).toBe("/decide what now");
});

test("coding work and a new bot get the packs that the person chose", async () => {
  const s = await open({ props: { part: "panel" }, layout: frame(), data: at("bot", "bob"), answers: { ...shelf, "bot list": withMain["bot list"], looked: chose({ packs: ["pstack", "of-a-newer-app"] }), settings: ok({}) } });
  expect(textOf(find(s.draw(), "bots-coding-skills-about"))).toBe("pstack");
  await s.click("bots-coding-skills-about");
  await s.click("bots-coding-skills-about-pstack");
  expect(s.calls).toContainEqual(["settings", "set", "coding-packs", "of-a-newer-app"]);

  const form = await open({ answers: { ...shelf, "bot create": ok({ bot: {} }) } });
  await form.click("bots-new-bot");
  form.view.newId.set_value("cy");
  expect(form.text()).not.toContain("pstack: Takes longer.");
  await form.click("bots-new-pack-pstack");
  expect(form.text()).toContain("pstack: Takes longer.");
  await form.click("bots-create");
  expect(form.calls).toContainEqual(["bot", "create", "cy", "--harness", "claude", "--packs=everyday,pstack"]);
});

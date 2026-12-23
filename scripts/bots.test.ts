import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import * as transcript from "../defaults/mods/bots/transcript.js";
import * as channelsModule from "../defaults/mods/bots/channels.js";
import * as clientModule from "../defaults/mods/bots/client.js";
import * as diffModule from "../defaults/mods/bots/diff.js";
import * as memoryModule from "../defaults/mods/bots/memory.js";
import * as routinesModule from "../defaults/mods/bots/routines.js";
import * as subagentsModule from "../defaults/mods/bots/subagents.js";

const { clock, complete, fromChannel, fromRoom, hints, items, notices, segments, squeeze, typing, unread } = transcript as any;
const { client, places } = clientModule as any;
const source = (await readFile(new URL("../defaults/mods/bots/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "").replace("export default class Bots", "class Bots");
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
      if (method === "child") node.children.push(args[0]?.node ?? args[0]);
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
  const cx = { notify() {}, spawn() {} };
  return {
    value: () => value, focus() {}, blur() {},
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

/** The mod with a nightherd-botd that answers from `answers`, by the command's first words. */
async function open(options: { answers?: Record<string, any>; props?: object; terminals?: any[]; panes?: any[]; seen?: object; data?: Map<string, any>; checking?: boolean } = {}) {
  const answers: Record<string, any> = {
    status: ok({ version: "0" }), "bot list": ok({ bots: [ada, bob], problems: [] }), "room list": ok({ rooms: [design], problems: [] }), "task list": ok({ tasks: [] }), "routine notices": ok({ notices: [] }), "channel list": ok({ connections: [], waiting: [] }),
    history: ok({ entries: [] }), "room history": ok({ room: design, messages: [] }), ...options.answers,
  };
  const calls: string[][] = [], effects: any[] = [], tasks: Promise<unknown>[] = [], timers: Function[] = [];
  const area = { y: 0, height: 0, content: 0 }; // where every scroll area is
  const data = options.data ?? new Map<string, any>(options.seen ? [["bots.seen", options.seen]] : []);
  const exec = async (command: string, args: string[]) => {
    calls.push(args.slice(1));
    const key = Object.keys(answers).filter((k) => args.slice(1).join(" ").startsWith(k)).sort((a, b) => b.length - a.length)[0];
    const answer = typeof answers[key] === "function" ? await answers[key](args.slice(1), command) : answers[key];
    if (!answer) throw new Error(`unexpected ${args.join(" ")}`);
    return answer;
  };
  const cx: any = {
    notify() {},
    spawn(work: Function) { const task = Promise.resolve(work(cx)); tasks.push(task); return task; },
    timer: { after: (_ms: number, f: Function) => { timers.push(f); }, every() {} },
  };
  const globals: Record<string, any> = {
    ...transcript, ...clientModule, ...memoryModule, ...routinesModule, ...subagentsModule, ...channelsModule, View: class {}, div: element, svg: element, h_flex: element, v_flex: element,
    InputState: { new: field }, TextareaState: { new: field }, Input: { new: element }, Textarea: { new: element },
    TextView: { markdown: (_id: string, text: string) => element().child(text) },
    ScrollHandle: { new: () => ({ offset: () => ({ y: area.y }), viewport_size: () => ({ height: area.height }), content_size: () => ({ height: area.content }), scroll_to_item: (i: number) => effects.push(["scroll", i]) }) },
    exec, hc: async (args: string[]) => { effects.push(["hc", ...args]); return { code: 0, stdout: "$ screen\n", stderr: "" }; },
    home: () => "/home/me", terminals: () => options.terminals ?? [], agents: () => [], panes: () => options.panes ?? [],
    run: (...args: any[]) => { effects.push(args); }, theme: () => ({}), props: () => options.props ?? {}, settings: () => ({ zoom: 1, font_family: "Mono" }),
    notify: (n: object) => effects.push(["notify", n]),
    window: () => ({ platform: "linux", visible: true }), checking: () => Boolean(options.checking), closeOverlay: (id: string) => effects.push(["closeOverlay", id]),
    shared: (key: string) => data.get(key) ?? null, setShared: (key: string, value: any) => { data.set(key, value); },
  };
  const Bots = new Function(...Object.keys(globals), `${source}; return Bots;`)(...Object.values(globals));
  const view = new Bots();
  const settle = async () => { while (tasks.length) await tasks.shift(); };
  view.init({}, cx);
  for (const timer of timers) timer(cx);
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

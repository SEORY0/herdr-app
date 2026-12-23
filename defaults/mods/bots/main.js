// Bots: the list, a chat with each, and rooms where several work together.
// nightherd-botd keeps bots, transcripts and queues; this only shows them and
// passes on what the person does. A bot's status comes live from its terminal,
// which carries the label herdr.bot=<id>.
// Props: { bot }, { room } or { page } ("home", "automations") opens one;
// { command } names another nightherd-botd. Narrow (a sidebar), the list and
// what it opens take turns.
// { part } draws one part of the default layout instead: "side" is the list in
// the sidebar, "head" the row over the page, "page" what the sidebar chose (the
// home page, the automations, a chat), "tabs" and "panel" what is beside a chat.
// The parts are copies of their own that show what shared("bots.at") says. In a
// layout that has them the dialog leads there.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView, ScrollHandle, Popup } from "gpui-base";
import { exec, hc, home, terminals, agents, panes, spaces, focused, run, theme, props, settings, window, checking, openOverlay, closeOverlay, shared, setShared, notify, layout, knownAgents, pickFolder, nextCommand } from "herdr";
import { AUTONOMY, AboutPage, PanelTabs, WORDS, autonomy } from "./about.js";
import { AutomationsPage } from "./automations.js";
import { ChannelsPage, lineColor, lineWord, outgoing } from "./channels.js";
import { client, places } from "./client.js";
import { jobStrip, mainBot } from "./coding.js";
import { Head } from "./head.js";
import { HomePage, needs } from "./home.js";
import { LibraryPage, beginWith, naming, repertoire, slash } from "./library.js";
import { avatar, brief, desk, pill, toggle } from "./look.js";
import { MemoryPage } from "./memory.js";
import { RoutinesPage, notification } from "./routines.js";
import { SideList } from "./side.js";
import { everyone, lookout } from "./store.js";
import { SubagentsPage, taskColor, TASK_WORDS } from "./subagents.js";
import { clock, complete, hints, items, notices, segments, squeeze, unread } from "./transcript.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const PAGE = 200;
const STATES = { queued: "Queued", delivering: "Delivering", delivered: "Delivered", failed: "Failed", cancelled: "Cancelled", blocked: "Not asked", pending: "Pending", lost: "Not queued" };
const STEPS = { queued: "Queued", sent: "Sent", replied: "Answered", terminal_started: "Terminal started", delivering: "Typing it in", delivered: "Delivered", deferred: "Bot got busy, waiting", retrying: "Failed, trying again", failed: "Gave up", cancelled: "Cancelled", revoked: "Stopped while being typed in", recovered: "Queued again after a restart" };
const UI = { div, svg, image, v_flex, h_flex, Input, InputState, Textarea, TextareaState, TextView, Popup };
const APP = { home, terminals, agents, panes, spaces, focused, run, settings, window, openOverlay, shared, setShared, layout, knownAgents, pickFolder };
// The default layout has the terminals and this mod's pages in one stack.
const STACK = "center", HOME = "home";
const START = { kind: "page", id: "home", t: 0 };
const BLANK = { harness: "claude", members: [], host: null, folder: null, autonomy: "ask", main: false, packs: ["everyday"] };
const PAGES = { home: ["Home", "mods/bots/home.svg"], automations: ["Automations", "mods/workspace-chrome/clock.svg"] };
const keyOf = (at) => `${at.kind}:${at.id}`;
const SLACK = 16; // the padding under the last line, which showing it leaves out
const WIDE = 780; // no line of a chat is longer, however wide the window is

/** Whether this window has seen the daemon run, or started it. One that is gone after that was stopped on purpose. */
let roused = false;

/** Since when a bot's program says nothing of itself while messages wait for it. */
const silent = new Map();
const SILENT = 45000;

/** A scroll area that stays at its end until the person scrolls up or opens something in it. */
const end = () => ({ handle: ScrollHandle.new(), y: 0, on: true, held: 0 });
const toEnd = (area) => Object.assign(area, { y: 0, on: true, held: 0 });
function follow(area, last) {
  if (Date.now() < area.held) return;
  const y = area.handle.offset().y;
  const bottom = area.handle.content_size().height - area.handle.viewport_size().height;
  // What grows it, or takes some of its height, moves its end away but not where it is.
  area.on = y >= bottom - SLACK || (area.on && y >= area.y);
  area.y = y;
  if (area.on && last >= 0) area.handle.scroll_to_item(last);
}

export default class Bots extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.app = APP;
    this.part = p.part ?? null;
    this.botd = client(exec, p.command ? [p.command] : places(home()));
    this.store = p.command ? lookout() : everyone;
    this.daemon = { state: "loading" };
    this.bots = [];
    this.rooms = [];
    this.problems = [];
    this.routines = [];
    this.waiting = []; // what only the person can decide
    this.settings = null;
    this.autostart = null;
    this.agents = []; // the programs this window knows, installed or not
    this.library = []; // the skills that come with the app
    this.tasks = []; // subagents under way, of every bot
    this.channels = { connections: [], waiting: [] };
    this.take();
    this.selected = p.bot ? { kind: "bot", id: p.bot } : p.room ? { kind: "room", id: p.room } : null;
    this.form = null; // "bot" | "room"
    this.log = null; // { items, room, more } of the selected one
    this.logError = null;
    this.limit = PAGE;
    this.notice = null; // { text, bad }
    this.doing = new Set();
    this.open = new Set(); // unfolded tool calls and delivery steps
    this.drafts = new Map();
    this.pending = new Map(); // what was sent without an answer yet, to send again under the same key
    this.peeking = false;
    this.screen = null;
    this.page = null; // a bot's page that is open instead of its chat
    this.asked = 0;
    this.scroll = end();
    this.screenScroll = end();
    this.menus = {}; // which list of choices is open over the page
    this.read = 0; // when the open page last loaded what it shows
    this.tab = null; // beside a chat: which of its pages was asked for
    this.composer = TextareaState.new({ placeholder: "Write a message" });
    this.composer.set_auto_grow(2, 12);
    this.skills = null; // what a message to a bot can begin with: { of, at, all }
    this.composer.on("change", (_e, cx) => {
      if (this.selected) this.drafts.set(keyOf(this.selected), this.composer.value());
      this.learn(cx);
      cx.notify();
    });
    this.composer.on("submit", (e, cx) => { if (e.secondary) this.submit(cx); });
    this.newId = InputState.new({ placeholder: "Letters, digits, - and _" });
    this.newName = InputState.new({ placeholder: "The id" });
    this.newAbout = InputState.new({ placeholder: "Looks after the tests" });
    this.newModel = InputState.new({ placeholder: "The harness's default" });
    for (const input of [this.newId, this.newName, this.newAbout, this.newModel]) {
      input.on("change", (_e, cx) => cx.notify());
      input.on("submit", (_e, cx) => this.create(cx));
    }
    this.draft = { ...BLANK };
    const Part = { side: SideList, head: Head, tabs: PanelTabs }[this.part];
    this.face = Part ? new Part(this, UI) : null;
    this.pages = !this.part || this.part === "page" ? { home: new HomePage(this, UI), automations: new AutomationsPage(this, UI) } : null;
    this.place = null; // the one of them that the person opened
    if (!this.selected) this.page = this.pages?.home ?? null;
    this.leads = Boolean(p.overlay && !p.command && this.node(HOME));
    if (checking()) return;
    cx.timer.after(20, (cx) => {
      if (this.leads) return this.lead(p);
      if (this.part) this.arrive(this.at(), cx);
      else if (p.page) this.go({ kind: "page", id: p.page }, cx);
      this.tick(cx, true);
    });
    if (this.leads) return;
    let ticks = 0;
    cx.timer.every(1000, (cx) => {
      if (window()?.visible === false) return;
      // Another copy looked.
      if (this.store.version !== this.taken) { this.take(); cx.notify(); }
      if (++ticks % 3 === 0) this.tick(cx, this.store.due());
    });
    // The sidebar may be hidden, and the row over the page behind the terminals.
    if (this.part === "side" || this.part === "head") cx.spawn(async (cx) => { for (;;) this.command(await nextCommand(), cx); });
  }

  // The parts of the default layout

  /** What is shown: a page, a bot or a room, and when it was chosen. The parts agree on it. */
  at() { return (this.part ? shared("bots.at") : this.here) ?? START; }

  node(id, from = layout()) {
    if (from?.id === id) return from;
    for (const child of from?.children ?? []) {
      const found = this.node(id, child);
      if (found) return found;
    }
    return null;
  }

  /** Whether the pages are what the window shows, and not the terminals. */
  onTop() { return this.node(STACK)?.active === HOME; }

  /**
   * Shows a page, a bot or a room. A part shows it in place of the terminals,
   * or in the dialog where the layout has no place for it; the dialog and the
   * tab show it themselves.
   */
  go(at, cx) {
    const next = { ...at, t: Date.now() };
    if (!this.part) return this.arrive(this.here = next, cx);
    if (!this.node(HOME)) return openOverlay({ mod: "bots", kind: "dialog", width: 980, height: 0.85, props: { [at.kind]: at.id } });
    setShared("bots.at", next);
    if (!this.onTop()) run("layout.select", { stack: STACK, child: HOME });
  }

  /** A bot with something open beside its chat: what is known of it, its memory, its skills or its jobs. */
  see(id, tab, cx) {
    if (this.part) {
      setShared("bots.tab", tab);
      setShared("bots.panel", true);
      if (this.node("home-panel-body")) run("layout.select", { stack: "home-panel-body", child: "home-details" });
    }
    this.go({ kind: "bot", id }, cx);
    // The dialog has them in place of the chat.
    const Page = { memory: MemoryPage, library: LibraryPage, jobs: SubagentsPage }[tab];
    if (!this.part && Page) this.turn(new Page(this, UI, id), cx);
  }

  /** Begins a message to a bot with one of its skills. */
  begin(id, skill, cx) {
    // In the dialog the page is where the chat is.
    if (!this.part) this.turn(null, cx);
    this.go({ kind: "bot", id, skill }, cx);
  }

  /** From the dialog to the layout's own place for what it was opened for, or for what was there last. */
  lead({ overlay, bot, room, page }) {
    closeOverlay(overlay);
    const at = bot ? { kind: "bot", id: bot } : room ? { kind: "room", id: room } : page ? { kind: "page", id: page } : null;
    if (at) setShared("bots.at", { ...at, t: Date.now() });
    if (!this.onTop()) run("layout.select", { stack: STACK, child: HOME });
  }

  /** `bots.home`, `bots.automations` and `bots.new`, for keys. */
  command(name, cx) {
    if (PAGES[name]) this.go({ kind: "page", id: name }, cx);
    if (name === "new") this.go({ kind: "page", id: "new-bot" }, cx);
    cx.notify();
  }

  /** Shows what was chosen, as far as it is for this copy. */
  arrive(at, cx) {
    this.following = at.t;
    if (this.part === "panel" && at.kind === "bot") this.beside(cx);
    if (this.pages) {
      if (at.kind !== "page") {
        this.show({ kind: at.kind, id: at.id }, cx);
        // Not again for a window that opens later with what was shown last.
        if (at.skill && Date.now() - at.t < 10000) this.write(beginWith(this.composer.value(), at.skill), cx);
      }
      else if (at.id === "new-bot" || at.id === "new-room") this.openForm(at.id.slice(4), cx, at.main);
      else if (at.id === "channels") this.showChannels(cx);
      else {
        this.select(null);
        this.place = PAGES[at.id] ? at.id : "home";
        this.turn(this.pages[this.place], cx);
        this.page.focus?.();
      }
    }
    cx.notify();
  }

  /** What is beside a chat: the bot, what it knows, its skills, or its jobs. */
  beside(cx) {
    const at = this.at(), tab = shared("bots.tab") ?? "about";
    const key = `${at.id}:${tab}`;
    if (this.besideOf === key) return;
    this.besideOf = key;
    this.selected = { kind: "bot", id: at.id };
    const Page = { memory: MemoryPage, library: LibraryPage, jobs: SubagentsPage }[tab] ?? AboutPage;
    this.turn(new Page(this, UI, at.id), cx);
  }

  // Reading

  tick(cx, all) {
    if (this.ticking) return;
    this.ticking = true;
    cx.spawn(async (cx) => {
      try {
        if (all) {
          await this.overview();
          this.rouse(cx);
        }
        // The lists are all that these draw, and what is behind the terminals is read when it shows again.
        if (this.face || (this.part && !this.onTop())) return;
        if (this.part !== "panel") await this.converse();
        if (this.seen()) this.noteSeen();
        // Not under the person's hands. Another copy may have been the one that looked.
        if (this.page && !this.page.editing && (all || Date.now() - this.read > 8000)) {
          this.read = Date.now();
          await this.page.load();
        }
      } finally {
        this.ticking = this.drawn = false;
        cx.notify();
      }
    });
  }

  /** The lists, after a look already under way: what a change just did must show. */
  async overview() {
    while (this.looking) await this.looking;
    this.looking = this.look();
    try { await this.looking; } finally { this.looking = null; }
  }

  async look() {
    await this.store.look(this.botd, knownAgents);
    this.take();
    // The daemon tells the first window that asks, and the system when none does.
    if (this.daemon.state === "online") for (const notice of (await this.botd(["routine", "notices"]).catch(() => ({}))).notices ?? []) notify(notification(notice));
  }

  /** Bots work while nobody looks: the daemon starts with the window, unless the person said otherwise. */
  rouse(cx) {
    if (roused || !this.part) return;
    if (this.daemon.state === "online") roused = true;
    if (this.daemon.state !== "offline" || !this.bots.length || shared("bots.autostart") === false) return;
    roused = true;
    this.startDaemon(cx);
  }

  /** What the last look found, by this copy or another one. */
  take() {
    const { version, daemon, rooms, routines, tasks, connections, outgoing, waiting, problems, settings, autostart, agents, library } = this.store;
    this.taken = version;
    // Everywhere the one the person talks to first comes first.
    const bots = [...this.store.bots].sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
    Object.assign(this, { daemon, bots, rooms, routines, tasks, waiting, problems, settings, autostart, agents, library: library ?? [], channels: { connections, waiting: outgoing } });
    if (!["online", "offline"].includes(daemon.state)) return;
    if (this.selected && !this.item(this.selected)) this.part === "page" ? setShared("bots.at", { ...START, t: Date.now() }) : this.select(null);
    if (!this.selected) this.besideOf = null;
    this.noteSeen({ looked: true });
  }

  async converse() {
    const at = this.selected;
    if (!at || at.kind === "channels" || this.daemon.state === "missing") return;
    const mine = ++this.asked;
    const limit = String(this.limit);
    let log = null, error = null;
    try {
      if (at.kind === "bot") {
        const { entries = [] } = await this.botd(["history", at.id, "--limit", limit]);
        log = { items: items(entries), more: entries.length >= this.limit };
      } else {
        const { messages = [], room } = await this.botd(["room", "history", at.id, "--limit", limit]);
        log = { items: messages, room, more: messages.length >= this.limit };
      }
    } catch (e) {
      error = e.message;
    }
    // Another one was chosen, or asked for again, meanwhile.
    if (mine !== this.asked) return;
    this.logError = error;
    if (log) {
      this.log = log;
      follow(this.scroll, log.items.length);
    }
    await this.peek(at, mine);
  }

  /** Reads the bot's screen. Not its history: for that hc scrolls the agent's own screen, for seconds. */
  async peek(at, mine) {
    const terminal = this.peeking && at.kind === "bot" ? this.terminal(at.id)?.address : null;
    const read = terminal && await hc(["read", terminal]).catch((e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) }));
    if (mine !== this.asked) return;
    this.screen = !read ? null : read.code === 0 ? squeeze(read.stdout) : `Couldn't read ${terminal}: ${(read.stderr ?? "").trim()}`;
    if (read) follow(this.screenScroll, this.screen.split("\n").length - 1);
  }

  linkOf(out) {
    return this.channels.connections.flatMap((one) => one.links).find((link) => link.name === out.link);
  }

  item(at) {
    if (at.kind === "channels") return this.channels;
    return (at.kind === "bot" ? this.bots : this.rooms).find((x) => x.id === at.id) ?? null;
  }

  /** The message counts seen, kept for every view of this mod; null before the first look. */
  seen() {
    const seen = shared("bots.seen");
    return seen && typeof seen === "object" && !Array.isArray(seen) ? seen : null;
  }

  /** Keeps the counts of what is there: all of it the first time, then what is shown. */
  noteSeen({ shows = this.drawn, looked = false } = {}) {
    const seen = this.seen(), next = looked ? {} : { ...seen };
    for (const [kind, list] of [["bot", this.bots], ["room", this.rooms]]) {
      for (const { id, message_count = 0 } of list) {
        const key = `${kind}:${id}`, was = seen?.[key] ?? 0;
        const shown = !seen || (shows && this.selected && keyOf(this.selected) === key);
        // Fewer than seen: a new one took the id, or another view looked later.
        next[key] = looked ? (shown ? message_count : Math.min(was, message_count)) : shown ? Math.max(was, message_count) : was;
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(seen)) setShared("bots.seen", next);
  }

  labelled(label, id) {
    return terminals().find((t) => t.labels?.[label] === id && t.state !== "finished" && !t.address.includes("/")) ?? null;
  }

  terminal(bot) {
    return this.labelled("herdr.bot", bot);
  }

  taskTerminal(id) {
    return this.labelled("herdr.task", id);
  }

  status(bot) {
    const t = this.terminal(bot);
    // agents() knows that a finished one was looked at.
    const word = !t ? null : agents().find((a) => a.address === t.address)?.status ?? t.status;
    const { queue, command, message_count } = this.bots.find((one) => one.id === bot) ?? {};
    const mute = t && !(word in WORDS) && word !== "error" && !command && (queue?.queued ?? 0) + (queue?.delivering ?? 0) > 0;
    if (!mute) silent.delete(bot);
    if (!t) return this.daemon.state === "offline" ? "offline" : "off";
    // What it did was read here, so its terminal needs no look.
    if (word === "done" && !unread(message_count, this.seen()?.[`bot:${bot}`])) return "idle";
    if (!mute) return word === "error" ? "blocked" : word in WORDS ? word : "unknown";
    // It starts, or its program asks something first, such as whether to trust the folder.
    if (!silent.has(bot)) silent.set(bot, Date.now());
    return Date.now() - silent.get(bot) < SILENT ? "starting" : "blocked";
  }

  /** The agents in the person's own tabs. Bots and their subagents are told of as such. */
  others() {
    const known = new Set(terminals().filter(({ labels }) => labels?.["herdr.bot"] || labels?.["herdr.task"]).map((one) => one.address));
    return agents().filter((one) => !known.has(one.address));
  }

  /** What only the person can decide, here and in the terminals of all agents. */
  needs() {
    return needs({ waiting: this.waiting, bots: this.bots, agents: this.others(), status: (id) => this.status(id) });
  }

  // Doing

  act(cx, name, work) {
    if (this.doing.has(name)) return;
    this.doing.add(name);
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await work(cx);
      } catch (e) {
        this.notice = { text: e.message, bad: true };
      }
      this.doing.delete(name);
      cx.notify();
    });
  }

  select(at) {
    this.selected = at;
    this.form = null;
    this.asked++;
    this.log = null;
    this.logError = null;
    this.screen = null;
    this.peeking = false;
    toEnd(this.scroll);
    this.notice = null;
    this.limit = PAGE;
    this.composer.set_value(at ? this.drafts.get(keyOf(at)) ?? "" : "");
    this.page = at ? null : this.pages?.home ?? null;
    this.place = null;
    if (at && this.seen()) this.noteSeen({ shows: true });
  }

  /** One of a bot's pages, or null for its chat. */
  turn(page, cx) {
    this.page = page;
    this.notice = null;
    this.read = Date.now();
    cx.notify();
    if (page) cx.spawn(async (cx) => { await page.load(); cx.notify(); });
  }

  show(at, cx) {
    // The one that is open stays on its page, with what is being written there.
    if (this.page && this.selected && keyOf(this.selected) === keyOf(at)) return;
    this.select(at);
    this.composer.focus();
    cx.notify();
    cx.spawn(async (cx) => { await this.converse(); cx.notify(); });
  }

  /** Ctrl/Cmd+Enter also put a line break at the cursor: take it out again. */
  submit(cx) {
    const text = this.composer.value(), at = this.composer.selected_range().start;
    if (text[at - 1] === "\n") {
      this.composer.set_value(text.slice(0, at - 1) + text.slice(at));
      this.composer.set_selected_range({ start: at - 1, end: at - 1 });
    }
    this.send(cx);
  }

  send(cx) {
    const at = this.selected, text = this.composer.value().trim();
    if (!at || !text) return;
    const key = keyOf(at);
    this.act(cx, `send:${key}`, async () => {
      // The same text again after a lost answer is the same message.
      let sending = this.pending.get(key);
      if (sending?.text !== text) {
        sending = { text, id: `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}` };
        this.pending.set(key, sending);
      }
      const command = at.kind === "bot" ? ["send"] : ["room", "send"];
      // A lone "-" would mean standard input.
      await this.botd([...command, at.id, "--client-id", sending.id, "--", text === "-" ? "- " : text]);
      this.pending.delete(key);
      if (this.drafts.get(key)?.trim() === text) this.drafts.delete(key);
      if (this.selected === at) {
        if (this.composer.value().trim() === text) this.composer.set_value("");
        toEnd(this.scroll);
        await this.converse();
      }
    });
  }

  mention(name, cx) {
    const next = complete(this.composer.value(), this.composer.selected_range().start, name);
    this.write(next.text, cx, next.cursor);
  }

  /** Puts a text where the person writes, which by itself tells nobody that it changed. */
  write(text, cx, cursor = text.length) {
    this.composer.set_value(text);
    this.composer.set_selected_range({ start: cursor, end: cursor });
    this.drafts.set(keyOf(this.selected), text);
    this.composer.focus();
    cx.notify();
  }

  /** What a message to this bot can begin with, once somebody types a slash. */
  learn(cx) {
    const at = this.selected, bot = at?.kind === "bot" ? this.item(at) : null;
    if (!bot || naming(this.composer.value(), this.composer.selected_range().start) === null) return;
    const of = `${bot.id}:${(bot.packs ?? []).join()}`;
    if (this.skills?.of === of && Date.now() - this.skills.at < 20000) return;
    this.skills = { of, at: Date.now(), all: this.skills?.of === of ? this.skills.all : null };
    cx.spawn(async (cx) => {
      const all = await repertoire(this, bot.id).catch(() => null);
      if (all && this.skills.of === of) this.skills.all = all;
      cx.notify();
    });
  }

  startDaemon(cx) {
    // One from before an update still runs, and has to go first.
    const restart = this.daemon.state === "old" ? ["--restart"] : [];
    this.act(cx, "daemon", async () => {
      await this.botd(["core", "ensure", ...restart], { timeout: 60000 });
      await this.overview();
    });
  }

  startBot(id, cx) {
    this.act(cx, `start:${id}`, () => this.botd(["bot", "start", id], { timeout: 60000 }));
  }

  /** To its pane, or over the window when it has none. */
  openTerminal(address) {
    if (props()?.overlay) closeOverlay(props().overlay);
    run(panes().some((p) => p.terminal === address) ? "agent.focus" : "terminal.peek", { terminal: address });
  }

  /** Esc ends an agent's turn. Only a terminal shown in this window takes keys from here. */
  interrupt(address) {
    if (panes().some((p) => p.terminal === address)) {
      run("terminal.send_key", { keys: "escape", terminal: address });
      return "Pressed Esc in its terminal.";
    }
    run("terminal.peek", { terminal: address });
    return "Press Esc in its terminal to end the turn under way.";
  }

  stopMember(room, bot, cx) {
    this.act(cx, `stop:${bot}`, async () => {
      const { cancelled = [] } = await this.botd(["room", "stop", room, bot], { timeout: 60000 });
      const said = [`@${bot}: ${cancelled.length} waiting ${cancelled.length === 1 ? "message" : "messages"} taken back.`];
      if (this.status(bot) === "working") said.push(this.interrupt(this.terminal(bot).address));
      this.notice = { text: said.join(" ") };
      await this.converse();
    });
  }

  member(room, bot, joins, cx) {
    this.act(cx, `member:${bot}`, async () => {
      await this.botd(["room", joins ? "join" : "leave", room, bot]);
      await this.overview();
      await this.converse();
    });
  }

  showChannels(cx) {
    if (this.selected?.kind === "channels") return;
    this.select({ kind: "channels", id: "all" });
    this.turn(new ChannelsPage(this, UI), cx);
  }

  /** The first bot is the main one unless the person says otherwise. */
  openForm(kind, cx, main = !this.bots.length) {
    if (kind === "channel") return this.showChannels(cx);
    this.select(null);
    this.form = kind;
    this.page = null;
    for (const input of [this.newId, this.newName, this.newAbout, this.newModel]) input.set_value("");
    this.draft = { ...BLANK, main: kind === "bot" && Boolean(main) };
    if (this.draft.main && !this.bots.some((bot) => bot.id === "assistant")) this.newId.set_value("assistant");
    this.newId.focus();
    cx.notify();
  }

  create(cx) {
    const kind = this.form, id = this.newId.value().trim(), { harness, members, host, folder, autonomy, main, packs } = this.draft;
    if (!kind || !ID.test(id)) return;
    const [name, about, model] = [this.newName, this.newAbout, this.newModel].map((input) => input.value().trim());
    this.act(cx, "create", async (cx) => {
      // Words of the person's own may begin with a dash.
      const named = name ? [`--name=${name}`] : [];
      if (kind === "bot") {
        await this.botd(["bot", "create", id, "--harness", harness, ...(model ? ["--model", model] : []), ...named, ...(about ? [`--about=${about}`] : []),
          ...(folder ? ["--cwd", folder] : []), ...(autonomy !== "ask" ? ["--autonomy", autonomy] : []), ...(packs.length && this.library.length ? [`--packs=${packs.join(",")}`] : [])]);
        if (main) {
          await this.botd(["settings", "set", "primary", id]);
          setShared("bots.who", { bot: id });
        }
      } else await this.botd(["room", "create", id, ...named, ...members.flatMap((bot) => ["--member", bot]), ...(host ? ["--default-host", host] : [])]);
      await this.overview();
      this.rouse(cx);
      // Unless the person went somewhere else meanwhile.
      if (this.form !== kind) return;
      if (this.part) return void this.go({ kind, id }, cx);
      this.select({ kind, id });
      await this.converse();
    });
  }

  toggle(id, cx) {
    if (!this.open.delete(id)) this.open.add(id);
    // What was opened stays where it is, also for a look before it is laid out.
    Object.assign(this.scroll, { on: false, held: Date.now() + 1000 });
    cx.notify();
  }

  // Drawing

  button(t, id, label, onClick, { primary = false, off = false } = {}) {
    return h_flex().id(id).flex_none().h(26).px(10).items_center().rounded(7).border_1()
      .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).font_medium().role("button")
      .when(off, (el) => el.opacity(0.45))
      .when(!off, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click(onClick))
      .child(label);
  }

  chip(t, id, label, onClick, on = false) {
    return div().id(id).flex_none().px(8).py(3).rounded(6).border_1().border_color(on ? t.accent : t.border)
      .bg(on ? t.selected : t.raised).text_size(11.5).text_color(on ? t.foreground : t.muted)
      .cursor_pointer().role("button").hover((s) => s.text_color(t.foreground)).on_click(onClick).child(label);
  }

  dot(t, word) {
    return div().flex_none().size(8).rounded(4).bg(t[word] ?? t.dim)
      .when(word === "working", (el) => el.loop("opacity", { from: 0.4, to: 1, period: 1200 }));
  }

  badge(t, text, color = t.dim) {
    return div().flex_none().px(5).rounded(4).bg(t.raised).text_size(10.5).text_color(color).child(text);
  }

  count(t, n) {
    return div().flex_none().px(6).rounded(8).bg(t.accent).text_color(t.accent_foreground).text_size(10.5).font_semibold().child(n > 99 ? "99+" : String(n));
  }

  /** What keeps bots from working, small, and what gets them going again. */
  strip(t, id) {
    const { state, error } = this.daemon, busy = this.doing.has("daemon");
    const install = "cargo install --locked --path crates/herdr-bot-daemon";
    const text = {
      offline: "Bots are asleep: the daemon is not running.", old: "Bots go on, but the daemon has to start again after the update.", error: `nightherd-botd has a problem: ${error}`,
      missing: `nightherd-botd is not installed. Install it with ${install}.`, outdated: `nightherd-botd is older than Nightherd. Install it again with ${install}.`,
    }[state];
    if (!text || (state === "offline" && !this.bots.length)) return null;
    return h_flex().id(id).flex_none().p(8).pl(11).gap(8).items_center().rounded(9).bg(t.raised)
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(this.notice?.bad ? t.blocked : t.muted).child(this.notice?.bad ? this.notice.text : text))
      .when(["offline", "old", "error"].includes(state), (el) => el.child(this.chip(t, `${id}-start`, busy ? "Starting…" : "Start", (_e, cx) => this.startDaemon(cx))));
  }

  banner(t) {
    const { state, error } = this.daemon;
    const says = {
      offline: ["The daemon is offline", "You can read and write; messages wait until it runs."],
      missing: ["nightherd-botd is not installed", "Install it with cargo install --locked --path crates/herdr-bot-daemon."],
      old: ["The daemon is from before the last update", "Bots go on, but what they do does not show here until it starts again."],
      outdated: ["nightherd-botd is older than Nightherd", "Install it again with cargo install --locked --path crates/herdr-bot-daemon."],
      error: ["nightherd-botd has a problem", error],
    }[state];
    if (!says) return null;
    const starting = this.doing.has("daemon");
    return v_flex().id("bots-banner").flex_none().m(8).p(10).gap(6).rounded(8).bg(t.raised).border_1().border_color(t.blocked)
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(says[0]))
      .child(div().text_size(12).text_color(t.muted).child(says[1]))
      .when(state !== "missing" && state !== "outdated", (el) => el.child(h_flex().child(
        this.button(t, "bots-daemon", starting ? "Starting…" : state === "old" ? "Start it again" : "Start the daemon", (_e, cx) => this.startDaemon(cx), { off: starting }))));
  }

  row(t, at, name, extra, right) {
    const on = this.selected && keyOf(this.selected) === keyOf(at);
    const fresh = on ? 0 : unread(this.item(at)?.message_count, this.seen()?.[keyOf(at)]);
    return h_flex().id(`bots-${keyOf(at)}`).flex_none().mx(6).px(8).py(6).gap(8).items_center().rounded(7).cursor_pointer()
      .when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.show(at, cx))
      .child(extra)
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(13).text_color(t.foreground).when(fresh > 0, (el) => el.font_semibold()).child(name))
        .child(right))
      .when(fresh > 0, (el) => el.child(this.count(t, fresh)));
  }

  channelRow(t, connection) {
    const { id, links = [] } = connection, waiting = this.channels.waiting.filter((out) => out.connection === id).length;
    const word = connection.state === "connected" ? (links.length ? links.map((link) => link.name).join(", ") : "no channel linked") : lineWord(connection);
    return h_flex().id(`bots-channel-${id}`).flex_none().mx(6).px(8).py(6).gap(8).items_center().rounded(7).cursor_pointer()
      .when(this.selected?.kind === "channels", (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.showChannels(cx))
      .child(this.dot(t, lineColor(connection)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(13).text_color(t.foreground).child(id))
        .child(div().truncate().text_size(11).text_color(connection.state === "error" ? t.blocked : t.dim).child(word)))
      .when(waiting > 0, (el) => el.child(this.count(t, waiting)));
  }

  botRow(t, bot) {
    const word = this.status(bot.id);
    const waiting = (bot.queue?.queued ?? 0) + (bot.queue?.delivering ?? 0);
    return this.row(t, { kind: "bot", id: bot.id }, bot.name, this.dot(t, word),
      h_flex().gap(5).items_center().overflow_hidden()
        .child(div().flex_none().text_size(11).text_color(word === "blocked" ? t.blocked : t.dim).child(WORDS[word]))
        .when(Boolean(bot.primary), (el) => el.child(this.badge(t, "main", t.accent)))
        .child(this.badge(t, [bot.harness, bot.model].filter(Boolean).join(" · ")))
        .when(waiting > 0, (el) => el.child(this.badge(t, `${waiting} queued`, t.working)))
        .when((bot.pending_changes ?? 0) + (bot.proposed_routines ?? 0) > 0, (el) => el.child(this.badge(t, "to review", t.accent))));
  }

  /** Its subagents under way, below it. */
  taskRow(t, task) {
    const color = taskColor(task.state);
    return h_flex().id(`bots-sub-${task.id}`).flex_none().mr(6).ml(26).px(8).py(4).gap(7).items_center().rounded(7).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => {
        this.show({ kind: "bot", id: task.bot }, cx);
        this.turn(new SubagentsPage(this, UI, task.bot), cx);
      })
      .child(this.dot(t, color))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(task.title))
      .child(div().flex_none().text_size(11).text_color(task.state === "blocked" ? t.blocked : t.dim).child(TASK_WORDS[task.state] ?? task.state));
  }

  roomRow(t, room) {
    return this.row(t, { kind: "room", id: room.id }, room.name, svg(I("layers")).size(14).flex_none().text_color(t.dim),
      div().truncate().text_size(11).text_color(t.dim).child(room.members.length ? room.members.join(", ") : "nobody yet"));
  }

  /** In the dialog, whose corners are round: what is drawn into them must be too. */
  floating() { return Boolean(props()?.overlay); }

  list(t) {
    const heading = (text, kind) => h_flex().flex_none().pl(14).pr(8).pt(12).pb(4).items_center()
      .child(div().flex_1().text_size(11.5).font_medium().text_color(t.dim).child(text))
      .child(div().id(`bots-new-${kind}`).p(4).rounded(5).cursor_pointer().role("button").accessibility_label(`New ${kind}`)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.openForm(kind, cx))
        .child(svg(I("plus")).size(13).text_color(t.muted)));
    const empty = (text) => div().px(14).py(4).text_size(12).text_color(t.dim).child(text);
    const loading = this.daemon.state === "loading";
    const banner = this.banner(t), waiting = this.needs().length;
    const page = ([id, [name, icon]]) => h_flex().id(`bots-page-${id}`).flex_none().mx(6).px(8).h(32).gap(8).items_center().rounded(7).cursor_pointer()
      .when(!this.narrow() && this.page === this.pages[id], (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.go({ kind: "page", id }, cx))
      .child(svg(icon).size(14).flex_none().text_color(t.muted)).child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(name))
      .when(id === "home" && waiting > 0, (el) => el.child(this.count(t, waiting)));
    return v_flex().id("bots-list").size_full().min_h(0).overflow_y_scroll().bg(t.chrome).pb(8)
      .when(this.floating(), (el) => this.narrow() ? el.rounded(8) : el.rounded_l(8))
      .when(Boolean(banner), (el) => el.child(banner))
      .child(v_flex().flex_none().pt(8).gap(1).children(Object.entries(PAGES).map(page)))
      .child(heading("Bots", "bot"))
      .children(this.bots.length ? this.bots.flatMap((bot) => [this.botRow(t, bot), ...this.tasks.filter((task) => task.bot === bot.id).map((task) => this.taskRow(t, task))]) : [empty(loading ? "Looking…" : "No bots yet")])
      .child(heading("Rooms", "room"))
      .children(this.rooms.length ? this.rooms.map((room) => this.roomRow(t, room)) : [empty(loading ? "Looking…" : "No rooms yet")])
      .child(heading("Channels", "channel"))
      .children(this.channels.connections.length ? this.channels.connections.map((one) => this.channelRow(t, one)) : [empty(loading ? "Looking…" : "Not connected to a messenger")])
      .children(this.problems.map((p, i) => div().id(`bots-problem-${i}`).px(14).py(4).text_size(11.5).text_color(t.blocked).child(`${p.id}: ${p.error}`)));
  }

  body(t, id, text) {
    return segments(text).map((part, i) => {
      const key = `${id}-${i}`;
      if (part.tool === null) return div().min_w(0).text_size(13).text_color(t.foreground)
        .child(TextView.markdown(`bots-text-${key}`, part.text).raw_html(false).selectable(true));
      const open = this.open.has(key);
      return v_flex().rounded(7).border_1().border_color(t.border).bg(t.background)
        .child(h_flex().id(`bots-tool-${key}`).px(8).py(5).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggle(key, cx))
          .child(svg(I(open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`Tool: ${part.tool}`)))
        .when(open, (el) => el.child(this.lines(t, part.text)));
    });
  }

  /** Text as it is, line by line, in the terminals' font. */
  lines(t, text) {
    const font = settings()?.font_family;
    return v_flex().px(10).py(8).border_t(1).border_color(t.border).text_size(11.5).text_color(t.muted)
      .when(typeof font === "string", (el) => el.font_family(font))
      .children(text.split("\n").map((line) => div().flex_none().min_h(15).child(line)));
  }

  bubble(t, id, { from, who, note, at, text, foot }) {
    const mine = from === "user", bot = this.bots.find((one) => one.id === from);
    const card = v_flex().id(`bots-msg-${id}`).flex_1().min_w(0).px(13).py(10).gap(6).rounded(14).bg(mine ? t.raised : t.surface).border_1().border_color(t.border)
      .child(h_flex().gap(7).items_center()
        .child(div().flex_none().text_size(12).font_semibold().text_color(t.foreground).child(mine ? "You" : who ?? `@${from}`))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(note ?? ""))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(clock(at))))
      .children(this.body(t, id, text))
      .children(foot);
    return h_flex().flex_none().w_full().max_w(WIDE).gap(9).items_start().when(mine, (el) => el.pl(72)).when(!mine, (el) => el.pr(36))
      .when(Boolean(bot), (el) => el.child(avatar(UI, t, bot, "idle", 26).mt(4)))
      .child(card);
  }

  stateColor(t, state) {
    return { queued: t.dim, delivering: t.working, delivered: t.done, failed: t.blocked, blocked: t.blocked, lost: t.blocked }[state] ?? t.dim;
  }

  botMessage(t, m) {
    // What the daemon asks by itself is no part of the conversation.
    if (m.kind === "reflection") {
      return h_flex().id(`bots-msg-${m.id}`).flex_none().w_full().max_w(WIDE).justify_center().text_size(11).text_color(t.dim)
        .child(`Asked what is worth remembering · ${(STATES[m.state] ?? m.state).toLowerCase()} · ${clock(m.at)}`);
    }
    const steps = `steps-${m.id}`, open = this.open.has(steps);
    const state = h_flex().id(`bots-${steps}`).gap(5).items_center().cursor_pointer().on_click((_e, cx) => this.toggle(steps, cx))
      .child(svg(I(open ? "chevron-down" : "chevron-right")).size(11).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(this.stateColor(t, m.state))
        .child(`${STATES[m.state] ?? m.state}${m.error && m.state !== "delivered" ? `: ${m.error}` : ""}`));
    const detail = m.steps.map((s) => div().pl(16).text_size(11).text_color(t.dim)
      .child(`${clock(s.at)}  ${STEPS[s.event] ?? s.event}${s.error ? `: ${s.error}` : ""}`));
    const between = { question: m.outgoing ? `asks @${m.to}` : "asks", answer: `answers: ${m.title}` }[m.kind];
    return this.bubble(t, m.id, {
      from: m.from, who: { task: m.coding ? "Coding agent" : "Subagent", routine: "Routine", channel: m.from }[m.kind], at: m.at, text: m.text,
      note: between ?? (m.outgoing ? (m.to === "user" ? "" : `to @${m.to}`) : m.room ? `in room ${m.room}` : m.kind === "channel" ? `from outside, in ${m.title}` : m.title ?? ""),
      // What became of a message it wrote is in the other bot's log.
      foot: m.outgoing ? [] : [state, ...(open ? detail : [])],
    });
  }

  roomMessage(t, m, room) {
    const targets = (m.targets ?? []).filter((x) => x.state !== "blocked");
    const foot = targets.length ? [h_flex().flex_wrap().gap(5).children(targets.map((x) =>
      this.badge(t, `@${x.bot} ${(STATES[x.state] ?? x.state).toLowerCase()}${x.last_error && x.state !== "delivered" ? `: ${x.last_error}` : ""}`, this.stateColor(t, x.state))))] : [];
    foot.push(...notices(m, room).map((line) => div().text_size(11.5).text_color(t.blocked).child(line)));
    const note = [m.hop > 0 ? `hop ${m.hop}` : "", m.to_default_host ? "to the default host" : "", m.mentions?.user ? "for you" : ""];
    // Somebody outside wrote it, and not the person whose room it is.
    if (m.via) note.unshift(`from outside, in ${m.via.link} on ${m.via.messenger}`);
    return this.bubble(t, m.message_id, { from: m.via ? m.via.from : m.from, who: m.via?.from, at: m.created_at, text: m.text, note: note.filter(Boolean).join(" · "), foot });
  }

  header(t, name, note, buttons) {
    return h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(t.border)
      .when(this.narrow(), (el) => el.child(div().id("bots-back").p(4).rounded(5).cursor_pointer().role("button").accessibility_label("Back to the list")
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.select(null); cx.notify(); })
        .child(svg(I("chevron-left")).size(14).text_color(t.muted))))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(14).font_semibold().text_color(t.foreground).child(name))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(note)))
      .children(buttons);
  }

  botHead(t, bot) {
    const word = this.status(bot.id), terminal = this.terminal(bot.id);
    const starting = this.doing.has(`start:${bot.id}`);
    const buttons = terminal ? [
      ...(word === "working" ? [this.button(t, "bots-stop", "Stop", (_e, cx) => { this.notice = { text: this.interrupt(terminal.address) }; cx.notify(); })] : []),
      this.button(t, "bots-peek", this.peeking ? "Hide screen" : "Peek", (_e, cx) => {
        this.peeking = !this.peeking;
        this.screen = null;
        toEnd(this.screenScroll);
        cx.notify();
        cx.spawn(async (cx) => { await this.converse(); cx.notify(); });
      }),
      this.button(t, "bots-terminal", "Terminal", () => this.openTerminal(terminal.address)),
    ] : [this.button(t, "bots-start", starting ? "Starting…" : "Start", (_e, cx) => this.startBot(bot.id, cx), { off: starting })];
    const waiting = bot.pending_changes ?? 0, tasks = this.tasks.filter((task) => task.bot === bot.id);
    const tab = (name, label, Page) => this.chip(t, `bots-tab-${name}`, label,
      (_e, cx) => { if (!(this.page instanceof Page)) this.turn(new Page(this, UI, bot.id), cx); }, this.page instanceof Page);
    const tabs = h_flex().flex_none().px(12).py(6).gap(6).border_b(1).border_color(t.border)
      .child(this.chip(t, "bots-tab-chat", "Chat", (_e, cx) => this.turn(null, cx), !this.page))
      .child(tab("memory", waiting ? `Memory · ${waiting} waiting` : "Memory", MemoryPage))
      .child(tab("library", "Library", LibraryPage))
      .child(tab("routines", bot.proposed_routines ? `Routines · ${bot.proposed_routines} suggested` : "Routines", RoutinesPage))
      .child(tab("tasks", tasks.length ? `Subagents · ${tasks.length}` : "Subagents", SubagentsPage));
    return v_flex().flex_none().child(this.header(t, bot.name, `@${bot.id} · ${[bot.harness, bot.model].filter(Boolean).join(" · ")} · ${WORDS[word]}`, buttons)).child(tabs);
  }

  approval(t, bot) {
    const terminal = this.terminal(bot.id);
    return v_flex().id("bots-approval").flex_none().mx(12).mb(8).p(10).gap(8).rounded(9).bg(t.raised).border_1().border_color(t.blocked)
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(`${bot.name} needs you`))
      .child(div().text_size(12).text_color(t.muted).child("It waits for an answer or an approval in its terminal. Messages stay queued until then."))
      .child(h_flex().child(this.button(t, "bots-respond", "Respond in terminal", () => this.openTerminal(terminal.address), { primary: true })));
  }

  roomHead(t, room) {
    const others = this.bots.filter((bot) => !room.members.includes(bot.id));
    const member = (id) => {
      const word = this.status(id);
      return h_flex().id(`bots-member-${id}`).flex_none().h(26).pl(8).pr(4).gap(6).items_center().rounded(7).bg(t.raised)
        .child(this.dot(t, word))
        .child(div().text_size(12).text_color(t.foreground).child(`@${id}${room.default_host === id ? " (host)" : ""}`))
        .child(div().text_size(11).text_color(word === "blocked" ? t.blocked : t.dim).child(WORDS[word]))
        .child(div().id(`bots-stop-${id}`).px(5).rounded(4).text_size(11).text_color(t.muted).cursor_pointer().role("button").accessibility_label(`Stop ${id}`)
          .tooltip("Take back what this room has queued for it and end its turn").hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.stopMember(room.id, id, cx)).child(this.doing.has(`stop:${id}`) ? "Stopping…" : "Stop"))
        .child(div().id(`bots-leave-${id}`).p(3).rounded(4).cursor_pointer().role("button").accessibility_label(`Remove ${id} from the room`)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.member(room.id, id, false, cx))
          .child(svg(I("x")).size(11).text_color(t.dim)));
    };
    return v_flex().flex_none()
      .when(!this.part, (el) => el.child(this.header(t, room.name, `${room.members.length} ${room.members.length === 1 ? "member" : "members"} · up to ${room.max_hops} hops and ${room.max_replies_per_turn} replies a turn`, [])))
      .child(h_flex().flex_wrap().px(12).py(8).gap(6).border_b(1).border_color(t.border)
        .children(room.members.map(member))
        .children(others.map((bot) => this.chip(t, `bots-join-${bot.id}`, `+ @${bot.id}`, (_e, cx) => this.member(room.id, bot.id, true, cx)))));
  }

  composerView(t, room) {
    const names = room ? [...room.members, "everyone", "user"] : [];
    const offered = room ? hints(names, this.composer.value(), this.composer.selected_range().start) : [];
    const sending = this.doing.has(`send:${keyOf(this.selected)}`);
    const off = sending || !this.composer.value().trim(), bot = room ? null : this.item(this.selected);
    return v_flex().flex_none().items_center().px(12).pb(12).pt(4).gap(6)
      .when(offered.length > 0, (el) => el.child(h_flex().flex_wrap().gap(5)
        .children(offered.map((name) => this.chip(t, `bots-hint-${name}`, `@${name}`, (_e, cx) => this.mention(name, cx))))))
      .children(slash(this, UI, t, bot))
      .child(desk(UI, t, {
        id: "bots-send", state: this.composer, off, busy: sending ? "Sending…" : "", hint: `${this.sendKey()} sends${this.library.length && bot ? ", / begins with a skill" : ""}. Delivered when the bot is idle.`,
        label: "Send", onSend: (_e, cx) => this.send(cx), left: bot ? [autonomy(this, UI, t, bot, "composer")] : [],
      }));
  }

  sendKey() { return `${window()?.platform === "macos" ? "Cmd" : "Ctrl"}+Enter`; }

  /** The bot's screen, under its chat or its page. */
  peeked(t) {
    if (!this.peeking) return [];
    return [this.lines(t, this.screen ?? "Reading its screen…").id("bots-screen").flex_none().mx(12).mb(8).max_h(260)
      .overflow_y_scroll().track_scroll(this.screenScroll.handle).rounded(8).border_1().bg(t.background)];
  }

  chat(t) {
    if (this.selected.kind === "channels") {
      return v_flex().size_full().min_h(0).when(!this.part, (el) => el.child(this.header(t, "Channels", "Bots and rooms in a messenger", []))).child(this.page.view(t)).child(this.noticeView(t));
    }
    const at = this.selected, isRoom = at.kind === "room";
    const item = this.item(at);
    if (!item) return this.nothing(t, this.daemon.state === "loading" ? "Looking…" : `There is no ${at.kind} ${at.id}.`);
    const room = isRoom ? this.log?.room ?? item : null;
    const messages = this.log?.items ?? [];
    const hint = this.logError ? null : !this.log ? "Loading…" : messages.length ? null
      : isRoom ? "Mention a member to ask them something: @<bot>, or @everyone." : "Nothing said yet.";
    if (this.page) return v_flex().size_full().min_h(0).child(this.botHead(t, item)).child(this.page.view(t)).children(this.peeked(t)).child(this.noticeView(t));
    // What it wants to tell people outside, where the person sees what led to it.
    const waiting = this.channels.waiting.filter((out) => isRoom ? room.members.includes(out.bot) && this.linkOf(out)?.reader.room === at.id : out.bot === at.id);
    return v_flex().size_full().min_h(0)
      // In the default layout the row over the page says whose chat it is.
      .children(isRoom ? [this.roomHead(t, room)] : this.part ? [] : [this.botHead(t, item)])
      .when(Boolean(this.log?.more), (el) => el.child(h_flex().flex_none().pt(8).justify_center()
        .child(this.chip(t, "bots-older", "Show older", (_e, cx) => {
          this.limit += PAGE;
          cx.spawn(async (cx) => { await this.converse(); cx.notify(); });
        }))))
      .child(v_flex().id(`bots-log-${keyOf(at)}`).flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll.handle).items_center().pt(12).px(12).gap(10)
        .children(messages.map((m) => isRoom ? this.roomMessage(t, m, room) : this.botMessage(t, m)))
        .when(Boolean(hint), (el) => el.child(this.part && !isRoom && this.log ? this.greeting(t, item) : div().w_full().max_w(WIDE).text_size(12.5).text_color(t.dim).child(hint)))
        // What following scrolls to: a last message taller than the chat has no one place of its own.
        .child(div().flex_none().h(4)))
      .when(Boolean(this.logError), (el) => el.child(div().flex_none().px(12).py(6).text_size(12).text_color(t.blocked).child(`Couldn't load the messages: ${this.logError}`)))
      .children(isRoom ? [] : this.peeked(t))
      .when(waiting.length > 0, (el) => el.child(v_flex().id("bots-outgoing").flex_none().max_h(260).overflow_y_scroll().px(12).pb(8).gap(8).children(waiting.map((out) => outgoing(this, UI, t, out)))))
      .when(!isRoom && this.status(at.id) === "blocked", (el) => el.child(this.approval(t, item)))
      // The dialog has them below their bot in its list.
      .children(isRoom || !this.part ? [] : jobStrip(this, UI, t, item, taskColor, TASK_WORDS))
      .child(this.noticeView(t))
      .child(this.composerView(t, room));
  }

  /** What an empty chat says of its bot. */
  greeting(t, bot) {
    return v_flex().flex_none().w_full().max_w(420).items_center().gap(10).pt(80)
      .child(avatar(UI, t, bot, this.status(bot.id), 72, t.background))
      .child(div().text_size(17).font_semibold().text_color(t.foreground).child(bot.name))
      .child(div().text_center().text_size(12.5).text_color(t.dim).child(bot.about || (bot.primary ? "Your main bot. It answers what it can, asks your other bots, and hands coding work to the agent you chose."
        : "Write to it below. It works in a terminal of its own, also while this window is closed.")));
  }

  noticeView(t) {
    if (!this.notice) return div();
    return div().flex_none().px(12).py(4).text_size(12).text_color(this.notice.bad ? t.blocked : t.muted).child(this.notice.text);
  }

  nothing(t, text) {
    return v_flex().size_full().items_center().justify_center().p(20).text_size(13).text_color(t.dim).child(text);
  }

  formView(t) {
    const bot = this.form === "bot", id = this.newId.value().trim(), draft = this.draft, user = home();
    const label = (text) => div().pt(8).text_size(11.5).text_color(t.dim).child(text);
    const other = (kind, name) => this.chip(t, `bots-make-${kind}`, name, (_e, cx) => this.openForm(kind, cx), this.form === kind);
    const alone = draft.autonomy !== "ask" && !draft.folder;
    const field = (state) => Input.new(state).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(13).text_color(t.foreground);
    const choose = (change) => (_e, cx) => { change(); cx.notify(); };
    const member = (one) => this.chip(t, `bots-pick-${one.id}`, `@${one.id}`, choose(() => {
      draft.members = draft.members.includes(one.id) ? draft.members.filter((m) => m !== one.id) : [...draft.members, one.id];
      if (!draft.members.includes(draft.host)) draft.host = null;
    }), draft.members.includes(one.id));
    const host = (one) => this.chip(t, `bots-host-${one ?? ""}`, one ? `@${one}` : "Nobody", choose(() => { draft.host = one; }), draft.host === one);
    const creating = this.doing.has("create");
    return v_flex().size_full().min_h(0).when(Boolean(this.part), (el) => el.items_center())
      .when(!this.part, (el) => el.child(this.header(t, bot ? "New bot" : "New room", bot ? "An agent with its own terminal, queue and transcript" : "Several bots and you in one conversation", [])))
      .child(v_flex().id("bots-form").flex_1().min_h(0).when(Boolean(this.part), (el) => el.w_full().pt(24)).overflow_y_scroll().p(16).gap(6).max_w(520)
        .when(Boolean(this.part), (el) => el.child(h_flex().gap(6).pb(4).child(other("bot", "A bot")).child(other("room", "A room of bots")).child(other("channel", "A messenger"))))
        .child(label("Id"))
        .child(field(this.newId))
        .when(Boolean(id) && !ID.test(id), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child("Use 1 to 64 letters, digits, - or _.")))
        .child(label("Name (optional)"))
        .child(field(this.newName))
        .when(bot, (el) => el
          .child(label("What it is for (optional)"))
          .child(field(this.newAbout))
          .child(label("Harness"))
          .child(h_flex().gap(6).children(["claude", "codex"].map((name) =>
            this.chip(t, `bots-harness-${name}`, name, choose(() => { draft.harness = name; }), draft.harness === name))))
          .child(label("Model (optional)"))
          .child(field(this.newModel))
          .child(label("Where it works"))
          .child(h_flex().child(pill(UI, t, "bots-new-folder", { icon: "mods/workspace-chrome/folder.svg", label: draft.folder ? brief(draft.folder, user) : "A folder of its own", tip: "Choose a folder", onClick: (_e, cx) => cx.spawn(async (cx) => {
            draft.folder = await pickFolder({ prompt: "Work here" }) ?? draft.folder;
            cx.notify();
          }) })))
          .child(label("How far it goes before it asks you"))
          .child(h_flex().flex_wrap().gap(6).children(Object.entries(AUTONOMY).map(([key, [name]]) => this.chip(t, `bots-new-${key}`, name, choose(() => { draft.autonomy = key; }), draft.autonomy === key))))
          .child(div().text_size(11.5).text_color(alone ? t.blocked : t.dim).child(alone ? "Choose where it works first: that is what it may change." : AUTONOMY[draft.autonomy][1]))
          .when(this.library.length > 0, (row) => row
            .child(label("Skills it can use"))
            .child(h_flex().flex_wrap().gap(6).children(this.library.map(({ id, title, about }) => this.chip(t, `bots-new-pack-${id}`, title, choose(() => {
              draft.packs = draft.packs.includes(id) ? draft.packs.filter((one) => one !== id) : [...draft.packs, id];
            }), draft.packs.includes(id)).tooltip(about))))
            .children(this.library.filter((pack) => pack.cost && draft.packs.includes(pack.id)).map((pack) => div().text_size(11.5).text_color(t.dim).child(`${pack.title}: ${pack.cost}`))))
          .child(h_flex().pt(10).gap(10).items_center()
            .child(toggle(UI, t, "bots-new-main", draft.main, "Main bot", choose(() => { draft.main = !draft.main; })))
            .child(v_flex().flex_1().min_w(0).child(div().text_size(12.5).text_color(t.foreground).child("Main bot"))
              .child(div().text_size(11.5).text_color(t.dim).child(`The one you talk to first. It knows the others and passes work on.${draft.main && mainBot(this) ? ` Now that is ${mainBot(this).name}.` : ""}`)))))
        .when(!bot, (el) => el
          .child(label(this.bots.length ? "Members" : "Members: make a bot first, or add them later"))
          .child(h_flex().flex_wrap().gap(6).children(this.bots.map(member)))
          .when(draft.members.length > 0, (row) => row
            .child(label("Who gets your messages that mention nobody"))
            .child(h_flex().flex_wrap().gap(6).children([null, ...draft.members].map(host)))))
        .child(this.noticeView(t))
        .child(h_flex().pt(12).gap(8)
          .child(this.button(t, "bots-create", creating ? "Creating…" : "Create", (_e, cx) => this.create(cx), { primary: true, off: creating || !ID.test(id) || (bot && alone) }))
          .child(this.button(t, "bots-cancel", "Cancel", (_e, cx) => this.go({ kind: "page", id: "home" }, cx)))));
  }

  narrow() {
    return (this.size?.width ?? Infinity) < 620 * (settings()?.zoom ?? 1);
  }

  /** One part of the default layout. */
  partView(t, cx) {
    // The names over the panel are another copy: all that it hears of a press is the shared value.
    const at = this.at(), tab = this.part === "panel" ? shared("bots.tab") : null;
    if ((at.t !== this.following || tab !== this.tab) && !checking()) {
      Object.assign(this, { following: at.t, tab });
      cx.timer.after(0, (cx) => this.arrive(this.at(), cx));
    }
    if (this.face) return this.face.view(t, cx);
    // What was behind the terminals is read as soon as it shows again.
    const top = this.onTop();
    if (top && this.top === false) {
      this.read = 0;
      cx.timer.after(0, (cx) => this.tick(cx, this.store.due()));
    }
    this.top = top;
    const frame = v_flex().id(`bots-${this.part}`).size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .on_size_change((size, cx) => { this.size = size; cx.notify(); });
    if (this.part === "panel") return frame.children(this.page ? [this.page.view(t)] : []).child(this.noticeView(t));
    const bot = this.selected?.kind === "bot" ? this.selected.id : null, peeking = Boolean(bot) && shared("bots.peek") === bot;
    if (peeking !== this.peeking) {
      Object.assign(this, { peeking, screen: null });
      toEnd(this.screenScroll);
      cx.timer.after(0, (cx) => this.tick(cx, false));
    }
    if (this.form) return frame.child(this.formView(t));
    if (this.selected) return frame.child(this.chat(t));
    return frame.children(this.page ? [this.page.view(t)] : []).child(this.noticeView(t));
  }

  render(cx) {
    this.drawn = !this.page; // not in a tab that isn't shown, nor behind a bot's page
    const t = theme();
    if (this.leads) return div();
    if (this.part) return this.partView(t, cx);
    const narrow = this.narrow(), inside = Boolean(this.selected || this.form || this.place);
    const main = () => this.form ? this.formView(t) : this.selected ? this.chat(t) : v_flex().size_full().min_h(0).bg(t.background).when(this.floating(), (el) => narrow ? el.rounded(8) : el.rounded_r(8))
      .children(narrow ? [this.header(t, PAGES[this.place]?.[0] ?? "", "", [])] : []).child(this.page.view(t)).child(this.noticeView(t));
    return h_flex().id("bots").size_full().min_h(0).items_start().bg(t.surface).text_color(t.foreground)
      .when(this.floating(), (el) => el.rounded(8))
      .on_size_change((size, cx) => { this.size = size; cx.notify(); })
      .when(!narrow || !inside, (el) => el.child(narrow
        ? div().size_full().child(this.list(t))
        : div().w(250).h_full().flex_none().border_r(1).border_color(t.border).child(this.list(t))))
      .when(!narrow || inside, (el) => el.child(div().flex_1().min_w(0).h_full().child(main())));
  }
}

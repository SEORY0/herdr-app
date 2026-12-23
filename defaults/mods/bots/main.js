// Bots: the list, a chat with each, and rooms where several work together.
// nightherd-botd keeps bots, transcripts and queues; this only shows them and
// passes on what the person does. A bot's status comes live from its terminal,
// which carries the label herdr.bot=<id>.
// Props: { bot }, { room } or { page } ("home", "automations") opens one;
// { command } names another nightherd-botd. Narrow (a sidebar), the list and
// what it opens take turns.
// { part } draws one part of the default layout instead. That has two views,
// and a button at the lower left of each leads to the other one. The bots:
// "top", "side" and "foot" are their sidebar, "head" the row over the page,
// "page" what the sidebar chose (a chat, the overview, the automations), "tabs"
// and "panel" what is beside a chat. The terminals: "crew" is what bots have
// under way there, "work" the row over a terminal of theirs, "over" what is in
// its place once it is gone. The parts are copies of their own that show what
// shared("bots.at") and shared("bots.watch") say. In a layout that has them the
// dialog leads there.

import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView, ScrollHandle, Popup } from "gpui-base";
import { exec, hc, home, terminals, agents, panes, spaces, focused, run, theme, props, settings, window, checking, openOverlay, closeOverlay, shared, setShared, notify, layout, knownAgents, pickFolder, nextCommand } from "herdr";
import { AUTONOMY, AboutPage, PanelTabs, RoomPage, SetupPage, WORDS } from "./about.js";
import { AutomationsPage } from "./automations.js";
import { ChannelsPage, lineColor, lineWord } from "./channels.js";
import { chooser } from "./characters.js";
import { Chat } from "./chat.js";
import { client, places } from "./client.js";
import { away, mainBot } from "./coding.js";
import { Head } from "./head.js";
import { HomePage, needs } from "./home.js";
import { LibraryPage, beginWith, chosen, insert, naming, repertoire } from "./library.js";
import { avatar, brief, card, edge, herd, legible, line, lit, pill, plate, round, toggle, unbreak, under } from "./look.js";
import { MemoryPage } from "./memory.js";
import { RoutinesPage, notification } from "./routines.js";
import { SideFoot, SideList, SideTop } from "./side.js";
import { everyone, lookout } from "./store.js";
import { SubagentsPage, taskColor, TASK_WORDS } from "./subagents.js";
import { complete, items, segments, squeeze, unread } from "./transcript.js";
import { Crew, WorkHead, WorkOver } from "./work.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const PAGE = 200;
const UI = { div, svg, image, v_flex, h_flex, Input, InputState, Textarea, TextareaState, TextView, Popup };
const APP = { home, terminals, agents, panes, spaces, focused, run, settings, window, openOverlay, shared, setShared, layout, knownAgents, pickFolder };
// The default layout has two views in one stack: the bots, and the terminals. In
// that of the terminals, the person's own tabs and what a bot works in take turns.
const STACK = "center", HOME = "home", WORK = "work", VIEWS = "work-view", MAIN = "main", CREW = "bot-work";
const FACES = { top: SideTop, side: SideList, foot: SideFoot, head: Head, tabs: PanelTabs, crew: Crew, work: WorkHead, over: WorkOver };
const START = { kind: "page", id: "home", t: 0 };
const BLANK = { harness: "claude", members: [], host: null, folder: null, autonomy: "ask", main: false, packs: ["everyday"], shape: null, color: null };
const PAGES = { home: ["Overview", "mods/bots/home.svg"], automations: ["Automations", "mods/workspace-chrome/clock.svg"] };
const keyOf = (at) => `${at.kind}:${at.id}`;
const SLACK = 16; // the padding under the last line, which showing it leaves out
/** What a bot did before this window began is no news. */
const BEGAN = Date.now();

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
    this.outbox = new Map(); // what was said in a chat and is not in its log yet, in the order it was said
    this.lost = new Map(); // what got no answer, to be the same message when it is sent again
    this.peeking = false;
    this.screen = null;
    this.page = null; // a bot's page that is open instead of its chat
    this.asked = 0;
    this.scroll = end();
    this.screenScroll = end();
    this.menus = {}; // which list of choices is open over the page
    this.read = 0; // when the open page last loaded what it shows
    this.tab = null; // beside a chat: which of its pages was asked for
    this.composer = TextareaState.new({});
    this.composer.set_auto_grow(1, 12);
    this.skills = null; // what a message to a bot can begin with: { of, at, all }
    this.composer.on("change", (_e, cx) => {
      if (this.selected) this.drafts.set(keyOf(this.selected), this.composer.value());
      this.learn(cx);
      cx.notify();
    });
    // Enter sends, and with Shift it breaks the line. While a skill is being named it takes the one that is offered first.
    this.composer.on("submit", (e, cx) => {
      if (e.shift) return;
      unbreak(this.composer);
      const skill = chosen(this, this.selected?.kind === "bot" ? this.item(this.selected) : null);
      if (skill) insert(this, skill, cx);
      else this.send(cx);
    });
    this.newId = InputState.new({ placeholder: "From its name" });
    this.newName = InputState.new({ placeholder: "How you call it" });
    this.newAbout = InputState.new({ placeholder: "Looks after the tests" });
    this.newModel = InputState.new({ placeholder: "The harness's default" });
    for (const input of [this.newId, this.newName, this.newAbout, this.newModel]) {
      input.on("change", (_e, cx) => cx.notify());
      input.on("submit", (_e, cx) => this.create(cx));
    }
    this.draft = { ...BLANK };
    const Part = FACES[this.part];
    this.face = Part ? new Part(this, UI) : null;
    this.talk = Part ? null : new Chat(this, UI);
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
    const listens = ["side", "head", "crew"].includes(this.part);
    cx.timer.every(1000, (cx) => {
      if (window()?.visible === false) return;
      if (listens) {
        this.mind();
        this.face.twins?.(cx);
      }
      // Another copy looked.
      if (this.store.version !== this.taken) { this.take(); cx.notify(); }
      if (++ticks % 3 === 0) this.tick(cx, this.store.due());
    });
    // A sidebar may be hidden, and each view is behind the other one at times.
    if (listens) cx.spawn(async (cx) => { for (;;) this.command(await nextCommand(), cx); });
  }

  // The parts of the default layout

  /** What is shown: a page, a bot or a room, and when it was chosen. The parts agree on it. Before the first choice it is the main bot. */
  at() {
    const along = this.part || this.leads, at = along ? shared("bots.at") : this.here;
    if (at || !along) return at ?? START;
    const main = mainBot(this);
    return main ? { kind: "bot", id: main.id, t: 1 } : START;
  }

  node(id, from = layout()) {
    if (from?.id === id) return from;
    for (const child of from?.children ?? []) {
      const found = this.node(id, child);
      if (found) return found;
    }
    return null;
  }

  /** Whether the bots are what the window shows, and not the terminals. */
  onTop() { return this.node(STACK)?.active === HOME; }

  /** Whether that view is at what a bot works in, and not at the person's own tabs. */
  working() { return this.node(VIEWS)?.active === CREW; }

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
    const Page = { memory: MemoryPage, library: LibraryPage, jobs: SubagentsPage, setup: SetupPage }[tab];
    if (!this.part && Page) this.turn(new Page(this, UI, id), cx);
  }

  /** A slash before what is written, in place of the skill that is there: the skills to choose from show. */
  offerSkills(cx) {
    const text = this.composer.value().replace(/^\s*\/[\w-]*(?=\s|$)/, "").trimStart();
    this.write(`/${text && ` ${text}`}`, cx, 1);
  }

  /** Begins a message to a bot with one of its skills. */
  begin(id, skill, cx) {
    // In the dialog the page is where the chat is.
    if (!this.part) this.turn(null, cx);
    this.go({ kind: "bot", id, skill }, cx);
  }

  /**
   * From the dialog to the layout's own place for what it was opened for. Opened
   * for nothing (its key, the palette) it is the button at the lower left: it
   * leads from one view to the other.
   */
  lead({ overlay, bot, room, page }) {
    closeOverlay(overlay);
    const at = bot ? { kind: "bot", id: bot } : room ? { kind: "room", id: room } : page ? { kind: "page", id: page } : null;
    if (at) setShared("bots.at", { ...at, t: Date.now() });
    else if (this.onTop()) return this.across();
    if (!this.onTop()) run("layout.select", { stack: STACK, child: HOME });
  }

  // The terminals where the work goes on

  /** What is looked at there: a bot or a job of its, and the terminal as long as that runs. */
  watched() {
    const at = shared("bots.watch"), bot = at && this.bots.find((one) => one.id === at.bot);
    if (!bot) return null;
    // Only what is under way is in the lists.
    const task = at.task ? this.tasks.find((one) => one.id === at.task) ?? { id: at.task, bot: bot.id, title: at.title, harness: at.harness, coding: at.coding, cloud: at.cloud, gone: true } : null;
    return { bot, task, terminal: task ? this.taskTerminal(task.id) : this.terminal(bot.id) };
  }

  /** Shows what a bot works in, or a job of its: in its own tab if it has one, else in the place that the layout has for it. */
  watch(id, job = null) {
    const task = job && (this.tasks.find((one) => one.id === job) ?? { id: job }), address = (task ? this.taskTerminal(job) : this.terminal(id))?.address;
    const own = address && panes().some((one) => one.terminal === address);
    if (props()?.overlay) closeOverlay(props().overlay);
    this.looked(id);
    if (own || !this.node(CREW)) {
      if (address) run(own ? "agent.focus" : "terminal.peek", { terminal: address });
      else if (!this.node(CREW)) this.notice = { text: task ? "Its terminal is gone. What came of it is in the chat." : "It is not running. It starts with the next message." };
      return;
    }
    setShared("bots.watch", { bot: id, name: this.bots.find((one) => one.id === id)?.name ?? id, task: job, ...(task ? { title: task.title, harness: task.harness, coding: task.coding, cloud: task.cloud } : {}), t: Date.now() });
    run("layout.select", { stack: VIEWS, child: CREW });
    run("layout.select", { stack: "bot-work-body", child: address ? "bot-terminal" : "bot-work-over" });
    if (this.onTop()) run("layout.select", { stack: STACK, child: WORK });
    // Last: it is about a terminal that shows.
    if (address) run("agent.focus", { terminal: address });
  }

  /** What a bot did until now was seen where it did it. */
  looked(id) {
    const at = Date.parse(this.bots.find((one) => one.id === id)?.last?.at ?? ""), seen = shared("bots.watched") ?? {};
    if (at > (seen[id] ?? BEGAN)) setShared("bots.watched", { ...seen, [id]: Math.max(at, Date.now()) });
  }

  /** The work that the button shows: that of the bot whose chat is open, while it has some or since it did some that was not looked at. */
  next() {
    const at = this.at(), bot = at.kind === "bot" ? this.bots.find((one) => one.id === at.id) : null;
    if (!bot) return null;
    // What is in the cloud is not there.
    const job = this.jobs(bot.id).find((one) => !away(one)), word = this.status(bot.id);
    if (word === "blocked") return { bot, word };
    // What it handed over is where the work goes on, also while it says so.
    if (job) return { bot, job, word: job.state === "blocked" ? "blocked" : "working" };
    if (word === "working") return { bot, word };
    return this.terminal(bot.id) && Date.parse(bot.last?.at ?? "") > (shared("bots.watched")?.[bot.id] ?? BEGAN) ? { bot, word: "done" } : null;
  }

  /** To the terminals: to that work, or else to what was there last. */
  across() {
    const next = this.next();
    if (next) this.watch(next.bot.id, next.job?.id);
    // Without a bot whose work it was, that place has nothing to show.
    if (this.working() && !shared("bots.watch")) run("layout.select", { stack: VIEWS, child: MAIN });
    if (this.onTop()) run("layout.select", { stack: STACK, child: WORK });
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
    if (this.part === "panel" && at.kind !== "page") this.beside(cx);
    if (this.pages) {
      if (at.kind !== "page") {
        this.show({ kind: at.kind, id: at.id }, cx);
        // Not again for a window that opens later with what was shown last.
        const now = Date.now() - at.t < 10000;
        if (at.skill && now) this.write(beginWith(this.composer.value(), at.skill), cx);
        if (at.asked && now) this.reveal(at.asked, cx);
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

  /** What is beside a chat: the bot, its skills, what it knows, its jobs or its settings; of a room, who is in it. */
  beside(cx) {
    const at = this.at(), tab = at.kind === "room" ? "room" : shared("bots.tab") ?? "about";
    const key = `${keyOf(at)}:${tab}`;
    if (this.besideOf === key) return;
    this.besideOf = key;
    this.selected = { kind: at.kind, id: at.id };
    const Page = { library: LibraryPage, memory: MemoryPage, jobs: SubagentsPage, setup: SetupPage, room: RoomPage }[tab] ?? AboutPage;
    this.turn(new Page(this, UI, at.id), cx);
  }

  // Reading

  /** Whether the lists are what the daemon said, and not empty because nobody asked yet. */
  known() { return ["online", "offline"].includes(this.daemon.state); }

  tick(cx, all) {
    if (this.ticking) return;
    this.ticking = true;
    cx.spawn(async (cx) => {
      try {
        if (all) {
          await this.overview();
          this.rouse(cx);
        }
        // The lists are nearly all that these draw, and what is behind the terminals is read when it shows again.
        if (this.face) return void await this.face.load?.();
        if (this.part && !this.onTop()) return;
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
    if (this.daemon.state === "online") for (const notice of (await this.botd(["routine", "notices"]).catch(() => ({}))).notices ?? []) if (!notice.choice || !this.faces(notice.bot)) notify(notification(notice));
  }

  /** Whether the person has the chat of that bot before them. */
  faces(bot) {
    const at = this.part ? this.at() : this.selected;
    return at?.kind === "bot" && at.id === bot && window()?.active !== false && (this.part ? this.onTop() : !this.page);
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
    if (!this.known()) return;
    if (this.selected && !this.item(this.selected)) this.part === "page" ? setShared("bots.at", { ...START, t: Date.now() }) : this.select(null);
    if (!this.selected) this.besideOf = null;
    this.noteSeen({ looked: true });
  }

  async converse() {
    const at = this.selected;
    if (!at || at.kind === "channels" || this.daemon.state === "missing") return;
    const mine = ++this.asked, key = keyOf(at), told = (this.outbox.get(key) ?? []).filter((one) => one.told);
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
      // What had arrived when this look began is in it.
      if (told.length) this.outbox.set(key, this.outbox.get(key).filter((one) => !told.includes(one)));
      follow(this.scroll, log.items.length + this.leaving().length);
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

  /** The jobs that a bot has under way, those that wait for the person first. */
  jobs(bot) {
    const waits = (task) => Number(task.state === "blocked");
    return this.tasks.filter((task) => task.bot === bot).sort((a, b) => waits(b) - waits(a));
  }

  /** How much goes on in the terminals, and how much there waits for the person. */
  going() {
    const words = [...this.bots.map((bot) => this.status(bot.id)), ...this.tasks.map((task) => (task.state === "blocked" ? "blocked" : "working")), ...this.others().map((one) => one.status)];
    return { n: words.filter((word) => word === "working").length, asks: words.filter((word) => word === "blocked").length };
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

  /** The last question of a bot that waits for the person, with options to pick from. */
  asks(bot) { return this.waiting.filter((one) => one.kind === "choice" && one.bot === bot).at(-1) ?? null; }

  /** What a bot's picture shows: the state of its terminal, unless it waits for an answer in its chat. */
  mood(bot) {
    const word = this.status(bot);
    return ["idle", "done", "off"].includes(word) && this.asks(bot) ? "blocked" : word;
  }

  /** The button that leads back to the bots is another mod's, and says how many things wait there. */
  mind() {
    const needs = this.needs().length;
    if (this.daemon.state !== "loading" && (shared("bots.needs") ?? 0) !== needs) setShared("bots.needs", needs);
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

  /** More of what was said, from before what is shown. */
  older(cx) {
    this.limit += PAGE;
    cx.spawn(async (cx) => { await this.converse(); cx.notify(); });
  }

  /** Brings a question in the open chat into sight, however much was said since. */
  reveal(id, cx) {
    const key = this.selected && keyOf(this.selected), place = () => this.log?.items.findIndex((one) => one.choice?.id === id) ?? -1;
    cx.spawn(async (cx) => {
      for (let looks = 0; looks < 20 && place() < 0 && this.shows(key) && this.log?.more !== false; looks++) {
        if (this.log) this.limit += PAGE;
        await this.converse();
      }
      if (place() < 0 || !this.shows(key)) return;
      Object.assign(this.scroll, { on: false, held: Date.now() + 1000 });
      this.scroll.handle.scroll_to_item(place());
      this.talk?.look(cx);
      cx.notify();
    });
  }

  /** To the last message, and to stay there. */
  latest() {
    toEnd(this.scroll);
    if (this.log) this.scroll.handle.scroll_to_item(this.log.items.length + this.leaving().length);
  }

  select(at) {
    this.selected = at;
    if (this.talk) this.talk.away = false;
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

  send(cx) {
    const at = this.selected, text = this.composer.value().trim();
    if (!at || !text) return;
    this.composer.set_value("");
    this.drafts.delete(keyOf(at));
    this.post(at, text, cx);
    this.latest();
  }

  /** Says something in a chat. It is there at once, and goes out after what was said before it. */
  post(at, text, cx) {
    const key = keyOf(at), out = this.outbox.get(key) ?? [], lost = this.lost.get(key);
    // The same text again after a lost answer is the same message.
    const id = lost?.text === text ? lost.id : `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    out.push({ id, text, at: new Date().toISOString(), told: false });
    this.outbox.set(key, out);
    this.lost.delete(key);
    cx.notify();
    this.act(cx, `send:${key}`, async (cx) => {
      for (let one; (one = this.outbox.get(key).find((each) => !each.told));) {
        try {
          // A lone "-" would mean standard input.
          await this.botd([...(at.kind === "bot" ? ["send"] : ["room", "send"]), at.id, "--client-id", one.id, "--", one.text === "-" ? "- " : one.text]);
        } catch (e) {
          // It can be there all the same, when only the answer did not come.
          if (!(await this.arrived(at, one.id))) {
            this.takeBack(key);
            throw this.shows(key) ? e : new Error(`Not sent to ${this.item(at)?.name ?? at.id}: ${e.message}`);
          }
        }
        one.told = true;
        if (this.shows(key)) await this.converse();
        cx.notify();
      }
    });
  }

  shows(key) { return Boolean(this.selected) && keyOf(this.selected) === key; }

  /** Whether a message is in the log of a bot or a room. */
  async arrived(at, id) {
    const { entries = [], messages = [] } = await this.botd([...(at.kind === "bot" ? [] : ["room"]), "history", at.id, "--limit", "50"]).catch(() => ({}));
    return [...entries.map((one) => one.message), ...messages].some((one) => one?.client_id === id);
  }

  /** What was said in the open chat and is not in its log yet. */
  leaving() {
    const logged = new Set((this.log?.items ?? []).map((one) => one.key ?? one.client_id));
    return (this.outbox.get(keyOf(this.selected)) ?? []).filter((one) => !logged.has(one.id));
  }

  /** What did not get out is again where it was written, before what was written since. */
  takeBack(key) {
    const out = this.outbox.get(key), left = out.filter((one) => !one.told), since = this.shows(key) ? this.composer.value() : this.drafts.get(key) ?? "";
    const text = [...left.map((one) => one.text), since].filter((each) => each.trim()).join("\n\n");
    this.outbox.set(key, out.filter((one) => one.told));
    this.lost.set(key, left[0]);
    this.drafts.set(key, text);
    if (!this.shows(key)) return;
    this.composer.set_value(text);
    this.composer.set_selected_range({ start: text.length, end: text.length });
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
    this.learn(cx);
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

  /** To a terminal: that of a bot or of a job as watch() does, another one to its pane, or over the window when it has none. */
  openTerminal(address) {
    const { labels } = terminals().find((one) => one.address === address) ?? {}, task = this.tasks.find((one) => one.id === labels?.["herdr.task"]), bot = task?.bot ?? labels?.["herdr.bot"];
    if (this.bots.some((one) => one.id === bot)) return this.watch(bot, task?.id);
    if (props()?.overlay) closeOverlay(props().overlay);
    run(panes().some((p) => p.terminal === address) ? "agent.focus" : "terminal.peek", { terminal: address });
  }

  /** Ends a job, or the turn that a bot is at. What waits for the bot comes after that all the same. */
  stop(bot, task, cx) {
    this.act(cx, `stop:${task?.id ?? bot.id}`, async (cx) => {
      if (task) {
        await this.botd(["task", "stop", task.id], { timeout: 60000 });
        return void await this.overview();
      }
      const address = this.terminal(bot.id)?.address;
      if (address) this.say(await this.interrupt(address), cx);
    });
  }

  /** Presses the key that ends an agent's turn, and says what came of it. */
  async interrupt(address) {
    const { code, stdout, stderr } = await hc(["--json", "interrupt", address]);
    if (code !== 0) throw new Error(`Couldn't stop it: ${(stderr || stdout).trim()}`);
    let outcome = null;
    try { ({ outcome } = JSON.parse(stdout)); } catch {}
    return outcome === "still_working" ? "It was told to stop, and still goes on. Look at its terminal." : "Its turn has ended.";
  }

  /** Something the person should know for a moment. */
  say(text, cx) {
    const notice = this.notice = { text };
    cx.notify();
    cx.timer.after(8000, (cx) => { if (this.notice === notice) { this.notice = null; cx.notify(); } });
  }

  stopMember(room, bot, cx) {
    this.act(cx, `stop:${bot}`, async () => {
      const { cancelled = [] } = await this.botd(["room", "stop", room, bot], { timeout: 60000 });
      const said = [`@${bot}: ${cancelled.length} waiting ${cancelled.length === 1 ? "message" : "messages"} taken back.`];
      if (this.status(bot) === "working") said.push(await this.interrupt(this.terminal(bot).address));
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
    this.newName.focus();
    cx.notify();
  }

  create(cx) {
    const kind = this.form, id = this.idOf(), { harness, members, host, folder, autonomy, main, packs, shape, color } = this.draft;
    if (!kind || !this.ready()) return;
    const [name, about, model] = [this.newName, this.newAbout, this.newModel].map((input) => input.value().trim());
    this.act(cx, "create", async (cx) => {
      // Words of the person's own may begin with a dash.
      const named = name ? [`--name=${name}`] : [];
      if (kind === "bot") {
        await this.botd(["bot", "create", id, "--harness", harness, ...(model ? ["--model", model] : []), ...named, ...(about ? [`--about=${about}`] : []),
          ...(folder ? ["--cwd", folder] : []), ...(autonomy !== "ask" ? ["--autonomy", autonomy] : []), ...(packs.length && this.library.length ? [`--packs=${packs.join(",")}`] : []),
          ...(shape ? ["--shape", shape] : []), ...(color ? ["--color", color] : [])]);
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
    return h_flex().id(id).flex_none().h(28).px(13).items_center().rounded(14).bg(primary ? t.solid : lit(t))
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().role("button")
      .when(off, (el) => el.opacity(0.45))
      .when(!off, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click(onClick))
      .child(label);
  }

  chip(t, id, label, onClick, on = false) {
    return h_flex().id(id).flex_none().h(26).px(11).items_center().rounded(13).bg(on ? lit(t) : card(t)).border_1().border_color(on ? t.input : edge(t))
      .text_size(12).text_color(on ? t.foreground : t.muted).when(on, (el) => el.font_medium())
      .cursor_pointer().role("button").hover((s) => s.bg(lit(t)).text_color(t.foreground)).on_click(onClick).child(label);
  }

  /** Where a list goes out of sight at an edge of the page. */
  fade(t, side, size) {
    const all = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    return div().absolute().left(0).w_full().h(size).when(side === "top", (el) => el.top(0)).when(side === "bottom", (el) => el.bottom(0))
      .child(globalThis.window.paint_path(all, Background.linear_gradient(side === "top" ? 0 : 180, `${t.background.slice(0, 7)}00`, t.background)).absolute().top(0).left(0).size_full());
  }

  dot(t, word) {
    return div().flex_none().size(8).rounded(4).bg(t[word] ?? t.dim)
      .when(word === "working", (el) => el.loop("opacity", { from: 0.4, to: 1, period: 1200 }));
  }

  badge(t, text, color = t.dim) {
    return div().flex_none().px(6).rounded(7).bg(t.raised).text_size(10.5).text_color(color).child(text);
  }

  count(t, n) {
    return h_flex().flex_none().h(18).min_w(18).px(5).justify_center().items_center().rounded(9).bg(t.accent).text_color(t.accent_foreground).text_size(11).font_semibold().child(n > 99 ? "99+" : String(n));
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
    return h_flex().id(id).flex_none().p(9).pl(13).gap(8).items_center().rounded(13).bg(card(t))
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
    return v_flex().id("bots-banner").flex_none().m(8).p(12).gap(6).rounded(13).bg(card(t))
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(says[0]))
      .child(div().text_size(12).text_color(t.muted).child(says[1]))
      .when(state !== "missing" && state !== "outdated", (el) => el.child(h_flex().child(
        this.button(t, "bots-daemon", starting ? "Starting…" : state === "old" ? "Start it again" : "Start the daemon", (_e, cx) => this.startDaemon(cx), { off: starting }))));
  }

  row(t, at, name, extra, right) {
    const on = this.selected && keyOf(this.selected) === keyOf(at);
    const fresh = on ? 0 : unread(this.item(at)?.message_count, this.seen()?.[keyOf(at)]);
    return h_flex().id(`bots-${keyOf(at)}`).flex_none().mx(6).px(8).py(6).gap(9).items_center().rounded(10).cursor_pointer()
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
    return h_flex().id(`bots-channel-${id}`).flex_none().mx(6).px(8).py(6).gap(9).items_center().rounded(10).cursor_pointer()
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
    return h_flex().id(`bots-sub-${task.id}`).flex_none().mr(6).ml(26).px(8).py(4).gap(7).items_center().rounded(9).cursor_pointer()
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
    const page = ([id, [name, icon]]) => h_flex().id(`bots-page-${id}`).flex_none().mx(6).px(8).h(34).gap(9).items_center().rounded(10).cursor_pointer()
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

  /** A text with its Markdown, and the calls of tools in it folded. */
  body(t, id, text) {
    return segments(text).map((part, i) => {
      const key = `${id}-${i}`;
      if (part.tool === null) return div().min_w(0).text_size(14).line_height("21px").text_color(t.foreground)
        .child(TextView.markdown(`bots-text-${key}`, part.text).raw_html(false).selectable(true));
      const open = this.open.has(key);
      return v_flex().min_w(0).rounded(11).bg(t.hover)
        .child(h_flex().id(`bots-tool-${key}`).h(30).px(10).gap(7).items_center().rounded(11).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggle(key, cx))
          .child(svg(I("terminal")).size(13).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(`Tool: ${part.tool}`))
          .child(svg(I(open ? "chevron-down" : "chevron-right")).size(12).flex_none().text_color(t.dim)))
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

  header(t, name, note, buttons) {
    return h_flex().flex_none().h(56).px(14).gap(10).items_center()
      .when(this.narrow(), (el) => el.child(round(UI, t, "bots-back", I("chevron-left"), "Back to the list", (_e, cx) => { this.select(null); cx.notify(); }, { size: 28 })))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(14).font_semibold().text_color(t.foreground).child(name))
        .child(div().truncate().text_size(12).text_color(t.muted).child(note)))
      .children(buttons);
  }

  botHead(t, bot) {
    const word = this.status(bot.id), terminal = this.terminal(bot.id);
    const starting = this.doing.has(`start:${bot.id}`);
    const buttons = terminal ? [
      ...(word === "working" ? [this.button(t, "bots-stop", this.doing.has(`stop:${bot.id}`) ? "Stopping…" : "Stop", (_e, cx) => this.stop(bot, null, cx))] : []),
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
    const tabs = h_flex().flex_none().flex_wrap().px(14).pb(9).gap(6).border_b(1).border_color(t.hover)
      .child(this.chip(t, "bots-tab-chat", "Chat", (_e, cx) => this.turn(null, cx), !this.page))
      .child(tab("library", "Library", LibraryPage))
      .child(tab("memory", waiting ? `Memory · ${waiting} waiting` : "Memory", MemoryPage))
      .child(tab("routines", bot.proposed_routines ? `Routines · ${bot.proposed_routines} suggested` : "Routines", RoutinesPage))
      .child(tab("tasks", tasks.length ? `Subagents · ${tasks.length}` : "Subagents", SubagentsPage))
      .child(tab("setup", "Set up", SetupPage));
    return v_flex().flex_none().child(this.header(t, bot.name, `@${bot.id} · ${[bot.harness, bot.model].filter(Boolean).join(" · ")} · ${WORDS[word]}`, buttons)).child(tabs);
  }

  roomHead(t, room) {
    const others = this.bots.filter((bot) => !room.members.includes(bot.id));
    const member = (id) => {
      const word = this.status(id);
      return h_flex().id(`bots-member-${id}`).flex_none().h(28).pl(10).pr(4).gap(7).items_center().rounded(14).bg(card(t))
        .child(this.dot(t, word))
        .child(div().text_size(12).text_color(t.foreground).child(`@${id}${room.default_host === id ? " (host)" : ""}`))
        .child(div().text_size(11.5).text_color(word === "blocked" ? t.blocked : t.muted).child(this.doing.has(`stop:${id}`) ? "stopping…" : WORDS[word]))
        .child(round(UI, t, `bots-stop-${id}`, "mods/bots/stop.svg", "Take back what this room has queued for it and end its turn", (_e, cx) => this.stopMember(room.id, id, cx), { size: 20, glyph: 9, bare: true }))
        .child(round(UI, t, `bots-leave-${id}`, I("x"), `Remove ${id} from the room`, (_e, cx) => this.member(room.id, id, false, cx), { size: 20, glyph: 11, bare: true }));
    };
    return v_flex().flex_none()
      .child(this.header(t, room.name, `${room.members.length} ${room.members.length === 1 ? "member" : "members"} · up to ${room.max_hops} hops and ${room.max_replies_per_turn} replies a turn`, []))
      .child(h_flex().flex_wrap().px(14).pb(9).gap(6).border_b(1).border_color(t.hover)
        .children(room.members.map(member))
        .children(others.map((bot) => this.chip(t, `bots-join-${bot.id}`, `+ @${bot.id}`, (_e, cx) => this.member(room.id, bot.id, true, cx)))));
  }


  /** The bot's screen, under its chat or its page. */
  peeked(t) {
    if (!this.peeking) return [];
    return [this.lines(t, this.screen ?? "Reading its screen…").id("bots-screen").flex_none().max_h(260)
      .overflow_y_scroll().track_scroll(this.screenScroll.handle).rounded(16).border_1().border_color(edge(t)).bg(t.canvas)];
  }

  /** What was chosen in the list: a chat, or a page of a bot in its place. */
  chat(t) {
    const at = this.selected, item = this.item(at);
    if (at.kind === "channels") {
      return v_flex().size_full().min_h(0).when(!this.part, (el) => el.child(this.header(t, "Channels", "Bots and rooms in a messenger", []))).child(this.page.view(t)).child(this.noticeView(t));
    }
    if (!item) return this.talk.view(t);
    if (this.page) return v_flex().size_full().min_h(0).child(this.botHead(t, item)).child(this.page.view(t)).children(this.peeked(t).map((el) => el.mx(14).mb(10))).child(this.noticeView(t));
    // In the default layout the row over the page says whose chat it is, and what is beside it the rest.
    if (this.part) return this.talk.view(t);
    return v_flex().size_full().min_h(0).child(at.kind === "room" ? this.roomHead(t, this.log?.room ?? item) : this.botHead(t, item)).child(div().flex_1().min_h(0).w_full().child(this.talk.view(t)));
  }

  noticeView(t) {
    if (!this.notice) return div();
    return div().flex_none().px(12).py(4).text_size(12).line_height("17px").text_color(this.notice.bad ? t.blocked : t.muted).child(this.notice.text);
  }

  nothing(t, text) {
    return v_flex().size_full().items_center().justify_center().p(20).text_size(13).text_color(t.dim).child(text);
  }

  /** What a new one is called where it is mentioned: what the person typed, else its name in letters that can be, else the next free number. */
  idOf(kind = this.form) {
    const typed = this.newId.value().trim();
    if (typed) return typed;
    const named = this.newName.value().normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40), taken = new Set((kind === "bot" ? this.bots : this.rooms).map((one) => one.id));
    if (named && !taken.has(named)) return named;
    for (let n = named ? 2 : 1; ; n++) if (!taken.has(`${named || kind}-${n}`)) return `${named || kind}-${n}`;
  }

  /** Whether there is enough to make one: a name or an id. */
  ready() {
    return ID.test(this.idOf()) && Boolean(this.newId.value().trim() || this.newName.value().trim()) && !(this.form === "bot" && this.draft.autonomy !== "ask" && !this.draft.folder);
  }

  formView(t) {
    const bot = this.form === "bot", id = this.idOf(), draft = this.draft, user = home(), wrong = !ID.test(id), creating = this.doing.has("create");
    const field = (state) => Input.new(state).w_full().h(28).text_size(13.5).text_color(t.foreground);
    const row = (name, ...values) => line(UI, t, name, ...values), says = (text, bad) => under(UI, t, text, bad);
    const other = (kind, name) => this.chip(t, `bots-make-${kind}`, name, (_e, cx) => this.openForm(kind, cx), this.form === kind);
    const choose = (change) => (_e, cx) => { change(); cx.notify(); };
    const member = (one) => this.chip(t, `bots-pick-${one.id}`, one.name, choose(() => {
      draft.members = draft.members.includes(one.id) ? draft.members.filter((m) => m !== one.id) : [...draft.members, one.id];
      if (!draft.members.includes(draft.host)) draft.host = null;
    }), draft.members.includes(one.id));
    const host = (one) => this.chip(t, `bots-host-${one ?? ""}`, one ? this.bots.find((bot) => bot.id === one)?.name ?? `@${one}` : "Nobody", choose(() => { draft.host = one; }), draft.host === one);
    const alone = draft.autonomy !== "ask" && !draft.folder, main = mainBot(this);
    const folder = pill(UI, t, "bots-new-folder", { icon: I("folder"), label: draft.folder ? brief(draft.folder, user) : "A folder of its own", tip: "Choose a folder", onClick: (_e, cx) => cx.spawn(async (cx) => {
      draft.folder = await pickFolder({ prompt: "Work here" }) ?? draft.folder;
      cx.notify();
    }) });
    const who = plate(UI, t).child(row("Name", field(this.newName))).when(bot, (el) => el.child(row("What it does", field(this.newAbout)))).child(row("Id", field(this.newId)))
      .child(wrong ? says("Use 1 to 64 letters, digits, - or _.", true) : says(`${bot ? "It is" : "The room is"} @${id} where it is mentioned. That stays.`));
    const how = plate(UI, t)
      .child(row("Runs", ...["claude", "codex"].map((name) => this.chip(t, `bots-harness-${name}`, name, choose(() => { draft.harness = name; }), draft.harness === name))))
      .child(row("Model", field(this.newModel)))
      .child(row("Works in", folder))
      .child(row("Asks", ...Object.entries(AUTONOMY).map(([key, [name]]) => this.chip(t, `bots-new-${key}`, name, choose(() => { draft.autonomy = key; }), draft.autonomy === key))))
      .child(says(alone ? "Choose where it works first: that is what it may change." : `${AUTONOMY[draft.autonomy][1]}.`, alone))
      .when(this.library.length > 0, (el) => el.child(row("Skills", ...this.library.map(({ id, title, about }) => this.chip(t, `bots-new-pack-${id}`, title, choose(() => {
        draft.packs = draft.packs.includes(id) ? draft.packs.filter((one) => one !== id) : [...draft.packs, id];
      }), draft.packs.includes(id)).tooltip(about))))
        .children(this.library.filter((pack) => pack.cost && draft.packs.includes(pack.id)).map((pack) => says(`${pack.title}: ${pack.cost}`))))
      .child(row("Main bot", v_flex().flex_1().min_w(0).child(div().text_size(12).line_height("17px").text_color(t.muted).child(`The one you talk to first. It knows the others and passes work on.${draft.main && main ? ` Now that is ${main.name}.` : ""}`)),
        toggle(UI, t, "bots-new-main", draft.main, "Main bot", choose(() => { draft.main = !draft.main; }))));
    const members = plate(UI, t).child(row("Members", ...(this.bots.length ? this.bots.map(member) : [div().text_size(12.5).text_color(t.muted).child("Make a bot first, or add them later.")])))
      .when(draft.members.length > 0, (el) => el.child(row("Host", ...[null, ...draft.members].map(host))).child(says("Who gets your messages that mention nobody.")));
    return v_flex().size_full().min_h(0)
      .when(!this.part, (el) => el.child(this.header(t, bot ? "New bot" : "New room", bot ? "An agent with its own terminal, queue and transcript" : "Several bots and you in one conversation", [])))
      .child(v_flex().id("bots-form").flex_1().min_h(0).w_full().overflow_y_scroll().items_center().px(20).pt(14).pb(40)
        .child(v_flex().flex_none().w_full().max_w(520).gap(14)
          .when(Boolean(this.part), (el) => el.child(h_flex().gap(6).justify_center().child(other("bot", "A bot")).child(other("room", "A room of bots")).child(other("channel", "A messenger"))))
          .child(h_flex().justify_center().pt(8).pb(4).child(bot ? chooser(UI, t, "bots-new-look", { id, shape: draft.shape, color: draft.color }, (change, cx) => { Object.assign(draft, change); cx.notify(); }, t.background) : herd(UI, t, this.bots.filter((one) => draft.members.includes(one.id)), 62, t.background)))
          .child(who).child(bot ? how : members)
          .child(this.noticeView(t))
          .child(h_flex().gap(8).justify_end()
            .child(this.button(t, "bots-cancel", "Cancel", (_e, cx) => this.go({ kind: "page", id: "home" }, cx)))
            .child(this.button(t, "bots-create", creating ? "Creating…" : "Create", (_e, cx) => this.create(cx), { primary: true, off: creating || !this.ready() })))));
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
    const t = legible(theme());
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

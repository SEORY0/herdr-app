// What is beside a chat: what the bot is for and has under way, what it does by
// itself, where it runs, and behind the gear how it is set up. For a room, who
// is in it. `host` is the Bots view, `ui` is what gpui gives.

import { TEMPLATES } from "./automations.js";
import { codingLines, setMain, worker } from "./coding.js";
import { captions } from "./head.js";
import { COLOR_NAMES, avatar, brief, chevron, colorOf, dropdown, entry, fill, flip, folderName, herd, label, link, lit, pill, plate, round, tilde, toggle, until } from "./look.js";
import { outcome } from "./routines.js";
import { TASK_WORDS, isOpen, taskColor } from "./subagents.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
/** How far a bot goes before it asks: what it is called, and what that means. */
export const AUTONOMY = {
  ask: ["Asks first", "As Claude Code or Codex does by itself"],
  edits: ["Edits freely", "Changes files in its folder, asks for the rest"],
  auto: ["On its own", "A reviewer of its harness decides what you have to see"],
};
export const WORDS = { working: "working", blocked: "needs you", done: "done", idle: "idle", starting: "starting", unknown: "no status", off: "not running", offline: "daemon offline" };

/** Sets it. A bot that does things without asking needs a folder that is not its own notes, so that is asked for first. */
export function setAutonomy(host, bot, value, cx) {
  host.act(cx, `bot:${bot.id}`, async () => {
    let folder = bot.working_directory;
    if (value !== "ask" && !folder) folder = await host.app.pickFolder({ prompt: "Work here" });
    if (value !== "ask" && !folder) return;
    await host.botd(["bot", "update", bot.id, ...(folder && folder !== bot.working_directory ? ["--cwd", folder] : []), "--autonomy", value]);
    host.store.changed.add(bot.id);
    await host.overview();
  });
}

/** Another folder to work in. */
export function setFolder(host, bot, cx) {
  host.act(cx, `bot:${bot.id}`, async () => {
    const path = await host.app.pickFolder({ prompt: "Work here" });
    if (!path) return;
    await host.botd(["bot", "update", bot.id, "--cwd", path]);
    host.store.changed.add(bot.id);
    await host.overview();
  });
}

const farOf = (bot) => (AUTONOMY[bot.autonomy] ? bot.autonomy : "ask");

/** How far it may go, as choices of a list. A program of the person's own brings its own options. */
export const autonomies = (host, bot) => (bot.command ? [] : Object.entries(AUTONOMY).map(([key, [name, note]]) => (
  { key, label: name, note, on: key === farOf(bot), pick: (cx) => setAutonomy(host, bot, key, cx) })));

/** The pill that says and changes how far a bot goes. */
export function autonomy(host, ui, t, bot, where) {
  const id = `bots-autonomy-${where}`, own = Boolean(bot.command);
  const trigger = pill(ui, t, id, {
    icon: I("circle-check"), label: own ? "Its own options" : AUTONOMY[farOf(bot)][0], more: !own,
    tip: "How far it goes before it asks you", onClick: (_e, cx) => { if (!own) flip(host.menus, id, cx); },
  });
  return dropdown(ui, t, host.menus, id, trigger, autonomies(host, bot), { width: 290 });
}

const shown = (stack) => stack?.active ?? stack?.children?.[0]?.id ?? null;
const TABS = { about: "Activity", library: "Library", memory: "Memory", changes: "Changes", files: "Files" };
/** The files need the room more than the picture does. */
const TALL = 206, SHORT = 98;

/** Over what is beside a chat: whose it is, and what there is to see. */
export class PanelTabs {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
  }

  view(t, cx) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { app } = host;
    const at = host.at(), bot = at.kind === "bot" ? host.bots.find((one) => one.id === at.id) : null, room = at.kind === "room" ? host.rooms.find((one) => one.id === at.id) : null;
    const body = host.node("home-panel-body"), own = shown(body) === "home-details";
    // A room has no files of its own.
    if (room && !own) cx.timer.after(0, () => app.run("layout.select", { stack: "home-panel-body", child: "home-details" }));
    const tab = own ? app.shared("bots.tab") ?? "about" : shown(body)?.slice(5), low = !own && Boolean(bot);
    const height = low ? SHORT : TALL;
    if (host.node("home-panel-tabs")?.size?.px !== height) cx.timer.after(0, () => app.run("layout.resize", { id: "home-panel-tabs", px: height }));
    const open = (key) => {
      const mine = !["changes", "files"].includes(key);
      if (mine) app.setShared("bots.tab", key);
      const child = mine ? "home-details" : `home-${key}`;
      if (shown(body) !== child) app.run("layout.select", { stack: "home-panel-body", child });
    };
    const count = { memory: bot?.pending_changes ?? 0 };
    const tabs = h_flex().id("bots-names").flex_none().max_w_full().px(6).gap(1).items_center().overflow_x_scroll().role("tab_list").children(Object.entries(TABS).map(([key, name]) => {
      const on = tab === key || (key === "about" && tab === "jobs");
      return h_flex().id(`bots-beside-${key}`).flex_none().h(28).px(8).gap(5).items_center().rounded(14).role("tab").text_size(12.5)
        .text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(lit(t)).font_medium()).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => open(key)).child(name)
        .when(count[key] > 0, (el) => el.child(div().text_size(11).text_color(t.accent).child(String(count[key]))));
    }));
    const members = room ? host.bots.filter((one) => room.members.includes(one.id)) : [], buttons = captions(host, this.ui, t);
    return v_flex().id("bots-tabs").size_full().min_w(0).items_center().bg(t.background)
      .child(h_flex().flex_none().w_full().h(52).px(12).gap(8).items_center()
        .children(bot ? [round(this.ui, t, "bots-setup", I("settings"), tab === "setup" ? "Back to what it does" : `Set up ${bot.name}`, () => open(tab === "setup" ? "about" : "setup"), { on: tab === "setup" })] : [])
        .child(low ? h_flex().flex_1().min_w(0).justify_center().child(div().min_w(0).truncate().text_size(14).font_medium().text_color(t.foreground).child(bot.name)) : div().flex_1())
        // Beside the window's own buttons an x would be taken for the one that closes it.
        .child(round(this.ui, t, "bots-panel-close", I(buttons.length ? "panel-right" : "x"), "Hide details", () => app.setShared("bots.panel", false)))
        .children(buttons))
      .when(!low && Boolean(bot || room), (el) => el
        .child(bot ? avatar(this.ui, t, bot, host.status(bot.id), 62, t.background) : herd(this.ui, t, members, 62, t.background))
        .child(div().flex_none().mt(11).max_w(260).truncate().text_size(16).font_semibold().text_color(t.foreground).child((bot ?? room).name)))
      .child(div().flex_1())
      .children(bot ? [tabs] : room ? [div().flex_none().text_size(12).text_color(t.muted).child(`${room.members.length} ${room.members.length === 1 ? "bot" : "bots"} and you`)] : [])
      .child(div().flex_none().h(8));
  }
}

/** What the pages beside a chat have in common. */
class Beside {
  constructor(host, ui, bot) {
    this.host = host;
    this.ui = ui;
    this.id = bot;
  }

  // All it shows is in the look that the parts share.
  async load() {}

  bot() { return this.host.bots.find((one) => one.id === this.id) ?? null; }

  frame(id) { return this.ui.v_flex().id(id).flex_1().min_h(0).overflow_y_scroll().px(14).pt(10).pb(28).gap(24); }

  section(t, title, end, ...children) {
    return this.ui.v_flex().flex_none().gap(8).child(label(this.ui, t, title, end)).children(children);
  }

  restart(cx) {
    const { host } = this;
    host.act(cx, `start:${this.id}`, async () => {
      await host.botd(["bot", "start", this.id, "--restart"], { timeout: 60000 });
      host.store.changed.delete(this.id);
    });
  }

  /** What was changed about it is told to its program only when that starts. */
  stale(t, bot) {
    const { div, h_flex } = this.ui, { host } = this, restarting = host.doing.has(`start:${bot.id}`);
    if (!host.terminal(bot.id) || !host.store.changed.has(bot.id)) return [];
    return [h_flex().flex_none().gap(8).items_center().py(10).px(12).rounded(13).bg(t.raised)
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child("What you changed counts from its next start on."))
      .child(host.button(t, "bots-about-restart", restarting ? "Starting…" : "Restart", (_e, cx) => this.restart(cx), { off: restarting }))];
  }
}

const LONG = 220;

export class AboutPage extends Beside {
  constructor(host, ui, bot) {
    super(host, ui, bot);
    this.past = []; // the jobs that ended last
    this.whole = false; // all of a long text
  }

  async load() {
    const { tasks = [] } = await this.host.botd(["task", "list", "--bot", this.id, "--all", "--limit", "6"]).catch(() => ({}));
    this.past = tasks.filter((task) => !isOpen(task)).slice(0, 3);
  }

  about(t, bot) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, text = bot.about?.trim() ?? "", long = text.length > LONG;
    const says = text ? (long && !this.whole ? `${text.slice(0, LONG).trimEnd()}…` : text) : "Say in a few words what it is for.";
    return plate(this.ui, t).px(13).py(12).gap(9)
      .child(div().id("bots-about-text").text_size(13).line_height("20px").text_color(text ? t.foreground : t.muted).cursor_pointer().tooltip("Click to change").on_click((_e, cx) => host.see(bot.id, "setup", cx)).child(says))
      .when(long, (el) => el.child(h_flex().justify_center().child(link(this.ui, t, "bots-about-more", this.whole ? "Show less" : "Show more", (_e, cx) => { this.whole = !this.whole; cx.notify(); }))))
      .child(v_flex().text_size(12).text_color(t.muted).child(div().truncate().child([bot.harness, bot.model, bot.command ? "its own options" : AUTONOMY[farOf(bot)][0].toLowerCase()].filter(Boolean).join(" · "))));
  }

  job(t, bot, task) {
    const { host } = this, open = isOpen(task), waits = task.state === "blocked", bad = task.state === "failed";
    return entry(this.ui, t, `bots-about-job-${task.id}`, {
      icon: open ? I("terminal") : I(task.state === "done" ? "check" : "x"), color: t[taskColor(task.state)] ?? t.dim, title: task.title,
      note: `${worker(host, task)} · ${TASK_WORDS[task.state] ?? task.state}`, noteColor: waits || bad ? t.blocked : t.muted, end: [chevron(this.ui, t)],
      tip: open ? "Watch it in herdr" : "What came of it", onClick: () => host.watch(bot.id, task.id),
    });
  }

  view(t) {
    const { host } = this, { app } = host, bot = this.bot();
    if (!bot) return this.frame("bots-about").child(this.ui.div().px(11).text_size(12.5).text_color(t.dim).child("Looking…"));
    const word = host.status(bot.id), color = colorOf(bot), user = app.home(), terminal = host.terminal(bot.id), starting = host.doing.has(`start:${bot.id}`);
    const routines = host.routines.filter((one) => one.bot === bot.id && one.state !== "proposed"), jobs = host.jobs(bot.id);
    const known = new Set(routines.map((one) => one.name)), ideas = TEMPLATES.map((one, i) => ({ ...one, i })).filter((one) => !known.has(one.name)).slice(0, 3), hidden = Boolean(app.shared("bots.noideas"));
    const auto = (more) => (_e, cx) => host.go({ kind: "page", id: "automations", ...more }, cx);
    const routine = (one) => entry(this.ui, t, `bots-about-routine-${one.id}`, {
      icon: I("clock"), title: one.name, onClick: auto({ open: one.id }), noteColor: one.last_run?.state === "failed" ? t.blocked : t.muted,
      note: [one.when, one.state === "paused" ? "off" : one.next_at ? until(one.next_at) : "", one.last_run?.state === "failed" ? outcome(one.last_run) : ""].filter(Boolean).join(" · "),
      end: [toggle(this.ui, t, `bots-about-switch-${one.id}`, one.state !== "paused", one.name, (_e, cx) => {
        cx.stop_propagation();
        host.act(cx, `routine:${one.id}`, async () => {
          await host.botd(["routine", one.state === "paused" ? "resume" : "pause", one.id]);
          await host.overview();
        });
      }, { color, off: host.doing.has(`routine:${one.id}`) })],
    });
    const peeking = app.shared("bots.peek") === bot.id, small = (id, icon, name, onClick, options) => round(this.ui, t, id, icon, name, (e, cx) => { cx.stop_propagation(); onClick(e, cx); }, { size: 28, bare: true, ...options });
    const runs = entry(this.ui, t, "bots-about-terminal", terminal ? {
      icon: I("terminal"), title: "Its terminal", note: WORDS[word], noteColor: word === "blocked" ? t.blocked : t.muted, tip: "Look at it in herdr", onClick: () => host.watch(bot.id),
      end: [small("bots-peek", I("monitor"), peeking ? "Hide its screen" : "Show its screen below the chat", () => app.setShared("bots.peek", peeking ? null : bot.id), { on: peeking }),
        ...(word === "working" ? [small("bots-stop", "mods/bots/stop.svg", "End its turn", (_e, cx) => host.stop(bot, null, cx), { glyph: 11 })] : []), chevron(this.ui, t)],
    } : {
      icon: I("terminal"), title: "Not running", note: word === "offline" ? "The daemon does not run" : "It starts with the next message",
      end: [host.button(t, "bots-start", starting ? "Starting…" : "Start", (_e, cx) => host.startBot(bot.id, cx), { off: starting })],
    });
    return this.frame(`bots-about-${bot.id}`)
      .child(this.section(t, "About", [], this.about(t, bot), ...this.stale(t, bot)))
      .child(this.section(t, "Coding and jobs", [link(this.ui, t, "bots-about-jobs", "All", (_e, cx) => host.see(bot.id, "jobs", cx))], plate(this.ui, t).children(jobs.length || this.past.length ? [...jobs, ...this.past.filter((one) => !jobs.some((job) => job.id === one.id))].map((task) => this.job(t, bot, task))
        : [entry(this.ui, t, "bots-about-nojob", { icon: I("terminal"), title: "Hand over a job", note: "What it hands to another agent shows here", end: [chevron(this.ui, t)], onClick: (_e, cx) => host.see(bot.id, "jobs", cx) })])))
      .child(this.section(t, "Routines", [link(this.ui, t, "bots-about-new-routine", "New", auto({ make: bot.id }))], plate(this.ui, t).children(routines.length ? routines.map(routine)
        : [entry(this.ui, t, "bots-about-noroutine", { icon: I("clock"), title: "New routine", note: "What it does by itself, at a time or after an event", end: [chevron(this.ui, t)], onClick: auto({ make: bot.id }) })])))
      .when(ideas.length > 0, (el) => el.child(this.section(t, "Suggestions", [link(this.ui, t, "bots-about-ideas", hidden ? "Show" : "Hide", () => app.setShared("bots.noideas", !hidden))],
        ...(hidden ? [] : [plate(this.ui, t).children(ideas.map((one) => entry(this.ui, t, `bots-about-idea-${one.i}`, { icon: I(one.icon), title: one.name, onClick: auto({ make: bot.id, template: one.i }), tip: one.when })))]))))
      .child(this.section(t, "Computer", [], plate(this.ui, t).child(runs).child(entry(this.ui, t, "bots-about-folder", {
        icon: I("folder"), title: bot.working_directory ? folderName(bot.working_directory, user) : "A folder of its own", note: bot.working_directory ? brief(bot.working_directory, user, 34) : "Choose where it works", end: [chevron(this.ui, t)],
        tip: bot.working_directory ? tilde(bot.working_directory, user) : "Choose where it works", onClick: (_e, cx) => setFolder(host, bot, cx),
      }))));
  }
}

export class SetupPage extends Beside {
  constructor(host, ui, bot) {
    super(host, ui, bot);
    this.editing = null; // the field under the person's hands
    this.fields = {};
    for (const [key, placeholder] of [["name", "Name"], ["about", "What it is for, in a line"], ["model", "The harness's default"]]) {
      const field = this.fields[key] = ui.InputState.new({ placeholder });
      field.on("submit", (_e, cx) => this.keep(cx));
      field.on("blur", (_e, cx) => { if (this.editing === key) this.keep(cx); });
    }
  }

  edit(key, cx) {
    this.editing = key;
    this.fields[key].set_value(this.bot()?.[key] ?? "");
    this.fields[key].focus();
    cx.notify();
  }

  /** Ends the edit, and tells the daemon what is different now. */
  keep(cx) {
    const key = this.editing, bot = this.bot(), value = this.fields[key]?.value().trim();
    this.editing = null;
    cx.notify();
    if (!key || !bot || value === (bot[key] ?? "") || (key === "name" && !value)) return;
    this.update(cx, [`--${key}=${value}`], key === "model");
  }

  update(cx, args, restarts = false) {
    const { host } = this;
    host.act(cx, `bot:${this.id}`, async () => {
      await host.botd(["bot", "update", this.id, ...args]);
      if (restarts) host.store.changed.add(this.id);
      await host.overview();
    });
  }

  // Drawing

  /** A line of what can be changed: its name on the left, what it is on the right. */
  line(t, name, value) {
    const { div, h_flex } = this.ui;
    return h_flex().flex_none().min_h(42).px(12).py(6).gap(10).items_center()
      .child(div().flex_none().w(66).text_size(12.5).text_color(t.muted).child(name))
      .child(h_flex().flex_1().min_w(0).items_center().child(value));
  }

  text(t, key, value, dim = false) {
    const { div, Input } = this.ui;
    if (this.editing === key) {
      return Input.new(this.fields[key]).w_full().h(30).px(9).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground);
    }
    return div().id(`bots-about-${key}`).flex_1().min_w(0).ml(-7).px(7).py(3).rounded(8).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Click to change")
      .text_size(13).text_color(dim ? t.dim : t.foreground).on_click((_e, cx) => this.edit(key, cx)).child(value);
  }

  view(t) {
    const { div, h_flex, svg } = this.ui, { host } = this, bot = this.bot();
    if (!bot) return this.frame("bots-setup").child(div().px(11).text_size(12.5).text_color(t.dim).child("Looking…"));
    const color = colorOf(bot), user = host.app.home(), main = Boolean(bot.primary);
    const folder = pill(this.ui, t, "bots-setup-folder", {
      icon: I("folder"), label: bot.working_directory ? brief(bot.working_directory, user, 24) : "Its own folder",
      tip: bot.working_directory ? `${tilde(bot.working_directory, user)}: choose where it works` : "Choose where it works", onClick: (_e, cx) => setFolder(host, bot, cx),
    });
    const swatch = (name) => div().id(`bots-color-${name}`).size(20).rounded(10).bg(fill(name)).cursor_pointer().role("button").accessibility_label(name)
      .when(fill(name) === color, (el) => el.border_2().border_color(t.foreground)).on_click((_e, cx) => this.update(cx, ["--color", name]));
    const coding = codingLines(host, this.ui, t, "about", (name, value) => this.line(t, name, value).when(name === "Projects", (row) => row.items_start().py(10)));
    return this.frame(`bots-setup-${bot.id}`)
      .child(this.section(t, "Who it is", [], plate(this.ui, t)
        .child(this.line(t, "Name", this.text(t, "name", bot.name)))
        .child(this.line(t, "Does", this.text(t, "about", bot.about || "Say what it is for", !bot.about)))
        .child(this.line(t, "Color", h_flex().gap(8).children(COLOR_NAMES.map(swatch))))
        .child(this.line(t, "Main bot", h_flex().flex_1().min_w(0).gap(9).items_center().child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child("The one you talk to first"))
          .child(toggle(this.ui, t, "bots-about-main", main, "Main bot", (_e, cx) => setMain(host, main ? null : bot.id, cx), { color, off: host.doing.has("main") || !host.settings?.coding }))))))
      .child(this.section(t, "How it works", [], plate(this.ui, t)
        .child(this.line(t, "Asks", autonomy(host, this.ui, t, bot, "about")))
        .child(this.line(t, "Folder", folder))
        .child(this.line(t, "Runs", h_flex().min_w(0).flex_1().gap(10).items_center().child(div().flex_none().text_size(13).text_color(t.foreground).child(bot.command ? "its own command" : bot.harness))
          .when(!bot.command, (el) => el.child(this.text(t, "model", bot.model || "default model", !bot.model))))), ...this.stale(t, bot)))
      .when(coding.length > 0, (el) => el.child(this.section(t, "Coding work, for all bots", [], plate(this.ui, t).children(coding))))
      .child(h_flex().id("bots-setup-notes").flex_none().px(11).gap(7).items_center().tooltip(bot.directory).child(svg(I("file-text")).size(12).flex_none().text_color(t.dim))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`@${bot.id} · notes in ${brief(bot.directory, user, 24)}`)));
  }
}

/** Who is in a room, what each is at, and who could join. */
export class RoomPage extends Beside {
  view(t) {
    const { div, h_flex } = this.ui, { host } = this, room = host.rooms.find((one) => one.id === this.id);
    if (!room) return this.frame("bots-room").child(div().px(11).text_size(12.5).text_color(t.dim).child("Looking…"));
    const others = host.bots.filter((bot) => !room.members.includes(bot.id));
    const small = (id, icon, name, onClick, glyph = 12) => round(this.ui, t, id, icon, name, (e, cx) => { cx.stop_propagation(); onClick(cx); }, { size: 26, glyph, bare: true });
    const member = (id) => {
      const bot = host.bots.find((one) => one.id === id) ?? { id, name: `@${id}` }, word = host.status(id), stopping = host.doing.has(`stop:${id}`);
      return entry(this.ui, t, `bots-member-${id}`, {
        mark: avatar(this.ui, t, bot, word, 28, t.background), title: bot.name, note: [room.default_host === id ? "host" : "", stopping ? "stopping…" : WORDS[word]].filter(Boolean).join(" · "), noteColor: word === "blocked" ? t.blocked : t.muted,
        tip: `Open the chat with ${bot.name}`, onClick: (_e, cx) => host.go({ kind: "bot", id }, cx),
        end: [small(`bots-stop-${id}`, "mods/bots/stop.svg", "Take back what this room has queued for it and end its turn", (cx) => host.stopMember(room.id, id, cx), 10), small(`bots-leave-${id}`, I("x"), `Remove ${bot.name} from the room`, (cx) => host.member(room.id, id, false, cx))],
      });
    };
    return this.frame(`bots-room-${room.id}`)
      .child(this.section(t, "In this room", [], plate(this.ui, t).children(room.members.length ? room.members.map(member) : [div().px(12).py(13).text_size(12.5).text_color(t.muted).child("Nobody yet.")])))
      .when(others.length > 0, (el) => el.child(this.section(t, "Bring in", [], h_flex().flex_wrap().gap(6).px(4).children(others.map((bot) => pill(this.ui, t, `bots-join-${bot.id}`, { mark: avatar(this.ui, t, bot, "idle", 16), label: bot.name, tip: bot.about || `Add ${bot.name}`, onClick: (_e, cx) => host.member(room.id, bot.id, true, cx) }))))))
      .child(div().px(11).text_size(12).line_height("18px").text_color(t.muted).child(`${room.default_host ? `What mentions nobody goes to @${room.default_host}. ` : ""}Bots pass a message on up to ${room.max_hops} times, with ${room.max_replies_per_turn} replies a turn.`));
  }
}

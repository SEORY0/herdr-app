// What is beside a chat: who the bot is, where and how far it works, its
// routines and what it is at. `host` is the Bots view, `ui` is what gpui gives.

import { codingLines, setMain, worker } from "./coding.js";
import { COLOR_NAMES, avatar, brief, colorOf, dropdown, fill, flip, pill, tilde, toggle, until } from "./look.js";
import { outcome } from "./routines.js";
import { TASK_WORDS, taskColor } from "./subagents.js";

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

/** The pill that says and changes how far a bot goes. */
export function autonomy(host, ui, t, bot, where) {
  const now = AUTONOMY[bot.autonomy] ? bot.autonomy : "ask", id = `bots-autonomy-${where}`;
  // A program of the person's own brings its own options.
  const own = Boolean(bot.command);
  const trigger = pill(ui, t, id, {
    icon: "mods/workspace-chrome/circle-check.svg", label: own ? "Its own options" : AUTONOMY[now][0], more: !own,
    tip: "How far it goes before it asks you", onClick: (_e, cx) => { if (!own) flip(host.menus, id, cx); },
  });
  return dropdown(ui, t, host.menus, id, trigger, Object.entries(AUTONOMY).map(([key, [label, note]]) => (
    { key, label, note, on: key === now, pick: (cx) => setAutonomy(host, bot, key, cx) })), { width: 290 });
}

/** The names over what is beside a chat. */
export class PanelTabs {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
  }

  view(t) {
    const { div, h_flex } = this.ui, { host } = this, { app } = host;
    const at = host.at(), bot = at.kind === "bot" ? host.bots.find((one) => one.id === at.id) : null;
    const body = host.node("home-panel-body"), own = shown(body) === "home-details";
    const tab = own ? app.shared("bots.tab") ?? "about" : shown(body)?.slice(5);
    const open = (key) => {
      const mine = ["about", "memory", "library", "jobs"].includes(key);
      if (mine) app.setShared("bots.tab", key);
      const child = mine ? "home-details" : `home-${key}`;
      if (shown(body) !== child) app.run("layout.select", { stack: "home-panel-body", child });
    };
    const jobs = host.tasks.filter((task) => task.bot === bot?.id).length;
    const names = { about: "About", memory: "Memory", library: "Library", jobs: "Jobs", changes: "Changes", files: "Files" };
    const count = { memory: bot?.pending_changes ?? 0, jobs };
    return h_flex().id("bots-tabs").size_full().px(6).items_center().overflow_x_scroll().bg(t.background).border_b(1).border_color(t.border).role("tab_list")
      .children(Object.entries(names).map(([key, name]) => h_flex().id(`bots-beside-${key}`).flex_none().h(26).px(8).gap(5).items_center().rounded(7).role("tab").text_size(12)
        .text_color(tab === key ? t.foreground : t.muted).when(tab === key, (el) => el.bg(t.selected).font_medium())
        .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => open(key))
        .child(name)
        .when(count[key] > 0, (el) => el.child(div().text_size(10.5).text_color(t.accent).child(String(count[key]))))));
  }
}
const shown = (stack) => stack?.active ?? stack?.children?.[0]?.id ?? null;

export class AboutPage {
  constructor(host, ui, bot) {
    this.host = host;
    this.ui = ui;
    this.id = bot;
    this.editing = null; // the field under the person's hands
    this.fields = {};
    for (const [key, placeholder] of [["name", "Name"], ["about", "What it is for, in a line"], ["model", "The harness's default"]]) {
      const field = this.fields[key] = ui.InputState.new({ placeholder });
      field.on("submit", (_e, cx) => this.keep(cx));
      field.on("blur", (_e, cx) => { if (this.editing === key) this.keep(cx); });
    }
  }

  // All it shows is in the look that the parts share.
  async load() {}

  bot() { return this.host.bots.find((one) => one.id === this.id) ?? null; }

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

  restart(cx) {
    const { host } = this;
    host.act(cx, `start:${this.id}`, async () => {
      await host.botd(["bot", "start", this.id, "--restart"], { timeout: 60000 });
      host.store.changed.delete(this.id);
    });
  }

  // Drawing

  section(t, title, ...children) {
    return this.ui.v_flex().flex_none().gap(8).child(this.ui.div().text_size(11.5).font_medium().text_color(t.dim).child(title)).children(children);
  }

  /** A line of what can be changed: its name on the left, what it is on the right. */
  line(t, name, value) {
    const { div, h_flex } = this.ui;
    return h_flex().flex_none().min_h(28).gap(10).items_center()
      .child(div().flex_none().w(62).text_size(12).text_color(t.dim).child(name))
      .child(h_flex().flex_1().min_w(0).items_center().child(value));
  }

  text(t, key, value, { size = 12.5, center = false, dim = false } = {}) {
    const { div, Input } = this.ui;
    if (this.editing === key) {
      return Input.new(this.fields[key]).w_full().h(30).px(9).rounded(8).border_1().border_color(t.accent).bg(t.background).text_size(12.5).text_color(t.foreground);
    }
    return div().id(`bots-about-${key}`).min_w(0).max_w_full().px(7).py(3).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Click to change")
      .text_size(size).text_color(dim ? t.dim : t.foreground).when(center, (el) => el.text_center()).when(!center, (el) => el.ml(-7).truncate())
      .on_click((_e, cx) => this.edit(key, cx)).child(value);
  }

  view(t) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, { app } = host;
    const bot = this.bot();
    if (!bot) return v_flex().flex_1().p(16).child(div().text_size(12.5).text_color(t.dim).child("Looking…"));
    const word = host.status(bot.id), color = colorOf(bot), user = app.home();
    const routines = host.routines.filter((one) => one.bot === bot.id && one.state !== "proposed"), jobs = host.tasks.filter((one) => one.bot === bot.id);
    const quiet = (text) => div().text_size(12).text_color(t.dim).child(text);
    const running = Boolean(host.terminal(bot.id)), restarting = host.doing.has(`start:${bot.id}`);
    const folder = pill(this.ui, t, "bots-about-folder", {
      icon: "mods/workspace-chrome/folder.svg", label: bot.working_directory ? brief(bot.working_directory, user, 26) : "Its own folder",
      tip: bot.working_directory ? `${tilde(bot.working_directory, user)}: choose where it works` : "Choose where it works",
      onClick: (_e, cx) => host.act(cx, `bot:${bot.id}`, async () => {
        const path = await app.pickFolder({ prompt: "Work here" });
        if (!path) return;
        await host.botd(["bot", "update", bot.id, "--cwd", path]);
        host.store.changed.add(bot.id);
        await host.overview();
      }),
    });
    const swatch = (name) => div().id(`bots-color-${name}`).size(18).rounded(9).bg(fill(name)).cursor_pointer().role("button").accessibility_label(name)
      .when(fill(name) === color, (el) => el.border_2().border_color(t.foreground)).on_click((_e, cx) => this.update(cx, ["--color", name]));
    const routine = (one) => h_flex().id(`bots-about-routine-${one.id}`).flex_none().gap(9).items_center()
      .child(v_flex().id(`bots-about-open-${one.id}`).flex_1().min_w(0).px(7).py(3).ml(-7).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => host.go({ kind: "page", id: "automations", open: one.id }, cx))
        .child(div().truncate().text_size(12.5).text_color(t.foreground).child(one.name))
        .child(div().truncate().text_size(11).text_color(one.last_run?.state === "failed" ? t.blocked : t.dim)
          .child([one.when, one.state === "paused" ? "off" : one.next_at ? until(one.next_at) : "", one.last_run ? outcome(one.last_run) : ""].filter(Boolean).join(" · "))))
      .child(toggle(this.ui, t, `bots-about-switch-${one.id}`, one.state !== "paused", one.name, (_e, cx) => host.act(cx, `routine:${one.id}`, async () => {
        await host.botd(["routine", one.state === "paused" ? "resume" : "pause", one.id]);
        await host.overview();
      }), { color, off: host.doing.has(`routine:${one.id}`) }));
    const job = (task) => h_flex().id(`bots-about-job-${task.id}`).flex_none().gap(8).items_center()
      .child(host.dot(t, taskColor(task.state)))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(task.title))
      .child(div().flex_none().text_size(11).text_color(task.state === "blocked" ? t.blocked : t.dim).child([...(task.coding ? [worker(host, task)] : []), TASK_WORDS[task.state] ?? task.state].join(" · ")));
    const main = Boolean(bot.primary);
    return v_flex().id(`bots-about-${bot.id}`).flex_1().min_h(0).overflow_y_scroll().p(18).gap(22)
      .child(v_flex().flex_none().items_center().gap(6)
        .child(avatar(this.ui, t, bot, word, 84, t.background))
        .child(div().h(4))
        .child(this.text(t, "name", bot.name, { size: 16, center: true }))
        .child(div().text_size(11.5).text_color(word === "blocked" ? t.blocked : t.dim).child(`@${bot.id} · ${WORDS[word]}`))
        .child(this.text(t, "about", bot.about || "Say what it is for", { center: true, dim: !bot.about })))
      .child(this.section(t, "How it works",
        this.line(t, "Asks", autonomy(host, this.ui, t, bot, "about")),
        this.line(t, "Folder", folder),
        this.line(t, "Model", h_flex().min_w(0).flex_1().gap(4).items_center().child(div().flex_none().text_size(12.5).text_color(t.muted).child(bot.harness))
          .when(!bot.command, (el) => el.child(this.text(t, "model", bot.model || "default", { dim: !bot.model }).when(this.editing !== "model", (inner) => inner.ml(0))))),
        this.line(t, "Color", h_flex().gap(8).children(COLOR_NAMES.map(swatch))),
        this.line(t, "Main bot", h_flex().flex_1().min_w(0).gap(9).items_center()
          .child(toggle(this.ui, t, "bots-about-main", main, "Main bot", (_e, cx) => setMain(host, main ? null : bot.id, cx), { color, off: host.doing.has("main") || !host.settings?.coding }))
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child(main ? "You talk to it first" : "The one you talk to first"))),
        ...(running && host.store.changed.has(bot.id) ? [h_flex().flex_none().gap(8).items_center().p(9).rounded(9).bg(t.raised)
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted).child("What you changed counts from its next start on."))
          .child(host.button(t, "bots-about-restart", restarting ? "Starting…" : "Restart", (_e, cx) => this.restart(cx), { off: restarting }))] : [])))
      .child(this.section(t, "Routines", ...(routines.length ? routines.map(routine) : [quiet("What it does by itself, at a time or after an event.")]),
        h_flex().child(host.chip(t, "bots-about-new-routine", "New routine", (_e, cx) => host.go({ kind: "page", id: "automations", make: bot.id }, cx)))))
      .when(jobs.length > 0, (el) => el.child(this.section(t, "Under way", ...jobs.map(job))))
      .when(main, (el) => el.child(this.section(t, "Coding work", quiet("What it hands over instead of doing it itself. The same for all bots."),
        ...codingLines(host, this.ui, t, "about", (name, value) => this.line(t, name, value).when(name === "Projects", (row) => row.items_start())))))
      .child(h_flex().flex_none().gap(6).items_center().child(svg("mods/workspace-chrome/file-text.svg").size(12).flex_none().text_color(t.dim))
        .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).tooltip(bot.directory).child(`Its notes are in ${brief(bot.directory, user)}`)));
  }
}

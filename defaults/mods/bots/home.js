// The first page: what should be done next, what waits for the person, what is
// under way, and what was done meanwhile. `host` is the Bots view, `ui` is what
// gpui gives.

import { logo, mainBot, setMain, worker } from "./coding.js";
import { ago, avatar, desk, dropdown, flip, folderName, pill, tilde, until } from "./look.js";
import { outcome } from "./routines.js";
import { subjectName } from "./memory.js";
import { taskColor, TASK_WORDS } from "./subagents.js";

const SHOWN = 12;

/** A branch for a job, from its first words. */
export function branchFor(text, salt = Math.random().toString(36).slice(2, 6)) {
  const words = text.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
  const name = words.slice(0, 5).join("-").slice(0, 40).replace(/-+$/, "");
  return `${name || "job"}-${salt}`;
}

/** What only the person can decide, bots and agents that wait in their terminal first. */
export function needs({ waiting = [], bots = [], agents = [], status }) {
  const asked = bots.filter((bot) => status(bot.id) === "blocked").map((bot) => ({ kind: "terminal", bot: bot.id, id: `terminal:${bot.id}`, title: "Asks something in its terminal", text: "" }));
  const others = agents.filter((agent) => agent.status === "blocked")
    .map((agent) => ({ kind: "agent", id: agent.address, title: agent.title, who: agent.program?.name ?? "An agent", where: agent.space_name, text: "" }));
  return [...asked, ...others, ...waiting];
}

/** What was done, in a line. */
export function deed(one) {
  if (one.kind === "change") return `Changed ${subjectName(one.title ?? "")}`;
  if (one.kind === "outgoing") return `Posted in ${one.title}`;
  const title = one.title ?? "A routine that is gone";
  return one.state === "failed" ? `${title} failed` : one.nothing_new ? `${title}: nothing new` : title;
}

export class HomePage {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
    this.done = null; // { activity, done, failed, more }
    this.error = null;
    this.said = null; // what became of the last job: { text, bad }
    this.limit = SHOWN;
    this.open = new Set();
    this.job = ui.TextareaState.new({ placeholder: "What should be done?" });
    this.job.set_auto_grow(3, 14);
    this.job.on("change", (_e, cx) => cx.notify());
    this.job.on("submit", (e, cx) => { if (e.secondary) this.start(cx); });
  }

  focus() { this.job.focus(); }

  /** The programs a job can be given to, besides bots. */
  get agents() { return this.host.agents.filter((agent) => agent.installed); }

  async load() {
    try {
      this.done = await this.host.botd(["activity", "--limit", String(this.limit)]);
      this.error = null;
    } catch (e) {
      this.error = e.code === "missing" ? null : e.message;
    }
  }

  // Who does it, and where

  /** The bot or program that gets the job: what was chosen last, as long as it is there, or the main bot. */
  who() {
    const { bots, app } = this.host, last = app.shared("bots.who") ?? {};
    const bot = bots.find((one) => one.id === last.bot), agent = this.agents.find((one) => one.key === last.agent);
    if (bot) return { bot };
    if (agent) return { agent };
    return bots[0] ? { bot: bots[0] } : this.agents[0] ? { agent: this.agents[0] } : {};
  }

  /** Where a program works: the shown space's folder until the person chose another. */
  where() {
    const { app } = this.host, chosen = app.shared("bots.where"), active = app.spaces().find((s) => s.active && !s.machine);
    return chosen || app.focused()?.cwd && !app.focused()?.terminal?.includes("/") && app.focused().cwd || active?.folder || app.home();
  }

  start(cx) {
    const text = this.job.value().trim(), { bot, agent } = this.who(), { host } = this, { app } = host;
    if (!text || host.doing.has("job")) return;
    this.said = null;
    if (bot) {
      return host.act(cx, "job", async (cx) => {
        const id = `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
        // A lone "-" would mean standard input.
        await host.botd(["send", bot.id, "--client-id", id, "--", text === "-" ? "- " : text]);
        this.job.set_value("");
        host.go({ kind: "bot", id: bot.id }, cx);
      });
    }
    if (!agent) return;
    const folder = this.where();
    if (app.shared("bots.apart")) {
      app.openOverlay({ mod: "worktree", kind: "dialog", width: 440, height: 260,
        props: { action: "new", folder, machine: null, branch: branchFor(text), argv: agent.run, task: text, focus: false } });
    } else {
      // Beside what is there for that folder, or in a space of its own.
      const space = app.spaces().find((s) => !s.machine && s.folder === folder);
      app.run(space ? "tab.new" : "space.new", { ...(space ? { space: space.id } : {}), folder, argv: agent.run, task: text, focus: false });
      this.said = { text: `${agent.name} is on it in ${folderName(folder, app.home())}. You find it under Agents.` };
    }
    this.job.set_value("");
    cx.notify();
  }

  // Drawing

  mark(agent, size) { return logo(this.ui, agent, size); }

  pickers(t) {
    const { host, ui } = this, { app } = host, { bot, agent } = this.who(), user = app.home(), folder = this.where();
    const choose = (value) => () => app.setShared("bots.who", value);
    const people = [
      ...(host.bots.length ? [{ heading: "Bots, which keep at it" }] : []),
      ...host.bots.map((one) => ({ key: `bot-${one.id}`, label: one.name, note: one.about || (one.primary ? "Your main bot" : ""), on: bot?.id === one.id, mark: avatar(ui, t, one, host.status(one.id), 22, t.popover), pick: choose({ bot: one.id }) })),
      ...(this.agents.length ? [{ heading: "Agents, for one job in a tab" }] : []),
      ...this.agents.map((one) => ({ key: `agent-${one.key}`, label: one.name, on: agent?.key === one.key, mark: this.mark(one), pick: choose({ agent: one.key }) })),
      { heading: "" },
      { key: "new", label: "New bot…", icon: "mods/workspace-chrome/plus.svg", pick: (cx) => host.go({ kind: "page", id: "new-bot" }, cx) },
    ];
    const who = dropdown(ui, t, host.menus, "bots-who", pill(ui, t, "bots-who", {
      mark: bot ? avatar(ui, t, bot, "idle", 16) : agent ? this.mark(agent, 13) : null, label: bot?.name ?? agent?.name ?? "Nobody yet", more: true,
      tip: "Who does it", onClick: (_e, cx) => flip(host.menus, "bots-who", cx),
    }), people, { width: 270 });
    if (bot) {
      const place = bot.working_directory;
      return [who, ...(place ? [pill(ui, t, "bots-home-place", { icon: "mods/workspace-chrome/folder.svg", label: folderName(place, user), tip: `${bot.name} works in ${tilde(place, user)}`, onClick: (_e, cx) => host.see(bot.id, "about", cx) })] : [])];
    }
    const folders = [...new Set(app.spaces().filter((s) => !s.machine && s.folder).map((s) => s.folder))];
    const places = dropdown(ui, t, host.menus, "bots-where", pill(ui, t, "bots-where", {
      icon: "mods/workspace-chrome/folder.svg", label: folderName(folder, user), more: true, tip: tilde(folder, user), onClick: (_e, cx) => flip(host.menus, "bots-where", cx),
    }), [
      ...folders.map((path) => ({ key: path, label: folderName(path, user), note: folderName(path, user) === tilde(path, user) ? "" : tilde(path, user), on: path === folder, icon: "mods/workspace-chrome/folder.svg", pick: () => app.setShared("bots.where", path) })),
      { key: "other", label: "Another folder…", icon: "mods/workspace-chrome/folder-plus.svg", pick: (cx) => cx.spawn(async () => {
        const path = await app.pickFolder({ prompt: "Work here" });
        if (path) app.setShared("bots.where", path);
      }) },
    ], { width: 300 });
    const apart = Boolean(app.shared("bots.apart"));
    return [who, places, pill(ui, t, "bots-apart", {
      icon: "mods/workspace-chrome/git-branch.svg", label: "Own worktree", on: apart, tip: "Work on a branch in a checkout of its own, so that nothing gets in your way", onClick: () => app.setShared("bots.apart", !apart),
    })];
  }

  section(t, title, n, children) {
    const { div, h_flex, v_flex } = this.ui;
    return v_flex().flex_none().w_full().max_w(780).gap(8)
      .child(h_flex().px(4).gap(7).items_center().child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
        .when(n > 0, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(String(n)))))
      .children(children);
  }

  face(t, id, size = 26) {
    const bot = this.host.bots.find((one) => one.id === id);
    return avatar(this.ui, t, bot ?? { id }, bot ? this.host.status(id) : "off", size, t.surface);
  }

  /** Something that waits: who wants what, and the answers there are. */
  need(t, one) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this;
    const name = host.bots.find((bot) => bot.id === one.bot)?.name ?? one.who ?? one.bot ?? "", job = host.tasks.find((task) => task.id === one.id);
    const says = {
      change: [`${name} wants to change ${subjectName(one.title ?? "")}`, one.text],
      routine: [`${name} suggests a routine: ${one.title}`, `${one.when} · ${one.text}`],
      outgoing: [one.state === "waiting" ? `${name} wants to post in ${one.title}` : `A post of ${name} did not reach ${one.title}`, one.text],
      task: [job?.coding ? `${worker(host, job)} needs you for ${name}` : `A subagent of ${name} needs you`, one.title],
      terminal: [`${name} needs you`, one.title],
      agent: [`${name} needs you`, [one.title, one.where].filter(Boolean).join(" · ")],
    }[one.kind] ?? [name, one.title];
    const id = one.id, busy = host.doing.has(`need:${id}`);
    const tell = (args) => (_e, cx) => host.act(cx, `need:${id}`, async () => { await host.botd(args); await host.overview(); });
    const button = (key, label, onClick, primary = false) => host.button(t, `bots-need-${key}-${id}`, label, onClick, { primary, off: busy });
    const answers = {
      change: () => [button("look", "Look", (_e, cx) => host.see(one.bot, "memory", cx)), button("yes", "Allow", tell(["change", "approve", one.bot, id]), true)],
      routine: () => [button("look", "Look", (_e, cx) => host.go({ kind: "page", id: "automations" }, cx)), button("yes", "Turn on", tell(["routine", "approve", id]), true)],
      outgoing: () => [button("look", "Look", (_e, cx) => host.go({ kind: "bot", id: one.bot }, cx))],
      task: () => [button("open", "Open", () => host.openTerminal(one.terminal ?? host.taskTerminal(id)?.address), true)],
      terminal: () => [button("open", "Open", () => host.openTerminal(host.terminal(one.bot)?.address), true)],
      agent: () => [button("open", "Open", () => host.openTerminal(id), true)],
    }[one.kind]?.() ?? [];
    return h_flex().id(`bots-need-${id}`).flex_none().px(13).py(10).gap(12).items_center().rounded(12).bg(t.surface).border_1().border_color(t.border)
      .child(one.bot ? this.face(t, one.bot) : h_flex().size(26).flex_none().items_center().justify_center().rounded(8).bg(t.raised).child(svg("mods/workspace-chrome/terminal.svg").size(14).text_color(t.blocked)))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12.5).font_medium().text_color(t.foreground).child(says[0]))
        .when(Boolean(says[1]), (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(says[1]))))
      .when(Boolean(one.at), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(ago(one.at))))
      .child(h_flex().flex_none().gap(6).children(answers));
  }

  /** Something that goes on by itself. */
  going(t) {
    const { div, h_flex } = this.ui, { host } = this;
    const row = (id, face, title, note, onClick, end) => h_flex().id(id).flex_none().h(38).px(13).gap(12).items_center().rounded(10).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick)
      .child(face).child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(title))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(note)).children(end ? [end] : []);
    const tasks = host.tasks.filter((task) => task.state !== "blocked"), runs = host.routines.filter((one) => ["due", "queued", "running"].includes(one.last_run?.state) && !tasks.some((task) => task.run && task.run === one.last_run?.id));
    const busy = host.bots.filter((bot) => host.status(bot.id) === "working" && !runs.some((one) => one.bot === bot.id));
    const waits = host.bots.filter((bot) => (bot.queue?.queued ?? 0) > 0 && !busy.includes(bot)), agents = host.others().filter((one) => one.status === "working");
    return [
      ...busy.map((bot) => row(`bots-going-${bot.id}`, this.face(t, bot.id, 22), bot.last?.from === "user" ? bot.last.text : `${bot.name} is working`, bot.name, (_e, cx) => host.go({ kind: "bot", id: bot.id }, cx))),
      ...waits.map((bot) => row(`bots-waits-${bot.id}`, this.face(t, bot.id, 22), `${bot.queue.queued} ${bot.queue.queued === 1 ? "message waits" : "messages wait"} for ${bot.name}`, "waiting", (_e, cx) => host.go({ kind: "bot", id: bot.id }, cx))),
      ...runs.map((one) => row(`bots-going-${one.id}`, this.face(t, one.bot, 22), one.name, outcome(one.last_run), (_e, cx) => host.go({ kind: "page", id: "automations", open: one.id }, cx))),
      ...tasks.map((task) => row(`bots-going-${task.id}`, this.face(t, task.bot, 22), task.title, [...(task.coding ? [worker(host, task)] : []), TASK_WORDS[task.state] ?? task.state].join(" · "), (_e, cx) => host.see(task.bot, "jobs", cx), host.dot(t, taskColor(task.state)))),
      ...agents.map((one) => row(`bots-going-${one.address}`, h_flex().size(22).flex_none().items_center().justify_center().rounded(7).bg(t.raised).children(one.program?.icon ? [this.mark(one.program, 13)] : []),
        one.title || (one.program?.name ?? "An agent"), one.space_name, () => host.openTerminal(one.address))),
    ];
  }

  /** Something that was done. */
  past(t, one) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this;
    const bad = one.state === "failed", title = deed(one);
    const open = (_e, cx) => {
      if (one.kind === "run") return host.go({ kind: "page", id: "automations", open: one.routine }, cx);
      if (one.kind === "outgoing") return host.go({ kind: "bot", id: one.bot }, cx);
      host.see(one.bot, one.kind === "task" ? "jobs" : "memory", cx);
    };
    return h_flex().id(`bots-past-${one.id}`).flex_none().px(13).py(8).gap(12).items_center().rounded(10).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(open)
      .child(this.face(t, one.bot, 22))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12.5).text_color(t.foreground).child(title))
        .when(Boolean(one.text), (el) => el.child(div().truncate().text_size(11.5).text_color(bad ? t.blocked : t.dim).child(one.text))))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(one.at)))
      .child(svg(`mods/workspace-chrome/${bad ? "x" : "check"}.svg`).size(13).flex_none().text_color(bad ? t.blocked : t.done));
  }

  /** Whom to talk to first, until the person said so or does not want one. */
  main(t) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, { app } = host;
    if (!host.settings?.coding || mainBot(host) || app.shared("bots.nomain")) return [];
    const make = (_e, cx) => host.go({ kind: "page", id: "new-bot", main: true }, cx), busy = host.doing.has("main");
    return [v_flex().id("bots-main").flex_none().w_full().max_w(780).p(16).gap(12).rounded(14).bg(t.surface).border_1().border_color(t.border)
      .child(h_flex().gap(14).items_start().child(avatar(this.ui, t, { id: "assistant" }, "idle", 44, t.surface))
        .child(v_flex().flex_1().min_w(0).gap(3).child(div().text_size(13.5).font_semibold().text_color(t.foreground).child(host.bots.length ? "Choose your main bot" : "Begin with a main bot"))
          .child(div().text_size(12).line_height("18px").text_color(t.muted).child("The one you talk to first. It knows your other bots and asks them, hands coding work to the agent you choose, and puts together for you what comes back.")))
        .child(h_flex().id("bots-main-later").flex_none().size(22).rounded(6).items_center().justify_center().text_color(t.dim).cursor_pointer().role("button").accessibility_label("Not now").tooltip("Not now")
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => app.setShared("bots.nomain", true)).child(svg("mods/workspace-chrome/x.svg").size(12))))
      .child(h_flex().flex_wrap().gap(7).items_center()
        .children(host.bots.map((bot) => pill(this.ui, t, `bots-main-${bot.id}`, { mark: avatar(this.ui, t, bot, "idle", 16), label: bot.name, tip: bot.about || `Make ${bot.name} your main bot`, onClick: (_e, cx) => { if (!busy) setMain(host, bot.id, cx); } })))
        .child(host.button(t, "bots-main-new", host.bots.length ? "A new one" : "Create it", make, { primary: !host.bots.length })))];
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    const { bot, agent } = this.who(), text = this.job.value().trim(), busy = host.doing.has("job"), waiting = host.needs();
    const going = this.going(t), past = this.done?.activity ?? [];
    const next = host.routines.filter((one) => one.state !== "paused" && one.state !== "proposed" && one.next_at).sort((a, b) => a.next_at.localeCompare(b.next_at)).slice(0, 3);
    const strip = host.strip(t, "bots-home-trouble"), wrong = ["missing", "outdated", "error"].includes(host.daemon.state);
    const quiet = (words) => div().px(4).text_size(12).text_color(t.dim).child(words);
    return v_flex().id("bots-home").flex_1().min_h(0).overflow_y_scroll().items_center().px(24).pb(40).gap(28)
      .child(div().flex_none().h(past.length || waiting.length ? 40 : 110))
      .child(v_flex().flex_none().w_full().max_w(780).gap(14)
        .child(div().px(4).text_size(22).font_semibold().text_color(t.foreground).child(this.greeting(waiting.length)))
        .child(desk(this.ui, t, {
          id: "bots-job", state: this.job, off: busy || !text || (!bot && !agent), busy: busy ? "Sending…" : "", hint: `${host.sendKey()} starts it`, label: "Start", left: this.pickers(t), onSend: (_e, cx) => this.start(cx),
        }))
        .when(Boolean(this.said), (el) => el.child(quiet(this.said?.text ?? ""))))
      .children(strip ? [strip.w_full().max_w(780)] : [])
      .children(this.main(t))
      .children(waiting.length ? [this.section(t, "Needs you", waiting.length, waiting.map((one) => this.need(t, one)))] : [])
      .children(going.length ? [this.section(t, "Under way", going.length, [v_flex().children(going)])] : [])
      .children(next.length ? [this.section(t, "Next", 0, [h_flex().gap(8).flex_wrap().children(next.map((one) => h_flex().id(`bots-next-${one.id}`).flex_none().max_w(360).h(34).px(11).gap(9).items_center().rounded(10).bg(t.surface)
        .border_1().border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => host.go({ kind: "page", id: "automations", open: one.id }, cx))
        .child(this.face(t, one.bot, 18)).child(div().min_w(0).truncate().text_size(12).text_color(t.foreground).child(one.name)).child(div().flex_none().text_size(11.5).text_color(t.dim).child(until(one.next_at)))))])] : [])
      .children(past.length ? [this.section(t, "Done", 0, [v_flex().children(past.map((one) => this.past(t, one))),
        ...(this.done.more ? [h_flex().px(4).child(host.chip(t, "bots-past-more", "Show older", (_e, cx) => { this.limit += 30; cx.spawn(async (cx) => { await this.load(); cx.notify(); }); }))] : [])])] : [])
      .children(this.error && !wrong ? [quiet(`Couldn't load what was done: ${this.error}`)] : []);
  }

  greeting(waiting) {
    if (waiting) return waiting === 1 ? "One thing needs you" : `${waiting} things need you`;
    const hour = new Date().getHours();
    return hour < 5 || hour >= 22 ? "The herd keeps watch" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  }
}

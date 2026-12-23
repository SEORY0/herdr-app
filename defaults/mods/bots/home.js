// The first page: what should be done next, what waits for the person, what is
// under way, and what was done meanwhile. `host` is the Bots view, `ui` is what
// gpui gives.

import { logo, mainBot, setMain, worker } from "./coding.js";
import { WIDE, ago, avatar, card, desk, dropdown, entry, flip, folderName, label, link, lit, pill, plate, round, tilde, unbreak, until } from "./look.js";
import { oneLine, outcome } from "./routines.js";
import { subjectName } from "./memory.js";
import { taskColor, TASK_WORDS } from "./subagents.js";

const SHOWN = 12;
const I = (name) => `mods/workspace-chrome/${name}.svg`;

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
    this.job.set_auto_grow(2, 14);
    this.job.on("change", (_e, cx) => cx.notify());
    // As in a chat: Enter hands it over, and with Shift it breaks the line.
    this.job.on("submit", (e, cx) => {
      if (e.shift) return;
      unbreak(this.job);
      this.start(cx);
    });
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
    if (!text) return;
    this.said = null;
    if (bot) {
      const at = { kind: "bot", id: bot.id };
      this.job.set_value("");
      host.go(at, cx);
      return host.post(at, text, cx);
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
      { key: "new", label: "New bot…", icon: I("plus"), pick: (cx) => host.go({ kind: "page", id: "new-bot" }, cx) },
    ];
    const who = dropdown(ui, t, host.menus, "bots-who", pill(ui, t, "bots-who", {
      mark: bot ? avatar(ui, t, bot, "idle", 16) : agent ? this.mark(agent, 13) : null, label: bot?.name ?? agent?.name ?? "Nobody yet", more: true,
      tip: "Who does it", onClick: (_e, cx) => flip(host.menus, "bots-who", cx),
    }), people, { width: 270 });
    if (bot) {
      const place = bot.working_directory;
      return [who, ...(place ? [pill(ui, t, "bots-home-place", { icon: I("folder"), label: folderName(place, user), tip: `${bot.name} works in ${tilde(place, user)}`, onClick: (_e, cx) => host.see(bot.id, "about", cx) })] : [])];
    }
    const folders = [...new Set(app.spaces().filter((s) => !s.machine && s.folder).map((s) => s.folder))];
    const places = dropdown(ui, t, host.menus, "bots-where", pill(ui, t, "bots-where", {
      icon: I("folder"), label: folderName(folder, user), more: true, tip: tilde(folder, user), onClick: (_e, cx) => flip(host.menus, "bots-where", cx),
    }), [
      ...folders.map((path) => ({ key: path, label: folderName(path, user), note: folderName(path, user) === tilde(path, user) ? "" : tilde(path, user), on: path === folder, icon: I("folder"), pick: () => app.setShared("bots.where", path) })),
      { key: "other", label: "Another folder…", icon: I("folder-plus"), pick: (cx) => cx.spawn(async () => {
        const path = await app.pickFolder({ prompt: "Work here" });
        if (path) app.setShared("bots.where", path);
      }) },
    ], { width: 300 });
    const apart = Boolean(app.shared("bots.apart"));
    return [who, places, pill(ui, t, "bots-apart", {
      icon: I("git-branch"), label: "Own worktree", on: apart, tip: "Work on a branch in a checkout of its own, so that nothing gets in your way", onClick: () => app.setShared("bots.apart", !apart),
    })];
  }

  section(t, title, n, ...children) {
    return this.ui.v_flex().flex_none().w_full().max_w(WIDE).gap(8).child(label(this.ui, t, n ? `${title} · ${n}` : title)).children(children);
  }

  face(t, id, size = 28) {
    const bot = this.host.bots.find((one) => one.id === id);
    return avatar(this.ui, t, bot ?? { id }, bot ? this.host.status(id) : "off", size, card(t));
  }

  /** The mark of a program that is no bot, or of a terminal nothing is known of. */
  sign(t, program) {
    const { h_flex, svg } = this.ui;
    return h_flex().size(28).flex_none().items_center().justify_center().rounded(14).bg(lit(t)).child(program?.icon ? this.mark(program, 15) : svg(I("terminal")).size(14).text_color(t.muted));
  }

  /** What a line says at its end, in few letters. */
  aside(t, text) { return this.ui.div().flex_none().max_w(220).truncate().text_size(12).text_color(t.muted).child(text); }

  /** Something that waits: who wants what, and the answers there are. */
  need(t, one) {
    const { h_flex } = this.ui, { host } = this;
    const name = host.bots.find((bot) => bot.id === one.bot)?.name ?? one.who ?? one.bot ?? "", job = host.tasks.find((task) => task.id === one.id);
    const says = {
      change: [`${name} wants to change ${subjectName(one.title ?? "")}`, one.text],
      routine: [`${name} suggests a routine: ${one.title}`, `${one.when} · ${one.text}`],
      outgoing: [one.state === "waiting" ? `${name} wants to post in ${one.title}` : `A post of ${name} did not reach ${one.title}`, one.text],
      choice: [`${name} asks`, one.text],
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
      choice: () => [button("answer", "Answer", (_e, cx) => host.go({ kind: "bot", id: one.bot, asked: id }, cx), true)],
      task: () => [button("open", "Open", () => host.openTerminal(one.terminal ?? host.taskTerminal(id)?.address), true)],
      terminal: () => [button("open", "Open", () => host.openTerminal(host.terminal(one.bot)?.address), true)],
      agent: () => [button("open", "Open", () => host.openTerminal(id), true)],
    }[one.kind]?.() ?? [];
    return entry(this.ui, t, `bots-need-${id}`, {
      mark: one.bot ? this.face(t, one.bot) : this.sign(t), title: says[0], note: says[1],
      end: [...(one.at ? [this.aside(t, ago(one.at))] : []), h_flex().flex_none().gap(6).children(answers)],
    });
  }

  /** Something that goes on by itself. What works in a terminal is watched there. */
  going(t) {
    const { host } = this;
    const row = (id, mark, title, note, onClick, end = []) => entry(this.ui, t, id, { mark, title, onClick, end: [this.aside(t, note), ...end] });
    const tasks = host.tasks.filter((task) => task.state !== "blocked"), runs = host.routines.filter((one) => ["due", "queued", "running"].includes(one.last_run?.state) && !tasks.some((task) => task.run && task.run === one.last_run?.id));
    const busy = host.bots.filter((bot) => host.status(bot.id) === "working" && !runs.some((one) => one.bot === bot.id));
    const waits = host.bots.filter((bot) => (bot.queue?.queued ?? 0) > 0 && !busy.includes(bot)), agents = host.others().filter((one) => one.status === "working");
    return [
      ...busy.map((bot) => row(`bots-going-${bot.id}`, this.face(t, bot.id), bot.last?.from === "user" ? bot.last.text : `${bot.name} is working`, bot.name, (_e, cx) => host.go({ kind: "bot", id: bot.id }, cx))),
      ...waits.map((bot) => row(`bots-waits-${bot.id}`, this.face(t, bot.id), `${bot.queue.queued} ${bot.queue.queued === 1 ? "message waits" : "messages wait"} for ${bot.name}`, "waiting", (_e, cx) => host.go({ kind: "bot", id: bot.id }, cx))),
      ...runs.map((one) => row(`bots-going-${one.id}`, this.face(t, one.bot), one.name, outcome(one.last_run), (_e, cx) => host.go({ kind: "page", id: "automations", open: one.id }, cx))),
      ...tasks.map((task) => row(`bots-going-${task.id}`, this.face(t, task.bot), task.title, [worker(host, task), TASK_WORDS[task.state] ?? task.state].join(" · "), () => host.watch(task.bot, task.id), [host.dot(t, taskColor(task.state))])),
      ...agents.map((one) => row(`bots-going-${one.address}`, this.sign(t, one.program), one.title || (one.program?.name ?? "An agent"), one.space_name, () => host.openTerminal(one.address), [host.dot(t, "working")])),
    ];
  }

  /** Something that was done. */
  past(t, one) {
    const { svg } = this.ui, { host } = this, bad = one.state === "failed";
    const open = (_e, cx) => {
      if (one.kind === "run") return host.go({ kind: "page", id: "automations", open: one.routine }, cx);
      if (one.kind === "outgoing") return host.go({ kind: "bot", id: one.bot }, cx);
      host.see(one.bot, one.kind === "task" ? "jobs" : "memory", cx);
    };
    return entry(this.ui, t, `bots-past-${one.id}`, {
      mark: this.face(t, one.bot), title: deed(one), note: oneLine(one.text), noteColor: bad ? t.blocked : t.muted, onClick: open,
      end: [this.aside(t, ago(one.at)), svg(I(bad ? "x" : "check")).size(14).flex_none().text_color(bad ? t.blocked : t.done)],
    });
  }

  /** Whom to talk to first, until the person said so or does not want one. */
  main(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { app } = host;
    if (!host.settings?.coding || mainBot(host) || app.shared("bots.nomain")) return [];
    const make = (_e, cx) => host.go({ kind: "page", id: "new-bot", main: true }, cx), busy = host.doing.has("main");
    return [plate(this.ui, t).id("bots-main").max_w(WIDE).p(14).gap(12)
      .child(h_flex().gap(14).items_start().child(avatar(this.ui, t, { id: "assistant" }, "idle", 44, card(t)))
        .child(v_flex().flex_1().min_w(0).gap(3).child(div().text_size(14).font_semibold().text_color(t.foreground).child(host.bots.length ? "Choose your main bot" : "Begin with a main bot"))
          .child(div().text_size(12.5).line_height("19px").text_color(t.muted).child("The one you talk to first. It knows your other bots and asks them, hands coding work to the agent you choose, and puts together for you what comes back.")))
        .child(round(this.ui, t, "bots-main-later", I("x"), "Not now", () => app.setShared("bots.nomain", true), { size: 24, glyph: 12, bare: true })))
      .child(h_flex().flex_wrap().gap(7).items_center()
        .children(host.bots.map((bot) => pill(this.ui, t, `bots-main-${bot.id}`, { mark: avatar(this.ui, t, bot, "idle", 16), label: bot.name, tip: bot.about || `Make ${bot.name} your main bot`, onClick: (_e, cx) => { if (!busy) setMain(host, bot.id, cx); } })))
        .child(host.button(t, "bots-main-new", host.bots.length ? "A new one" : "Create it", make, { primary: !host.bots.length })))];
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    const { bot, agent } = this.who(), text = this.job.value().trim(), waiting = host.needs();
    const going = this.going(t), past = this.done?.activity ?? [], calm = !past.length && !waiting.length;
    const next = host.routines.filter((one) => one.state !== "paused" && one.state !== "proposed" && one.next_at).sort((a, b) => a.next_at.localeCompare(b.next_at)).slice(0, 3);
    const strip = host.strip(t, "bots-home-trouble"), wrong = ["missing", "outdated", "error"].includes(host.daemon.state);
    const quiet = (words) => div().px(11).text_size(12).text_color(t.muted).child(words), list = (rows) => plate(this.ui, t).children(rows);
    const older = (_e, cx) => { this.limit += 30; cx.spawn(async (cx) => { await this.load(); cx.notify(); }); };
    return v_flex().id("bots-home").flex_1().min_h(0).overflow_y_scroll().items_center().px(24).pb(40).gap(26)
      .child(div().flex_none().h(calm ? 96 : 18))
      .child(v_flex().flex_none().w_full().max_w(WIDE).gap(14)
        .child(div().px(11).text_size(22).font_semibold().text_color(t.foreground).child(this.greeting(waiting.length)))
        .child(desk(this.ui, t, { id: "bots-job", state: this.job, off: !text || (!bot && !agent), label: "Start", left: this.pickers(t), onSend: (_e, cx) => this.start(cx) }))
        .when(Boolean(this.said), (el) => el.child(quiet(this.said?.text ?? ""))))
      .children(strip ? [strip.w_full().max_w(WIDE)] : [])
      .children(this.main(t))
      .children(waiting.length ? [this.section(t, "Needs you", waiting.length, list(waiting.map((one) => this.need(t, one))))] : [])
      .children(going.length ? [this.section(t, "Under way", going.length, list(going))] : [])
      .children(next.length ? [this.section(t, "Next", 0, list(next.map((one) => entry(this.ui, t, `bots-next-${one.id}`, {
        mark: this.face(t, one.bot), title: one.name, end: [this.aside(t, until(one.next_at))], onClick: (_e, cx) => host.go({ kind: "page", id: "automations", open: one.id }, cx),
      }))))] : [])
      .children(past.length ? [this.section(t, "Done", 0, list(past.map((one) => this.past(t, one))), ...(this.done.more ? [h_flex().justify_center().child(link(this.ui, t, "bots-past-more", "Show older", older))] : []))] : [])
      .children(this.error && !wrong ? [quiet(`Couldn't load what was done: ${this.error}`)] : []);
  }

  greeting(waiting) {
    if (waiting) return waiting === 1 ? "One thing needs you" : `${waiting} things need you`;
    const hour = new Date().getHours();
    return hour < 5 || hour >= 22 ? "The herd keeps watch" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  }
}

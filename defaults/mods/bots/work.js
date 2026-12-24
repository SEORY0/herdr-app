// The bots in the view of the terminals: who is at work, whose terminal is
// looked at, and what came of it once that is gone. `host` is the Bots view,
// `ui` is what gpui gives.

import { WORDS } from "./about.js";
import { SESSIONS, agentOf, away, logo, worker } from "./coding.js";
import { avatar, card, edge, lit, pill, round } from "./look.js";
import { TASK_WORDS, isOpen, taskColor } from "./subagents.js";
import { clock, workedOn } from "./transcript.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const HEAD = 30, ROW = 34, EDGE = 6;
/** So many rows show at once; the others are scrolled to. */
const MOST = 6;

/** What goes on, in a word and a color of the theme: a spinner while something works. */
function mark(ui, t, word) {
  const { div, h_flex, svg } = ui;
  if (word === "working" || word === "starting") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
  if (word === "blocked") return h_flex().h(18).px(6).flex_none().items_center().rounded(5).bg(`${t.blocked}26`).text_color(t.blocked).text_size(10.5).font_semibold().child("Needs you");
  return div().size(7).rounded(4).flex_none().bg(t[word] ?? t.dim);
}

/** Over the person's own spaces: what the bots have under way there. */
export class Crew {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
  }

  /** The jobs under way, then the bots that do something themselves, and what is looked at. */
  rows() {
    const { host } = this, seen = host.watched(), all = [];
    for (const bot of host.bots) {
      const word = host.status(bot.id);
      const jobs = host.jobs(bot.id);
      if (["working", "blocked"].includes(word) || (seen?.bot.id === bot.id && !seen.task)) all.push({ key: bot.id, bot, word, title: bot.name });
      for (const task of jobs) all.push({ key: task.id, bot, task, word: taskColor(task.state), title: task.title });
    }
    return all;
  }

  view(t, cx) {
    const { h_flex, v_flex } = this.ui, { host } = this, { app } = host;
    const width = host.node("sidebar")?.size?.px, rail = typeof width === "number" && width < 160;
    const rows = this.rows(), resting = host.bots.filter((bot) => !rows.some((row) => row.key === bot.id));
    const shown = Math.min(rows.length, MOST) + (rows.length > MOST ? 0.5 : 0);
    const height = !host.bots.length ? EDGE : rail ? EDGE + (shown || 0) * ROW + EDGE : EDGE + HEAD + shown * ROW + (rows.length ? EDGE : 0);
    if (host.node("bots-work")?.size?.px !== height) cx.timer.after(0, () => app.run("layout.resize", { id: "bots-work", px: height }));
    const list = v_flex().id("bots-crew").flex_1().min_h(0).px(rail ? 0 : 8).overflow_y_scrollbar().mode("hover");
    if (rail) return v_flex().size_full().min_h(0).pt(EDGE).child(list.children(rows.map((row) => h_flex().flex_none().h(ROW).justify_center().items_center().child(this.dot(t, row)))));
    return v_flex().size_full().min_h(0).pt(EDGE).text_size(13)
      .when(host.bots.length > 0, (el) => el.child(h_flex().h(HEAD).flex_none().mx(8).pl(8).pr(4).gap(4).items_center()
        .child(this.ui.div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.dim).child("Bots"))
        // Those that do nothing now have a terminal all the same.
        .children(resting.slice(0, 5).map((bot) => this.rest(t, bot)))))
      .child(list.children(rows.map((row) => this.row(t, row))));
  }

  rest(t, bot) {
    const { h_flex } = this.ui, { host } = this, word = host.status(bot.id);
    return h_flex().id(`bots-crew-${bot.id}`).size(24).flex_none().items_center().justify_center().rounded(12).cursor_pointer().role("button")
      .accessibility_label(`${bot.name}, ${WORDS[word]}`).tooltip(`${bot.name} · ${WORDS[word]}`).hover((s) => s.bg(t.hover)).on_click(() => host.watch(bot.id))
      .child(avatar(this.ui, t, bot, word === "done" ? "idle" : word, 18));
  }

  on({ bot, task }) {
    const seen = this.host.working() ? this.host.watched() : null;
    return Boolean(seen) && seen.bot.id === bot.id && (seen.task?.id ?? null) === (task?.id ?? null);
  }

  dot(t, row) {
    const on = this.on(row);
    return this.ui.h_flex().id(`bots-crew-${row.key}`).size(32).rounded(8).items_center().justify_center().cursor_pointer().tooltip(`${row.bot.name}: ${row.title}`)
      .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => this.host.watch(row.bot.id, row.task?.id)).child(avatar(this.ui, t, row.bot, row.word, 20));
  }

  row(t, row) {
    const { div, h_flex } = this.ui, { host } = this, { bot, task, word, title } = row, on = this.on(row);
    return h_flex().id(`bots-crew-${row.key}`).h(ROW - 2).mb(2).px(8).gap(9).flex_none().items_center().rounded(8).cursor_pointer()
      .tooltip(task ? `${worker(host, task)} for ${bot.name}` : `${bot.name} itself`)
      .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover))).on_click(() => host.watch(bot.id, task?.id))
      .child(avatar(this.ui, t, bot, "idle", 18))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(title))
      .child(mark(this.ui, t, word));
  }
}

/** Over a bot's terminal: whose it is, what goes on in it, and the bot's other ones. */
export class WorkHead {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
    this.at = null; // the terminal that was last brought here
  }

  /** What is below follows what there is: a terminal as long as it runs, then what became of it. */
  settle(cx) {
    const { host } = this, { app } = host;
    if (host.onTop() || !host.working()) return void (this.at = null);
    const seen = host.watched(), body = host.node("bot-work-body")?.active, address = seen?.terminal?.address ?? null;
    cx.timer.after(0, () => {
      // Nothing is known before the first look.
      if (!seen) return void (host.known() && app.run("layout.select", { stack: "work-view", child: "main" }));
      const want = address ? "bot-terminal" : "bot-work-over";
      if (body !== want) app.run("layout.select", { stack: "bot-work-body", child: want });
      if (address && this.at !== address && app.focused()?.agent !== address) app.run("agent.focus", { terminal: address });
      this.at = address;
      host.looked(seen.bot.id);
    });
  }

  view(t, cx) {
    const { div, h_flex } = this.ui, { host } = this, { app } = host;
    this.settle(cx);
    const seen = host.watched();
    if (!seen) return div();
    const { bot, task, terminal } = seen, jobs = host.jobs(bot.id), word = host.status(bot.id), agent = task && agentOf(host, task.harness);
    const tab = (one) => {
      const id = one?.id ?? null, on = (task?.id ?? null) === id;
      return h_flex().id(`bots-work-${id ?? "own"}`).flex_initial().min_w(0).max_w(260).h(28).px(11).gap(7).items_center().rounded(14).text_size(12.5).cursor_pointer().role("tab")
        .text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(lit(t)).font_medium()).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => host.watch(bot.id, id))
        .child(div().min_w(0).truncate().child(one ? one.title : bot.name))
        .children(one ? (isOpen(one) ? [mark(this.ui, t, taskColor(one.state)).size(one.state === "blocked" ? 0 : 11)] : []) : ["working", "blocked"].includes(word) ? [host.dot(t, word)] : []);
    };
    // A job that is over stays in the row while it is looked at.
    const listed = task && !jobs.some((one) => one.id === task.id) ? [task, ...jobs] : jobs;
    const says = task ? [agent.name && task.harness ? worker(host, task) : "", TASK_WORDS[task.state] ?? "over"].filter(Boolean).join(" · ") : WORDS[word];
    const waits = task ? task.state === "blocked" : word === "blocked";
    const stopping = host.doing.has(`stop:${task?.id ?? bot.id}`), stops = task ? isOpen(task) && !task.gone : word === "working";
    return h_flex().id("bots-work-head").size_full().min_w(0).pl(14).pr(12).gap(8).items_center().bg(t.background).border_b(1).border_color(t.hover)
      .child(avatar(this.ui, t, bot, "idle", 22, t.background))
      .child(h_flex().flex_initial().min_w(0).gap(2).items_center().role("tab_list").child(tab(null)).children(listed.map(tab)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(waits ? t.blocked : t.dim).child(host.notice?.text ?? says))
      .when(stops, (el) => el.child(pill(this.ui, t, "bots-work-stop", { icon: "mods/bots/stop.svg", label: stopping ? "Stopping…" : away(task) ? "Stop waiting" : "Stop", tip: away(task) ? "The session in the cloud goes on" : task ? "End this job" : "End its turn", onClick: (_e, cx) => host.stop(bot, task, cx) })))
      .when(Boolean(terminal), (el) => el.child(round(this.ui, t, "bots-work-keep", I("pin"), "Keep it as a tab of this space", () => { app.run("terminal.keep", { terminal: terminal.address }); app.setShared("bots.watch", null); }, { size: 28, bare: true })))
      .child(pill(this.ui, t, "bots-work-chat", { icon: "mods/bots/chat.svg", label: "Chat", tip: `Back to ${bot.name}`, onClick: (_e, cx) => host.go({ kind: "bot", id: bot.id }, cx) }));
  }
}

/** In place of a terminal that is gone, or not there yet. */
export class WorkOver {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
    this.task = null; // the job as it ended, with its report
    this.error = null;
  }

  async load() {
    const seen = this.host.watched();
    if (!seen?.task || seen.terminal) return;
    const { id } = seen.task;
    if (this.task?.id === id && !isOpen(this.task)) return;
    try {
      this.task = (await this.host.botd(["task", "show", id])).task;
      this.error = null;
    } catch (e) {
      this.error = e.message;
    }
  }

  view(t, cx) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, seen = host.watched();
    if (!seen) return div();
    const { bot, task } = seen, ended = task && this.task?.id === task.id ? this.task : null;
    if (task && !ended && this.asked !== task.id) {
      this.asked = task.id;
      cx.timer.after(0, (cx) => cx.spawn(async (cx) => { await this.load(); cx.notify(); }));
    }
    const chat = host.button(t, "bots-over-chat", "Open the chat", (_e, cx) => host.go({ kind: "bot", id: bot.id }, cx), { primary: true });
    const own = host.button(t, "bots-over-own", `Look at ${bot.name}`, () => host.watch(bot.id));
    const frame = v_flex().id("bots-over").size_full().min_h(0).overflow_y_scroll().items_center().px(24).py(32).gap(16);
    if (!task) {
      const starting = host.doing.has(`start:${bot.id}`), word = host.status(bot.id);
      return frame.justify_center()
        .child(avatar(this.ui, t, bot, word, 72, t.background))
        .child(div().text_size(16).font_semibold().text_color(t.foreground).child(`${bot.name} is not running`))
        .child(div().max_w(380).text_center().text_size(12.5).line_height("19px").text_color(t.muted).child(word === "offline" ? "The daemon that starts it does not run." : "It starts by itself with the next message, and its terminal shows here."))
        .child(h_flex().gap(8).child(host.button(t, "bots-over-start", starting ? "Starting…" : "Start", (_e, cx) => word === "offline" ? host.startDaemon(cx) : host.startBot(bot.id, cx), { off: starting })).child(chat));
    }
    const state = ended?.state ?? task.state, open = !state || isOpen({ state }), bad = state === "failed", agent = agentOf(host, (ended ?? task).harness), gone = away(ended ?? task), branch = workedOn(ended?.cloud);
    const words = { done: "is done", failed: "could not finish", stopped: "was stopped" }[state];
    return frame
      .child(v_flex().flex_none().w_full().max_w(760).rounded(18).bg(card(t)).border_1().border_color(edge(t))
        .child(h_flex().px(18).py(15).gap(13).items_center()
          .child(avatar(this.ui, t, bot, "idle", 36, card(t)))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(15).font_semibold().text_color(t.foreground).child(ended?.title ?? task.title ?? "A job"))
            .child(h_flex().gap(6).items_center().text_size(12).text_color(t.muted)
              .children(agent.icon ? [logo(this.ui, agent, 13).text_color(t.muted)] : [])
              .child(div().min_w(0).truncate().child(open ? !state || state === "starting" ? "It starts, and its terminal shows here." : gone ? "It goes on in the cloud. What comes of it shows here." : "Its terminal has closed. What came of it shows here." : `${worker(host, ended ?? task)} ${words ?? state} · ${clock(ended?.updated_at)}`))))
          .child(open ? mark(this.ui, t, "working") : svg(I(state === "done" ? "check" : "x")).size(16).flex_none().text_color(bad ? t.blocked : state === "done" ? t.done : t.dim)))
        .when(Boolean(ended?.error), (el) => el.child(div().px(18).pb(12).text_size(12.5).text_color(bad ? t.blocked : t.muted).child(ended?.error)))
        .when(Boolean(ended?.report), (el) => el.child(v_flex().px(18).py(14).gap(8).border_t(1).border_color(edge(t)).children(host.body(t, `over-${task.id}`, ended?.report))))
        .when(Boolean(branch), (el) => el.child(div().px(18).py(12).border_t(1).border_color(edge(t)).text_size(12.5).text_color(t.muted).child(branch))))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(`Couldn't load it: ${this.error}`)))
      .child(h_flex().flex_none().gap(8).child(own)
        .when(open && gone, (el) => el.child(host.button(t, "bots-over-away", "Open claude.ai/code", (_e, cx) => cx.open_url(SESSIONS)))).child(chat));
  }
}

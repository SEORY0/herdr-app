// A chat with a bot, or a room where several talk: what was said, what waits
// for the person, and the place to write. What neither of them said (a routine
// that began, a job that ended, another bot's question) is a card between the
// bubbles. `host` is the Bots view, `ui` is what gpui gives.

import { autonomies, setFolder } from "./about.js";
import { outgoing } from "./channels.js";
import { Choices } from "./choices.js";
import { agentOf, away, logo, worker } from "./coding.js";
import { slash } from "./library.js";
import { WIDE, avatar, card, chevron, desk, dropdown, edge, flip, lit, round, tilde } from "./look.js";
import { oneLine } from "./routines.js";
import { TASK_WORDS, taskColor } from "./subagents.js";
import { clock, hints, moment, notices, runs, typing } from "./transcript.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const STATES = { queued: "Queued", delivering: "Delivering", delivered: "Delivered", failed: "Failed", cancelled: "Cancelled", blocked: "Not asked", pending: "Pending", lost: "Not queued", sending: "Sending…" };
const STEPS = { queued: "Queued", sent: "Sent", replied: "Answered", asked: "Asked", picked: "You answered", terminal_started: "Terminal started", delivering: "Typing it in", delivered: "Delivered", deferred: "Bot got busy, waiting", retrying: "Failed, trying again", failed: "Gave up", cancelled: "Cancelled", revoked: "Stopped while being typed in", recovered: "Queued again after a restart" };
/** The room between the chat and the edges of the page. */
const SIDE = 15;
/** What a routine asks and a job reports is folded from this many letters on. */
const LONG = 260;
/** So many jobs show over the place to write; the others are scrolled to. */
const JOBS = 3;

export class Chat {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
    this.over = null; // the message under the pointer
    this.copied = null; // the one whose text was just taken
    this.away = false; // whether the end is out of sight
    this.choices = new Choices(host, ui);
  }

  name(id) { return this.host.bots.find((one) => one.id === id)?.name ?? `@${id}`; }

  /** How wide a chat is here, and how much of that a bubble may take. */
  room() {
    const { host } = this, width = (host.size?.width ?? 700) / (host.app.settings()?.zoom ?? 1);
    // Beside the list of the dialog and of a tab.
    const own = host.part || host.narrow() ? width : width - 250;
    return Math.max(220, Math.min(WIDE, own - 2 * SIDE));
  }

  // What was said, in the same words for a bot's log and for a room

  /** One of a bot's messages: a bubble of the two that talk, or a card about something else. */
  ofBot(m) {
    if (m.choice) return this.choices.of(m);
    const { host } = this, one = { id: m.id, at: m.at, text: m.text, steps: m.steps, state: m.outgoing ? null : m.state, error: m.error };
    // What the daemon asks by itself is no part of the conversation.
    if (m.kind === "reflection") return { ...one, quiet: `Asked what is worth remembering · ${(STATES[m.state] ?? m.state).toLowerCase()}` };
    const from = host.bots.find((bot) => bot.id === m.from), to = host.bots.find((bot) => bot.id === m.to);
    if (m.room) return { ...one, card: { icon: I("layers"), title: `${m.from === "user" ? "You" : this.name(m.from)} in ${host.rooms.find((room) => room.id === m.room)?.name ?? m.room}`, note: "A room" } };
    if (m.kind === "task") return { ...one, card: { icon: I("terminal"), title: m.title || "A job", note: m.cloud ? "Claude in the cloud" : m.coding ? "Coding agent" : "Subagent" } };
    if (m.kind === "routine") return { ...one, card: { icon: I("clock"), title: m.title || "A routine", note: "Routine" } };
    if (m.kind === "channel") return { ...one, whole: true, card: { icon: "mods/bots/chat.svg", title: `${m.from} from outside`, note: `in ${m.title}` } };
    if (m.kind === "answer") return { ...one, card: { bot: from, title: `${this.name(m.from)} answered`, note: m.title } };
    if (m.outgoing && m.to !== "user") return { ...one, card: { bot: to, title: `${m.kind === "question" ? "Asked" : "Told"} ${this.name(m.to)}`, note: "" } };
    if (!m.outgoing && m.from !== "user") return { ...one, card: { bot: from, title: m.kind === "question" ? `${this.name(m.from)} asks` : `${this.name(m.from)}`, note: "" } };
    return { ...one, who: m.from, mine: m.from === "user" };
  }

  /** One of a room's: whom it reached is said only where it did not. */
  ofRoom(m, room) {
    const targets = m.targets ?? [], says = (x) => `@${x.bot} ${(STATES[x.state] ?? x.state).toLowerCase()}${x.last_error && x.state !== "delivered" ? `: ${x.last_error}` : ""}`;
    const late = targets.filter((x) => !["blocked", "delivered"].includes(x.state));
    const about = [m.hop > 0 ? `Passed on ${m.hop} ${m.hop === 1 ? "time" : "times"}` : "", m.to_default_host ? "To the host, for it mentions nobody" : "", ...targets.filter((x) => x.state !== "blocked").map(says)];
    return {
      id: m.message_id, at: m.created_at, text: m.text, who: m.via ? `${m.via.messenger}:${m.via.from}` : m.from, mine: m.from === "user" && !m.via,
      // Somebody outside wrote it, and not the person whose room it is.
      label: m.via ? `${m.via.from} from outside, in ${m.via.link} on ${m.via.messenger}` : null,
      late: late.map(says), bad: late.some((x) => x.state === "failed" || x.state === "lost"), warns: notices(m, room), about: about.filter(Boolean),
    };
  }

  // Drawing what was said

  /** What can be done with a message, beside it while the pointer is there. */
  actions(t, one) {
    const { div, h_flex } = this.ui, { host } = this, has = Boolean(one.steps?.length || one.about?.length), steps = `steps-${one.id}`;
    const small = (id, icon, label, onClick, on = false) => round(this.ui, t, `${id}-${one.id}`, icon, label, onClick, { size: 26, glyph: 14, bare: true, on });
    return h_flex().flex_none().gap(2).items_center()
      .child(small("bots-copy", this.copied === one.id ? I("check") : "mods/bots/copy.svg", this.copied === one.id ? "Copied" : "Copy", (_e, cx) => {
        cx.write_to_clipboard(one.text);
        this.copied = one.id;
        cx.notify();
        cx.timer.after(1500, (cx) => { if (this.copied === one.id) { this.copied = null; cx.notify(); } });
      }))
      .when(has, (el) => el.child(small("bots-steps", I("clock"), "How it got there", (_e, cx) => host.toggle(steps, cx), host.open.has(steps))))
      .child(div().flex_none().px(4).text_size(11.5).text_color(t.dim).child(clock(one.at)));
  }

  /** Below a message: that it did not arrive, whom it did not reach, and how it went when the person asks. */
  foot(t, one) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, steps = `steps-${one.id}`, open = host.open.has(steps);
    const lines = [], line = (text, color) => div().text_size(11.5).line_height("16px").text_color(color).child(text);
    if (one.state && one.state !== "delivered") {
      const bad = ["failed", "blocked", "lost"].includes(one.state);
      lines.push(h_flex().id(`bots-${steps}`).when(Boolean(one.steps), (el) => el.cursor_pointer().tooltip("How it got there").on_click((_e, cx) => host.toggle(steps, cx))).child(line(`${one.choice ? "Your answer: " : ""}${STATES[one.state] ?? one.state}${one.error ? `: ${one.error}` : ""}`, bad ? t.blocked : t.muted)));
    }
    lines.push(...(one.late ?? []).map((text) => line(text, one.bad ? t.blocked : t.muted)), ...(one.warns ?? []).map((text) => line(text, t.blocked)));
    if (open) lines.push(...(one.steps ?? []).map((s) => line(`${clock(s.at)}  ${STEPS[s.event] ?? s.event}${s.error ? `: ${s.error}` : ""}`, t.dim)), ...(one.about ?? []).map((text) => line(text, t.dim)));
    return lines.length ? [v_flex().px(8).pt(3).gap(1).when(Boolean(one.mine), (el) => el.items_end()).children(lines)] : [];
  }

  bubble(t, one, { up, down, most }) {
    const { host } = this, { mine } = one, joined = 6, whole = 20;
    const [before, after] = [up ? joined : whole, down ? joined : whole];
    return this.ui.v_flex().min_w(0).max_w(most).px(14).py(9).gap(7).rounded(whole).bg(mine ? lit(t) : card(t)).border_1().border_color(mine ? lit(t) : edge(t))
      .when(Boolean(mine), (el) => el.rounded_tr(before).rounded_br(after)).when(!mine, (el) => el.rounded_tl(before).rounded_bl(after))
      .children(host.body(t, one.id, one.text));
  }

  /** What is no part of the talk itself, folded where it is long. */
  aside(t, one, most) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, { icon, bot, title, note } = one.card, key = `card-${one.id}`;
    const long = !one.whole && one.text.length > LONG, open = !long || host.open.has(key), bad = /^\*\*(Failed|No answer)\*\*/.test(one.text);
    return v_flex().w(most).rounded(16).bg(card(t)).border_1().border_color(edge(t))
      .child(h_flex().id(`bots-${key}`).px(13).pt(11).pb(long && !open ? 0 : 8).gap(10).items_center().when(long, (el) => el.cursor_pointer().on_click((_e, cx) => host.toggle(key, cx)))
        .child(bot ? avatar(this.ui, t, bot, "idle", 22, card(t)) : svg(icon).size(15).flex_none().text_color(bad ? t.blocked : t.muted))
        .child(h_flex().flex_1().min_w(0).gap(7).items_center().child(div().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(title))
          .when(Boolean(note), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(note))))
        .when(long, (el) => el.child(svg(I(open ? "chevron-down" : "chevron-right")).size(13).flex_none().text_color(t.dim))))
      .child(open ? v_flex().px(13).pb(12).gap(7).children(host.body(t, one.id, one.text))
        : div().px(13).pt(5).pb(12).text_size(12.5).line_height("18px").text_color(t.muted).child(`${oneLine(one.text).slice(0, 190).trimEnd()}…`));
  }

  message(t, one, { up, down, width, faces }) {
    const { div, h_flex, v_flex } = this.ui, { host } = this;
    if (one.quiet) return h_flex().id(`bots-msg-${one.id}`).w(width).justify_center().text_size(11.5).text_color(t.dim).child(`${one.quiet} · ${clock(one.at)}`);
    const mine = Boolean(one.mine), most = Math.round((width - (faces ? 36 : 0)) * (width < 420 ? 0.86 : 0.78)), bot = host.bots.find((other) => other.id === one.who);
    const said = v_flex().flex_initial().min_w(0).when(mine, (el) => el.items_end()).when(!mine, (el) => el.items_start())
      .when(Boolean(faces && !mine && !up), (el) => el.child(div().px(12).pb(3).max_w(most).truncate().text_size(11.5).text_color(t.muted).child(one.label ?? bot?.name ?? `@${one.who}`)))
      .child(one.choice ? this.choices.card(t, one, most) : one.card ? this.aside(t, one, most) : this.bubble(t, one, { up, down, most })).children(this.foot(t, one));
    const beside = this.over === one.id || host.open.has(`steps-${one.id}`) ? [this.actions(t, one)] : [];
    const face = faces && !mine ? [div().flex_none().w(28).child(down ? div() : bot ? avatar(this.ui, t, bot, "idle", 28, t.background) : h_flex().size(28).rounded(14).bg(card(t)).items_center().justify_center().child(this.ui.svg("mods/bots/chat.svg").size(14).text_color(t.muted)))] : [];
    return h_flex().id(`bots-msg-${one.id}`).w(width).gap(8).when(mine, (el) => el.justify_end())
      .when(face.length > 0, (el) => el.items_end()).when(!face.length, (el) => el.items_center())
      .on_hover((over, cx) => { if (over ? this.over !== one.id : this.over === one.id) { this.over = over ? one.id : null; cx.notify(); } })
      .children(mine ? beside : face).child(said).children(mine ? [] : beside);
  }

  /** That the bot is at it, and the way to where that can be seen. */
  working(t, bot) {
    const { div, h_flex } = this.ui, { host } = this, dot = (i) => div().size(6).rounded(3).bg(t.muted).loop("opacity", { from: 0.25, to: 1, period: 900 + i * 180 });
    return h_flex().id("bots-working").flex_none().h(38).px(14).gap(10).items_center().rounded(19).bg(card(t)).border_1().border_color(edge(t)).cursor_pointer().hover((s) => s.bg(lit(t)))
      .tooltip("Watch it in its terminal").on_click(() => host.watch(bot.id))
      .child(h_flex().gap(4).items_center().children([0, 1, 2].map(dot))).child(div().text_size(12.5).text_color(t.muted).child("Watch")).child(chevron(this.ui, t));
  }

  /** What an empty chat says of its bot. */
  greeting(t, bot) {
    const { div, v_flex } = this.ui, { host } = this;
    return v_flex().flex_none().w_full().items_center().gap(6).pt(70)
      .child(avatar(this.ui, t, bot, host.status(bot.id), 72, t.background))
      .child(div().pt(8).text_size(18).font_semibold().text_color(t.foreground).child(bot.name))
      .child(div().max_w(380).text_center().text_size(13).line_height("20px").text_color(t.muted).child(bot.about || (bot.primary ? "Your main bot. It answers what it can, asks your other bots, and hands coding work to the agent you chose."
        : "Write to it below. It works in a terminal of its own, also while this window is closed.")))
      .child(div().pt(6).text_size(12).text_color(t.dim).child("Nothing said yet."));
  }

  // Over the place to write

  /** Something that waits for the person: what it is, and the one thing to do about it. */
  asks(t, id, { mark, title, text, button }) {
    const { div, h_flex, v_flex } = this.ui;
    return h_flex().id(id).flex_none().w_full().pl(15).pr(11).py(11).gap(13).items_center().rounded(20).bg(card(t)).border_1().border_color(edge(t)).shadow_md()
      .child(mark).child(v_flex().flex_1().min_w(0).gap(1).child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child(title))
        .child(div().text_size(12).line_height("17px").text_color(t.muted).child(text))).child(button);
  }

  /** The jobs of a bot that are under way. Each leads to the terminal where it is done, or to what is known of it. */
  jobs(t, bot) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, jobs = host.jobs(bot.id);
    if (!jobs.length) return [];
    const row = (task) => {
      const agent = agentOf(host, task.harness), waits = task.state === "blocked", go = () => host.watch(bot.id, task.id);
      return h_flex().id(`bots-job-${task.id}`).flex_none().h(46).pl(15).pr(9).gap(12).items_center().cursor_pointer().on_click(go)
        .child(agent.icon ? logo(this.ui, agent, 15).text_color(t.muted) : svg(I("terminal")).size(15).flex_none().text_color(t.muted))
        .child(v_flex().flex_1().min_w(0).child(div().truncate().text_size(13).text_color(t.foreground).child(task.title))
          .child(h_flex().gap(6).items_center().child(host.dot(t, taskColor(task.state)).size(6)).child(div().min_w(0).truncate().text_size(12).text_color(waits ? t.blocked : t.muted).child(`${worker(host, task)} · ${TASK_WORDS[task.state] ?? task.state}`))))
        .child(host.button(t, `bots-job-open-${task.id}`, waits ? "Respond" : away(task) ? "Details" : "Watch", (_e, cx) => { cx.stop_propagation(); go(); }, { primary: waits }));
    };
    return [v_flex().id("bots-jobs").flex_none().w_full().max_h(JOBS * 46 + 2).overflow_y_scroll().rounded(20).bg(card(t)).border_1().border_color(edge(t)).shadow_md().children(jobs.map(row))];
  }

  /** What can go with a message, or be done instead of one. */
  plus(t, item, room) {
    const { host, ui } = this, { menus } = host, id = "bots-plus";
    const open = round(ui, t, id, I("plus"), "More", (_e, cx) => flip(menus, id, cx), { size: 28, glyph: 15, bare: true, on: menus.open === id });
    if (room) {
      const names = [...room.members, "everyone"];
      return dropdown(ui, t, menus, id, open, [{ heading: "Mention" }, ...names.map((name) => ({
        key: name, label: name === "everyone" ? "Everyone" : this.name(name), note: `@${name}`, ...(name === "everyone" ? { icon: I("layers") } : { mark: avatar(ui, t, host.bots.find((bot) => bot.id === name) ?? { id: name }, "idle", 22, t.popover) }), pick: (cx) => host.mention(name, cx),
      }))], { width: 240 });
    }
    const far = autonomies(host, item), user = host.app.home();
    return dropdown(ui, t, menus, id, open, [
      ...(host.library.length ? [{ key: "skill", label: "Begin with a skill", note: "Or type / and its name", icon: I("layers"), pick: (cx) => host.offerSkills(cx) }] : []),
      { key: "job", label: "Hand over a job", note: "To an agent in a terminal of its own", icon: I("terminal"), pick: (cx) => host.see(item.id, "jobs", cx) },
      { key: "routine", label: "New routine", note: "What it does by itself, again and again", icon: I("clock"), pick: (cx) => host.go({ kind: "page", id: "automations", make: item.id }, cx) },
      { key: "folder", label: "Work in another folder…", note: item.working_directory ? tilde(item.working_directory, user) : "Now in a folder of its own", icon: I("folder"), pick: (cx) => setFolder(host, item, cx) },
      ...(far.length ? [{ heading: "Before it does something, it" }, ...far] : []),
    ], { width: 300 });
  }

  composer(t, item, room) {
    const { h_flex } = this.ui, { host } = this, { composer } = host, text = composer.value(), cursor = composer.selected_range().start;
    const offered = room && typing(text, cursor) ? hints([...room.members, "everyone", "user"], text, cursor) : [];
    const busy = !room && host.status(item.id) === "working";
    return [
      ...(offered.length ? [h_flex().w_full().flex_wrap().gap(6).children(offered.map((name) => host.chip(t, `bots-hint-${name}`, `@${name}`, (_e, cx) => host.mention(name, cx))))] : []),
      ...(room ? [] : slash(host, this.ui, t, item)),
      desk(this.ui, t, {
        id: "bots-send", state: composer, before: this.plus(t, item, room), words: !room && this.choices.any(host.log?.items ?? []) ? "Or answer in your own words" : `Write to ${item.name}`, off: !text.trim(), label: "Send", onSend: (_e, cx) => host.send(cx),
        stop: busy ? (_e, cx) => host.stop(item, null, cx) : null,
      }),
    ];
  }

  /** To the last message, and to stay there. */
  end(t, width) {
    const { host } = this;
    return this.ui.div().absolute().bottom(10).left(Math.round(width / 2) + SIDE - 15).child(round(this.ui, t, "bots-end", "mods/bots/down.svg", "To the latest", (_e, cx) => { this.away = false; host.latest(); cx.notify(); }, { size: 30, glyph: 14 }).border_1().border_color(edge(t)).shadow_md());
  }

  view(t) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { selected: at, log } = host, isRoom = at.kind === "room", item = host.item(at);
    if (!item) return host.nothing(t, host.daemon.state === "loading" ? "Looking…" : `There is no ${at.kind} ${at.id}.`);
    const room = isRoom ? log?.room ?? item : null, width = this.room(), full = width + 2 * SIDE;
    const leaving = host.leaving().map(({ id, at, text }) => ({ id, at, text, who: "user", mine: true, state: "sending" }));
    const said = [...(log?.items ?? []).map((m) => (isRoom ? this.ofRoom(m, room) : this.ofBot(m))), ...leaving], groups = runs(said);
    const hint = host.logError ? null : !log ? "Loading…" : said.length ? null : isRoom ? "Mention somebody to ask them something, or @everyone." : "";
    const older = h_flex().w(width).justify_center().pb(12).child(host.chip(t, "bots-older", "Show older", (_e, cx) => host.older(cx)));
    const waiting = host.channels.waiting.filter((out) => isRoom ? room.members.includes(out.bot) && host.linkOf(out)?.reader.room === at.id : out.bot === at.id);
    const buried = isRoom ? null : this.choices.buried(at.id, said);
    const word = isRoom ? "" : host.status(at.id), shows = host.app.panes().some((pane) => pane.terminal === host.terminal(at.id)?.address);
    const messages = said.map((one, i) => {
      const { up, down, label } = groups[i];
      return v_flex().flex_none().w(width).pt(i === 0 ? 14 : up ? 4 : 11)
        .when(i === 0 && Boolean(log?.more), (el) => el.child(older))
        .when(Boolean(label), (el) => el.child(h_flex().w(width).justify_center().pt(i ? 12 : 0).pb(14).text_size(12).text_color(t.muted).child(moment(one.at))))
        .child(this.message(t, one, { up, down, width, faces: isRoom }));
    });
    return v_flex().size_full().min_h(0)
      .child(div().relative().flex_1().min_h(0).w_full()
        .child(v_flex().id(`bots-log-${at.kind}:${at.id}`).size_full().min_h(0).overflow_y_scroll().track_scroll(host.scroll.handle).items_center()
          .on_scroll_wheel((_e, cx) => this.look(cx))
          .children(messages)
          .children(hint === null ? [] : [hint ? div().w(width).pt(16).text_center().text_size(12.5).text_color(t.dim).child(hint) : this.greeting(t, item)])
          // What following scrolls to: a last message taller than the chat has no one place of its own.
          .child(h_flex().flex_none().w(width).pt(11).pb(10).children(word === "working" ? [this.working(t, item)] : [])))
        .children([host.fade(t, "top", 14), host.fade(t, "bottom", 22)])
        .children(this.away ? [this.end(t, width)] : []))
      .child(v_flex().flex_none().w_full().items_center().pb(12).child(v_flex().w(Math.min(full, WIDE + 2 * SIDE)).px(SIDE).gap(8)
        .when(Boolean(host.logError), (el) => el.child(div().px(8).text_size(12).text_color(t.blocked).child(`Couldn't load the messages: ${host.logError}`)))
        .children(isRoom ? [] : host.peeked(t))
        .when(waiting.length > 0, (el) => el.child(v_flex().id("bots-outgoing").flex_none().max_h(280).overflow_y_scroll().gap(8).children(waiting.map((out) => outgoing(host, this.ui, t, out)))))
        .when(word === "blocked", (el) => el.child(this.asks(t, "bots-approval", {
          mark: avatar(this.ui, t, item, "blocked", 30, card(t)), title: `${item.name} needs you`, text: "It asks something in its terminal. Messages wait until it has an answer.",
          button: host.button(t, "bots-respond", shows ? "Go there" : "Respond", () => host.watch(at.id), { primary: true }),
        })))
        .when(Boolean(buried), (el) => el.child(this.asks(t, "bots-unanswered", {
          mark: avatar(this.ui, t, item, "idle", 30, card(t)), title: `${item.name} still waits for your answer`, text: buried?.text,
          button: host.button(t, "bots-unanswered-show", "Show", (_e, cx) => host.reveal(buried.id, cx), { primary: true }),
        })))
        .children(isRoom ? [] : this.jobs(t, item))
        .child(host.noticeView(t))
        .children(this.composer(t, item, room))));
  }

  /** After the wheel: whether the end is still in sight. */
  look(cx) {
    this.looking ??= cx.timer.after(80, (cx) => {
      this.looking = null;
      const { handle } = this.host.scroll, away = handle.content_size().height - handle.viewport_size().height - handle.offset().y > 240;
      if (away === this.away) return;
      this.away = away;
      cx.notify();
    });
  }
}

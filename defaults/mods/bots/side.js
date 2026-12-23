// The sidebar's bots and rooms: who there is, what each is at, and what was
// said last. `host` is the Bots view, `ui` is what gpui gives.

import { WORDS } from "./about.js";
import { worker } from "./coding.js";
import { ago, avatar } from "./look.js";
import { unread } from "./transcript.js";

/** Narrower than this the sidebar is a rail of marks. */
const RAIL = 160;

export class SideList {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
  }

  view(t, cx) {
    const { div, h_flex, v_flex, svg } = this.ui, { host } = this, { app } = host;
    const width = host.node("sidebar")?.size?.px, rail = typeof width === "number" && width < RAIL;
    const needs = host.needs().length;
    // The sidebar's Home row is another mod's, and shows this.
    if (host.daemon.state !== "loading" && (app.shared("bots.needs") ?? 0) !== needs) cx.timer.after(0, () => app.setShared("bots.needs", needs));
    const make = h_flex().id("bots-side-new").size(26).flex_none().items_center().justify_center().rounded(7).text_color(t.dim).cursor_pointer().role("button")
      .accessibility_label("New bot").tooltip("New bot").hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => host.go({ kind: "page", id: "new-bot" }, cx))
      .child(svg("mods/workspace-chrome/plus.svg").size(15));
    const rows = [...host.bots.map((bot) => ({ kind: "bot", one: bot })), ...host.rooms.map((room) => ({ kind: "room", one: room }))];
    const list = v_flex().id("bots-side").flex_1().min_h(0).px(rail ? 0 : 8).pb(6).gap(1).overflow_y_scrollbar().mode("hover");
    if (rail) {
      return v_flex().size_full().min_h(0).child(h_flex().h(30).flex_none().mt(4).justify_center().items_center().child(make))
        .child(list.children(rows.map((row) => h_flex().flex_none().justify_center().child(this.mark(t, row)))));
    }
    const strip = host.strip(t, "bots-side-trouble");
    return v_flex().size_full().min_h(0).text_size(13)
      .child(h_flex().h(30).flex_none().mx(8).mt(6).px(8).items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim).child("Bots").child(make))
      .children(strip ? [strip.mx(8).mb(6)] : [])
      .child(list.children(rows.length ? rows.map((row) => this.row(t, row)) : [this.none(t)]));
  }

  /** What is chosen, when it is what the window shows. */
  on({ kind, one }) {
    const at = this.host.at();
    return this.host.onTop() && at.kind === kind && at.id === one.id;
  }

  fresh({ kind, one }) {
    return this.on({ kind, one }) ? 0 : unread(one.message_count, this.host.seen()?.[`${kind}:${one.id}`]);
  }

  face(t, { kind, one }, size) {
    const { h_flex, svg } = this.ui;
    if (kind === "bot") return avatar(this.ui, t, one, this.host.status(one.id), size);
    return h_flex().size(size).flex_none().rounded(Math.round(size * 0.32)).bg(t.raised).items_center().justify_center()
      .child(svg("mods/workspace-chrome/layers.svg").size(Math.round(size * 0.52)).text_color(t.muted));
  }

  mark(t, row) {
    const { div, h_flex } = this.ui, { kind, one } = row, on = this.on(row), main = Boolean(one.primary);
    return h_flex().id(`bots-side-${kind}-${one.id}`).relative().w(main ? 40 : 34).h(main ? 40 : 32).rounded(8).items_center().justify_center().cursor_pointer().tooltip(one.name)
      .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => this.host.go({ kind, id: one.id }, cx)).child(this.face(t, row, main ? 30 : 22))
      .when(this.fresh(row) > 0, (el) => el.child(div().absolute().top(2).right(2).size(7).rounded(4).bg(t.accent)));
  }

  /** What a bot is at, or else what was said last. */
  line(t, { kind, one }) {
    const { last } = one, word = kind === "bot" ? this.host.status(one.id) : "";
    if (word === "blocked") return ["Needs you in its terminal", t.blocked];
    const job = kind === "bot" ? this.host.tasks.find((task) => task.bot === one.id) : null;
    if (word === "working") return [job ? `Working · ${job.title}` : "Working…", t.muted];
    // It waits for what it handed over.
    if (job) return [`${worker(this.host, job)} · ${job.title}`, job.state === "blocked" ? t.blocked : t.muted];
    if (last?.text) return [`${last.from === "user" ? "You: " : kind === "room" || last.from !== one.id ? `@${last.from}: ` : ""}${last.text}`, t.dim];
    return [kind === "room" ? one.members.map((id) => `@${id}`).join(", ") || "Nobody yet" : one.about || WORDS[word], t.dim];
  }

  row(t, row) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { kind, one } = row;
    const on = this.on(row), fresh = this.fresh(row), [text, color] = this.line(t, row);
    const review = (one.pending_changes ?? 0) + (one.proposed_routines ?? 0), main = Boolean(one.primary);
    return h_flex().id(`bots-side-${kind}-${one.id}`).flex_none().h(main ? 64 : 46).when(main, (el) => el.mb(6)).px(8).gap(main ? 12 : 10).items_center().rounded(main ? 12 : 8).cursor_pointer()
      .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => host.go({ kind, id: one.id }, cx))
      .child(this.face(t, row, main ? 44 : 28))
      .child(v_flex().flex_1().min_w(0).gap(main ? 2 : 1).when(main, (el) => el.text_size(14))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(on || fresh || main ? t.foreground : t.muted).when(fresh > 0 || main, (el) => el.font_semibold()).child(one.name))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(one.last?.at))))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(color).child(text))
          .when(review > 0, (el) => el.child(div().flex_none().size(6).rounded(3).bg(t.accent).tooltip(`${review} to review`)))
          .when(fresh > 0, (el) => el.child(host.count(t, fresh)))));
  }

  none(t) {
    const { div, v_flex, h_flex } = this.ui, { host } = this;
    if (host.daemon.state === "loading") return div();
    return v_flex().flex_none().px(8).gap(8).text_size(12).line_height("18px").text_color(t.dim)
      .child("A bot is an agent that keeps working when this window is closed: it answers, does jobs and runs routines.")
      .child(h_flex().child(host.button(t, "bots-side-first", "New bot", (_e, cx) => host.go({ kind: "page", id: "new-bot" }, cx))));
  }
}

// Channels: people outside who may write to bots and rooms, and what waits to
// go out to them. `host` is the Bots view, `ui` is what gpui gives, as for the
// memory page. Tokens are never typed here: the command line takes them.

import { WIDE, edge, entry, label, line, plate, under } from "./look.js";
import { clock } from "./transcript.js";

const LINES = { connected: "done", connecting: "working", error: "blocked", offline: "idle" };
const WHY = { waiting: "Waits for you", failed: "Could not be sent", unsure: "May have been sent" };
const SETUP = "nightherd-botd channel connect slack";
const ids = (text) => text.split(/[\s,]+/).filter(Boolean);
const readerOf = ({ reader }) => reader.room ? `room ${reader.room}` : `@${reader.bot}`;

/** What a connection is doing, in a word, and the theme's color for it. */
export const lineWord = (connection) => connection.state === "error" ? "cannot connect" : connection.state ?? "offline";
export const lineColor = (connection) => LINES[connection.state] ?? "unknown";

/** A message that goes out only if the person says so. As it is written: drawn, a link would hide where it leads. */
export function outgoing(host, ui, t, out) {
  const { div, h_flex, v_flex } = ui, busy = host.doing.has(`channel:${out.id}`);
  const settle = (what) => (_e, cx) => host.act(cx, `channel:${out.id}`, async () => {
    try { await host.botd(["channel", what, out.id]); } finally { await host.overview(); }
  });
  const says = out.error ?? out.reason;
  return plate(ui, t).id(`bots-out-${out.id}`).p(13).gap(9).when(out.state !== "waiting", (el) => el.border_color(t.blocked))
    .child(v_flex().gap(2)
      .child(div().text_size(13).font_medium().text_color(t.foreground).child(`${out.bot ? `@${out.bot}` : "You"} to ${out.link} · ${WHY[out.state] ?? out.state}`))
      .when(Boolean(says), (el) => el.child(div().text_size(12).text_color(t.muted).child(says))))
    .child(host.lines(t, out.text).rounded(9).border_t(0).bg(t.hover))
    .child(h_flex().gap(8)
      .child(host.button(t, `bots-out-send-${out.id}`, out.state === "waiting" ? "Send" : "Send again", settle("approve"), { primary: true, off: busy }))
      .child(host.button(t, `bots-out-drop-${out.id}`, "Don't send", settle("reject"), { off: busy })));
}

export class ChannelsPage {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
    this.form = null; // { on, reader, mentions, notices } of a link to make
    this.sure = null; // what the next click takes away
    const { InputState } = ui;
    this.channel = InputState.new({ placeholder: "C0123456789" });
    this.allow = InputState.new({ placeholder: "U0123456789, U0ABCDEFGHI" });
    this.name = InputState.new({ placeholder: "How you and the bots call it (optional)" });
    for (const field of [this.channel, this.allow, this.name]) {
      field.on("change", (_e, cx) => cx.notify());
      field.on("submit", (_e, cx) => this.link(cx));
    }
  }

  // The view has it all from its own look.
  async load() {}

  act(cx, name, args, then) {
    this.sure = null;
    this.host.act(cx, name, async () => {
      try { await this.host.botd(args); } finally { await this.host.overview(); }
      then?.();
    });
  }

  open(on, { channel = "", from = "" } = {}, cx) {
    this.form = { on, reader: null, mentions: false, notices: false };
    this.channel.set_value(channel);
    this.allow.set_value(from);
    this.name.set_value("");
    this.channel.focus();
    cx.notify();
  }

  ready() {
    return Boolean(this.form?.reader && /^[^\s-]\S*$/.test(this.channel.value().trim()) && ids(this.allow.value()).length);
  }

  link(cx) {
    if (!this.ready()) return;
    const { on, reader, mentions, notices } = this.form, name = this.name.value().trim();
    this.act(cx, "channel:link", ["channel", "link", this.channel.value().trim(), `--on=${on}`, `--${reader.kind}=${reader.id}`,
      `--allow=${ids(this.allow.value()).join(",")}`, ...(name ? [`--as=${name}`] : []), ...(mentions ? ["--mention-only"] : []), ...(notices && reader.kind === "bot" ? ["--notices"] : [])],
    () => { this.form = null; });
  }

  // Drawing

  /** A button that has to be pressed twice. */
  careful(t, id, label, args) {
    const { host } = this;
    return this.sure === id
      ? host.button(t, `bots-sure-${id}`, `Really ${label.toLowerCase()}?`, (_e, cx) => this.act(cx, id, args), { off: host.doing.has(id) })
      : host.button(t, `bots-${id}`, label, (_e, cx) => { this.sure = id; cx.notify(); });
  }

  linkRow(t, link) {
    const place = link.thread ? `${link.channel}, thread ${link.thread}` : link.channel;
    const traits = [`only from ${link.allow.join(", ")}`, link.mention_only && "when the app is mentioned", link.notices && "routines report here", `${link.per_hour} an hour at most`];
    return entry(this.ui, t, `bots-link-${link.name}`, {
      icon: "mods/bots/chat.svg", title: `${link.name} → ${readerOf(link)}`, note: [place === link.name ? "" : place, ...traits].filter(Boolean).join(" · "),
      end: [this.careful(t, `unlink-${link.name}`, "Unlink", ["channel", "unlink", link.name])],
    });
  }

  /** Who wrote and was not let in: ids only, what they wrote is nowhere. */
  turnedRow(t, connection, turned, i) {
    const { div, h_flex } = this.ui, { host } = this, { from, channel, why, at } = turned;
    const link = connection.links.find((l) => l.name === turned.link);
    const unknown = !link, stranger = link && !link.allow.includes(from), busy = host.doing.has("channel:allow");
    return h_flex().id(`bots-turned-${connection.id}-${i}`).min_h(28).gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${from} in ${link?.name ?? channel}: ${why} · ${clock(at)}`))
      .when(unknown, (el) => el.child(host.chip(t, `bots-turned-link-${connection.id}-${i}`, "Link it…", (_e, cx) => this.open(connection.id, { channel, from }, cx))))
      .when(Boolean(stranger), (el) => el.child(host.chip(t, `bots-turned-allow-${connection.id}-${i}`, busy ? "Allowing…" : "Allow",
        (_e, cx) => this.act(cx, "channel:allow", ["channel", "allow", link.name, [...link.allow, from].join(",")]))));
  }

  linkForm(t) {
    const { h_flex, v_flex, Input } = this.ui, { host, form } = this;
    const row = (name, ...values) => line(this.ui, t, name, ...values), says = (text) => under(this.ui, t, text);
    const field = (state) => Input.new(state).w_full().h(28).text_size(13).text_color(t.foreground);
    const reader = (kind, id, text) => host.chip(t, `bots-reader-${kind}-${id}`, text, (_e, cx) => { form.reader = { kind, id }; cx.notify(); }, form.reader?.kind === kind && form.reader.id === id);
    const choose = (key, text) => host.chip(t, `bots-link-${key}`, text, (_e, cx) => { form[key] = !form[key]; cx.notify(); }, form[key]);
    const linking = host.doing.has("channel:link");
    return v_flex().id("bots-link-form").flex_none().border_t(1).border_color(edge(t))
      .child(row("Channel", field(this.channel)))
      .child(says("Its id. In Slack: the channel's name, then at the bottom of About."))
      .child(row("Who reads", ...host.bots.map((bot) => reader("bot", bot.id, `@${bot.id}`)), ...host.rooms.map((room) => reader("room", room.id, `room ${room.id}`))))
      .child(row("Who writes", field(this.allow)))
      .child(says("Member ids. In Slack: a profile, then Copy member ID."))
      .child(row("Name", field(this.name)))
      .child(row("Only", choose("mentions", "When the app is mentioned"), ...(form.reader?.kind !== "room" ? [choose("notices", "Its routines report here")] : [])))
      .child(says("Answers go back to that thread by themselves, where everybody in the channel reads them."))
      .child(h_flex().px(14).pb(13).gap(8).justify_end()
        .child(host.button(t, "bots-link-cancel", "Cancel", (_e, cx) => { this.form = null; cx.notify(); }))
        .child(host.button(t, "bots-link-create", linking ? "Linking…" : "Link", (_e, cx) => this.link(cx), { primary: true, off: linking || !this.ready() })));
  }

  connection(t, connection) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { id, links = [], error } = connection, turned = connection.turned_away ?? [], bad = connection.state === "error";
    return plate(this.ui, t).id(`bots-connection-${id}`).when(bad, (el) => el.border_color(t.blocked))
      .child(entry(this.ui, t, `bots-connection-head-${id}`, {
        mark: h_flex().w(15).flex_none().justify_center().child(host.dot(t, lineColor(connection))), title: `${id === connection.messenger ? "" : `${id} · `}${connection.messenger}`, note: error ? `${lineWord(connection)} · ${error}` : lineWord(connection), noteColor: bad ? t.blocked : t.muted,
        end: [host.button(t, `bots-link-new-${id}`, "Link a channel", (_e, cx) => this.open(id, {}, cx)), this.careful(t, `disconnect-${id}`, "Disconnect", ["channel", "disconnect", id])],
      }))
      .children(links.map((link) => this.linkRow(t, link)))
      .when(!links.length && this.form?.on !== id, (el) => el.child(under(this.ui, t, "No channel is linked yet, so nobody can write to a bot.", false, 38)))
      .when(this.form?.on === id, (el) => el.child(this.linkForm(t)))
      .when(turned.length > 0, (el) => el.child(v_flex().px(14).py(11).gap(5).border_t(1).border_color(edge(t))
        .child(div().text_size(12).text_color(t.muted).child("Not let in")).children(turned.map((one, i) => this.turnedRow(t, connection, one, i)))));
  }

  view(t) {
    const { v_flex } = this.ui, { host } = this, { connections, waiting } = host.channels;
    const quiet = (text) => this.ui.div().px(11).text_size(12).line_height("18px").text_color(t.muted).child(text);
    const section = (title, ...children) => v_flex().flex_none().w_full().gap(8).child(label(this.ui, t, title)).children(children);
    return v_flex().id("bots-channels").flex_1().min_h(0).overflow_y_scroll().items_center().px(24).pb(40)
      .child(v_flex().flex_none().w_full().max_w(WIDE).gap(26).pt(18)
        .when(waiting.length > 0, (el) => el.child(section("Goes out only if you say so", ...waiting.map((out) => outgoing(host, this.ui, t, out)))))
        .when(connections.length > 0, (el) => el.child(section("Connections", ...connections.map((one) => this.connection(t, one)))))
        .child(section(connections.length ? "Another workspace, or new tokens" : "Connect Slack",
          plate(this.ui, t).child(host.lines(t, connections.length ? `${SETUP} <a name for it>` : SETUP).px(14).py(12).border_t(0).text_size(12.5).text_color(t.foreground)),
          quiet("Make a Slack app with Socket Mode, as docs/bot-architecture.md says, then run this in a terminal. It asks for the app's two tokens there."),
          quiet("People you allow can then write to a bot or a room from there. Bots treat what they write as a guest's words, not as yours."))));
  }
}

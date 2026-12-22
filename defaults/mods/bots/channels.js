// Channels: people outside who may write to bots and rooms, and what waits to
// go out to them. `host` is the Bots view, `ui` is what gpui gives, as for the
// memory page. Tokens are never typed here: the command line takes them.

import { clock } from "./transcript.js";

const LINES = { connected: "done", connecting: "working", error: "blocked", offline: "idle" };
const WHY = { waiting: "Waits for you", failed: "Could not be sent", unsure: "May have been sent" };
const SETUP = "herdr-botd channel connect slack";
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
  return v_flex().id(`bots-out-${out.id}`).flex_none().rounded(9).bg(t.raised).border_1().border_color(out.state === "waiting" ? t.accent : t.blocked)
    .child(v_flex().px(12).pt(10).pb(8).gap(3)
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(`${out.bot ? `@${out.bot}` : "You"} to ${out.link} · ${WHY[out.state] ?? out.state}`))
      .when(Boolean(says), (el) => el.child(div().text_size(12).text_color(t.muted).child(says))))
    .child(host.lines(t, out.text))
    .child(h_flex().px(12).pb(10).gap(8)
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
    const { div, h_flex, v_flex } = this.ui;
    const place = link.thread ? `${link.channel}, thread ${link.thread}` : link.channel;
    const traits = [`only from ${link.allow.join(", ")}`, link.mention_only && "when the app is mentioned", link.notices && "routines report here", `${link.per_hour} an hour at most`];
    return h_flex().id(`bots-link-${link.name}`).flex_none().px(12).py(8).gap(8).items_center().border_t(1).border_color(t.border)
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(12.5).text_color(t.foreground).child(`${link.name} → ${readerOf(link)}`))
        .child(div().text_size(11.5).text_color(t.dim).child([place === link.name ? "" : place, ...traits].filter(Boolean).join(" · "))))
      .child(this.careful(t, `unlink-${link.name}`, "Unlink", ["channel", "unlink", link.name]));
  }

  /** Who wrote and was not let in: ids only, what they wrote is nowhere. */
  turnedRow(t, connection, turned, i) {
    const { div, h_flex } = this.ui, { host } = this, { from, channel, why, at } = turned;
    const link = connection.links.find((l) => l.channel === channel && !l.thread);
    const unknown = !link, stranger = link && !link.allow.includes(from), busy = host.doing.has("channel:allow");
    return h_flex().id(`bots-turned-${connection.id}-${i}`).gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(`${from} in ${link?.name ?? channel}: ${why} · ${clock(at)}`))
      .when(unknown, (el) => el.child(host.chip(t, `bots-turned-link-${connection.id}-${i}`, "Link it…", (_e, cx) => this.open(connection.id, { channel, from }, cx))))
      .when(Boolean(stranger), (el) => el.child(host.chip(t, `bots-turned-allow-${connection.id}-${i}`, busy ? "Allowing…" : "Allow",
        (_e, cx) => this.act(cx, "channel:allow", ["channel", "allow", link.name, [...link.allow, from].join(",")]))));
  }

  linkForm(t) {
    const { div, h_flex, v_flex, Input } = this.ui, { host, form } = this;
    const label = (text) => div().pt(4).text_size(11.5).text_color(t.dim).child(text);
    const field = (state) => Input.new(state).h(32).px(9).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground);
    const reader = (kind, id, text) => host.chip(t, `bots-reader-${kind}-${id}`, text, (_e, cx) => { form.reader = { kind, id }; cx.notify(); }, form.reader?.kind === kind && form.reader.id === id);
    const choose = (key, text) => host.chip(t, `bots-link-${key}`, text, (_e, cx) => { form[key] = !form[key]; cx.notify(); }, form[key]);
    const linking = host.doing.has("channel:link");
    return v_flex().id("bots-link-form").flex_none().p(12).gap(6).border_t(1).border_color(t.border)
      .child(label("Channel id (in Slack: the channel's name, then at the bottom of About)"))
      .child(field(this.channel))
      .child(label("Who reads it"))
      .child(h_flex().gap(5).flex_wrap().children([...host.bots.map((bot) => reader("bot", bot.id, `@${bot.id}`)), ...host.rooms.map((room) => reader("room", room.id, `room ${room.id}`))]))
      .child(label("Who may write to it: member ids (in Slack: a profile, then Copy member ID)"))
      .child(field(this.allow))
      .child(label("Name"))
      .child(field(this.name))
      .child(h_flex().pt(4).gap(6).flex_wrap().child(choose("mentions", "Only when the app is mentioned"))
        .when(form.reader?.kind !== "room", (el) => el.child(choose("notices", "Its routines report here"))))
      .child(div().text_size(11.5).text_color(t.dim).child("Answers go back to that thread by themselves, where everybody in the channel reads them."))
      .child(h_flex().pt(4).gap(8)
        .child(host.button(t, "bots-link-create", linking ? "Linking…" : "Link", (_e, cx) => this.link(cx), { primary: true, off: linking || !this.ready() }))
        .child(host.button(t, "bots-link-cancel", "Cancel", (_e, cx) => { this.form = null; cx.notify(); })));
  }

  connection(t, connection) {
    const { div, h_flex, v_flex } = this.ui, { host } = this, { id, links = [], error } = connection, turned = connection.turned_away ?? [];
    return v_flex().id(`bots-connection-${id}`).flex_none().rounded(8).border_1().border_color(connection.state === "error" ? t.blocked : t.border).bg(t.background)
      .child(h_flex().px(12).py(8).gap(8).items_center()
        .child(host.dot(t, lineColor(connection)))
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(`${id === connection.messenger ? "" : `${id} · `}${connection.messenger} · ${lineWord(connection)}`))
        .child(host.button(t, `bots-link-new-${id}`, "Link a channel", (_e, cx) => this.open(id, {}, cx)))
        .child(this.careful(t, `disconnect-${id}`, "Disconnect", ["channel", "disconnect", id])))
      .when(Boolean(error), (el) => el.child(div().px(12).pb(8).text_size(12).text_color(connection.state === "error" ? t.blocked : t.dim).child(error)))
      .children(links.map((link) => this.linkRow(t, link)))
      .when(!links.length && this.form?.on !== id, (el) => el.child(div().px(12).pb(10).text_size(12).text_color(t.dim).child("No channel is linked yet, so nobody can write to a bot.")))
      .when(this.form?.on === id, (el) => el.child(this.linkForm(t)))
      .when(turned.length > 0, (el) => el.child(v_flex().px(12).py(8).gap(5).border_t(1).border_color(t.border)
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Not let in")).children(turned.map((one, i) => this.turnedRow(t, connection, one, i)))));
  }

  view(t) {
    const { div, v_flex } = this.ui, { host } = this, { connections, waiting } = host.channels;
    const quiet = (text) => div().text_size(12).text_color(t.dim).child(text);
    const title = (text) => div().pt(4).text_size(11.5).font_medium().text_color(t.dim).child(text);
    return v_flex().id("bots-channels").flex_1().min_h(0).overflow_y_scroll().p(14).gap(8)
      .child(quiet("People you allow can write to a bot or a room from a messenger. Bots treat what they write as a guest's words, not as yours."))
      .when(waiting.length > 0, (el) => el.child(title("Goes out only if you say so")).children(waiting.map((out) => outgoing(host, this.ui, t, out))))
      .children(connections.map((one) => this.connection(t, one)))
      .child(title(connections.length ? "Another workspace, or new tokens" : "Connect Slack"))
      .child(quiet("Make a Slack app with Socket Mode, as docs/bot-architecture.md says, then run this in a terminal. It asks for the app's two tokens there."))
      .child(v_flex().flex_none().rounded(8).border_1().border_color(t.border).bg(t.background)
        .child(host.lines(t, connections.length ? `${SETUP} <a name for it>` : SETUP)));
  }
}

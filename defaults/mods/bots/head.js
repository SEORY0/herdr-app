// The row over the page: what the page shows, and what can be done with it. It
// is the window's title bar there, so it leaves room for the window's buttons
// and draws its own where the system draws none.

import { WORDS } from "./about.js";
import { avatar, folderName, tilde } from "./look.js";

const TITLES = { home: "Home", automations: "Automations", channels: "Channels", "new-bot": "New bot", "new-room": "New room" };
/** From here on there is room for a panel beside the page, unless the person said otherwise. */
const ROOMY = 860;

export class Head {
  constructor(host, ui) {
    this.host = host;
    this.ui = ui;
  }

  /** Shows or hides a node, where it is not so yet. */
  want(id, shown) {
    const node = this.host.node(id);
    if (node && Boolean(node.hidden) === shown) this.host.app.run(shown ? "layout.show" : "layout.hide", { id });
  }

  view(t, cx) {
    const { div, h_flex, svg } = this.ui, { host } = this, { app } = host;
    const at = host.at(), w = app.window(), zoom = app.settings()?.zoom ?? 1;
    const root = host.node("root"), sidebar = host.node("sidebar"), hidden = Boolean(sidebar?.hidden);
    // As in the terminals' tab row: the sheet keeps its distance to the window's edge.
    this.want("home-left-margin", hidden);
    const lights = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / zoom - (hidden ? 0 : sidebar?.size?.px ?? 0)) : 0;
    const bot = at.kind === "bot" ? host.bots.find((one) => one.id === at.id) : null, room = at.kind === "room" ? host.rooms.find((one) => one.id === at.id) : null;
    const wide = (this.width ?? 0) / zoom >= ROOMY, panel = Boolean(bot) && (app.shared("bots.panel") ?? wide);
    if (this.width) this.want("home-panel", panel);
    // What the changes and the files beside the chat are of.
    const cwd = bot?.working_directory ?? bot?.directory;
    if (cwd && app.shared("bots.folder")?.cwd !== cwd) cx.timer.after(0, () => app.setShared("bots.folder", { cwd }));

    const stop = (_e, cx) => cx.stop_propagation();
    const icon = (id, name, label, onClick, on = false) => h_flex().id(id).size(28).flex_none().items_center().justify_center().rounded(7).role("button")
      .text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.selected)).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(onClick).child(svg(name).size(15));
    const mac = w?.platform !== "windows", caption = (id, name, label, command) => h_flex().id(id).size(mac ? 22 : 28).flex_none().items_center().justify_center()
      .rounded(mac ? 11 : 6).when(mac, (el) => el.bg(t.raised)).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(() => app.run(command)).child(svg(`mods/tabs/win-${name}.svg`).size(14));

    return h_flex().id("bots-head").size_full().min_w(0).pt(11).pl(Math.max(12, lights)).pr(12).gap(8).items_center()
      .on_size_change(({ width }, cx) => { if (width !== this.width) { this.width = width; cx.notify(); } })
      .when(hidden, (el) => el.child(icon("bots-sidebar", "mods/workspace-chrome/sidebar.svg", "Show sidebar", () => app.run("layout.show", { id: "sidebar" }))))
      .child(bot ? this.bot(t, bot, stop) : div().flex_none().px(4).text_size(13.5).font_semibold().text_color(t.foreground).child(room?.name ?? TITLES[at.id] ?? at.id ?? ""))
      .when(Boolean(room), (el) => el.child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${room?.members.length} ${room?.members.length === 1 ? "bot" : "bots"} and you`)))
      .child(div().flex_1())
      .children(bot ? this.doing(t, bot, icon) : [])
      .when(Boolean(bot), (el) => el.child(icon("bots-panel", "mods/workspace-chrome/panel-right.svg", panel ? "Hide details" : "Show details", () => app.setShared("bots.panel", !panel), panel)))
      .when(Boolean(w?.buttons), (el) => el.child(h_flex().ml(8).gap(8).flex_none()
        .child(caption("bots-minimize", "min", "Minimize", "window.minimize"))
        .child(caption("bots-maximize", w?.maximized ? "restore" : "max", w?.maximized ? "Restore" : "Maximize", "window.maximize"))
        .child(caption("bots-close", "close", "Close window", "window.close"))));
  }

  /** Whose chat it is. A press opens what is known of the bot. */
  bot(t, bot, stop) {
    const { div, h_flex } = this.ui, word = this.host.status(bot.id);
    return h_flex().id("bots-whose").flex_initial().min_w(0).h(32).pl(4).pr(12).gap(9).items_center().rounded(16).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_mouse_down("left", stop).tooltip("About this bot").on_click((_e, cx) => this.host.see(bot.id, "about", cx))
      .child(avatar(this.ui, t, bot, ["off", "offline"].includes(word) ? word : "idle", 24))
      .child(div().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(bot.name))
      .child(h_flex().flex_none().gap(5).items_center().child(this.host.dot(t, word)).child(div().text_size(11.5).text_color(word === "blocked" ? t.blocked : t.dim).child(WORDS[word])));
  }

  doing(t, bot, icon) {
    const { div, h_flex, svg } = this.ui, { host } = this, { app } = host;
    const terminal = host.terminal(bot.id), word = host.status(bot.id), starting = host.doing.has(`start:${bot.id}`), peeking = app.shared("bots.peek") === bot.id;
    const folder = bot.working_directory, user = app.home();
    const text = (id, label, onClick) => h_flex().id(id).flex_none().h(28).px(9).items_center().rounded(7).text_size(12).text_color(t.muted).role("button")
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(onClick).child(label);
    return [
      ...(folder ? [h_flex().flex_initial().min_w(0).gap(5).items_center().text_size(11.5).text_color(t.dim).tooltip(tilde(folder, user))
        .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none()).child(div().min_w(0).truncate().child(folderName(folder, user)))] : []),
      ...(host.notice ? [div().min_w(0).truncate().text_size(11.5).text_color(host.notice.bad ? t.blocked : t.muted).child(host.notice.text)] : []),
      ...(!terminal ? [text("bots-start", starting ? "Starting…" : "Start", (_e, cx) => { if (!starting) host.startBot(bot.id, cx); })] : [
        ...(word === "working" ? [text("bots-stop", "Stop", (_e, cx) => { host.notice = { text: host.interrupt(terminal.address) }; cx.notify(); })] : []),
        icon("bots-peek", "mods/workspace-chrome/monitor.svg", peeking ? "Hide its screen" : "Look at its screen", () => app.setShared("bots.peek", peeking ? null : bot.id), peeking),
        icon("bots-terminal", "mods/workspace-chrome/terminal.svg", "Open its terminal", () => host.openTerminal(terminal.address)),
      ]),
    ];
  }
}

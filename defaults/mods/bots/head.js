// The row over the page: whose chat it is, or which of the pages. It is the
// window's title bar there, so it leaves room for the window's own buttons.
// `host` is the Bots view, `ui` is what gpui gives.

import { avatar, card, edge, herd, lit, round } from "./look.js";

const I = (name) => `mods/workspace-chrome/${name}.svg`;
const PAGES = { home: "Overview", automations: "Automations", channels: "Channels" };
const TITLES = { "new-bot": "New bot", "new-room": "New room" };
/** From here on there is room for a panel beside a chat, unless the person said otherwise. */
const ROOMY = 800;
/** With less, a panel would leave the chat too little: it closes, until the person opens it there. */
const TIGHT = 660;
/** The sidebars of the two views. For the person they are one. */
const TWINS = ["bots-sidebar", "sidebar"];

/** The window's buttons where the system draws none: at the end of what is on the right. */
export function captions(host, ui, t) {
  const { h_flex, svg } = ui, { app } = host, w = app.window();
  if (!w?.buttons) return [];
  const flat = w.platform === "windows", size = flat ? 28 : 22;
  const one = (id, name, label, command) => h_flex().id(id).size(size).flex_none().items_center().justify_center().rounded(size / 2)
    .when(!flat, (el) => el.bg(card(t))).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).accessibility_label(label).tooltip(label)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => app.run(command)).child(svg(`mods/tabs/win-${name}.svg`).size(14));
  return [h_flex().flex_none().ml(4).gap(8).child(one("bots-minimize", "min", "Minimize", "window.minimize"))
    .child(one("bots-maximize", w.maximized ? "restore" : "max", w.maximized ? "Restore" : "Maximize", "window.maximize")).child(one("bots-close", "close", "Close window", "window.close"))];
}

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

  /** Both views have a sidebar: what is done to one, by a drag here or a key there, is done to the other. */
  twins(cx) {
    const { host } = this, { app } = host, nodes = TWINS.map((id) => host.node(id));
    if (!nodes.every(Boolean)) return;
    const [mine, other] = nodes.map((node) => `${node.size?.px}|${Boolean(node.hidden)}`), last = app.shared("sidebar.twin");
    if (mine === other) return void (last === mine || cx.timer.after(0, () => app.setShared("sidebar.twin", mine)));
    // The one that is not as both were is the one that something was done to.
    const [from, to] = last === mine ? [nodes[1], TWINS[0]] : [nodes[0], TWINS[1]];
    this.twin?.cancel();
    this.twin = cx.timer.after(to === TWINS[0] ? 0 : 200, () => {
      app.setShared("sidebar.twin", last === mine ? other : mine);
      if (from.size?.px) app.run("layout.resize", { id: to, px: from.size.px });
      app.run(from.hidden ? "layout.hide" : "layout.show", { id: to });
    });
  }

  view(t, cx) {
    const { div, h_flex } = this.ui, { host } = this, { app } = host;
    const at = host.at(), w = app.window(), zoom = app.settings()?.zoom ?? 1;
    const root = host.node("root"), sidebar = host.node("bots-sidebar"), hidden = Boolean(sidebar?.hidden);
    this.twins(cx);
    const lights = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / zoom - (hidden ? 0 : sidebar?.size?.px ?? 0)) : 0;
    const bot = at.kind === "bot" ? host.bots.find((one) => one.id === at.id) : null, room = at.kind === "room" ? host.rooms.find((one) => one.id === at.id) : null;
    const space = (this.width ?? 0) / zoom + (host.node("home-panel")?.hidden ? 0 : host.node("home-panel")?.size?.px ?? 0), tight = space < TIGHT;
    if (this.width && tight !== this.tight) {
      this.tight = tight;
      if (tight && app.shared("bots.panel")) cx.timer.after(0, () => app.setShared("bots.panel", null));
    }
    const panel = Boolean(bot || room) && (app.shared("bots.panel") ?? space >= ROOMY);
    if (this.width) this.want("home-panel", panel);
    // What the changes and the files beside the chat are of.
    const cwd = bot?.working_directory ?? bot?.directory;
    if (cwd && app.shared("bots.folder")?.cwd !== cwd) cx.timer.after(0, () => app.setShared("bots.folder", { cwd }));

    const side = h_flex().flex_1().min_w(0).gap(8).items_center();
    return h_flex().id("bots-head").size_full().min_w(0).pl(Math.max(12, lights)).pr(12).gap(8).items_center()
      .on_size_change(({ width }, cx) => { if (width !== this.width) { this.width = width; cx.notify(); } })
      // With the sidebar gone, what it leads to has to be here.
      .child(side.when(hidden, (el) => el
        .child(round(this.ui, t, "bots-sidebar", I("sidebar"), "Show sidebar", () => app.run("layout.show", { id: "bots-sidebar" })))
        .child(round(this.ui, t, "bots-switch", I("terminal"), "Go to herdr", (_e, cx) => host.across(cx)))))
      .child(bot || room ? this.whose(t, bot ? { kind: "bot", one: bot } : { kind: "room", one: room }, panel)
        : PAGES[at.id] ? this.pages(t, at.id) : div().flex_none().text_size(14).font_semibold().text_color(t.foreground).child(TITLES[at.id] ?? at.id ?? ""))
      .child(h_flex().flex_1().min_w(0).gap(8).items_center().justify_end()
        .when(Boolean(bot || room) && !panel, (el) => el.child(round(this.ui, t, "bots-panel", I("panel-right"), "Show details", () => app.setShared("bots.panel", true))))
        .children(panel ? [] : captions(host, this.ui, t)));
  }

  /** Whose chat it is. A press shows or hides what is known of the bot. */
  whose(t, { kind, one }, panel) {
    const { div, h_flex } = this.ui, { host } = this, word = kind === "bot" ? host.status(one.id) : "idle";
    const face = kind === "bot" ? avatar(this.ui, t, one, word, 24, card(t)) : herd(this.ui, t, host.bots.filter((bot) => one.members.includes(bot.id)), 24, card(t));
    return h_flex().id("bots-whose").flex_initial().min_w(0).max_w(340).h(36).pl(7).pr(15).gap(9).items_center().rounded(18).bg(card(t)).border_1().border_color(edge(t)).shadow_sm()
      .cursor_pointer().hover((s) => s.bg(lit(t))).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).tooltip(panel ? "Hide details" : "Show details")
      .on_click(() => host.app.setShared("bots.panel", !panel))
      .child(face).child(div().min_w(0).truncate().text_size(14).font_medium().text_color(t.foreground).child(one.name));
  }

  /** What belongs to no single bot. */
  pages(t, shown) {
    const { div, h_flex } = this.ui, { host } = this, waiting = host.needs().length;
    return h_flex().flex_none().gap(2).items_center().role("tab_list").children(Object.entries(PAGES).map(([id, name]) => h_flex().id(`bots-page-${id}`).flex_none().h(30).px(13).gap(7).items_center().rounded(15).role("tab")
      .text_size(13).text_color(id === shown ? t.foreground : t.muted).when(id === shown, (el) => el.bg(lit(t)).font_medium()).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => host.go({ kind: "page", id }, cx))
      .child(name).when(id === "home" && waiting > 0, (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(String(waiting))))));
  }
}

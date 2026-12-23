import { View, div } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, hc, keys, layout, openOverlay, props, run, setShared, shared, spaces, theme, updates, window } from "herdr";
import { AgentList, groupedBySpace } from "./agents.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { SpaceList } from "./spaces.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sidebarMode, rememberWidth, toggleSidebar } from "./sidebar.js";
import { botsSwitch, hasBots } from "./views.js";

/** A color between two, `share` of the way from the first. */
function blend(from, to, share) {
  const at = (color, i) => parseInt(color.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map(i => Math.round(at(from, i) + (at(to, i) - at(from, i)) * share).toString(16).padStart(2, "0")).join("")}`;
}
// The round buttons, as in the sidebar of the bots.
const card = t => blend(t.background, t.foreground, 0.065);
const lit = t => blend(t.background, t.foreground, 0.13);

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    this.part = options?.part ?? "spaces";
    const persist = !checking();
    if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      this.scroll = ScrollHandle.new();
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
      if (shared("herd.enabled") && persist && !shared("herd.discoveryDismissed")) {
        const refresh = cx => {
          if (!window()?.visible || this.loadingHerd || this.herdUnsupported || shared("herd.discoveryDismissed")) return;
          this.loadingHerd = true;
          cx.spawn(async cx => {
            try {
              const result = await hc(["--json", "network", "status"]);
              let status = null;
              try { status = JSON.parse(result.stdout || result.stderr); } catch {}
              if (result.code !== 0) {
                const kind = status?.error?.kind;
                if (!status || ["usage", "unknown_method", "method_not_found"].includes(kind)) {
                  this.herdUnsupported = true;
                }
                return;
              }
              this.unpaired = status.joined === false && status.sync_state !== "removed";
              if (status.joined) setShared("herd.discoveryDismissed", true);
              cx.notify();
            } catch {} finally { this.loadingHerd = false; }
          });
        };
        refresh(cx);
        cx.timer.every(60000, refresh);
      }
    }
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(8)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  round(t, id, glyph, label, action) {
    return h_flex().id(id).relative().size(32).flex_none().items_center().justify_center().rounded(16).bg(card(t))
      .text_color(t.muted).hover(s => s.bg(lit(t)).text_color(t.foreground)).cursor_pointer().role("button").accessibility_label(label).tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  top(t, narrow, mac) {
    const toggle = this.round(t, "sheet-sidebar-toggle", "sidebar", narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar", toggleSidebar);
    // In a rail the window's own buttons take this row: the button below the agents expands it too.
    if (narrow) return h_flex().size_full().items_center().justify_center().when(!mac || window()?.fullscreen || window()?.titlebar !== "none", el => el.child(toggle));
    const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
    return h_flex().size_full().px(12).gap(9).items_center().justify_end()
      .child(this.round(t, "sheet-search", "search", ["Search or run", hint].filter(Boolean).join("  "), () => run("app.palette"))).child(toggle);
  }

  // "Agents 12": the window has no status row to count them. Grouped by space, no
  // "Needs you" group says how many need you, so the heading does.
  agentsTitle(t) {
    const list = agents();
    const needs = groupedBySpace() ? list.filter(a => a.status === "blocked").length : 0;
    return h_flex().gap(6).items_center().child("Agents")
      .when(list.length > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(list.length))))
      .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)));
  }

  heading(t, title) {
    return h_flex().h(30).flex_none().px(8).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  /** What does not belong to one space: the computers, and the settings with a dot once an update is there. */
  tools(t, make) {
    const machine = spaces().find(s => s.active)?.machine ?? null, { app, mode } = updates();
    return [
      make(t, "sheet-machines", machine ? "server" : "monitor", machine ?? "This computer", () => openOverlay({ mod: "sheet-side", kind: "popup", width: 220, height: 320, props: { menu: "machines" } })),
      make(t, "sheet-settings", "settings", "Settings", () => run("app.settings")).relative()
        .when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent))),
    ];
  }

  footer(t, narrow) {
    if (narrow) return h_flex().size_full().items_center().justify_center().children(hasBots() ? [botsSwitch(t, true, lit(t))] : []);
    return h_flex().id("sheet-foot").size_full().pl(9).pr(12).gap(8).items_center().justify_end()
      .children(hasBots() ? [botsSwitch(t, false, lit(t))] : []).children(this.tools(t, this.round));
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spaceList(t, narrow) {
    const allSpaces = spaces();
    const spaceRows = this.spaces.rows(t, narrow, allSpaces);
    const active = allSpaces.find(s => s.active)?.id;
    if (active !== this.revealed || this.spaces.activeAt !== this.revealedAt || this.narrow !== narrow) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex().size_full().min_h(0).text_size(13)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .child(this.heading(t, narrow ? "" : "Spaces").mt(1).mx(narrow ? 0 : 8)
        .when(narrow, el => el.justify_center().px(0))
        .child(this.button(t, "sheet-new-space", "plus", "New space", () => run("space.new"))))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.spaces.activeAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows));
  }

  herdDiscovery(t) {
    return v_flex().id("herd-discovery").flex_none().mx(8).mb(7).p(8).gap(4).rounded(8)
      .bg(t.raised).border_1().border_color(t.border)
      .child(h_flex().items_start().gap(5)
        .child(div().flex_1().min_w(0).font_medium().text_size(12).text_color(t.foreground).child("Reach your spaces from anywhere"))
        .child(this.button(t, "herd-discovery-dismiss", "x", "Dismiss herd setup", () => setShared("herd.discoveryDismissed", true)).size(19)))
      .child(div().text_size(11.5).line_height("15px").text_color(t.muted).child("Pair your phone or other computers without SSH config."))
      .child(div().id("herd-discovery-setup").self_start().px(7).py(3).rounded(5).bg(t.hover).text_size(11.5)
        .text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.selected))
        .on_click(() => run("mod.open", { name: "machine-add" })).child("Set up"));
  }

  agentList(t, narrow) {
    const grouped = groupedBySpace();
    const sort = this.button(t, "sheet-agent-sort", grouped ? "layers" : "clock",
      `Sort agents: ${grouped ? "Grouped by space" : "Priority"}`,
      () => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }));
    return v_flex().size_full().min_h(0).text_size(13)
      .when(!narrow, el => el.child(this.heading(t, this.agentsTitle(t)).mx(8).mt(6).child(sort)))
      .when(!narrow && agents().length === 0, el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Older versions and agents inside tmux may not report it.")
        .child("Agents show up here once they report their status.")))
      .child(v_flex().id("sheet-agents").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").children(this.agents.rows(t, narrow)))
      .when(!narrow && this.unpaired && !shared("herd.discoveryDismissed"), el => el.child(this.herdDiscovery(t)))
      // The footer has room for one button in a rail.
      .when(narrow, el => el.child(v_flex().flex_none().gap(2).items_center().children(this.tools(t, this.button))
        .child(this.button(t, "sheet-agents-expand", "chevron-right", "Expand sidebar", toggleSidebar))));
  }

  render() {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    switch (this.part) {
      case "top": return this.top(t, narrow, window()?.platform === "macos");
      case "foot": return this.footer(t, narrow);
      case "agents": return this.agents ? this.agentList(t, narrow) : div().size_full();
      default: return this.spaces ? this.spaceList(t, narrow) : div().size_full();
    }
  }
}

// The default layout keeps the terminals and the pages of the bots mod in one
// stack. These rows open a page; choosing a space or an agent brings the
// terminals back by itself.

import { svg, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { layout, run, setShared, shared } from "herdr";
import { findNode } from "./sidebar.js";

const PAGES = [
  { id: "home", label: "Home", icon: "mods/bots/home.svg" },
  { id: "automations", label: "Automations", icon: "mods/workspace-chrome/clock.svg" },
];
const stack = () => findNode(layout(), "center");

/** Whether this layout has a place for the pages. Someone's own may not. */
const hasPages = () => stack()?.children?.some(c => c.id === "home") ?? false;
/** Whether a page covers the terminals. */
export const pageShown = () => stack()?.active === "home";

function open(id) {
  setShared("bots.at", { kind: "page", id, t: Date.now() });
  if (!pageShown()) run("layout.select", { stack: "center", child: "home" });
}

/** The rows over the spaces; in the rail, their marks. */
export function pageRows(t, narrow) {
  if (!hasPages()) return [];
  const at = pageShown() ? shared("bots.at") ?? { kind: "page", id: "home" } : null;
  const needs = shared("bots.needs") ?? 0;
  const row = ({ id, label, icon }) => {
    const on = at?.kind === "page" && at.id === id, waits = id === "home" && needs > 0;
    const says = waits ? `${label}: ${needs} ${needs === 1 ? "needs" : "need"} you` : label;
    const el = h_flex().id(`sheet-page-${id}`).flex_none().items_center().rounded(7).cursor_pointer().role("button").accessibility_label(says)
      .text_color(on ? t.foreground : t.muted).when(on, el => el.bg(t.selected)).when(!on, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
      .on_click(() => open(id));
    if (narrow) return el.relative().w(32).h(26).justify_center().tooltip(says).child(svg(icon).size(15))
      .when(waits, el => el.child(div().absolute().top(2).right(2).size(6).rounded_full().bg(t.blocked)));
    return el.h(30).px(8).gap(9).child(svg(icon).size(15).flex_none()).child(div().flex_1().min_w(0).truncate().child(label))
      .when(waits, el => el.child(div().flex_none().text_size(11.5).text_color(t.blocked).child(String(needs))));
  };
  return [v_flex().flex_none().mt(narrow ? 2 : 8).when(narrow, el => el.items_center()).when(!narrow, el => el.px(8)).gap(1).children(PAGES.map(row))];
}

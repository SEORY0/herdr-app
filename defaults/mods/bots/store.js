// What nightherd-botd says at one look. The sidebar, the page and the panel are
// copies of this mod that show together: they draw from the same look, so that
// the daemon is asked once and not by each of them.

const NOTHING = { bots: [], rooms: [], routines: [], tasks: [], connections: [], waiting: [], outgoing: [], problems: [], settings: null, autostart: null, agents: [], library: null };
/** A look that takes longer than this belongs to a copy that is gone. */
const LOST = 15000;

async function ask(botd) {
  let daemon = { state: "online" };
  try {
    await botd(["status"]);
  } catch (e) {
    // Without a daemon the commands still answer, from the files.
    daemon = e.code === "not_running" ? { state: "offline" } : e.code === "missing" ? { state: "missing" } : { state: "error", error: e.message };
  }
  if (daemon.state === "missing") return { daemon };
  try {
    const all = await botd(["overview"]);
    const waiting = all.waiting ?? [];
    // A post is decided on with all it says, and not by its first line.
    const outgoing = waiting.some((one) => one.kind === "outgoing") ? (await botd(["channel", "list"])).waiting ?? [] : [];
    // The daemon that runs does not know yet that there are skills for coding work, that such work can go to the cloud, or that bots ask with options to pick from.
    const { coding } = all.settings ?? {}, early = (all.settings && !(coding?.packs && "cloud" in coding)) || all.bots?.some((bot) => bot.open_choices === undefined);
    if (daemon.state === "online" && early) daemon = { state: "old" };
    return {
      daemon, waiting, outgoing, bots: all.bots ?? [], rooms: all.rooms ?? [], routines: all.routines ?? [], tasks: all.tasks ?? [],
      connections: all.channels ?? [], problems: all.problems ?? [], settings: all.settings ?? null, autostart: all.autostart ?? null,
    };
  } catch (e) {
    // From before there was one look: the daemon that still runs, or the program itself.
    if (e.code === "unknown_op") return { daemon: { state: "old" } };
    if (e.code === "usage") return { daemon: { state: "outdated" } };
    return { daemon: daemon.state === "error" ? daemon : { state: "error", error: e.message } };
  }
}

export function lookout() {
  let asked = 0, told = 0, since = 0;
  return {
    ...NOTHING,
    daemon: { state: "loading" },
    version: 0, // grows with every look that says something else
    at: 0, // when the last one was over
    said: "",
    changed: new Set(), // bots whose terminal still runs with what they were before

    /** Whether somebody should look: it has been a while, less so with work under way. */
    due(now = Date.now()) {
      if (since && now - since < LOST) return false;
      return now - this.at >= (this.tasks.length > 0 || this.bots.some((bot) => (bot.queue?.queued ?? 0) + (bot.queue?.delivering ?? 0) > 0) ? 2500 : 8500);
    },

    /** A look of the caller's own: never one that began before what the caller just did. `meet` finds the programs there are. */
    async look(botd, meet) {
      const mine = ++asked;
      since = Date.now();
      const [found, agents] = await Promise.all([ask(botd), meet?.().catch(() => null)]);
      found.agents = agents ?? this.agents;
      // It comes with the program, so once is enough.
      found.library = this.library ?? (found.settings?.coding?.packs ? (await botd(["library", "list"]).catch(() => null))?.packs ?? null : null);
      if (mine === asked) since = 0;
      // One that began later has already told.
      if (mine < told) return;
      told = mine;
      this.at = Date.now();
      const said = JSON.stringify(found);
      if (said === this.said) return;
      Object.assign(this, found, { said, version: this.version + 1 });
    },
  };
}

/** The one that all copies of this mod share. */
export const everyone = lookout();

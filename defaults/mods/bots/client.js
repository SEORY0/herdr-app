// Talks to herdr-botd through its command line. Every command prints one JSON
// object: { ok: true, ... }, or { ok: false, error, code }.

export class BotdError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Where herdr-botd may be: on PATH, else where a person's own builds go. */
export const places = (home) => ["herdr-botd", `${home}/.local/bin/herdr-botd`, `${home}/.cargo/bin/herdr-botd`];

/** A function that runs one command and returns its answer, or throws a BotdError:
 *  the daemon's own codes, or `missing`, `no_answer` and `bad_answer`. */
export function client(exec, commands) {
  let found = null;
  return async function botd(args, options = {}) {
    for (const command of found ? [found] : commands) {
      let result;
      try {
        result = await exec(command, ["--json", ...args], { timeout: options.timeout ?? 30000 });
      } catch (e) {
        const why = String(e?.message ?? e);
        // Not there: look in the next place, and look again next time if it was there before.
        if (/cannot start|not found|no such file/i.test(why)) {
          found = null;
          continue;
        }
        throw new BotdError("no_answer", why);
      }
      found = command;
      let answer;
      try {
        answer = JSON.parse(result.stdout);
      } catch {
        throw new BotdError("bad_answer", (result.stderr || result.stdout || "herdr-botd printed nothing").trim());
      }
      if (!answer?.ok) throw new BotdError(answer?.code ?? "failed", answer?.error ?? "herdr-botd refused");
      return answer;
    }
    throw new BotdError("missing", "herdr-botd is not installed");
  };
}

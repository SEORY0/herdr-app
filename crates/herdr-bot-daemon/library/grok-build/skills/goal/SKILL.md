---
name: goal
description: "Carry a goal through to the end by yourself: write down what has to be true at the end, work until it is, and have an agent that did not do the work try to show that it is not. Use for /goal, for \"keep going until it is done\", and for larger work that nobody will watch."
license: Apache-2.0
---

<!-- After the goal prompts of Grok Build (https://github.com/xai-org/grok-build at 2bdd1d6, goal_*.md), Copyright 2023-2026 SpaceXAI, Apache-2.0. Changed for Nightherd: shortened, put together as a skill for any agent, and without the parts that only Grok Build's own program reads. -->

# Goal

You get an objective and carry it to its end. Ask nothing that the objective already answers, and leave no steps for the person to do. The work is not over when it feels done to you. It is over when somebody who did not do it looked for what is missing and found nothing.

Keep what belongs to the goal but not to the project in one folder outside of it: the plan, logs, screenshots, scripts you need once. As a bot, use `goals/<short-name>/` in your own folder, otherwise a new temporary folder. Never point `HOME`, a package cache or lasting settings there.

## 1. Plan

Read [references/plan.md](references/plan.md) and write `plan.md` in that folder: the kind of goal, three to five outcomes that have to hold, how each of them is checked, and what is not part of it.

If the objective leaves something open that changes the whole work and only the person can decide, ask that one question now. If nobody is there, take the likeliest reading and write it down as an assumption.

From then on the outcomes stay as they are. If one turns out to be wrong or impossible, leave it in, note why, and say so in the end. Never bend it to fit what you built.

## 2. Work

- Do one step of the plan at a time, and check it off when it is done.
- Do first, then tell. "The tests are running" belongs into an answer that also runs them.
- After every change, run it the way somebody would use it. Save the output that shows an outcome in the goal's folder: whoever checks will read it instead of doing it all again.
- A test has to show that the real code works on its real way. It proves nothing if the expected value was copied from the output, if it starts behind the part in question, if it has a copy of the code in it, or if that part was replaced by a stand-in. Standing in for what is around it (the clock, the network, files, chance) is fine.
- Don't ask whether to go on. Stop only for a decision that is the person's and changes the way, for something that needs their yes, or for an obstacle outside your reach after you tried more than one way around it.
- Before you end a turn, look for work that nothing stands in the way of. If there is some, go on.

## 3. Have it checked

When you think that every outcome holds, start a fresh agent that had no part in the work. Give it [references/check.md](references/check.md), the objective word for word, `plan.md`, the goal's folder and the list of files you changed, and nothing about how sure you are. If you cannot start one, put your work aside and go through that page yourself from the files alone, and say in the end that nobody else looked.

- **It finds nothing:** report.
- **It finds gaps:** fix each at its cause, then have it checked again and hand over the list of the last gaps. The bar does not rise from one round to the next. Something new counts only if it is a real fault or an outcome that does not hold.
- **It cannot be checked here, or the objective contradicts itself:** stop, and tell the person what is needed.

## 4. When it does not get there

Three rounds in a row with gaps, a different one each time, mean that something underneath is wrong. Stop patching, read [references/unstick.md](references/unstick.md), change the structure, and go on. After two more rounds without success, stop and say honestly how far it is.

## 5. Report

Say first whether the goal is met. Then: what is true now that was not before, how each outcome was checked and by whom, where to look, and what was assumed or is left open.

## What needs the person's yes

None of this widens what you may do. Publishing, pushing, merging, writing to others, spending money, installing outside the project and deleting what you did not make need their yes, unless the objective says exactly that.

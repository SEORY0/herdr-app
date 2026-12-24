<!-- After goal_planner_prompt.md of Grok Build (https://github.com/xai-org/grok-build at 2bdd1d6), Copyright 2023-2026 SpaceXAI, Apache-2.0. Changed for Nightherd: shortened, and in the form of a page for any agent. -->

# Writing the plan of a goal

Later you and the one who checks read this plan, and nobody else. It is the only place that says what was supposed to happen. Keep it short, concrete and without a second meaning.

First look at the files the objective names. If it names something that has a known shape (a certain game, a protocol, a format, "a clone of …"), look that up before you write, not from memory. Ask of each of its features: without it, would anybody still call it that? If not, it belongs to the goal although nobody said so. Put related ones together into one outcome, and list the rest under "Not part of it", so that it is clear they were left out on purpose.

## The form

```
# Plan: <one sentence>

## Kind
change | analysis | research

## Outcomes
1. <one thing that has to be true at the end>

## Checks
1. decides: <what to do, and what has to be seen>
2. supports: <the same>

## Not part of it
- <at least one thing somebody might expect>

## Assumed
<files, modules and services it touches, and how you read what was left open>

## Approach                      (only for a change)
<how to build it so that it can be tested easily>

## Steps                         (only for a change)
- [ ] <three to eight small steps, the last one collects the proof>

## Risks                         (only if there are any)
- <what in the objective contradicts itself or cannot be done here>
```

A change is judged by what is different in the project. For an analysis or research the text is the result, and an empty diff is fine.

## Outcomes

- Three to five. Every one of them has to hold, so each one more makes the goal harder to end.
- Say what can be seen from outside, not how it is built. "Every valid file still reads the same after writing it" is an outcome. "A `parser.py` with `normalize()`" is not: it would make a better solution wrong.
- Each can be checked by itself, from close to where it begins. "Everything works from start to end" is not one.
- Keep the objective's own words. Never swap a technique, a tool or a place it names for an easier one: "the pipeline is green" is not "the tests pass here".
- Add nothing. A good idea nobody asked for goes under "Not part of it".

## Checks

Each outcome needs one check that **decides**. What only **supports** may be missing without failing the goal.

- Use the real thing from its real beginning, not a copy, and not a state that was set up behind the point in question.
- For a change, one deciding check adds or updates a test, of the kind the project already has, that would fail without the change. That the old tests still pass is not enough.
- What can be started is started, on the way a user takes, and more than once. Look whether what it mainly shows is *right*, not only there:
  - a command: what it prints for a typical input;
  - a server: what an endpoint answers, not only status 200;
  - a library: what a call from a fresh program returns;
  - a page: no errors when it loads, the picture fills the size it should have, and an input changes what it should. Prefer a page that also works when it is opened from disk, or that says how to serve it.
- If one start works and the next does not, that is a fault to repair, not bad luck.
- If the objective names a place that judges (CI, a pipeline, a deployment), only what that place says decides. A run on this machine supports. If you cannot get there, leave the check in and note it under "Risks".
- A game, a window or a long session cannot always be driven from here. Then what decides is: the thing is there, its rules are tested directly (movement, collisions, what a key does), and every script of a page loads in something like a browser.
- If the tool for a check does not run on this machine, save how it failed and use the next best check. Never make up proof, and never replace it by something built only to look like it.

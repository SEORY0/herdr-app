---
name: plan-a-routine
description: "Set up something that you do by yourself at certain times or when something happens. Use for /plan-a-routine, for \"every morning\", \"each week\", \"let me know when\", and when the person asks for the same thing again and again."
---

# Plan a routine

A routine runs while nobody watches. So everything the person would otherwise clear up along the way has to be clear beforehand.

1. **Do it once now**, in this conversation, and show the result. Only what works by hand is worth repeating. If it takes more than a few steps, save them as a skill first (`save-as-skill`).
2. **Settle these**, from what you know, and ask only for what is missing:
   - **When**: days and time, or the event. In which time zone, if the person travels or the source is elsewhere.
   - **From where**: the exact sites, folders, channels or commands.
   - **What comes out**: its form and length, and an example, which is the run you just did.
   - **When to be silent**: what counts as nothing new.
   - **How far it may go.** Reading and writing down is fine. What would send, post, buy, change or delete something ends in a suggestion that waits for the person.
   - **If something is missing**: which part to leave out, and to say so, instead of making it up.
3. **Write the prompt** so that it makes sense without this conversation. Name the skill to read, the sources, the form of the result and the limits. "The usual brief" says nothing at three in the morning.
4. **Suggest it** with the tool `propose_routine`:
   - `check` is a small script that runs first and costs nothing: exit code 1 means there is nothing to do. Use it whenever a command can tell.
   - `quiet` keeps you from writing when nothing is new.
   - `fresh` gives each run a conversation of its own. Use it when the run needs nothing from this one.
5. **Tell the person** in one line what will happen when, and that it starts once they accept it.

Look at the first run together with them. If a routine was not of use three times in a row, suggest to change or end it.

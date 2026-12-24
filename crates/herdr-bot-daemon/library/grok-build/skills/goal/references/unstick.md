<!-- After goal_strategist_prompt.md of Grok Build (https://github.com/xai-org/grok-build at 2bdd1d6), Copyright 2023-2026 SpaceXAI, Apache-2.0. Changed for Nightherd: shortened, and in the form of a page for any agent. -->

# When a goal is stuck

Several rounds failed, and each time for another reason. One more patch will not end that. Find out why, and change one thing about the structure. A fresh agent sees it more easily than the one who did the work: give it this page, the objective, the plan, the goal's folder and the gaps of all rounds.

1. **Look.** Read the gaps of all rounds side by side, the plan, the saved output and the diff. What do they have in common?
2. **Name the cause** in one to three sentences. Usually it is one of these:
   - a part that is so tangled that it cannot be tested alone, and every repair breaks something else;
   - tests that do not touch the real code on its real way;
   - a part whose design works against the objective and has to be written anew.
3. **Suggest one change of structure**, in small steps that can each be checked: take apart what is one big piece, separate rules from input and output, make what is in question callable by itself, or write one part anew from a short description.
4. **Say why this ends it**: which gaps can be tested or closed then.

Change the way, never the goal. The objective, the outcomes and the checks stay as they are.

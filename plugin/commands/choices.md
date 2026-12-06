---
description: Only where Vecteur's choices card is on: show the choices the last answer rests on that you did not give
allowed-tools: mcp__vecteur__vecteur_choices_card
---
Call `vecteur_choices_card` once, with:
- `conversation`: this conversation's asks and answers as plain text, oldest first, ending with the last answer, each prefixed `Ask:` or `Answer:`;
- `project_id` and `run_id`: only when the last answer came from Vecteur's cloud agent (a `/vecteur:ask` Run in this conversation); otherwise leave them out.

If the result has `card`, show its choices as a table with the columns Choice, Chosen, Alternative, Effect, in the card's order and words, and then its `note` if there is one. If the result has `available: false`, show its `message` as it is, in one line. Add nothing of your own about the choices.

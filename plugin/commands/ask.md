---
description: Ask Vecteur's cloud agent (space toolchain, curated data, a Study on the web)
argument-hint: <your engineering ask>
allowed-tools: mcp__vecteur__vecteur_project_list, mcp__vecteur__vecteur_run_start, mcp__vecteur__vecteur_run_status, mcp__vecteur__vecteur_run_get
---
Send this ask to Vecteur's cloud agent, word for word, through the `vecteur` MCP server, and bring its answer back here.

Ask: $ARGUMENTS

1. If the ask above is empty, ask me for it and stop.
2. Call `vecteur_project_list`. Use `folder.project_id` when it is set, with no question.
   Otherwise this folder is not linked to a Vecteur Project, and you never create or link one on your own. Tell me so in one line and ask me: create a new cloud Project named after this folder (`folder.name`) and link this folder to it, yes or no? Then stop and wait for my answer; the ask is not sent yet.
   Only when I answer yes: call `vecteur_project_create` with that name, then `vecteur_project_link` with the new id, tell me in one line that this folder is now linked to that Project, and go on to step 3.
   On any other answer create nothing, link nothing, do not send the ask, and say that `/vecteur:link` links this folder to an existing Project.
3. Call `vecteur_run_start` with that project_id, the ask exactly as written, and a new request_key (16 letters or digits). Then call `vecteur_run_status` with the same project_id and its run_id about every 20 seconds until `terminal` is not empty. Say nothing while it works, except one line if it takes more than two minutes.
4. Call `vecteur_run_get` with that project_id and run_id. Show the answer: the `markdown` of the last event whose kind is `synthesis`, unchanged. Under it list the files the Run delivered (each `artifact` event's `path`), then the Study's web link (`folder.web_url`, or `web_url` from the link step), then `Run <run_id> · <terminal>`.
5. If a call fails, show its error code and message in one line and stop; never send the ask twice.

Do not answer the ask yourself and do not change it.

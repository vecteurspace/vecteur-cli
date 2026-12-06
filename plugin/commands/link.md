---
description: Link this folder to a Vecteur Project (create one or pick one)
argument-hint: [project name or id]
allowed-tools: mcp__vecteur__vecteur_project_list, mcp__vecteur__vecteur_project_create, mcp__vecteur__vecteur_project_link
---
Link this folder to a Vecteur Project through the `vecteur` MCP server.

Wanted: $ARGUMENTS

1. Call `vecteur_project_list`. If `folder.project_id` is set and nothing was asked above, say which Project this folder is linked to (name, id, `folder.web_url`) and stop.
2. If a name or id was asked above and matches one Project (id first, then exact name), call `vecteur_project_link` with its id. If it matches none, call `vecteur_project_create` with that name, then `vecteur_project_link`.
3. If nothing was asked, show the Projects as a numbered list (name, role, id) with one more line "New Project named after this folder", ask me to choose, and link the one I choose (creating it first if I chose the new one).
4. Answer in one line: the folder, the Project's name and id, and its web link. If a call fails, show its error code and message in one line.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VecteurClient, resolveOrigin } from "./client.js";
import { credentialsPath, readCredentials } from "./credentials.js";
import { OWNER_CONTRACT_IDENTITY } from "./contract.js";
import { terminalText } from "./format.js";

/** Read-only diagnostics shared by the shell command and the interactive session. */
export async function diagnose({ env = process.env, origin, client, offline = false } = {}) {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const saved = env.VECTEUR_TOKEN ? null : readCredentials(env);
  origin = resolveOrigin(env, saved, origin);
  const token = client?.config?.token ?? env.VECTEUR_TOKEN ?? saved?.logins?.[origin]?.token;
  client ??= new VecteurClient({ origin, token, timeout: 5_000 });
  const file = credentialsPath(env), folderFile = join(dirname(file), "folders.json");
  const lines = [
    `Vecteur ${manifest.version} · Node ${process.versions.node} (requires ${manifest.engines.node}) · ${process.platform}`,
    `Origin: ${origin}`, `Client contract: ${OWNER_CONTRACT_IDENTITY}`,
    `Terminal: ${process.stdin.isTTY && process.stdout.isTTY ? "interactive" : "non-interactive"}; TERM=${env.TERM ?? "unset"}; ${env.NO_COLOR !== undefined ? "no color" : "color permitted"}`,
    `Credentials: ${file}`, `Folder registry: ${folderFile}`,
    `Store locks: credentials=${existsSync(file + ".lock") ? "present" : "absent"}, folders=${existsSync(folderFile + ".lock") ? "present" : "absent"}`,
  ];
  const { autoMode, installation, installationText, manualCommand } = await import("./update.js");
  lines.push(installationText(installation({ env })));
  let ok = true;
  if (offline) lines.push("Offline: network and update checks disabled.");
  else try {
    const ready = await client.readiness();
    lines.push(`Origin: reachable and ready; contract ${ready.compatible ? "matches" : "DIFFERS"}`, `Server contract: ${ready.contract}`);
    ok = ready.compatible;
  } catch (error) { ok = false; lines.push(`Origin: ${error.code ?? "unavailable"}: ${error.message}`); }
  if (token && !offline) {
    try { const account = await client.accountMe(); lines.push(`Login: ${account.email} (${account.id})`); }
    catch (error) { ok = false; lines.push(`Login: ${error.code ?? "unavailable"}: ${error.message}`); }
  } else lines.push("Login: not signed in; vecteur or vecteur login");
  lines.push("Device pairing, grants, companion and desktop permissions: unavailable in stage 1.");
  const info = installation({ env }), mode = autoMode({ env, info, origin });
  lines.push(`Updates: automatic ${mode === "auto" ? "(verified, in the background, for the next start)" : mode === "ask" ? "check only (/config)" : "off (--no-auto-update, VECTEUR_NO_AUTO_UPDATE or /config)"}${mode === "auto" && info.reason ? `; this installation is updated by hand: ${manualCommand(info, "latest")}` : ""}. vecteur update --check names this exact installation.`);
  const { ownStatusLine } = await import("./inside.js"), own = ownStatusLine(process.cwd(), env);
  lines.push(`Inside Claude Code: /vecteur:ask and /vecteur:link for each session vecteur opens; status line ${own
    ? `yours (${own}), kept: Vecteur adds none` : "Vecteur's (vecteur statusline), for that session only"}. Nothing is written to its settings.`);
  return { ok, text: terminalText(lines.join("\n")) };
}

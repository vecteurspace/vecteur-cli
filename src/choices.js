/** The choices card in Vecteur's terminal and through MCP (Journal D-344, D-345; the card's
 * design, C2 and C3): a separate reading of a finished answer, printed as text under it, and a follow-up drafted from one item that
 * the engineer edits and sends. The words and the draft's frame are `./choices-card.js`, GENERATED from the web's owner
 * (`frontend/src/run/choices.ts`); this file only lays them out. Every string reaches the screen through the terminal's
 * own filter (`terminalText`): the record's strings are printed, never interpreted. */
import { CHOICES_WORDS, choicesRefusal, draftOf, itemLines, setAsideSentence } from "./choices-card.js";

export { CHOICES_WORDS, choicesRefusal, draftOf, setAsideSentence };

const flat = text => String(text ?? "").replace(/\s+/g, " ").trim();

/** A closed card as the terminal prints it: the title and its provenance in grey words, then one numbered item per choice
 * with its two lines, and what was set aside. Zero items says so. */
export function choicesLines(record) {
  const items = Array.isArray(record?.choices) ? record.choices : [];
  const lines = [CHOICES_WORDS.title, CHOICES_WORDS.provenance];
  if (!items.length) lines.push(CHOICES_WORDS.none);
  items.forEach((item, index) => {
    const { chose, effect } = itemLines(item);
    lines.push(`  ${index + 1}  ${flat(item.choice)}`, `     ${chose}`, ...(effect ? [`     ${effect}`] : []));
  });
  const aside = setAsideSentence(record?.set_aside);
  if (aside) lines.push(aside);
  return lines.join("\n");
}

/** The sentence a card's end says when it holds no record (failed, cancelled), or `null` when there is a record. */
export const unmade = value => (value?.record ? null : CHOICES_WORDS.unmade);

const URL_RUN = /https?:\/\/\S+/gi;
const PLACED_CHARS = 65_536;
/** The `placed` texts of a send (read door R6): the URLs of the texts the product put in the prompt, as one text; over
 * PLACED_CHARS, the ask's own URLs instead (fails closed: the runner then takes none from the ask). The web composer's
 * `placedUrls` (frontend/src/run/compose.ts) is the same rule. */
export function placedUrls(texts, ask) {
  const urls = [...new Set(texts.flatMap(text => text.match(URL_RUN) ?? []))];
  if (!urls.length) return [];
  const joined = urls.join("\n");
  return [joined.length <= PLACED_CHARS ? joined : (ask.match(URL_RUN) ?? []).join("\n").slice(0, PLACED_CHARS)];
}

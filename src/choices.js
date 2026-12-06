/** The choices card in Vecteur's terminal and through MCP (Journal D-344, D-345; design runtime/v8/V82/TEAMSYNC/DESIGN.md
 * C2, C3): a separate reading of a finished answer, printed as text under it, and a follow-up drafted from one item that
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

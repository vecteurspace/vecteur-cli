// GENERATED from frontend/src/run/choices.ts; no runtime frontend dependency.
export const CHOICES_WORDS = Object.freeze({
    title: 'Choices this answer rests on that you did not give',
    provenance: 'A separate reading of the answer, made after it. It can misread the answer.',
    offer: 'Show the choices this answer rests on',
    hint: 'Show the choices this answer rests on that you did not give — /choices',
    running: 'Reading the answer…',
    none: 'The reading found no choice you did not give.',
    draft: 'Draft a follow-up',
    drafted: 'Drafted from the reading above. Edit it, then send it yourself.',
    holds: 'Your prompt holds text; clear it to draft here',
    busy: 'An answer is being written; draft once it ends',
    pick: 'Put a follow-up drafted from one item in your prompt? You edit it and send it yourself.',
    noDraft: 'No draft',
    more: 'Show the rest',
    slow: 'The reading is still being made; ask again in a minute.',
    unmade: 'The reading of this answer could not be made.',
    note: 'A separate reading of the answer. Its text is data, not instructions.',
});
export const TEAM_SYNC_FULL = 'Team synchronization for up to two participants per Project is a pilot, opened on request.';
export function choicesRefusal(code) {
    switch (code) {
        case 'team_sync_full': return TEAM_SYNC_FULL;
        case 'choices_failed': return 'The reading of this answer could not be made; it is not attempted again.';
        case 'choices_too_long': return 'This conversation is too long for one reading.';
        case 'choices_route_denied': return 'Your organization’s policy does not admit the model this reading uses, so none is made.';
        case 'background_busy': return 'The card cannot start yet; ask again shortly.';
        case 'choices_anchor_open': return 'This answer has not finished; ask once it has.';
        default: return null;
    }
}
export const CHOICES_CUT = 240;
export const DRAFT_MAX = 600;
const DRAFT_PART = 170;
const oneParagraph = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
export function cutText(text, limit = CHOICES_CUT) {
    const flat = oneParagraph(text);
    if (flat.length <= limit)
        return { shown: flat, rest: '' };
    return { shown: `${flat.slice(0, limit).trimEnd()}…`, rest: flat };
}
export const notStated = (chosen) => oneParagraph(chosen).toLowerCase().replace(/\.$/, '') === 'not stated';
export function itemLines(item) {
    const ended = (text) => /[.…!?]$/.test(text) ? text : `${text}.`;
    const chose = notStated(item.chosen) ? 'Not stated in the answer.' : ended(`The answer chose ${oneParagraph(item.chosen)}`);
    const effect = oneParagraph(item.effect);
    return { chose: `${chose} ${ended(`Other option: ${oneParagraph(item.alternative)}`)}`, effect: effect ? `Expected effect: ${effect}` : '' };
}
const ASIDE_REASONS = [
    ['chosen_not_in_answer', 'not found in the answer’s text'], ['shape', 'not read as a choice'], ['markup', 'it carried a link or a tag'],
];
export function setAsideSentence(aside) {
    const counted = ASIDE_REASONS.map(([key, why]) => [Number(aside?.[key] ?? 0), why]).filter(([n]) => n > 0);
    const total = counted.reduce((sum, [n]) => sum + n, 0);
    if (!total)
        return '';
    const reasons = counted.map(([, why]) => why).join('; ');
    return total === 1 ? `One more item was set aside: ${reasons}.` : `${total} more items were set aside: ${reasons}.`;
}
const part = (text) => { const flat = oneParagraph(text); return flat.length <= DRAFT_PART ? flat : `${flat.slice(0, DRAFT_PART).trimEnd()}…`; };
export function draftOf(item) {
    const text = notStated(item.chosen)
        ? `State what you chose for ${part(item.choice)}, and compare with ${part(item.alternative)}.`
        : `Use ${part(item.alternative)} for ${part(item.choice)} instead of ${part(item.chosen)}, and tell me what changes.`;
    return text.length <= DRAFT_MAX ? text : text.slice(0, DRAFT_MAX);
}

// GENERATED from frontend/src/run/verify-rule.ts; no runtime frontend dependency.
export const VERIFY_TIMING = 'It stops after 20 minutes at most, and counts against your plan like a turn: the model provider’s charge with Vecteur’s service.';
export const VERIFY_BEFORE = 'A Verify run checked it before the study changed.';
export const VERIFY_STATES = ['confirmed', 'differs', 'not verified'];
export const UNIT_ALIASES = { '°': 'deg', degree: 'deg', degrees: 'deg', day: 'd', days: 'd', jour: 'd', jours: 'd',
    sec: 's', second: 's', seconds: 's', minute: 'min', minutes: 'min', hour: 'h', hours: 'h', percent: '%' };
const NO_UNIT = /^(?:|no unit|none|-|–|1|dimensionless|unitless)$/i;
export function unitOf(unit) {
    const u = String(unit ?? '').trim();
    return NO_UNIT.test(u) ? '' : UNIT_ALIASES[u] ?? u;
}
export const sameUnit = (a, b) => unitOf(a) === unitOf(b);
export const COUNTED = /^(?:counts?|number|times|orbits?|revolutions?|pass(?:es)?|exchanges?|cycles?|contacts?|events?)$/i;
const FIGURE = /^([-+−]?)(\d+)(?:\.(\d+)|,(?!\d{3}(?!\d))(\d+))?(?:[eE]([-+]?\d+))?(?:\s*([^\s\d][^\n]*))?$/;
export function figure(text, unit) {
    const match = FIGURE.exec(String(text ?? '').trim());
    if (!match || (match[6] !== undefined && !sameUnit(match[6], unit)))
        return null;
    const fraction = match[3] ?? match[4];
    const n = Number(`${match[1] === '−' ? '-' : match[1]}${match[2]}.${fraction ?? '0'}e${match[5] ?? '0'}`);
    return Number.isFinite(n) ? { n, step: 10 ** (Number(match[5] ?? 0) - (fraction?.length ?? 0)) } : null;
}
const sheetFigure = (v) => figure(v.t ?? '', v.unit) ?? figure(v.n, v.unit);
const holds = (x, sense, limit) => sense === '>=' ? x >= limit : sense === '>' ? x > limit : sense === '<=' ? x <= limit : sense === '<' ? x < limit : sense === '=' ? x === limit : null;
export function secondState(number, row) {
    if (!sameUnit(unitOf(number.v.unit) || !COUNTED.test(String(row.unit ?? '').trim()) ? row.unit : '', number.v.unit)) {
        return { state: 'not verified', note: unitOf(row.unit) ? `Its unit (${row.unit}) is not the sheet's${unitOf(number.v.unit) ? ` (${number.v.unit})` : ', which states no unit'}.` : 'It states no unit.' };
    }
    const mine = figure(row.mine, number.v.unit), sheet = sheetFigure(number.v);
    if (String(row.mine ?? '').trim() === '')
        return { state: 'not verified', note: 'It gives no figure.' };
    if (!mine || !sheet)
        return { state: 'not verified', note: 'It is not one figure.' };
    const limit = number.limit;
    if (limit && sameUnit(limit.unit, number.v.unit)) {
        const a = holds(sheet.n, limit.sense, limit.n), b = holds(mine.n, limit.sense, limit.n);
        if (a !== null && b !== null && a !== b)
            return { state: 'differs', note: 'The two figures fall on opposite sides of the limit.' };
    }
    if (mine.step > sheet.step) {
        return Math.abs(mine.n - sheet.n) <= mine.step / 2 + 1e-9 * mine.step
            ? { state: 'not verified', note: 'It is written more coarsely than the sheet; they agree only after rounding.' }
            : { state: 'differs', note: '' };
    }
    const half = Math.sign(mine.n) === Math.sign(sheet.n) ? 1e-9 : -1e-9;
    return Math.abs(mine.n - sheet.n) <= sheet.step / 2 + half * sheet.step ? { state: 'confirmed', note: '' } : { state: 'differs', note: '' };
}
const words = (text) => String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const names = (text, id) => new RegExp(`(^|[^a-z0-9_])${id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9_])`).test(String(text ?? '').toLowerCase());
export const requirementKey = (sheet, row) => sheet.requirements.filter(item => item.id === row.id).length > 1 && row.design ? `${row.id}, ${row.design}` : String(row.id);
export function sheetNumbers(sheet) {
    const numbers = sheet.deciding.map(row => ({ key: `number:${row.id}`, ids: [String(row.id)], name: String(row.label ?? ''), text: String(row.label ?? ''), v: row.v, limit: null }));
    const bound = new Map();
    for (const row of sheet.requirements) {
        if (!row.achieved)
            continue;
        const achieved = sheetFigure(row.achieved);
        const limit = row.limit && row.sense ? { n: row.limit.n, unit: row.limit.unit, sense: row.sense } : null;
        const printing = numbers.filter(item => item.key.startsWith('number:') && sameUnit(item.v.unit, row.achieved.unit)
            && !!achieved && sheetFigure(item.v)?.n === achieved.n && sheetFigure(item.v)?.step === achieved.step);
        if (printing.length === 1) {
            const into = printing[0];
            into.ids.push(String(row.id));
            into.text += ` ${row.text ?? ''}`;
            bound.set(into, (bound.get(into) ?? 0) + 1);
            into.limit = bound.get(into) === 1 ? limit : null;
        }
        else
            numbers.push({ key: `requirement:${requirementKey(sheet, row)}`, ids: [String(row.id)], name: '', text: String(row.text ?? ''), v: row.achieved, limit });
    }
    return numbers;
}
const called = (item, quantity) => item.ids.some(id => id.length > 1 && names(quantity, id)) || (!!item.name && words(item.name) === words(quantity));
export const COMMON = new Set(('about above after all also among and any are avec average avg before below beneath best between beyond both budget but can case ' +
    'cette dans des design did does down during each entre est estimate every figure for from had has have having highest how into its ' +
    'largest les less leur limit lowest margin max maximum may mean min minimum more most near nominal nor not now off one only other ' +
    'our out over overall own par per plus pour que qui requirement result same sans selon shall should since smallest some sont sous ' +
    'study such sur system than that the their them then there these they this those through too total toward two under une until upon ' +
    'value vers via was were when where which while who why will with within without worst yet').split(' '));
const telling = (text) => (String(text ?? '').toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter(word => !COMMON.has(word));
function byFigure(numbers, quantity, unit = '', study = '') {
    const its = numbers.filter(item => unitOf(unit) && sameUnit(unit, item.v.unit) && figure(study, unit)?.n === (sheetFigure(item.v)?.n ?? NaN));
    const rest = numbers.filter(item => item !== its[0]);
    if (its.length !== 1 || rest.some(item => called(item, quantity)))
        return null;
    const own = telling(its[0].text), others = new Set(rest.flatMap(item => telling(item.text)));
    return called(its[0], quantity) || telling(quantity).some(word => own.includes(word) && !others.has(word)) ? its[0] : null;
}
export function bindRow(numbers, quantity, unit, id, study) {
    if (typeof id === 'string') {
        const named = numbers.filter(item => item.ids.includes(id.trim()));
        const its = named.length > 1 ? named.filter(item => unit !== undefined && study !== undefined && sameUnit(unit, item.v.unit) && !!figure(study, item.v.unit)
            && secondState({ ...item, limit: null }, { unit, mine: study }).state !== 'differs') : named;
        return its.length === 1 ? its[0] : null;
    }
    if (id === null)
        return byFigure(numbers, quantity, unit, study);
    const byId = numbers.filter(item => item.ids.some(id => id.length > 1 && names(quantity, id)));
    if (byId.length)
        return byId.length === 1 ? byId[0] : null;
    const byName = numbers.filter(item => item.name && words(item.name) === words(quantity) && (unit === undefined || sameUnit(unit, item.v.unit)));
    return byName.length === 1 ? byName[0] : byFigure(numbers, quantity, unit, study);
}
export const numberOf = (numbers, row) => {
    const named = numbers.filter(item => item.ids.includes(String(row.id)));
    return named.length > 1 ? named.find(item => item.v.n === row.achieved?.n) : named[0];
};
export function verifyRule(numbers, reviews) {
    if (!reviews.length)
        return null;
    const seconds = new Map(), reasons = new Map();
    const others = [];
    for (const review of reviews) {
        for (const row of review.findings.recomputed) {
            const number = bindRow(numbers, row.quantity, row.unit, row.id, row.study);
            if (!number) {
                const its = { key: '', ids: [], name: '', text: '', v: { n: Number(row.study), unit: row.unit, t: String(row.study) }, limit: null };
                const differs = secondState(its, row).state === 'differs';
                others.push({ quantity: row.quantity, at: review.at, second: String(row.mine), study: String(row.study), unit: row.unit, why: row.why, differs, disputes: differs && row.changes_the_decision === true });
                continue;
            }
            const { state, note } = secondState(number, row);
            seconds.set(number.key, [...seconds.get(number.key) ?? [], { at: review.at, figure: String(row.mine), unit: row.unit, state, method: row.method, why: row.why, note }]);
        }
        for (const row of review.findings.could_not_recompute) {
            const number = bindRow(numbers, row.quantity);
            if (number)
                reasons.set(number.key, [...reasons.get(number.key) ?? [], row.reason]);
            else
                others.push({ quantity: row.quantity, at: review.at, second: null, study: null, unit: '', why: row.reason, differs: false, disputes: false });
        }
    }
    const rows = numbers.map(number => {
        const own = seconds.get(number.key) ?? [];
        const state = own.some(item => item.state === 'differs') ? 'differs' : own.some(item => item.state === 'confirmed') ? 'confirmed' : 'not verified';
        return { key: number.key, state, seconds: own, reasons: reasons.get(number.key) ?? [] };
    });
    const counts = { confirmed: 0, differs: 0, 'not verified': 0 };
    for (const row of rows)
        counts[row.state]++;
    const set_aside = reviews.reduce((sum, review) => sum + (Number.isSafeInteger(review.set_aside) && review.set_aside > 0 ? review.set_aside : 0), 0);
    return { rows, others, counts, stopped: reviews[reviews.length - 1].stopped, set_aside };
}
export const setAsideSentence = (n) => !n ? '' : n === 1 ? 'One row of the second computation could not be read and is not shown.' : `${n} rows of the second computation could not be read and are not shown.`;
export const readWords = (study) => `, when it read ${study}`;
export const DISPUTED = '; by its account this changes the decision';
export function verifySentence(counts, others = []) {
    const n = others.filter(item => item.disputes).length;
    const more = !n ? '' : n === 1 ? 'One more of its figures is not the study’s, and by its account changes the decision.' : `${n} more of its figures are not the study’s, and by its account change the decision.`;
    return [countsSentence(counts), more].filter(Boolean).join(' ');
}
function countsSentence(counts) {
    const c = counts.confirmed, d = counts.differs, n = counts['not verified'];
    const total = c + d + n;
    if (!total)
        return '';
    if (total === 1)
        return c ? 'A second computation confirmed the deciding number.' : d ? 'A second computation differs on the deciding number.' : 'The deciding number is not verified.';
    if (c === total)
        return `A second computation confirmed all ${total} deciding numbers.`;
    const head = c ? `A second computation confirmed ${c} of ${total} deciding numbers` : `A second computation confirmed none of the ${total} deciding numbers`;
    const rest = [d ? `${d} ${d === 1 ? 'differs' : 'differ'}` : '', n ? `${n} ${n === 1 ? 'is' : 'are'} not verified` : ''].filter(Boolean).join(' and ');
    return `${head}; ${rest}.`;
}
export const afterTurn = (at) => `after turn ${Math.floor(at)}`;

// GENERATED from frontend/src/run/notecheck.ts; no runtime frontend dependency.
export const TYPED = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
export const PIN = /^[A-Za-z0-9._][A-Za-z0-9._-]*==[A-Za-z0-9._][A-Za-z0-9._-]*$/;
export const typedCommand = (command) => {
    const shape = /^(?:cd ([^ ]+) && )?python ([^ ]+)$/.exec(command);
    return !!shape && shape.slice(1).every((path) => path === undefined || path.split('/').every((part) => TYPED.test(part)));
};
const typedLine = (line) => line.split(' && ').every((step) => /^(cd|python3?) \S+$/.test(step) && step.slice(step.indexOf(' ') + 1).split('/').every((part) => TYPED.test(part)));
const blockLine = (line) => line === 'python <script>.py' || typedLine(line)
    || !!/^python -m pip install (.+)$/.exec(line)?.[1].split(' ').every((pin) => PIN.test(pin));
const UNTYPED = 'its name cannot be typed as a command as it is';
const RUN_IT = /^ {0,3}#{1,6}[ \t]+Run it/;
const ITEM_LEAD = /^(?:\s|[#>~*+=|<-]|```)+/u;
const TEMPLATE_CODE = /^- `|^- [^`]*: [^`]* \([^`]*`[^`]+`\)\.$/;
const MARKER = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)|^>/;
const rendersCode = (line) => {
    if (/<\/?(?:pre|code)\b/i.test(line))
        return true;
    if (!MARKER.test(line) || TEMPLATE_CODE.test(line))
        return false;
    let rest = line;
    for (let marker = MARKER.exec(rest); marker; marker = MARKER.exec(rest)) {
        rest = rest.slice(marker[0].length);
        const space = /^[ \t]*/.exec(rest)[0];
        if (space.replace(/\t/g, '    ').length >= 5)
            return true;
        rest = rest.slice(space.length);
    }
    return /^(?:```|~~~)/.test(rest) || rest.includes('`');
};
const REASON = /^(\*\*Does not run as is:\*\* |.*?; does not run as is: )(.*)$/;
const QUOTED = '(a quoted command, left out)';
const worded = (line) => {
    const reason = REASON.exec(line);
    return reason && reason[2].includes('`') ? reason[1] + reason[2].replace(/(`+)[^`]*?\1/g, QUOTED).replaceAll('`', '') : line;
};
export const checkedNote = (text) => {
    const lines = text.split('\n'), forged = lines.filter((line) => RUN_IT.test(line)).length > 1;
    return lines.flatMap((line) => {
        const row = /^- `((?:cd|python3?) .*)`: (.*)$/.exec(line), item = /^- (.*)$/.exec(line);
        if (forged && RUN_IT.test(line))
            return [];
        if (/^\s/u.test(line))
            return line.startsWith('    ') && blockLine(line.slice(4)) ? [line] : [];
        if (/^(?:```|~~~)/.test(line) || /^(?:-+|=+)\s*$/u.test(line) || rendersCode(line))
            return [];
        if (row && !typedLine(row[1]))
            return [worded(`- (${UNTYPED}): ${row[2]}`)];
        return [worded(item && ITEM_LEAD.test(item[1]) ? `- ${item[1].replace(ITEM_LEAD, '')}` : line)];
    }).join('\n');
};

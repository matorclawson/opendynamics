// Generated JS comes from apps/web/src/shell/search.ts. Edit the TypeScript source.
// Small fuzzy ranking: every word typed must be found, as a word start, a substring, a subsequence or a one-letter slip.
// Folded as the ledger folds supplier names, so "STRASSE" finds "Straße".
const words = (s) => s.normalize("NFKC").toUpperCase().toLowerCase().split(/[^\p{L}\p{N}.]+/u).filter(Boolean);
function subsequence(needle, hay) {
    let i = 0;
    for (const c of hay)
        if (c === needle[i])
            i++;
    return i === needle.length;
}
function oneSlip(a, b) {
    if (Math.abs(a.length - b.length) > 1)
        return false;
    let i = 0;
    while (i < a.length && a[i] === b[i])
        i++;
    return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
export function score(query, text) {
    const hay = words(text), joined = hay.join(" ");
    let total = 0;
    for (const q of words(query)) {
        if (hay.some((w) => w.startsWith(q)))
            total += 4;
        else if (joined.includes(q))
            total += 3;
        else if (q.length > 3 && hay.some((w) => oneSlip(q, w.slice(0, q.length)) || oneSlip(q, w)))
            total += 2;
        else if (hay.some((w) => subsequence(q, w)))
            total += 1;
        else
            return 0;
    }
    return total;
}
export const search = (query, items, limit = 12) => (words(query).length
    ? items.map((item) => ({ item, s: score(query, item.text) })).filter((x) => x.s).sort((a, b) => b.s - a.s).map((x) => x.item)
    : items).slice(0, limit);

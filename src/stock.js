// Reads a pasted stock list and matches each line to known items.
// Pure functions only: nothing here touches the database.

const SPELLING = { wielding: 'welding', weilding: 'welding', guage: 'gauge' };

const UNIT_WORDS =
  'nos?|pcs?|pieces?|pac|packs?|packets?|pkts?|bags?|box(?:es)?|kgs?|kilos?|gms?|grams?|' +
  'ltrs?|litres?|liters?|mtrs?|meters?|metres?|m|ft|feet|rolls?|bundles?|sets?|pairs?|tins?|cans?|' +
  'buckets?|drums?|sheets?|bottles?|units?|rolls?';
const NUM = '(\\d+(?:\\.\\d+)?)';

const WITH_SEPARATOR = new RegExp(`^(.*\\S)\\s*(?:[-–—:=|×\\t]|\\bx\\b|\\bqty\\b\\.?)\\s*${NUM}\\s*(${UNIT_WORDS})?\\.?$`, 'i');
const TRAILING = new RegExp(`^(.*\\S)\\s+${NUM}\\s*(${UNIT_WORDS})?\\.?$`, 'i');
const LEADING_UNIT = new RegExp(`^${NUM}\\s*(${UNIT_WORDS})\\.?\\s+(?:of\\s+)?(.+)$`, 'i');
const LEADING = new RegExp(`^${NUM}\\s+(?!inch|in\\b|mm\\b|cm\\b|sq\\b|core\\b|["'])(.+)$`, 'i');

const DIRECTIONS = {
  in: 'in', inward: 'in', received: 'in', returned: 'in',
  out: 'out', outward: 'out', issued: 'out', used: 'out',
};
const DIR_WORDS = Object.keys(DIRECTIONS).join('|');
const HEADER = new RegExp(`^(?:today'?s?\\s+)?(${DIR_WORDS})\\s*[:\\-]*$`, 'i');
const DIR_PREFIX = new RegExp(`^(${DIR_WORDS})\\s*[:\\-]\\s*(.+)$`, 'i');
const DIR_SUFFIX = new RegExp(`^(.+?)[\\s(\\-]+(${DIR_WORDS})\\)?$`, 'i');

export function tokens(name) {
  const found = String(name).normalize('NFKC').toLowerCase().match(/\d+(?:\.\d+)?|[\p{L}\p{M}]+/gu) ?? [];
  return found.map((t) => {
    const word = SPELLING[t] ?? t;
    return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
  });
}

// Two names with the same key are treated as the same item.
export const itemKey = (name) => tokens(name).join(' ');

function splitQuantity(text) {
  let m = text.match(WITH_SEPARATOR) ?? text.match(TRAILING);
  if (m) return { name: m[1], qty: Number(m[2]), unit: m[3] ?? '' };
  m = text.match(LEADING_UNIT);
  if (m) return { name: m[3], qty: Number(m[1]), unit: m[2] };
  m = text.match(LEADING);
  if (m) return { name: m[2], qty: Number(m[1]), unit: '' };
  return { name: text, qty: null, unit: '' };
}

export function parseList(text, defaultDir = 'out') {
  let dir = defaultDir;
  const lines = [];
  for (const raw of String(text).split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;

    const header = line.match(HEADER);
    if (header) {
      dir = DIRECTIONS[header[1].toLowerCase()];
      continue;
    }

    line = line.replace(/^(?:\(?\d{1,3}[).]\s+|[-*•]\s*)/, '').replace(/(\d),(?=\d{2,3}\b)/g, '$1');
    let lineDir = dir;
    const prefix = line.match(DIR_PREFIX);
    const suffix = prefix ? null : line.match(DIR_SUFFIX);
    if (prefix) {
      lineDir = DIRECTIONS[prefix[1].toLowerCase()];
      line = prefix[2];
    } else if (suffix) {
      lineDir = DIRECTIONS[suffix[2].toLowerCase()];
      line = suffix[1];
    }

    const { name, qty, unit } = splitQuantity(line.trim());
    const cleanName = name.replace(/[\s\-–—:=|]+$/, '').trim();
    if (!itemKey(cleanName)) continue;
    lines.push({ raw: raw.trim(), full: line.trim(), name: cleanName, qty: qty > 0 ? qty : null, unit, dir: lineDir });
  }
  return lines;
}

function closeWords(a, b) {
  if (a === b) return true;
  if (/\d/.test(a + b) || Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export function similarity(nameA, nameB) {
  const a = tokens(nameA);
  const b = tokens(nameB);
  if (!a.length || !b.length) return 0;
  const left = [...b];
  let shared = 0;
  for (const t of a) {
    const at = left.findIndex((u) => closeWords(t, u));
    if (at >= 0) { shared++; left.splice(at, 1); }
  }
  let score = (2 * shared) / (a.length + b.length);
  // A 12" spanner is not a 14" spanner: differing sizes count heavily against a match.
  const sizes = (list) => list.filter((t) => /^\d/.test(t)).sort().join(' ');
  if (sizes(a) && sizes(b) && sizes(a) !== sizes(b)) score *= 0.4;
  return score;
}

// Only an identical name or a remembered alias is "exact". Anything else is a
// suggestion that a person has to confirm.
export function matchItem(name, items) {
  const key = itemKey(name);
  const exact = items.find((i) => i.key === key || (i.aliases ?? []).includes(key));
  if (exact) return { status: 'exact', itemId: exact._id, suggestions: [] };
  const suggestions = items
    .map((i) => ({ itemId: i._id, name: i.name, score: similarity(name, i.name) }))
    .filter((s) => s.score >= 0.45)
    .sort((x, y) => y.score - x.score)
    .slice(0, 3);
  return { status: suggestions.length ? 'maybe' : 'new', itemId: null, suggestions };
}

export function matchList(text, defaultDir, items) {
  return parseList(text, defaultDir).map((line) => {
    // "Spanner 12" can be an item's whole name rather than 12 spanners.
    const whole = matchItem(line.full, items);
    if (whole.status === 'exact' && line.qty !== null) {
      const { full, ...rest } = line;
      return { ...rest, name: full, qty: null, unit: '', ...whole };
    }
    const { full, ...rest } = line;
    return { ...rest, ...matchItem(line.name, items) };
  });
}

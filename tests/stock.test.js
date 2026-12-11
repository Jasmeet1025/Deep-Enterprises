import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemKey, matchItem, matchList, parseList } from '../src/stock.js';

const one = (line, dir) => parseList(line, dir)[0];
const item = (name, aliases = []) => ({ _id: name, name, key: itemKey(name), aliases });

test('reads quantities written in different ways', () => {
  for (const [line, name, qty, unit] of [
    ['Welding rod - 2 pac', 'Welding rod', 2, 'pac'],
    ['1) Cement: 10 bags', 'Cement', 10, 'bags'],
    ['10 bags cement', 'cement', 10, 'bags'],
    ['Gloves x 5', 'Gloves', 5, ''],
    ['Sand 2.5 kg', 'Sand', 2.5, 'kg'],
    ['Bricks - 1,000', 'Bricks', 1000, ''],
    ['5 helmets', 'helmets', 5, ''],
    ['सीमेंट - 4', 'सीमेंट', 4, ''],
  ]) {
    const got = one(line);
    assert.deepEqual([got.name, got.qty, got.unit], [name, qty, unit], line);
  }
});

test('does not read sizes as quantities', () => {
  assert.deepEqual([one('3.15MM Welding Rod - 3').name, one('3.15MM Welding Rod - 3').qty], ['3.15MM Welding Rod', 3]);
  assert.equal(one('14" carrying wheels').qty, null);
  assert.equal(one('14 inch carrying wheels').qty, null);
  assert.equal(one('Machine Button 15A').qty, null);
  assert.equal(one('Spanner 20x22').qty, null);
});

test('headings and words set in or out', () => {
  const lines = parseList('IN\ncement - 5\nOUT:\ngloves - 2\nin: tape - 1\nrope - 3 in', 'out');
  assert.deepEqual(lines.map((l) => [l.name, l.dir]), [['cement', 'in'], ['gloves', 'out'], ['tape', 'in'], ['rope', 'in']]);
});

test('only identical names and remembered wording match automatically', () => {
  const items = [item('Adjustable Spanner 12"'), item('Welding Rod', [itemKey('rod for welding')]), item('सीमेंट')];
  assert.equal(matchItem('wielding rods', items).itemId, 'Welding Rod');
  assert.equal(matchItem('Rod for welding', items).itemId, 'Welding Rod');
  assert.equal(matchItem('सीमेंट', items).itemId, 'सीमेंट');
  assert.equal(matchItem('Adjustable Spaner 12', items).status, 'maybe');
  const other = matchItem('Adjustable Spanner 14"', items);
  assert.equal(other.itemId, null);
  assert.equal(other.suggestions.length, 0);
  assert.equal(matchItem('Paint', items).status, 'new');
});

test('a number that is part of an item name is not a quantity', () => {
  const [line] = matchList('Spanner 12', 'out', [item('Spanner 12')]);
  assert.deepEqual([line.itemId, line.qty], ['Spanner 12', null]);
});

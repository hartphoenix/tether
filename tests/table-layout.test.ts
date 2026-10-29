import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ViewStore } from '../src/server/view-store';
import { fitColumns, headerKeys, matchTable, matchTables, validTableLayouts } from '../src/shared/table-layout';
const saved = { headers: ['Name', 'Details', 'Status'], widths: { 'name:Name': .2, 'name:Details': .6, 'name:Status': .2 } };
test('matches by greatest header overlap and uses position only for ambiguous headers', () => {
  expect(matchTable(['Status', 'Name', 'Details'], [{headers:['Name'], widths:{}}, saved])).toBe(saved);
  expect(matchTables([['Name', 'Other'], ['Status', 'Name', 'Details']], [saved])).toEqual([undefined, saved]);
  expect(matchTable(['Unrelated'], [saved])).toBeUndefined();
  expect(headerKeys(['', 'Repeated', 'Unique', 'Repeated'])).toEqual(['position:0', 'position:1', 'name:Unique', 'position:3']);
});
test('preferences respect word widths and available space', () => {
  const widths = fitColumns([.05, .8, .15], [100, 80, 40], 600);
  expect(widths[0]).toBeGreaterThanOrEqual(100);
  expect(widths.reduce((a,b) => a+b, 0)).toBeCloseTo(600);
});
test('validates bounded, finite private layouts', () => {
  expect(validTableLayouts([saved])).toBe(true);
  expect(validTableLayouts([{...saved, widths:{x: Infinity}}])).toBe(false);
  expect(validTableLayouts([{...saved, widths:{x: -1}}])).toBe(false);
});
test('reader layout persists independently of position updates and is forgotten with its view', () => {
  const db = new Database(':memory:');
  const store = new ViewStore(db);
  store.put({id:'view', kind:'document', path:null, verifier:'v', createdAt:0});
  store.saveTableLayouts('view', [saved]);
  store.savePosition('view', 10, 110);
  expect(new ViewStore(db).tableLayouts('view')).toEqual([saved]);
  store.saveTableLayouts('view', []);
  expect(store.tableLayouts('view')).toEqual([]);
  store.saveTableLayouts('view', [saved]);
  store.forget('view');
  expect(store.tableLayouts('view')).toEqual([]);
  db.close();
});

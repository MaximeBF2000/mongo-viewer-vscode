import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Binary, Decimal128, Double, Int32, Long, MongoClient, ObjectId, UUID, type Collection, type Db } from 'mongodb';
import { allowedTypos, docMatches, docNearMatches, searchStream, TextSearch, withinDistance } from '../../src/core/textSearch';
import { classifyFilter, foldText, parseSearchTerms } from '../../src/shared/textSearch';
import { updateFields } from '../../src/core/operations';

describe('deciding what the filter box holds', () => {
  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['michelin', 'text'],
    ['hello world', 'text'],
    ['"exact phrase"', 'text'],
    ["l'été", 'text'],
    ['foo: bar', 'text'],
    ['{ a: 1 }', 'query'],
    ['{ a: nope }', 'query'],
    ['{', 'query'],
    ['status: "active"', 'query'],
    ['age: { $gt: 3 }', 'query'],
    ['65a000000000000000000000', 'id'],
    ['"65a000000000000000000000"', 'id'],
  ])('%j is %s', (text, kind) => {
    expect(classifyFilter(text)).toBe(kind);
  });
});

describe('search terms', () => {
  it('folds case and accents', () => {
    expect(foldText('Été À Paris')).toBe('ete a paris');
    expect(parseSearchTerms('Café  PARIS')).toEqual(['cafe', 'paris']);
  });
  it('keeps quoted phrases together and removes repeats', () => {
    expect(parseSearchTerms('"new york" city CITY')).toEqual(['new york', 'city']);
  });
});

describe('matching values', () => {
  const id = new ObjectId('65a000000000000000000001');
  const doc = {
    _id: id,
    name: 'Crème Brûlée',
    nested: { deep: { deeper: ['alpha', { x: 'bravo' }] } },
    i: new Int32(4242),
    d: new Double(3.5),
    l: Long.fromString('9007199254740993'),
    dec: Decimal128.fromString('19.99'),
    at: new Date('2023-08-23T13:19:42.485Z'),
    uuid: new UUID('00112233-4455-6677-8899-aabbccddeeff').toBinary(),
    bin: new Binary(Buffer.from('secretbytes')),
    ok: true,
    none: null,
  };
  it.each([
    ['creme', true], ['BRULEE', true], ['bravo', true], ['alpha bravo', true], ['4242', true], ['3.5', true],
    ['9007199254740993', true], ['19.99', true], ['2023-08', true], ['65a000000000000000000001', true],
    ['aabbccddeeff', true], ['true', true],
    ['alpha missing', false], ['secretbytes', false], ['nested', false], ['deeper', false],
  ])('%j -> %s', (q, want) => {
    expect(docMatches(doc, parseSearchTerms(q))).toBe(want);
  });
  it('never matches with no terms', () => {
    expect(docMatches(doc, [])).toBe(false);
  });
  it('handles empty and very deep documents', () => {
    expect(docMatches({}, ['a'])).toBe(false);
    let deep: Record<string, unknown> = { v: 'needle' };
    for (let i = 0; i < 20; i++) deep = { n: deep };
    expect(docMatches(deep, ['needle'])).toBe(true);
  });
});

describe('typo tolerance', () => {
  it('measures distance, including swapped letters', () => {
    expect(withinDistance('michelin', 'michelin', 0)).toBe(true);
    expect(withinDistance('michelin', 'michelni', 1)).toBe(true);
    expect(withinDistance('michelin', 'mchelin', 1)).toBe(true);
    expect(withinDistance('michelin', 'mxchxlin', 1)).toBe(false);
    expect(withinDistance('abc', 'abcdefgh', 2)).toBe(false);
  });
  it('allows none for short words and phrases', () => {
    expect(allowedTypos('abc')).toBe(0);
    expect(allowedTypos('new york')).toBe(0);
    expect(allowedTypos('paris')).toBe(1);
    expect(allowedTypos('michelin')).toBe(2);
  });
  it('accepts close words only', () => {
    const doc = { brand: 'michelin tyres', city: 'Paris' };
    expect(docNearMatches(doc, ['michlin'])).toBe(true);
    expect(docNearMatches(doc, ['michlin', 'pariss'])).toBe(true);
    expect(docNearMatches(doc, ['michlin', 'london'])).toBe(false);
    expect(docNearMatches(doc, ['xyz'])).toBe(false);
  });
});

const URI = process.env.TEST_MONGO_URI ?? 'mongodb://127.0.0.1:27099';

describe('searching a real collection', () => {
  let client: MongoClient;
  let db: Db;
  let coll: Collection;
  const DBNAME = `mv_search_${process.pid}`;
  beforeAll(async () => {
    client = await new MongoClient(URI, { serverSelectionTimeoutMS: 4000 }).connect();
    db = client.db(DBNAME);
    coll = db.collection('items');
    await coll.insertMany(Array.from({ length: 2000 }, (_, i) => ({
      _id: new ObjectId(i.toString(16).padStart(24, '0')),
      n: i,
      tag: i % 100 === 0 ? 'needle' : 'hay',
      meta: { brand: i === 1500 ? 'Michelin' : 'other' },
    })));
  });
  afterAll(async () => {
    await db.dropDatabase();
    await client.close();
  });

  it('pages through matches, continuing the scan', async () => {
    const s = new TextSearch(coll, { terms: ['needle'] });
    const p0 = await s.getPage({ page: 0, pageSize: 5 });
    expect(p0.docs.map((d) => d.n.valueOf())).toEqual([0, 100, 200, 300, 400]);
    expect(p0.hasMore).toBe(true);
    expect(p0.done).toBe(false);
    expect(p0.scanned).toBe(501);
    const p1 = await s.getPage({ page: 1, pageSize: 5 });
    expect(p1.docs[0].n.valueOf()).toBe(500);
    expect(p1.scanned).toBe(1001);
    // Going back needs no more scanning.
    const again = await s.getPage({ page: 0, pageSize: 5 });
    expect(again.docs).toHaveLength(5);
    expect(again.scanned).toBe(1001);
    await s.close();
  });
  it('knows the total once the scan finishes', async () => {
    const s = new TextSearch(coll, { terms: ['needle'] });
    const p = await s.getPage({ page: 0, pageSize: 100 });
    expect(p.docs).toHaveLength(20);
    expect(p).toMatchObject({ hasMore: false, done: true, matched: 20, scanned: 2000, near: false });
  });
  it('keeps numeric types intact', async () => {
    const s = new TextSearch(coll, { terms: ['needle'] });
    const p = await s.getPage({ page: 0, pageSize: 1 });
    expect(p.docs[0].n).toBeInstanceOf(Int32);
    await s.close();
  });
  it('honors sort, limit and projection', async () => {
    const s = new TextSearch(coll, { terms: ['needle'], sort: { n: -1 }, limit: 3, projection: { tag: 1, _id: 0 } });
    const p = await s.getPage({ page: 0, pageSize: 10 });
    expect(p.docs).toEqual([{ tag: 'needle' }, { tag: 'needle' }, { tag: 'needle' }]);
    expect(p).toMatchObject({ hasMore: false, done: true, matched: 3 });
  });
  it('offers close matches only when nothing matches exactly', async () => {
    const s = new TextSearch(coll, { terms: ['michlin'] });
    const p = await s.getPage({ page: 0, pageSize: 10 });
    expect(p).toMatchObject({ near: true, done: true, matched: 1 });
    expect(p.docs[0].meta.brand).toBe('Michelin');
    const exact = new TextSearch(coll, { terms: ['michelin'] });
    expect(await exact.getPage({ page: 0, pageSize: 10 })).toMatchObject({ near: false, matched: 1 });
    const none = new TextSearch(coll, { terms: ['zzzzzzzz'] });
    expect(await none.getPage({ page: 0, pageSize: 10 })).toMatchObject({ near: false, matched: 0, done: true, hasMore: false });
  });
  it('can be cancelled', async () => {
    const ac = new AbortController();
    const s = new TextSearch(coll, { terms: ['zzzzzzzz'] });
    ac.abort();
    await expect(s.getPage({ page: 0, pageSize: 10, signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('stops at the time limit and reports it', async () => {
    const s = new TextSearch(coll, { terms: ['needle'] });
    const p = await s.getPage({ page: 0, pageSize: 1000, timeoutMs: -1 });
    expect(p.timedOut).toBe(true);
    await s.close();
  });
  it('reports progress and new matches while scanning', async () => {
    const seen: number[] = [];
    const s = new TextSearch(coll, { terms: ['needle'] });
    await s.getPage({ page: 0, pageSize: 100, onProgress: (p) => seen.push(p.scanned) });
    expect(seen.every((n, i) => i === 0 || n >= seen[i - 1])).toBe(true);
  });
  it('streams every match for export', async () => {
    const out = [];
    for await (const d of searchStream(coll, { terms: ['needle'], limit: 7, projection: { tag: 1 } })) out.push(d);
    expect(out).toHaveLength(7);
    expect(Object.keys(out[0]).sort()).toEqual(['_id', 'tag']);
  });
});

describe('staged field updates', () => {
  let client: MongoClient;
  let db: Db;
  let coll: Collection;
  const DBNAME = `mv_update_${process.pid}`;
  let id: string;
  let _id: ObjectId;
  beforeAll(async () => {
    client = await new MongoClient(URI, { serverSelectionTimeoutMS: 4000 }).connect();
    db = client.db(DBNAME);
    coll = db.collection('c');
  });
  afterAll(async () => {
    await db.dropDatabase();
    await client.close();
  });
  const reset = async () => {
    await coll.deleteMany({});
    const r = await coll.insertOne({ a: new Int32(1), b: { c: 'x' }, tags: ['p', 'q'], d: Decimal128.fromString('1.50') });
    _id = r.insertedId;
    id = JSON.stringify({ $oid: _id.toHexString() });
  };

  it('saves several fields at once, with the types as written', async () => {
    await reset();
    const res = await updateFields(coll, id, [
      { path: ['a'], value: '5.0', expected: '1' },
      { path: ['b', 'c'], value: '"y"', expected: '"x"' },
      { path: ['tags', '1'], value: '"z"', expected: '"q"' },
      { path: ['added'], value: 'ISODate("2024-01-01")' },
    ]);
    expect(res).toBe('ok');
    const doc = await coll.findOne({ _id }, { promoteValues: false });
    expect(doc?.a).toBeInstanceOf(Double);
    expect(doc?.b.c).toBe('y');
    expect(doc?.tags).toEqual(['p', 'z']);
    expect(doc?.added).toBeInstanceOf(Date);
  });
  it('notices when a field changed elsewhere, and can overwrite', async () => {
    await reset();
    await coll.updateOne({ _id }, { $set: { a: 99 } });
    expect(await updateFields(coll, id, [{ path: ['a'], value: '2', expected: '1' }])).toBe('conflict');
    expect((await coll.findOne({ _id }))?.a).toBe(99);
    expect(await updateFields(coll, id, [{ path: ['a'], value: '2', expected: '1' }], { force: true })).toBe('ok');
    expect((await coll.findOne({ _id }))?.a).toBe(2);
  });
  it('compares decimals and objects by value', async () => {
    await reset();
    expect(await updateFields(coll, id, [
      { path: ['d'], value: 'Decimal128("2.00")', expected: 'Decimal128("1.50")' },
      { path: ['b'], value: '{ c: "n" }', expected: '{\n  c: "x"\n}' },
    ])).toBe('ok');
  });
  it('reports a deleted document', async () => {
    await reset();
    await coll.deleteOne({ _id });
    expect(await updateFields(coll, id, [{ path: ['a'], value: '2', expected: '1' }])).toBe('gone');
  });
  it('rejects bad values and paths, naming the field', async () => {
    await reset();
    await expect(updateFields(coll, id, [{ path: ['a'], value: 'nope' }])).rejects.toThrow(/a:.*Unknown value/);
    await expect(updateFields(coll, id, [{ path: ['_id'], value: '1' }])).rejects.toThrow(/_id/);
    await expect(updateFields(coll, id, [{ path: ['x.y'], value: '1' }])).rejects.toThrow(/can't be edited inline/);
    await expect(updateFields(coll, id, [])).rejects.toThrow(/Nothing/);
  });
});

/** Level 2 on GSN's photos: which photos a student gets, and how their labelled photos are split. No database. */
const test = require('node:test');
const assert = require('node:assert');
const { photosToLabel, pickEvenly } = require('../services/samplePhotoPicker');
const { photoKinds, splitDatasetByGroup } = require('../utils/splitDataset');

const photosOf = (perClass) =>
  Object.entries(perClass).flatMap(([c, n]) => Array.from({ length: n }, (_, i) => ({ id: `${c}${i}`, classes: c === 'good' ? [] : [c] })));
const countBy = (list, key) => list.reduce((t, x) => ({ ...t, [key(x)]: (t[key(x)] || 0) + 1 }), {});

test('copies and repeated photos are not offered', () => {
  const file = (storedName) => ({ type: 'image', storedName, storedPath: `images/train/${storedName}` });
  const files = [file('a.jpg'), file('a_aug_1.jpg'), file('b.jpg'), file('b.jpg'), { type: 'label', storedName: 'a.txt', storedPath: 'labels/a.txt' }];
  assert.deepEqual(photosToLabel({ files }).map((f) => f.storedName), ['a.jpg', 'b.jpg']);
});

test('classes are shared out evenly, and a short class leaves its places to the others', () => {
  const all = photosOf({ a: 50, b: 50, c: 50 });
  for (const n of [50, 80, 100, 150]) {
    const counts = Object.values(countBy(pickEvenly(all, n), (p) => p.classes[0]));
    assert.equal(counts.reduce((x, y) => x + y), n);
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
  }
  assert.deepEqual(countBy(pickEvenly(photosOf({ a: 40, good: 5 }), 30), (p) => p.classes[0] ?? 'good'), { a: 25, good: 5 });
  assert.equal(pickEvenly(all, null).length, 150);
});

test('one class per photo: train, val and test each get every class', () => {
  const photos = photosOf({ a: 17, b: 17, c: 16 });
  const kinds = photoKinds(photos.map((p) => p.id), photos.map((p) => ({ imageId: p.id, categoryId: p.classes[0] })));
  const split = splitDatasetByGroup(photos, null, (p) => kinds.get(p.id));
  assert.equal(split.train.length + split.val.length + split.test.length, 50);
  for (const set of Object.values(split)) assert.equal(Object.keys(countBy(set, (p) => p.classes[0])).length, 3);
});

test('several classes on a photo, or a class with few photos: split as defect and good', () => {
  const boxes = [{ imageId: '1', categoryId: 'a' }, { imageId: '1', categoryId: 'b' }];
  assert.deepEqual([...photoKinds(['1', '2'], boxes).values()], ['defect', 'good']);
  assert.deepEqual([...photoKinds(['1'], [boxes[0]]).values()], ['defect']);
});

test('a good part the model finds is not a defect in reports', async () => {
  const fs = require('fs');
  const path = require('path');
  const { readResultPhotos, summarise } = require('../services/playgroundRunService');
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'good-part-'));
  try {
    fs.mkdirSync(path.join(root, 'defect'));
    const image = (file, name) => {
      fs.writeFileSync(path.join(root, 'defect', file), '');
      return { filePath: file, byClass: [{ class: name, count: 1, avgConfidence: 0.9 }] };
    };
    fs.writeFileSync(path.join(root, 'metadata.json'), JSON.stringify({ images: [image('1.jpg', 'good_nail'), image('2.jpg', 'bad_head')] }));
    const photos = await readResultPhotos({ results: { resultsPath: root } });
    assert.deepEqual(photos.map((p) => p.found), [['good nail'], ['bad head']]);
    const s = summarise(photos);
    assert.deepEqual([s.goodPhotos, s.defectPhotos, s.totalDefects, s.rows.map((r) => r.name)], [1, 1, 1, ['bad head']]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

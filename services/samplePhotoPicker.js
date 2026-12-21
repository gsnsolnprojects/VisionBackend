const fs = require('fs').promises;
const path = require('path');
const { getLabelFilePath } = require('../utils/yoloConverter');
const { seededShuffle } = require('../utils/splitDataset');
const { isCopyName } = require('./datasetCopies');

/** Which of a GSN sample's photos a student gets to label themselves (Level 2) */

/** A sample's own photos, each once: no augmentation copies, no photo listed in two sets */
function photosToLabel(source) {
  const images = (source.files || []).filter((f) => f.type === 'image' && f.storedPath);
  const originals = images.filter((f) => !isCopyName(f.storedName || path.basename(f.storedPath)));
  const seen = new Set();
  return (originals.length > 0 ? originals : images).filter((f) => {
    const name = path.basename(f.storedName || f.storedPath).toLowerCase();
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** The class ids in a YOLO label file; none for a good photo or a missing file */
async function classesInPhoto(root, storedPath) {
  const text = await fs.readFile(path.join(root, getLabelFilePath(storedPath)), 'utf8').catch(() => '');
  return [...new Set(text.split('\n').map((line) => line.trim().split(/\s+/)[0]).filter(Boolean))];
}

/**
 * `count` photos with every class shared out as evenly as the sample allows (a class that runs out
 * leaves its places to the others). A photo with several classes counts for its rarest one; photos
 * without a defect box are a group of their own. The same sample and count always give the same photos.
 * @param {Array<{ classes: string[] }>} photos
 */
function pickEvenly(photos, count) {
  if (!count || count >= photos.length) return photos;
  const seenIn = new Map();
  for (const p of photos) for (const c of p.classes) seenIn.set(c, (seenIn.get(c) || 0) + 1);
  const groups = new Map();
  for (const p of photos) {
    const key = [...p.classes].sort((a, b) => seenIn.get(a) - seenIn.get(b) || a.localeCompare(b))[0] ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const queues = [...groups.keys()].sort().map((key) => seededShuffle(groups.get(key), 42));
  const picked = [];
  while (picked.length < count) {
    for (const queue of queues) {
      if (picked.length < count && queue.length > 0) picked.push(queue.shift());
    }
  }
  return picked;
}

/** The sample's files a student gets when they ask for `count` photos (all of them without a count) */
async function pickPhotosToLabel(source, count) {
  const files = photosToLabel(source);
  if (!count || count >= files.length) return files;
  const photos = await Promise.all(
    files.map(async (file) => ({ file, classes: await classesInPhoto(source.storagePath, file.storedPath) }))
  );
  return seededShuffle(pickEvenly(photos, count), 7).map((p) => p.file);
}

module.exports = { photosToLabel, pickEvenly, pickPhotosToLabel };

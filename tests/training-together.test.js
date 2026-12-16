/**
 * Many people training at once: slots on a GPU server, GPU switch-on records, and the rules for
 * people in one organisation. The last part needs a local MongoDB (TEST_MONGO_URI); it is skipped
 * without one, and only ever uses the database "training_together_test".
 *   node --test tests/training-together.test.js
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { GPU_SLOTS, slotsFor, trainingWeight, SlotGate } = require('../utils/trainingSlots');
const { switchOns } = require('../utils/gpuSessions');

const yolo = (modelKey, batchSize, imgSize) => ({ modelType: 'YOLO', modelKey, hyperparameters: { batchSize, imgSize } });

test('usual runs take one slot, heavier ones more', () => {
  assert.equal(trainingWeight(yolo('base-v8n', 8, 640)), 1);
  assert.equal(trainingWeight(yolo('base-v8s', 8, 640)), 1);
  assert.equal(trainingWeight(yolo('base-v8n', 32, 640)), 2);
  assert.equal(trainingWeight(yolo('base-v8s', 16, 640)), 2);
  assert.equal(trainingWeight(yolo('base-v8s', 8, 1280)), 3);
  assert.equal(trainingWeight(yolo('base-v8m', 8, 640)), GPU_SLOTS);
  assert.equal(trainingWeight({ modelType: 'RF_DETR', modelSize: 'n' }), GPU_SLOTS);
  assert.equal(trainingWeight(yolo('base-v8m', 8, 640), 1), 1);
});

test('4 slots on a GPU server, 1 elsewhere; the dispatch script agrees', () => {
  assert.equal(slotsFor(undefined, true), 4);
  assert.equal(slotsFor(undefined, false), 1);
  assert.equal(slotsFor('2', true), 2);
  assert.equal(slotsFor('99', true), 4);
  const script = fs.readFileSync(path.join(__dirname, '../deploy/vision-gpu-dispatch.sh'), 'utf8');
  assert.equal(Number(/^SLOTS=(\d+)/m.exec(script)[1]), GPU_SLOTS);
});

test('the gate never goes over its slots and nobody is left waiting', async () => {
  const gate = new SlotGate(4);
  let used = 0;
  let most = 0;
  const run = async (weight) => {
    const release = await gate.acquire(weight);
    used += weight;
    most = Math.max(most, used);
    await new Promise((r) => setTimeout(r, 3));
    used -= weight;
    release();
    release(); // a second release changes nothing
  };
  await Promise.all([1, 1, 4, 2, 3, 1, 1, 2, 1, 1, 4, 1, 1, 1, 1, 3, 2, 1, 1, 1].map(run));
  assert.equal(most, 4);
  assert.equal(gate.free, 4);
});

test('servers started together are separate switch-ons; two records of one server are one', () => {
  const at = (s) => new Date(Date.UTC(2026, 11, 16, 10, 0, s));
  const row = (id, instanceId, s) => ({ _id: id, instanceId, startedAt: at(s), stoppedAt: at(s + 600) });
  assert.equal(switchOns([row(1, 'i-a', 0), row(2, 'i-b', 5), row(3, 'i-a', 20)]).length, 2);
  assert.equal(switchOns([row(1, null, 0), row(2, null, 20)]).length, 1);
});

const uri = process.env.TEST_MONGO_URI;
test('classmates train together without getting in each other\'s way', { skip: !uri && 'no TEST_MONGO_URI' }, async () => {
  const mongoose = require('mongoose');
  await mongoose.connect(uri, { dbName: 'training_together_test' });
  after(() => mongoose.disconnect());
  const TrainingJob = require('../models/TrainingJob');
  const Dataset = require('../models/Dataset');
  const Model = require('../models/Model');

  // Stand-in queue: only what the controller calls
  const queued = [];
  require.cache[require.resolve('../queue')] = {
    id: 'queue', loaded: true,
    exports: { trainingQueue: {
      add: async (data) => queued.push({ data, remove: async () => undefined }),
      getActive: async () => [], getDelayed: async () => [], getWaiting: async () => queued,
    } },
  };
  const trainingService = require('../services/trainingService');
  trainingService.validateDatasetForTraining = async () => ({ valid: true });
  require('../services/auditService').logAction = async () => undefined;
  const { startTraining } = require('../controllers/trainingController');
  const { isDatasetTraining, countPendingTrainings, countOwnModels } = require('../middleware/customerAccessMiddleware');

  const company = `class-${Date.now()}`;
  const makeDataset = (project) => new Dataset({ company, project, version: 'v1', status: 'ready', isActive: true, totalImages: 30, labeledImages: 30, isAugmented: true, storagePath: '/none' }).save({ validateBeforeSave: false });
  const shared = await makeDataset('class project');
  const other = await makeDataset('another project');
  const student = (n) => ({ id: `student-${n}`, name: `Student ${n}`, email: null, company, role: 'admin', access: { limits: { trainingRunsPerMonth: null } } });
  const press = async (user, dataset) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await startTraining({ user, body: { datasetId: String(dataset._id), modelType: 'YOLO', modelKey: 'base-v8n' }, headers: {}, get: () => '' }, res);
    return res;
  };

  // 20 students press Train in the same moment, and the first one double-clicks
  const results = await Promise.all([...Array(20).keys(), 0].map((n) => press(student(n), shared)));
  assert.deepEqual(results.slice(0, 20).map((r) => r.code), Array(20).fill(202), JSON.stringify(results.find((r) => r.code !== 202)?.body));
  assert.equal(results[20].code, 409);
  const names = await TrainingJob.distinct('requestedModelVersion', { company });
  assert.equal(names.length, 20, 'every run has a model name of its own');

  assert.equal(await isDatasetTraining(shared), true);
  assert.equal(await isDatasetTraining(other), false, 'other datasets can still be changed');
  assert.equal(await countPendingTrainings(student(3)), 1);

  // Two finished models of one student use up only that student's places
  await TrainingJob.updateMany({ company }, { $set: { status: 'completed' } });
  const mine = await TrainingJob.findOne({ company, 'startedBy.userId': 'student-3' });
  for (const v of ['a', 'b']) await new Model({ company, project: 'class project', modelVersion: v, modelId: `${company}-${v}`, jobId: mine._id }).save({ validateBeforeSave: false });
  assert.equal(await countOwnModels(student(3)), 2);
  assert.equal((await press(student(3), other)).code, 403);
  assert.equal((await press(student(4), other)).code, 202);
});

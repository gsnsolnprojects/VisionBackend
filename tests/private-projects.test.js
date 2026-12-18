/**
 * Private projects and My Students: a user sees only their own projects, the admin follows them in
 * My Students, and organisations without users (and GSN) work exactly as before.
 * Needs a local MongoDB (TEST_MONGO_URI) and Redis; only ever uses the database "private_projects_test".
 */
require('../utils/projectScope'); // before the models, as in server.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://vision_app:devapp@127.0.0.1:5433/vision_test';
process.env.AUTH_JWT_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.EMAIL_MODE = 'log';
process.env.NODE_ENV = 'test';

const uri = process.env.TEST_MONGO_URI;
const skip = !uri && 'no TEST_MONGO_URI';

const express = require('express');
const mongoose = require('mongoose');
const db = require('../db');
const auth = require('../services/authService');
const { authenticateToken } = require('../middleware/authMiddleware');
const { projectScope } = require('../middleware/projectScopeMiddleware');
const { datasetAccess } = require('../middleware/datasetAccessMiddleware');
const { currentScope, runWithScope, unscoped } = require('../utils/projectScope');
const Dataset = require('../models/Dataset');
const Model = require('../models/Model');
const TrainingJob = require('../models/TrainingJob');
const InferenceJob = require('../models/InferenceJob');
const PlaygroundReport = require('../models/PlaygroundReport');

const uniq = () => crypto.randomBytes(4).toString('hex');
const companies = [];
let server;
let base;

before(async () => {
  if (skip) return;
  await mongoose.connect(uri, { dbName: 'private_projects_test' });
  const app = express();
  app.use(express.json());
  app.use('/api', authenticateToken, projectScope);
  app.use('/api/dataset/:datasetId', datasetAccess);
  app.use('/api/dataset', require('../routes/annotations'));
  app.use('/api/dataset', require('../routes/datasets'));
  app.use('/api/train', require('../routes/training'));
  app.use('/api/models', require('../routes/models'));
  app.use('/api/inference', require('../routes/inference'));
  app.use('/api/station', require('../routes/station'));
  app.use('/api/dashboard', require('../routes/dashboard'));
  app.use('/api/analytics', require('../routes/analytics'));
  app.use('/api/projects', require('../routes/projects'));
  app.use('/api/playground', require('../routes/playground'));
  app.use('/api/account', require('../routes/account'));
  app.use('/api/subscription', require('../routes/subscription'));
  app.use('/api/students', require('../routes/students'));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  for (const M of [Dataset, Model, TrainingJob, InferenceJob, PlaygroundReport]) await M.deleteMany({ company: { $in: companies } });
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await db.close();
});

async function person(name, companyId = null, role = null) {
  const user = await auth.createUser({ email: `pp_${uniq()}@example.com`, password: null, confirmed: true, metadata: { name } });
  if (companyId) await db.query('update public.profiles set company_id = $2, role = $3 where id = $1', [user.id, companyId, role]);
  const { accessToken } = await auth.startSession(user, {});
  const call = async (method, url, body) => {
    const form = body instanceof FormData;
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { authorization: `Bearer ${accessToken}`, ...(form || !body ? {} : { 'content-type': 'application/json' }) },
      body: form ? body : body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a file */ }
    return { status: res.status, body: json, text };
  };
  return { id: user.id, email: user.email, name, call };
}

async function organisation(name = `College ${uniq()}`) {
  const admin = await person('Prof');
  const row = await db.one('insert into public.companies (name, admin_email, email, created_by) values ($1, $2, $2, $3) returning id', [name, admin.email, admin.id]);
  await db.query("update public.profiles set company_id = $2, role = 'workspace_admin' where id = $1", [admin.id, row.id]);
  await db.query('update public.company_subscriptions set is_unlimited = true where company_id = $1', [row.id]);
  companies.push(name);
  return { id: row.id, name, admin, user: (who) => person(who, row.id, 'user') };
}

const loose = (M, doc) => new M(doc).save({ validateBeforeSave: false });

/** A project with one of everything in it, made by `who` */
async function fullProject(org, who, wanted) {
  const made = await who.call('POST', '/api/account/projects', { name: wanted });
  assert.equal(made.status, 201, made.text);
  const project = made.body.project.name;
  const at = { company: org.name, project };
  const dataset = await loose(Dataset, { ...at, version: 'v1', status: 'ready', isActive: true, totalImages: 12, testCount: 2, storagePath: path.join(__dirname, 'none') });
  const job = await loose(TrainingJob, { ...at, jobId: `job_${uniq()}`, status: 'completed', datasetId: dataset._id, startedBy: { userId: who.id, name: who.name } });
  const model = await loose(Model, { ...at, modelId: `model_${uniq()}`, modelVersion: 'v1', modelType: 'YOLO', jobId: job._id, metrics: { mAP50: 0.91 }, storagePath: path.join(__dirname, 'none') });
  const run = await loose(InferenceJob, { ...at, inferenceId: `inf_${uniq()}`, status: 'completed', createdBy: who.id, sourceType: 'test_folder' });
  const report = await loose(PlaygroundReport, { ...at, projectId: made.body.project.id, title: `${project} report`, inferenceId: run.inferenceId, filePath: path.join(__dirname, 'none.pdf'), createdBy: who.id, expiresAt: new Date(Date.now() + 1e7) });
  return { id: made.body.project.id, name: project, dataset, job, model, run, report };
}

const q = (org, project) => `company=${encodeURIComponent(org.name)}&project=${encodeURIComponent(project)}`;
const names = (res) => res.body.projects.map((p) => p.name).sort();

test('a user cannot reach a classmate\'s project by any route', { skip }, async () => {
  const org = await organisation();
  const asha = await org.user('Asha');
  const ravi = await org.user('Ravi');
  const a = await fullProject(org, asha, 'Asha parts');
  const r = await fullProject(org, ravi, 'Ravi parts');

  const list = await ravi.call('GET', '/api/account/projects');
  assert.deepEqual(names(list), ['Ravi parts']);

  const attempts = [
    ['GET', `/api/account/projects/${a.id}`],
    ['PATCH', `/api/account/projects/${a.id}`, { description: 'mine now' }],
    ['GET', `/api/dataset/${a.dataset._id}`],
    ['GET', `/api/dataset/${a.dataset._id}/files`],
    ['GET', `/api/dataset/${a.dataset._id}/images`],
    ['GET', `/api/dataset/${a.dataset._id}/annotations`],
    ['GET', `/api/dataset/${a.dataset._id}/categories`],
    ['POST', `/api/dataset/${a.dataset._id}/categories`, { name: 'x' }],
    ['GET', `/api/dataset/${a.dataset._id}/download`],
    ['DELETE', `/api/dataset/${a.dataset._id}`],
    ['GET', `/api/dataset/active/${encodeURIComponent(org.name)}/${encodeURIComponent(a.name)}`],
    ['GET', `/api/models?${q(org, a.name)}`],
    ['GET', `/api/models/${a.model.modelId}`],
    ['GET', `/api/models/${a.model.modelId}/metrics`],
    ['GET', `/api/models/${a.model.modelId}/download`],
    ['DELETE', `/api/models/${a.model.modelId}`],
    ['GET', `/api/train/${a.job.jobId}/status`],
    ['GET', `/api/train/${a.job.jobId}/logs`],
    ['POST', `/api/train/${a.job.jobId}/retry`, {}],
    ['POST', '/api/train', { datasetId: String(a.dataset._id), modelType: 'YOLO' }],
    ['GET', `/api/inference/history?${q(org, a.name)}`],
    ['GET', `/api/inference/models?${q(org, a.name)}`],
    ['GET', `/api/inference/datasets?${q(org, a.name)}`],
    ['GET', `/api/inference/${a.run.inferenceId}/status`],
    ['GET', `/api/inference/${a.run.inferenceId}/results`],
    ['DELETE', `/api/inference/${a.run.inferenceId}`],
    ['GET', `/api/playground/reports/${a.report._id}/download`],
    ['DELETE', `/api/playground/reports/${a.report._id}`],
    ['GET', `/api/dashboard/project?${q(org, a.name)}`],
    ['DELETE', `/api/dashboard/project?${q(org, a.name)}`],
    ['POST', '/api/projects/rename', { company: org.name, oldProjectName: a.name, newProjectName: r.name }],
    ['GET', `/api/students`],
    ['GET', `/api/students/${asha.id}`],
  ];
  for (const [method, url, body] of attempts) {
    const res = await ravi.call(method, url, body);
    assert.ok([400, 403, 404].includes(res.status), `${method} ${url} gave ${res.status}: ${res.text.slice(0, 200)}`);
    assert.ok(!res.text.includes(a.model.modelId) || method !== 'GET' || url.includes(a.model.modelId), `${url} leaked the model`);
  }
  await ravi.call('DELETE', `/api/account/projects/${a.id}`);
  await ravi.call('DELETE', `/api/account/projects?name=${encodeURIComponent(a.name)}`);

  // Nothing of Asha's changed, and Asha still reaches all of it
  for (const [M, doc] of [[Dataset, a.dataset], [Model, a.model], [TrainingJob, a.job], [InferenceJob, a.run], [PlaygroundReport, a.report]]) {
    assert.equal((await M.findById(doc._id).lean())?.project, 'Asha parts', M.modelName);
    assert.equal((await M.findById(doc._id).lean())?.deletedAt ?? null, null);
  }
  assert.deepEqual(names(await asha.call('GET', '/api/account/projects')), ['Asha parts']);
  for (const url of [`/api/dataset/${a.dataset._id}`, `/api/models?${q(org, a.name)}`, `/api/train/${a.job.jobId}/status`, `/api/inference/${a.run.inferenceId}/status`, `/api/dashboard/project?${q(org, a.name)}`]) {
    assert.equal((await asha.call('GET', url)).status, 200, url);
  }
});

test('lists and totals count only the user\'s own work', { skip }, async () => {
  const org = await organisation();
  const asha = await org.user('Asha');
  const ravi = await org.user('Ravi');
  await fullProject(org, asha, 'Asha parts');
  await fullProject(org, ravi, 'Ravi parts');
  const c = `company=${encodeURIComponent(org.name)}`;
  for (const url of [`/api/dashboard/overview?${c}`, `/api/dashboard/projects?${c}`, `/api/dashboard/activity?${c}`, '/api/dashboard/usage', '/api/playground/reports', `/api/station/runs?${c}`]) {
    const res = await ravi.call('GET', url);
    assert.equal(res.status, 200, `${url}: ${res.text.slice(0, 200)}`);
    assert.ok(!res.text.includes('Asha'), `${url} shows a classmate's work: ${res.text.slice(0, 300)}`);
  }
  assert.ok((await ravi.call('GET', '/api/playground/reports')).text.includes('Ravi parts report'));
  const mine = (await ravi.call('GET', '/api/dashboard/learning-progress')).body;
  assert.deepEqual([mine.models, mine.storedImages, mine.trainingRunsThisMonth], [1, 12, 1]);
  assert.equal((await ravi.call('GET', '/api/subscription')).body.usage.projects, 1);
  // The admin's plan card is the whole organisation's
  const all = (await org.admin.call('GET', '/api/dashboard/learning-progress')).body;
  assert.deepEqual([all.storedImages, all.trainingRunsThisMonth], [24, 2]);
  assert.equal((await org.admin.call('GET', '/api/subscription')).body.usage.projects, 2);
});

test('uploads into a classmate\'s project are refused after the form is read', { skip }, async () => {
  const org = await organisation();
  const asha = await org.user('Asha');
  const ravi = await org.user('Ravi');
  const a = await fullProject(org, asha, 'Asha parts');
  const form = new FormData();
  form.set('company', org.name);
  form.set('project', a.name);
  form.set('files', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }), 'a.jpg');
  const up = await ravi.call('POST', '/api/dataset/upload', form);
  assert.equal(up.status, 404, up.text);
  const test1 = new FormData();
  test1.set('company', org.name);
  test1.set('project', a.name);
  test1.set('modelId', a.model.modelId);
  test1.set('files', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }), 'a.jpg');
  const run = await ravi.call('POST', '/api/inference/start', test1);
  assert.equal(run.status, 404, run.text);
  assert.equal(await Dataset.countDocuments({ company: org.name }), 1);
});

test('every upload route puts the scope back', () => {
  const dir = path.join(__dirname, '../routes');
  for (const file of fs.readdirSync(dir)) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of source.matchAll(/\.(?:single|array|fields)\((?:[^()]|\([^()]*\))*\),([\s\S]{0,40})/g)) {
      assert.match(m[1], /^\s*keepProjectScope/, `${file}: ${m[0].slice(0, 80)}`);
    }
  }
});

test('the same project name in one class gives each student a project of their own', { skip }, async () => {
  const org = await organisation();
  const users = await Promise.all([...Array(8).keys()].map((n) => org.user(`S${n}`)));
  const made = await Promise.all(users.map((u) => u.call('POST', '/api/account/projects', { name: 'PCB Inspection' })));
  const got = made.map((m) => m.body.project.name);
  assert.equal(new Set(got.map((n) => n.toLowerCase())).size, 8, got.join(', '));
  assert.ok(got.includes('PCB Inspection'));

  // Renaming: not to a classmate's name; to a free one, with the data following
  const p = await fullProject(org, users[0], 'Bolts');
  assert.equal((await users[0].call('PATCH', `/api/account/projects/${p.id}`, { name: 'pcb inspection-2' })).status, got[0] === 'PCB Inspection-2' ? 200 : 409);
  assert.equal((await users[0].call('PATCH', `/api/account/projects/${p.id}`, { name: 'Nuts' })).status, 200);
  const moved = await users[0].call('POST', '/api/projects/rename', { company: org.name, oldProjectName: 'Bolts', newProjectName: 'Nuts' });
  assert.equal(moved.status, 200, moved.text);
  assert.equal((await Dataset.findById(p.dataset._id).lean()).project, 'Nuts');
  assert.equal((await users[0].call('GET', `/api/models/${p.model.modelId}`)).status, 200);
});

test('a user can delete their own project with everything in it', { skip }, async () => {
  const org = await organisation();
  const asha = await org.user('Asha');
  const a = await fullProject(org, asha, 'Asha parts');
  const res = await asha.call('DELETE', `/api/dashboard/project?${q(org, a.name)}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(await Model.countDocuments({ company: org.name }), 0);
  assert.deepEqual(names(await asha.call('GET', '/api/account/projects')), []);
});

test('the admin sees students only in My Students', { skip }, async () => {
  const org = await organisation();
  const own = await fullProject(org, org.admin, 'Prof parts');
  assert.deepEqual((await org.admin.call('GET', '/api/students/count')).body, { count: 0 });

  const asha = await org.user('Asha');
  const a = await fullProject(org, asha, 'Asha parts');
  assert.deepEqual((await org.admin.call('GET', '/api/students/count')).body, { count: 1 });
  assert.deepEqual(names(await org.admin.call('GET', '/api/account/projects')), ['Prof parts']);
  const c = `company=${encodeURIComponent(org.name)}`;
  for (const url of [`/api/dashboard/overview?${c}`, `/api/dashboard/projects?${c}`, '/api/dashboard/usage', '/api/playground/reports']) {
    const res = await org.admin.call('GET', url);
    assert.equal(res.status, 200, url);
    assert.ok(!res.text.includes('Asha'), `${url}: ${res.text.slice(0, 300)}`);
  }
  assert.equal((await org.admin.call('GET', `/api/models/${own.model.modelId}`)).status, 200);

  const { students } = (await org.admin.call('GET', '/api/students')).body;
  assert.equal(students.length, 1);
  assert.deepEqual([students[0].name, students[0].projects, students[0].trainings, students[0].tests], ['Asha', 1, 1, 1]);
  const { student } = (await org.admin.call('GET', `/api/students/${asha.id}`)).body;
  assert.equal(student.projects[0].name, a.name);
  assert.equal(student.projects[0].models[0].score, 0.91);
  assert.equal(student.projects[0].photos, 12);
  assert.equal(student.projects[0].reports.length, 1);

  // Another organisation's admin gets nothing
  const other = await organisation();
  assert.equal((await other.admin.call('GET', `/api/students/${asha.id}`)).status, 404);
  assert.equal((await other.admin.call('GET', '/api/students')).body.students.length, 0);
});

test('an organisation without users has no scope at all', { skip }, async () => {
  const org = await organisation();
  let scope = 'not called';
  await projectScope(
    { user: { id: org.admin.id, role: 'workspace_admin', company: org.name, company_id: org.id }, method: 'GET', baseUrl: '/api', path: '/dashboard/overview', query: {} },
    {},
    () => { scope = currentScope(); }
  );
  assert.equal(scope, null);
});

test('GSN\'s team keeps sharing projects, but a user deletes only their own', { skip }, async () => {
  const existing = await db.one("select id from public.companies where lower(trim(name)) = 'gsn'");
  const gsn = existing ? { id: existing.id } : await organisation('gsn');
  const lead = await person('Lead', gsn.id, 'workspace_admin');
  const mate = await person('Mate', gsn.id, 'user');
  const name = `GSN test ${uniq()}`;
  const made = await lead.call('POST', '/api/account/projects', { name });
  const doc = await loose(Dataset, { company: 'gsn', project: name, version: 'v1', status: 'ready', storagePath: path.join(__dirname, 'none') });
  try {
    assert.ok(names(await mate.call('GET', '/api/account/projects')).includes(name));
    assert.equal((await mate.call('GET', `/api/dataset/${doc._id}`)).status, 200);
    assert.equal((await mate.call('DELETE', `/api/dataset/${doc._id}`)).status, 403);
    assert.equal((await mate.call('DELETE', `/api/dashboard/project?company=gsn&project=${encodeURIComponent(name)}`)).status, 403);
  } finally {
    await Dataset.deleteOne({ _id: doc._id });
    await db.query('delete from public.projects where id = $1', [made.body.project.id]);
  }
});

test('unscoped work really runs without the scope', { skip }, async () => {
  const org = await organisation();
  await loose(Dataset, { company: org.name, project: 'someone', version: 'v1', storagePath: 'x' });
  await runWithScope({ mode: 'own', company: org.name, userId: 'me', projects: [] }, async () => {
    assert.equal(await Dataset.countDocuments({ company: org.name }), 0);
    assert.equal((await Dataset.aggregate([{ $match: { company: org.name } }])).length, 0);
    assert.equal(await unscoped(() => Dataset.countDocuments({ company: org.name })), 1);
    await assert.rejects(new Dataset({ company: org.name, project: 'someone', version: 'v2', storagePath: 'x' }).save(), /not found/);
  });
});

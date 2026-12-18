/**
 * Superadmin deletes an organisation's last member: the organisation and all its data go too.
 * Needs a local MongoDB (TEST_MONGO_URI); only ever uses the database "last_member_test".
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://vision_app:devapp@127.0.0.1:5433/vision_test';
process.env.AUTH_JWT_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.EMAIL_MODE = 'log';
process.env.NODE_ENV = 'test';

const uri = process.env.TEST_MONGO_URI;
const skip = !uri && 'no TEST_MONGO_URI';

const queuePath = require.resolve('../queue');
require.cache[queuePath] = { id: queuePath, filename: queuePath, loaded: true, exports: {} };
const razorpay = require('../services/razorpayService');
let cancelled = [];
razorpay.cancelSubscriptionNow = async (id) => { cancelled.push(id); };

const express = require('express');
const mongoose = require('mongoose');
const db = require('../db');
const auth = require('../services/authService');
const { authenticateToken } = require('../middleware/authMiddleware');
const Dataset = require('../models/Dataset');
const Model = require('../models/Model');
const TrainingJob = require('../models/TrainingJob');

const uniq = () => crypto.randomBytes(4).toString('hex');
const loose = (M, doc) => new M(doc).save({ validateBeforeSave: false });
let server;
let base;
let token;

before(async () => {
  if (skip) return;
  await mongoose.connect(uri, { dbName: 'last_member_test' });
  const app = express();
  app.use(express.json());
  app.use('/api/admin', authenticateToken, require('../routes/admin'));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  token = auth.signAccessToken(await db.one("select id, email from public.profiles where role = 'platform_admin'"));
});
after(async () => {
  if (skip) return;
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await db.close();
});
beforeEach(() => { cancelled = []; });

async function remove(user, body = {}) {
  const res = await fetch(`${base}/api/admin/users/${user.id}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ confirmEmail: user.email, ...body }),
  });
  return { status: res.status, body: await res.json() };
}

async function member(companyId, role = 'workspace_admin') {
  const user = await auth.createUser({ email: `lm_${uniq()}@example.com`, password: null, confirmed: true, metadata: { name: 'M' } });
  await db.query('update public.profiles set company_id = $2, role = $3 where id = $1', [user.id, companyId, role]);
  return user;
}

async function organisation(name = `Org ${uniq()}`) {
  const { id } = await db.one('insert into public.companies (name, email, admin_email) values ($1, $2, $2) returning id', [name, `${uniq()}@example.com`]);
  const admin = await member(id);
  await db.query('insert into public.projects (name, company_id, created_by) values ($1, $2, $3)', ['Parts', id, admin.id]).catch(() => undefined);
  await loose(Dataset, { company: name, project: 'Parts', version: 'v1', storagePath: 'x' });
  await loose(Model, { company: name, project: 'Parts', modelId: `m_${uniq()}`, modelVersion: 'v1', storagePath: 'x' });
  return { id, name, admin };
}

const dataLeft = async (org) => (await Dataset.countDocuments({ company: org.name })) + (await Model.countDocuments({ company: org.name }));
const exists = async (org) => !!(await db.one('select 1 from public.companies where id = $1', [org.id]));
const account = (user) => db.one('select 1 from auth.users where id = $1', [user.id]);

test('the last member takes the organisation and its data, and nobody else\'s', { skip }, async () => {
  const org = await organisation();
  const other = await organisation();
  await db.query("update public.company_subscriptions set razorpay_subscription_id = 'sub_test', status = 'active' where company_id = $1", [org.id]);

  // An older screen, which still says the company stays, can't do it by accident
  const refused = await remove(org.admin);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'last_member');
  assert.ok((await account(org.admin)) && (await exists(org)));
  assert.equal(await dataLeft(org), 2);

  const done = await remove(org.admin, { deleteOrganisation: true });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.deletedOrganisation, org.name);
  assert.deepEqual(cancelled, ['sub_test']);
  assert.equal(await account(org.admin), null);
  assert.equal(await exists(org), false);
  assert.equal(await dataLeft(org), 0);

  assert.equal(await exists(other), true);
  assert.equal(await dataLeft(other), 2);
});

test('with someone else left, everything stays', { skip }, async () => {
  const org = await organisation();
  const student = await member(org.id, 'user');
  const done = await remove(org.admin, { deleteOrganisation: true });
  assert.equal(done.status, 200);
  assert.equal(done.body.deletedOrganisation, null);
  assert.equal(await exists(org), true);
  assert.equal(await dataLeft(org), 2);
  assert.ok(await account(student));
  // ... and then the student is the last one
  assert.equal((await remove(student, { deleteOrganisation: true })).body.deletedOrganisation, org.name);
  assert.equal(await dataLeft(org), 0);
});

test('refused while a training runs; nothing is cancelled or deleted', { skip }, async () => {
  const org = await organisation();
  await db.query("update public.company_subscriptions set razorpay_subscription_id = 'sub_busy', status = 'active' where company_id = $1", [org.id]);
  await loose(TrainingJob, { company: org.name, project: 'Parts', jobId: `j_${uniq()}`, status: 'running' });
  const res = await remove(org.admin, { deleteOrganisation: true });
  assert.equal(res.status, 409);
  assert.deepEqual(cancelled, []);
  assert.ok((await account(org.admin)) && (await exists(org)));
  await TrainingJob.deleteMany({ company: org.name });
});

test('GSN stays, and someone without an organisation just goes', { skip }, async () => {
  const { id } = await db.one("select id from public.companies where lower(trim(name)) = 'gsn'");
  const res = await remove(await member(id), { deleteOrganisation: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.deletedOrganisation, null);
  assert.ok(await db.one('select 1 from public.companies where id = $1', [id]));

  const alone = await member(null, 'user');
  assert.equal((await remove(alone)).status, 200);
});

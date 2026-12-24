/**
 * The Introduction is remembered per student on the server, and an account reset forgets it.
 * Needs a local MongoDB (TEST_MONGO_URI); only ever uses the database "introduction_test".
 */
const { test, before, after } = require('node:test');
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

const express = require('express');
const mongoose = require('mongoose');
const db = require('../db');
const auth = require('../services/authService');
const { authenticateToken } = require('../middleware/authMiddleware');

const uniq = () => crypto.randomBytes(4).toString('hex');
let server;
let base;
let adminToken;

before(async () => {
  if (skip) return;
  await mongoose.connect(uri, { dbName: 'introduction_test' });
  const app = express();
  app.use(express.json());
  app.use('/api/admin', authenticateToken, require('../routes/admin'));
  app.use('/api/playground', require('../routes/playground'));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = auth.signAccessToken(await db.one("select id, email from public.profiles where role = 'platform_admin'"));
});
after(async () => {
  if (skip) return;
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await db.close();
});

async function call(token, path, method = 'GET', body) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function member(companyId, role) {
  const user = await auth.createUser({ email: `in_${uniq()}@example.com`, password: null, confirmed: true, metadata: { name: 'M' } });
  await db.query('update public.profiles set company_id = $2, role = $3 where id = $1', [user.id, companyId, role]);
  return auth.signAccessToken(user);
}

async function organisation() {
  const name = `Org ${uniq()}`;
  const { id } = await db.one('insert into public.companies (name, email, admin_email) values ($1, $2, $2) returning id', [name, `${uniq()}@example.com`]);
  return { id, name, admin: await member(id, 'workspace_admin'), student: await member(id, 'user') };
}

const introDone = async (token) => {
  const res = await call(token, '/playground/intro');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.done;
};

test('done is saved per person, and a reset clears it for that organisation only', { skip }, async () => {
  const org = await organisation();
  const other = await organisation();
  assert.equal(await introDone(org.student), false);

  // Twice at once, as a double-loaded page would
  const saved = await Promise.all([1, 2].map(() => call(org.student, '/playground/intro/done', 'POST')));
  assert.deepEqual(saved.map((r) => r.status), [200, 200]);
  assert.equal(await introDone(org.student), true);
  assert.equal(await introDone(org.admin), false);

  await call(org.admin, '/playground/intro/done', 'POST');
  await call(other.student, '/playground/intro/done', 'POST');

  const reset = await call(adminToken, `/admin/companies/${org.id}/reset`, 'POST', { confirmName: org.name });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(await introDone(org.student), false);
  assert.equal(await introDone(org.admin), false);
  assert.equal(await introDone(other.student), true);
});

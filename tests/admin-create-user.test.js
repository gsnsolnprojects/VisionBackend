/**
 * Superadmin "Add user": a ready-to-use login without email verification.
 * Same throwaway database as auth-and-account.test.js (see the notes there).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://vision_app:devapp@127.0.0.1:5433/vision_test';
process.env.AUTH_JWT_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.EMAIL_MODE = 'log';
process.env.NODE_ENV = 'test';

// The admin routes load the job queues; a stand-in keeps Redis out of these tests
const queuePath = require.resolve('../queue');
require.cache[queuePath] = { id: queuePath, filename: queuePath, loaded: true, exports: {} };

const express = require('express');
const auditService = require('../services/auditService');
const audited = [];
auditService.logAction = async (entry) => { audited.push(entry); }; // no MongoDB in these tests

const db = require('../db');
const { outbox } = require('../services/emailService');
const auth = require('../services/authService');
const { authenticateToken } = require('../middleware/authMiddleware');

let server;
let base;
const uniqEmail = () => `added-${crypto.randomBytes(4).toString('hex')}@example.com`;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(require('cookie-parser')());
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/account', authenticateToken, require('../routes/account'));
  app.use('/api/admin', require('../routes/admin'));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
});

async function call(method, path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function superadminToken() {
  const row = await db.one(`select id, email from public.profiles where role = 'platform_admin'`);
  assert.ok(row, 'the test database has a superadmin');
  return auth.signAccessToken(row);
}

test('superadmin adds a user who can log in at once and then goes through the normal start', async () => {
  const admin = await superadminToken();
  const email = uniqEmail();
  const mailsBefore = outbox.length;
  const r = await call('POST', '/api/admin/users', { name: ' Prof Rao ', email: email.toUpperCase(), phone: '98765 43210' }, admin);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.user.email, email);
  assert.equal(auth.passwordProblem(r.body.password), null);
  assert.equal(outbox.length, mailsBefore, 'no email is sent');

  const profile = await db.one('select * from public.profiles where id = $1', [r.body.user.id]);
  assert.equal(profile.name, 'Prof Rao');
  assert.equal(profile.phone, '+919876543210');
  assert.equal(profile.is_verified, true);
  assert.equal(profile.company_id, null, 'they name their own organisation');
  const entry = audited.find((a) => a.resourceId === r.body.user.id);
  assert.ok(entry, 'the action is in the activity log');
  assert.ok(!JSON.stringify(entry.details).includes(r.body.password), 'the password is never logged');

  const login = await call('POST', '/api/auth/login', { email, password: r.body.password });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = login.body.session.access_token;
  const org = await call('POST', '/api/account/company', { companyName: `College ${crypto.randomBytes(4).toString('hex')}`, adminEmail: email }, token);
  assert.ok(org.status < 300, JSON.stringify(org.body));
  const sub = await db.one(
    'select s.* from public.company_subscriptions s join public.profiles p on p.company_id = s.company_id where p.id = $1',
    [r.body.user.id]
  );
  assert.equal(sub.plan, 'trial');
});

test('phone is optional; bad details and taken emails are refused', async () => {
  const admin = await superadminToken();
  const email = uniqEmail();
  assert.equal((await call('POST', '/api/admin/users', { name: 'A', email }, admin)).status, 201);
  assert.equal((await call('POST', '/api/admin/users', { name: 'A', email }, admin)).status, 409);
  assert.equal((await call('POST', '/api/admin/users', { name: '', email: uniqEmail() }, admin)).status, 400);
  assert.equal((await call('POST', '/api/admin/users', { name: 'A', email: 'nope' }, admin)).status, 400);
  assert.equal((await call('POST', '/api/admin/users', { name: 'A', email: uniqEmail(), phone: 'abc' }, admin)).status, 400);
});

test('nobody but the superadmin can add users', async () => {
  const body = { name: 'A', email: uniqEmail() };
  assert.equal((await call('POST', '/api/admin/users', body)).status, 401);
  const user = await auth.createUser({ email: uniqEmail(), password: 'Str0ng!Pass', confirmed: true });
  assert.equal((await call('POST', '/api/admin/users', body, auth.signAccessToken(user))).status, 403);
});

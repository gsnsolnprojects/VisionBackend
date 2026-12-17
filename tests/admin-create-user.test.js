/**
 * Superadmin "Add user" (a ready-to-use login without email verification) and "Edit user".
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

async function addUser(admin, extra = {}) {
  const r = await call('POST', '/api/admin/users', { name: 'Prof Wrong', email: uniqEmail(), phone: '9876543210', ...extra }, admin);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body.user, password: r.body.password };
}
const login = (email, password) => call('POST', '/api/auth/login', { email, password });

test('superadmin corrects an email: same password, organisation and trial, and nothing is left on the old email', async () => {
  const admin = await superadminToken();
  const user = await addUser(admin);
  const session = (await login(user.email, user.password)).body.session;
  const companyName = `College ${crypto.randomBytes(4).toString('hex')}`;
  assert.ok((await call('POST', '/api/account/company', { companyName, adminEmail: user.email }, session.access_token)).status < 300);
  const planBefore = await db.one('select s.* from public.company_subscriptions s join public.companies c on c.id = s.company_id where c.name = $1', [companyName]);

  const joiner = await addUser(admin);
  const joinerToken = (await login(joiner.email, joiner.password)).body.session.access_token;
  assert.equal((await call('POST', '/api/account/join-requests', { companyName, adminEmail: user.email }, joinerToken)).status, 200);
  await auth.createOneTimeToken({ user, email: user.email, purpose: 'reset_password' });

  const email = uniqEmail();
  const mailsBefore = outbox.length;
  const r = await call('PATCH', `/api/admin/users/${user.id}`, { name: 'Prof Right', email: email.toUpperCase(), phone: user.phone }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.emailChanged, true);
  assert.equal(outbox.length, mailsBefore, 'no email is sent');

  assert.equal((await login(email, user.password)).status, 200, 'new email, same password');
  assert.notEqual((await login(user.email, user.password)).status, 200, 'old email no longer works');

  const profile = await db.one('select * from public.profiles where id = $1', [user.id]);
  assert.deepEqual([profile.name, profile.email, profile.phone, profile.role], ['Prof Right', email, '+919876543210', 'workspace_admin']);
  const company = await db.one('select * from public.companies where name = $1', [companyName]);
  assert.deepEqual([company.id, company.admin_email, company.email], [profile.company_id, email, email]);
  const plan = await db.one('select * from public.company_subscriptions where company_id = $1', [company.id]);
  assert.deepEqual(plan, planBefore, 'the plan is untouched');
  const claims = (await db.query('select email from public.trial_claims where user_id = $1', [user.id])).rows;
  assert.deepEqual(claims, [{ email }], 'still one trial, on the new email');
  assert.equal(await db.one('select 1 from auth.one_time_tokens where user_id = $1 and used_at is null', [user.id]), null, 'old links are dead');

  const incoming = await call('GET', '/api/account/join-requests/incoming', null, session.access_token);
  assert.equal(incoming.body.requests?.length, 1, 'the open join request still reaches the admin, in the same session');
  const entry = audited.filter((a) => a.resourceId === user.id).pop();
  assert.equal(entry.details.previousEmail, user.email);
});

test('editing only the name or phone leaves the email alone; an empty phone is allowed', async () => {
  const admin = await superadminToken();
  const user = await addUser(admin);
  const r = await call('PATCH', `/api/admin/users/${user.id}`, { name: 'New Name', email: user.email, phone: '' }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.emailChanged, false);
  const profile = await db.one('select name, email, phone from public.profiles where id = $1', [user.id]);
  assert.deepEqual(profile, { name: 'New Name', email: user.email, phone: '' });
  assert.equal((await login(user.email, user.password)).status, 200);
});

test('edit refuses taken emails, bad details, the superadmin and everyone who is not the superadmin', async () => {
  const admin = await superadminToken();
  const [a, b] = [await addUser(admin), await addUser(admin)];
  const edit = (id, body, token = admin) => call('PATCH', `/api/admin/users/${id}`, { name: 'A', email: uniqEmail(), ...body }, token);
  assert.equal((await edit(a.id, { email: b.email.toUpperCase() })).status, 409);
  assert.equal((await edit(a.id, { email: 'nope' })).status, 400);
  assert.equal((await edit(a.id, { name: ' ' })).status, 400);
  assert.equal((await edit(a.id, { phone: 'abc' })).status, 400);
  assert.equal((await edit(crypto.randomUUID(), {})).status, 404);
  const su = await db.one(`select id from public.profiles where role = 'platform_admin'`);
  assert.equal((await edit(su.id, {})).status, 400);
  const userToken = (await login(b.email, b.password)).body.session.access_token;
  assert.equal((await edit(a.id, {}, userToken)).status, 403);
  assert.equal((await call('PATCH', `/api/admin/users/${a.id}`, { name: 'A', email: uniqEmail() })).status, 401);
  assert.equal((await login(a.email, a.password)).status, 200, 'nothing changed');
});

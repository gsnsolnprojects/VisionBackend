/** Class link / class code: an admin shares it, everyone who uses it joins as a user. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://vision_app:devapp@127.0.0.1:5433/vision_test';
process.env.AUTH_JWT_SECRET = crypto.randomBytes(48).toString('base64url');
process.env.EMAIL_MODE = 'log';
process.env.NODE_ENV = 'test';

const express = require('express');
const db = require('../db');
const auth = require('../services/authService');
const { authenticateToken, invalidateUserCache } = require('../middleware/authMiddleware');
const { codePrefix, parseCode } = require('../services/classCodeService');

const uniq = () => crypto.randomBytes(4).toString('hex');
let server;
let base;

before(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/invites', require('../routes/invitesPublic'));
  app.use('/api/account', authenticateToken, require('../routes/account'));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
});

async function person(name) {
  const user = await auth.createUser({ email: `cc_${uniq()}@example.com`, password: null, confirmed: true, metadata: { name } });
  const { accessToken } = await auth.startSession(user, {});
  const call = async (method, path, body, ip = '10.1.1.1') => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}`, 'x-forwarded-for': ip },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const profile = () => db.one('select role, company_id from public.profiles where id = $1', [user.id]);
  return { id: user.id, email: user.email, call, profile };
}

/** A professor with an organisation; users: how many people its plan allows (null = no limit) */
async function professor({ unlimited = true, name = `Test College ${uniq()}` } = {}) {
  const p = await person('Professor');
  const made = await p.call('POST', '/api/account/company', { companyName: name, adminEmail: p.email });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  if (unlimited) await db.query('update public.company_subscriptions set is_unlimited = true where company_id = $1', [made.body.company.id]);
  invalidateUserCache(p.id);
  return { ...p, companyId: made.body.company.id, companyName: name };
}

test('code text: initials of the name, typed in any style', () => {
  assert.equal(codePrefix('Bharati Vidyapeeth College of Engineering, Navi Mumbai'), 'BVC');
  assert.match(codePrefix('AB'), /^AB[A-Z2-9]$/);
  assert.match(codePrefix('विद्यापीठ'), /^[A-Z2-9]{3}$/);
  assert.equal(parseCode(' bvc 7k4mq '), 'BVC7K4MQ');
  assert.equal(parseCode('BVC-7K4'), null);
  assert.equal(parseCode(null), null);
});

test('the whole way: the professor makes a code, a student checks it and joins as a user', async () => {
  const prof = await professor();
  assert.equal((await prof.profile()).role, 'workspace_admin', 'whoever creates the organisation is its admin');
  assert.equal((await prof.call('GET', '/api/account/class-code')).body.code, null);
  const { body: made } = await prof.call('POST', '/api/account/class-code');
  assert.match(made.code, /^[A-Z2-9]{3}-[A-Z2-9]{5}$/);
  assert.deepEqual([made.active, made.seats], [true, { used: 1, limit: null }]);

  const look = await (await fetch(`${base}/api/invites/code/${made.code.toLowerCase()}`)).json();
  assert.deepEqual(look, { ok: true, company_name: prof.companyName }, 'signed out: only the name is shown');

  const student = await person('Student');
  const joined = await student.call('POST', `/api/invites/code/${made.code}/join`);
  assert.deepEqual([joined.status, joined.body.ok, joined.body.already_member], [200, true, false]);
  assert.deepEqual(await student.profile(), { role: 'user', company_id: prof.companyId });
  const again = await student.call('POST', `/api/invites/code/${made.code}/join`);
  assert.deepEqual([again.status, again.body.already_member], [200, true], 'a second click does no harm');
});

test('only the admin sees or changes the code', async () => {
  const prof = await professor();
  const { body: { code } } = await prof.call('POST', '/api/account/class-code');
  const student = await person('Student');
  await student.call('POST', `/api/invites/code/${code}/join`);
  for (const [method, body] of [['GET'], ['POST'], ['PATCH', { active: false }]]) {
    assert.equal((await student.call(method, '/api/account/class-code', body)).status, 403, method);
  }
  const loner = await person('No organisation');
  assert.equal((await loner.call('POST', '/api/account/class-code')).status, 403);
});

test('turning it off or making a new one stops the old code; people who joined stay', async () => {
  const prof = await professor();
  const { body: { code: first } } = await prof.call('POST', '/api/account/class-code');
  const early = await person('Early');
  await early.call('POST', `/api/invites/code/${first}/join`);

  assert.equal((await prof.call('PATCH', '/api/account/class-code', { active: false })).body.active, false);
  const late = await person('Late');
  const refused = await late.call('POST', `/api/invites/code/${first}/join`);
  assert.deepEqual([refused.status, refused.body.code], [404, 'code_not_found']);

  const { body: { code: second } } = await prof.call('POST', '/api/account/class-code');
  assert.notEqual(second, first);
  assert.equal((await late.call('POST', `/api/invites/code/${first}/join`)).status, 404);
  assert.equal((await late.call('POST', `/api/invites/code/${second}/join`)).status, 200);
  assert.equal((await early.profile()).company_id, prof.companyId);
});

test('a code never moves someone out of their own organisation, or changes an admin', async () => {
  const prof = await professor();
  const other = await professor();
  const { body: { code } } = await prof.call('POST', '/api/account/class-code');
  const moved = await other.call('POST', `/api/invites/code/${code}/join`);
  assert.deepEqual([moved.status, moved.body.code], [409, 'in_another_organisation']);
  assert.deepEqual(await other.profile(), { role: 'workspace_admin', company_id: other.companyId });
  await prof.call('POST', `/api/invites/code/${code}/join`);
  assert.equal((await prof.profile()).role, 'workspace_admin', 'using your own code keeps you admin');
});

test('the plan decides how many fit, also when everyone clicks at once', async () => {
  const prof = await professor({ unlimited: false });
  const { body } = await prof.call('POST', '/api/account/class-code');
  assert.deepEqual(body.seats, { used: 1, limit: 1 }, 'free trial: just the creator');
  const s = await person('Student');
  assert.equal((await s.call('POST', `/api/invites/code/${body.code}/join`)).body.code, 'organisation_full');

  await db.query(`update public.company_subscriptions set plan = 'pilot', status = 'active', current_period_end = null where company_id = $1`, [prof.companyId]);
  const rush = await Promise.all(Array.from({ length: 8 }, (_, i) => person(`S${i}`)));
  const results = await Promise.all(rush.map((p) => p.call('POST', `/api/invites/code/${body.code}/join`)));
  assert.equal(results.filter((r) => r.status === 200).length, 2, 'pilot has 3 places, 1 is the creator');
  assert.equal((await db.one('select count(*)::int n from public.profiles where company_id = $1', [prof.companyId])).n, 3);
});

test('a class of 70 on one Wi-Fi can check the code and join together', async () => {
  const prof = await professor();
  const { body: { code } } = await prof.call('POST', '/api/account/class-code');
  const students = await Promise.all(Array.from({ length: 70 }, (_, i) => person(`S${i}`)));
  const results = await Promise.all(students.map(async (p) => {
    const look = await p.call('GET', `/api/invites/code/${code}`, undefined, '10.9.9.9');
    return [look.status, (await p.call('POST', `/api/invites/code/${code}/join`, undefined, '10.9.9.9')).status];
  }));
  assert.ok(results.every(([a, b]) => a === 200 && b === 200), JSON.stringify(results));
});

test('joining drops an older open request, so it cannot move them later', async () => {
  const prof = await professor();
  const other = await professor();
  const { body: { code } } = await prof.call('POST', '/api/account/class-code');
  const s = await person('Student');
  assert.equal((await s.call('POST', '/api/account/join-requests', { companyName: other.companyName, adminEmail: other.email })).status, 200);
  await s.call('POST', `/api/invites/code/${code}/join`);
  assert.equal((await db.one('select count(*)::int n from public.workspace_join_requests where user_id = $1', [s.id])).n, 0);
});

test('deleting the organisation removes its code', async () => {
  const prof = await professor();
  const { body: { code } } = await prof.call('POST', '/api/account/class-code');
  await db.asSystem(async (c) => {
    await c.query('update public.profiles set company_id = null, role = null where company_id = $1', [prof.companyId]);
    await c.query('delete from public.companies where id = $1', [prof.companyId]);
  });
  assert.equal((await fetch(`${base}/api/invites/code/${code}`)).status, 404);
});

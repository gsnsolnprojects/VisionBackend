/**
 * Class codes: an organisation's admin shares a code (or the link with it) and everyone who uses
 * it joins that organisation as a "user". One code per organisation; a new one replaces the old.
 */
const crypto = require('crypto');
const db = require('../db');
const { getCompanyAccess } = require('../utils/plans');

// No look-alikes (0/O, 1/I/L): codes are read off a board and typed on phones
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PREFIX_LENGTH = 3;
const RANDOM_LENGTH = 5;
const SMALL_WORDS = new Set(['OF', 'AND', 'THE', 'FOR']);

class ClassCodeError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = () =>
  new ClassCodeError(404, "This class code doesn't work. Check it, or ask your teacher for the current one.", 'code_not_found');

const randomChars = (n) => Array.from({ length: n }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');

/** "Bharati Vidyapeeth College" -> "BVC"; short or non-Latin names are filled up with random letters */
function codePrefix(companyName) {
  const words = String(companyName || '').toUpperCase().match(/[A-Z]+/g) || [];
  const initials = words.filter((w) => !SMALL_WORDS.has(w)).map((w) => w[0]).join('');
  const letters = initials.length >= PREFIX_LENGTH ? initials : words.join('');
  return (letters + randomChars(PREFIX_LENGTH)).slice(0, PREFIX_LENGTH);
}

/** What people type ("bvc 7k4mq") -> what is stored ("BVC7K4MQ"); null when it can't be a code */
function parseCode(value) {
  const code = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code.length === PREFIX_LENGTH + RANDOM_LENGTH ? code : null;
}

const showCode = (code) => `${code.slice(0, PREFIX_LENGTH)}-${code.slice(PREFIX_LENGTH)}`;

/** People in the organisation and how many its plan allows (null = no limit) */
async function seats(companyId, client) {
  const run = async (sql) => (client ? (await client.query(sql, [companyId])).rows[0] : db.one(sql, [companyId])) || null;
  const { n } = await run('select count(*)::int as n from public.profiles where company_id = $1');
  const subscription = await run('select * from public.company_subscriptions where company_id = $1');
  return { used: n, limit: getCompanyAccess(subscription).limits.users };
}

/** The admin's view: { code, active, seats }; code is null until one is made */
async function getClassCode(companyId) {
  const [row, room] = await Promise.all([
    db.one('select code, is_active from public.company_join_codes where company_id = $1', [companyId]),
    seats(companyId),
  ]);
  return { code: row ? showCode(row.code) : null, active: !!row?.is_active, seats: room };
}

/** Make a code, or replace it: the old one stops working at once, people who joined stay */
async function createClassCode({ companyId, companyName, userId }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await db.query(
        `insert into public.company_join_codes (company_id, code, created_by) values ($1, $2, $3)
         on conflict (company_id) do update
           set code = excluded.code, is_active = true, created_by = excluded.created_by, created_at = now()`,
        [companyId, codePrefix(companyName) + randomChars(RANDOM_LENGTH), userId]
      );
      return getClassCode(companyId);
    } catch (err) {
      if (err.code !== '23505') throw err; // another organisation has this very code: pick again
    }
  }
  throw new ClassCodeError(503, 'Could not make a class code. Please try again.', 'code_unavailable');
}

async function setClassCodeActive(companyId, active) {
  const { rowCount } = await db.query('update public.company_join_codes set is_active = $2 where company_id = $1', [companyId, active]);
  if (!rowCount) throw new ClassCodeError(404, 'Make a class code first.', 'no_class_code');
  return getClassCode(companyId);
}

/** The organisation behind a code. Wrong and turned-off codes get the same answer. */
async function findCompanyByCode(value) {
  const code = parseCode(value);
  const company = code && (await db.one(
    `select c.id, c.name from public.company_join_codes j join public.companies c on c.id = j.company_id
      where j.code = $1 and j.is_active`,
    [code]
  ));
  if (!company) throw notFound();
  return company;
}

/** Join as a user. Never moves anyone out of another organisation. */
async function joinByCode({ code, userId }) {
  const company = await findCompanyByCode(code);
  return db.asSystem(async (c) => {
    // One at a time per organisation, so a class joining together can't go over the limit
    const { rowCount } = await c.query('select id from public.companies where id = $1 for update', [company.id]);
    // Deleted while we waited for the lock
    if (!rowCount) throw notFound();
    const { rows: [profile] } = await c.query('select company_id from public.profiles where id = $1 for update', [userId]);
    if (!profile) throw new ClassCodeError(404, 'Your profile was not found. Please sign out and in again.', 'no_profile');
    if (profile.company_id === company.id) return { company, alreadyMember: true };
    if (profile.company_id) {
      throw new ClassCodeError(409, 'You already belong to another organisation, so this code was not used.', 'in_another_organisation');
    }
    const room = await seats(company.id, c);
    if (room.limit !== null && room.used >= room.limit) {
      throw new ClassCodeError(403, `${company.name} has no places left on its plan. Please tell your teacher.`, 'organisation_full');
    }
    await c.query(`update public.profiles set company_id = $2, role = 'user' where id = $1`, [userId, company.id]);
    // An older request to join somewhere else must not move them later
    await c.query(`delete from public.workspace_join_requests where user_id = $1 and status in ('pending', 'email_sent')`, [userId]);
    return { company, alreadyMember: false };
  });
}

module.exports = { ClassCodeError, getClassCode, createClassCode, setClassCodeActive, findCompanyByCode, joinByCode, codePrefix, parseCode };

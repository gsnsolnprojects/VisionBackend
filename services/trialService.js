const db = require('../db');
const email = require('./emailService');
const { TRIAL, TRIAL_HOURS } = require('../utils/plans');

/**
 * 1-day free trial for new organisations.
 *
 * - startTrialIfEligible(): called inside the transaction that creates an organisation. The
 *   creator gets a 24-hour trial only if their email never had one (public.trial_claims) and
 *   the organisation has no plan yet. Invited members join an organisation; they never start one.
 * - extendTrial(): superadmin gives a trial more time (also restarts an ended trial).
 * - sendTrialEmails(): run every few minutes; sends "a few hours left" and "trial ended" emails once.
 *
 * Plan limits for the trial live in utils/plans.js (TRIAL); the table and constraints in
 * scripts/supabase-migration/004_free_trial.sql.
 */

const HOUR_MS = 60 * 60 * 1000;
const REMINDER_HOURS_LEFT = 3;

const appUrl = () => (process.env.APP_URL || 'https://visionm.gsnsoln.in').replace(/\/+$/, '');

/**
 * @param {{ query: Function }} client - db client inside the organisation-creating transaction
 * @param {{ companyId: string, companyName: string, userId: string, email: string }} who
 * @returns {Promise<{ started: boolean, endsAt?: Date, reason?: string }>}
 */
async function startTrialIfEligible(client, { companyId, companyName, userId, email: userEmail }) {
  const address = String(userEmail || '').trim().toLowerCase();
  if (!address || !companyId) return { started: false, reason: 'missing details' };

  const { rows: subs } = await client.query(
    'select plan, status, is_unlimited from public.company_subscriptions where company_id = $1',
    [companyId]
  );
  const sub = subs[0];
  if (sub && (sub.is_unlimited || sub.plan || (sub.status && sub.status !== 'none'))) {
    return { started: false, reason: 'organisation already has a plan' };
  }

  const startedAt = new Date();
  const endsAt = new Date(startedAt.getTime() + TRIAL_HOURS * HOUR_MS);

  // One trial per email, ever: the primary key decides if two requests race
  const { rows: claimed } = await client.query(
    `insert into public.trial_claims (email, user_id, company_id, company_name, started_at)
     values ($1, $2, $3, $4, $5)
     on conflict (email) do nothing
     returning email`,
    [address, userId || null, companyId, companyName || null, startedAt]
  );
  if (!claimed.length) return { started: false, reason: 'this email already had a free trial' };

  await client.query(
    `insert into public.company_subscriptions (company_id, plan, status, trial_started_at, current_period_end)
     values ($1, $2, 'trialing', $3, $4)
     on conflict (company_id) do update
       set plan = excluded.plan, status = excluded.status,
           trial_started_at = excluded.trial_started_at, current_period_end = excluded.current_period_end`,
    [companyId, TRIAL.id, startedAt, endsAt]
  );
  return { started: true, endsAt };
}

/** Welcome email after the organisation (and its trial) was saved. Never throws. */
async function sendTrialStartedEmail({ to, name, companyName, endsAt }) {
  try {
    await email.trialStarted({ to, name, companyName, endsAt, link: `${appUrl()}/dashboard` });
  } catch (err) {
    console.error('[trial] welcome email failed:', err.message);
  }
}

/**
 * Superadmin: give an organisation's trial more time, counted from now if it has already ended.
 * Organisations on a paid or free plan are refused (their plan isn't a trial).
 * @returns {Promise<{ endsAt: Date }>}
 */
async function extendTrial(companyId, hours = TRIAL_HOURS) {
  const sub = await db.one('select * from public.company_subscriptions where company_id = $1', [companyId]);
  if (!sub || sub.plan !== TRIAL.id) {
    const err = new Error('This organisation is not on a free trial.');
    err.status = 409;
    throw err;
  }
  const now = Date.now();
  const currentEnd = sub.current_period_end ? new Date(sub.current_period_end).getTime() : now;
  const endsAt = new Date(Math.max(currentEnd, now) + hours * HOUR_MS);
  await db.query(
    `update public.company_subscriptions
        set status = 'trialing', current_period_end = $2, trial_started_at = coalesce(trial_started_at, now())
      where company_id = $1`,
    [companyId, endsAt]
  );
  // Let the reminder and "ended" emails go out again for the new end time
  await db.query(
    'update public.trial_claims set reminder_sent_at = null, ended_email_sent_at = null where company_id = $1',
    [companyId]
  );
  return { endsAt };
}

/**
 * Send the reminder ("a few hours left") and "trial ended" emails that are due. Each claim
 * is marked before sending, so two servers or a slow send never email twice.
 */
async function sendTrialEmails(now = new Date()) {
  const soon = new Date(now.getTime() + REMINDER_HOURS_LEFT * HOUR_MS);
  const link = `${appUrl()}/dashboard/settings/billing`;

  const { rows: reminders } = await db.query(
    `update public.trial_claims t set reminder_sent_at = $1
       from public.company_subscriptions s
      where s.company_id = t.company_id and s.plan = 'trial' and s.status = 'trialing'
        and s.current_period_end > $1 and s.current_period_end <= $2
        and t.reminder_sent_at is null
      returning t.email, t.company_name, s.current_period_end`,
    [now, soon]
  );
  for (const row of reminders) {
    try {
      await email.trialEndingSoon({ to: row.email, companyName: row.company_name, endsAt: row.current_period_end, link });
    } catch (err) {
      console.error('[trial] reminder email failed:', err.message);
    }
  }

  // Ended: still on the trial plan (didn't subscribe) and past the end time
  const { rows: ended } = await db.query(
    `update public.trial_claims t set ended_email_sent_at = $1
       from public.company_subscriptions s
      where s.company_id = t.company_id and s.plan = 'trial' and not s.is_unlimited
        and s.current_period_end <= $1
        and t.ended_email_sent_at is null
      returning t.email, t.company_name`,
    [now]
  );
  for (const row of ended) {
    try {
      await email.trialEnded({ to: row.email, companyName: row.company_name, link });
    } catch (err) {
      console.error('[trial] ended email failed:', err.message);
    }
  }

  return { reminders: reminders.length, ended: ended.length };
}

module.exports = {
  startTrialIfEligible,
  sendTrialStartedEmail,
  extendTrial,
  sendTrialEmails,
  REMINDER_HOURS_LEFT,
};

const path = require('path');
const crypto = require('crypto');
const fs = require('fs').promises;
const Dataset = require('../models/Dataset');
const Image = require('../models/Image');
const Annotation = require('../models/Annotation');
const Category = require('../models/Category');
const Model = require('../models/Model');
const TrainingJob = require('../models/TrainingJob');
const InferenceJob = require('../models/InferenceJob');
const ActionItem = require('../models/ActionItem');
const Observation = require('../models/Observation');
const ObservationCounter = require('../models/ObservationCounter');
const MobileInspectConfig = require('../models/MobileInspectConfig');
const AuditLog = require('../models/AuditLog');
const PlaygroundLevelProgress = require('../models/PlaygroundLevelProgress');
const PlaygroundProgress = require('../models/PlaygroundProgress');
const PlaygroundBadge = require('../models/PlaygroundBadge');
const PlaygroundReport = require('../models/PlaygroundReport');
const UsageCarryover = require('../models/UsageCarryover');
const StationRun = require('../models/StationRun');
const StationDefect = require('../models/StationDefect');
const db = require('../db');
const {
  revokeAllSessions,
  normalizeEmail,
  isValidEmail,
  passwordProblem,
  findUserByEmail,
  createUser: createAccount,
} = require('../services/authService');
const razorpay = require('../services/razorpayService');
const auditService = require('../services/auditService');
const { PLANS, TRIAL } = require('../utils/plans');
const { extendTrial } = require('../services/trialService');
const { invalidateUserCache, invalidateCompanyCache } = require('../middleware/authMiddleware');
const { removeLibraryEntriesForDatasets } = require('../services/sampleLibraryService');

/**
 * Superadmin (GSN platform admin) panel
 *
 * Every route here sits behind requireSuperadmin. Reads across ALL companies:
 * users and companies come from the accounts database (Postgres, system role), datasets /
 * models / jobs from MongoDB, payments from subscription_payments.
 *
 * GET    /api/admin/overview
 * GET    /api/admin/users
 * POST   /api/admin/users                     { name, email, phone? }
 * POST   /api/admin/users/:userId/status      { active: boolean }
 * DELETE /api/admin/users/:userId             { confirmEmail }
 * GET    /api/admin/companies
 * PATCH  /api/admin/companies/:companyId/unlimited  { isUnlimited: boolean }
 * DELETE /api/admin/companies/:companyId      { confirmName }
 * POST   /api/admin/companies/:companyId/reset { confirmName }
 * GET    /api/admin/revenue
 * GET    /api/admin/jobs?type=training|inference&status=&company=
 * GET    /api/admin/audit
 */

const GSN_COMPANY = 'gsn';
const DAY_MS = 24 * 60 * 60 * 1000;
const BAN_FOREVER_SQL = "now() + interval '100 years'"; // blocks sign-in (auth.users.banned_until)
const ACTIVE_JOB_STATUSES = ['queued', 'running'];

const isGsn = (name) => String(name || '').trim().toLowerCase() === GSN_COMPANY;

/** All rows of a query (system role) */
const selectAll = async (sql, params) => (await db.query(sql, params)).rows;

/** { id, name } of a company, or null (also for ids that aren't UUIDs) */
async function companyById(companyId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(companyId || ''))) return null;
  return db.one('select id, name from public.companies where id = $1', [companyId]);
}

/** All login accounts (sign-in data: email verified, last login, banned) */
async function listAuthUsers() {
  return selectAll(
    `select id, email, email_confirmed_at, last_sign_in_at, banned_until, created_at
       from auth.users where deleted_at is null`
  );
}

/** { [key]: count } from a Mongo group-by */
async function countBy(MongoModel, field, match = {}) {
  const rows = await MongoModel.aggregate([{ $match: match }, { $group: { _id: `$${field}`, count: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r) => [r._id, r.count]));
}

/** 'YYYY-MM' in India time, so "this month" matches the Razorpay dashboard */
function monthKey(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' })
    .format(new Date(date))
    .slice(0, 7);
}

/**
 * Revenue figures shared by the Overview and Revenue pages.
 * MRR = monthly price of every company with an active PAID plan (unlimited-access
 * companies without a Razorpay subscription pay nothing, so they are left out).
 */
async function buildRevenue() {
  const [subscriptions, companies] = await Promise.all([
    selectAll('select * from public.company_subscriptions'),
    selectAll('select id, name from public.companies'),
  ]);
  const companyName = Object.fromEntries(companies.map((c) => [c.id, c.name]));

  const paidActive = subscriptions.filter(
    (s) => s.status === 'active' && s.razorpay_subscription_id && PLANS[s.plan]
  );
  const mrrInr = paidActive.reduce((sum, s) => sum + PLANS[s.plan].priceMonthlyInr, 0);

  const planBreakdown = Object.values(PLANS).map((plan) => ({
    plan: plan.id,
    name: plan.name,
    priceMonthlyInr: plan.priceMonthlyInr,
    activeCompanies: paidActive.filter((s) => s.plan === plan.id).length,
  }));

  // Payment history needs the subscription_payments table (superadmin migration)
  let payments = [];
  let paymentsAvailable = true;
  let paymentRows = [];
  let paymentsError = null;
  try {
    paymentRows = await selectAll('select * from public.subscription_payments order by paid_at desc');
  } catch (err) {
    paymentsError = err;
  }
  if (paymentsError) {
    paymentsAvailable = false;
    console.warn('[admin] subscription_payments not readable:', paymentsError.message);
  } else {
    payments = paymentRows.map((p) => ({
      paymentId: p.razorpay_payment_id,
      companyId: p.company_id,
      companyName: companyName[p.company_id] || p.company_name || 'Deleted company',
      plan: p.plan,
      amountInr: p.amount_paise / 100,
      currency: p.currency,
      paidAt: p.paid_at,
    }));
  }

  const thisMonth = monthKey(new Date());
  const totalInr = payments.reduce((sum, p) => sum + p.amountInr, 0);
  const thisMonthInr = payments.filter((p) => monthKey(p.paidAt) === thisMonth).reduce((sum, p) => sum + p.amountInr, 0);

  // Last 12 months, oldest first, including months with no payments
  const byMonth = [];
  const now = new Date();
  for (let i = 11; i >= 0; i--) {
    const key = monthKey(new Date(now.getFullYear(), now.getMonth() - i, 15));
    byMonth.push({
      month: key,
      amountInr: payments.filter((p) => monthKey(p.paidAt) === key).reduce((sum, p) => sum + p.amountInr, 0),
      payments: payments.filter((p) => monthKey(p.paidAt) === key).length,
    });
  }

  const companyTotals = new Map();
  for (const p of payments) {
    const key = p.companyId || p.companyName;
    const entry = companyTotals.get(key) || { companyId: p.companyId, companyName: p.companyName, amountInr: 0, payments: 0 };
    entry.amountInr += p.amountInr;
    entry.payments += 1;
    companyTotals.set(key, entry);
  }

  return {
    mrrInr,
    paidCompanies: paidActive.length,
    totalInr,
    thisMonthInr,
    planBreakdown,
    byMonth,
    byCompany: [...companyTotals.values()].sort((a, b) => b.amountInr - a.amountInr),
    payments,
    paymentsAvailable,
  };
}

/**
 * GET /api/admin/overview
 */
const getOverview = async (req, res) => {
  try {
    const now = Date.now();
    const [companies, profiles, projectCount, revenue, datasets, models, training, trainingActive, inference, inferenceActive] =
      await Promise.all([
        selectAll('select id from public.companies'),
        selectAll('select id, is_active, created_at from public.profiles'),
        db.one('select count(*)::int as n from public.projects').then((r) => r.n),
        buildRevenue(),
        Dataset.countDocuments(),
        Model.countDocuments(),
        TrainingJob.countDocuments(),
        TrainingJob.countDocuments({ status: { $in: ACTIVE_JOB_STATUSES } }),
        InferenceJob.countDocuments(),
        InferenceJob.countDocuments({ status: { $in: ACTIVE_JOB_STATUSES } }),
      ]);

    const signedUpSince = (days) => profiles.filter((p) => p.created_at && now - new Date(p.created_at).getTime() <= days * DAY_MS).length;

    res.json({
      companies: companies.length,
      users: {
        total: profiles.length,
        active: profiles.filter((p) => p.is_active !== false).length,
        disabled: profiles.filter((p) => p.is_active === false).length,
        newLast7Days: signedUpSince(7),
        newLast30Days: signedUpSince(30),
      },
      projects: projectCount,
      datasets,
      models,
      trainingJobs: { total: training, active: trainingActive },
      inferenceJobs: { total: inference, active: inferenceActive },
      revenue: {
        mrrInr: revenue.mrrInr,
        paidCompanies: revenue.paidCompanies,
        thisMonthInr: revenue.thisMonthInr,
        totalInr: revenue.totalInr,
      },
    });
  } catch (error) {
    console.error('[admin] overview failed:', error);
    res.status(500).json({ error: 'Could not load overview', message: error.message });
  }
};

/**
 * GET /api/admin/users
 */
const listUsers = async (req, res) => {
  try {
    const [profiles, companies, authUsers] = await Promise.all([
      selectAll('select id, email, name, phone, role, company_id, is_active, created_at from public.profiles'),
      selectAll('select id, name from public.companies'),
      listAuthUsers(),
    ]);
    const companyName = Object.fromEntries(companies.map((c) => [c.id, c.name]));
    const authById = new Map(authUsers.map((u) => [u.id, u]));

    const users = profiles.map((p) => {
      const auth = authById.get(p.id);
      return {
        id: p.id,
        name: p.name || null,
        email: auth?.email || p.email || null, // the address they sign in with
        phone: p.phone || null,
        role: p.role || null,
        companyId: p.company_id || null,
        companyName: companyName[p.company_id] || null,
        isActive: p.is_active !== false,
        isSuperadmin: p.role === 'platform_admin',
        emailVerified: !!auth?.email_confirmed_at,
        lastSignInAt: auth?.last_sign_in_at || null,
        bannedUntil: auth?.banned_until || null,
        createdAt: p.created_at || auth?.created_at || null,
      };
    });

    // Sign-ups that never got a profile row (rare) are still listed so they can be cleaned up
    for (const auth of authUsers) {
      if (profiles.some((p) => p.id === auth.id)) continue;
      users.push({
        id: auth.id,
        name: null,
        email: auth.email || null,
        phone: null,
        role: null,
        companyId: null,
        companyName: null,
        isActive: !(auth.banned_until && new Date(auth.banned_until) > new Date()),
        isSuperadmin: false,
        emailVerified: !!auth.email_confirmed_at,
        lastSignInAt: auth.last_sign_in_at || null,
        bannedUntil: auth.banned_until || null,
        createdAt: auth.created_at || null,
        noProfile: true,
      });
    }

    users.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    res.json({ users });
  } catch (error) {
    console.error('[admin] list users failed:', error);
    res.status(500).json({ error: 'Could not load users', message: error.message });
  }
};

// No look-alike characters (0/O, 1/l/I): the password is often read out or typed from a phone
const PASSWORD_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** Random password like "Kp7m-Xq4r-9TwZ" that passes the normal sign-up rule */
function generatePassword() {
  let password;
  do {
    const chars = Array.from({ length: 12 }, () => PASSWORD_CHARS[crypto.randomInt(PASSWORD_CHARS.length)]).join('');
    password = chars.match(/.{4}/g).join('-');
  } while (passwordProblem(password));
  return password;
}

/** "98765 43210" -> "+919876543210" (how sign-up saves it); null when it isn't a phone number */
function normalizePhone(value) {
  let phone = String(value).replace(/[\s().-]/g, '');
  if (/^\d{10}$/.test(phone)) phone = `+91${phone}`;
  else if (/^91\d{10}$/.test(phone)) phone = `+${phone}`;
  return /^\+\d{8,15}$/.test(phone) ? phone : null;
}

/**
 * POST /api/admin/users  { name, email, phone? }
 * Creates a login for someone else (e.g. after a demo) with the email already confirmed and no
 * email sent. The password is only in this response: we store its hash, so it can't be shown again.
 * From their first login everything is as for a normal sign-up (organisation, free trial).
 */
const createUser = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const email = normalizeEmail(req.body?.email);
    const phoneTyped = String(req.body?.phone || '').trim();
    const phone = phoneTyped ? normalizePhone(phoneTyped) : '';
    const invalid = (message) => res.status(400).json({ error: 'Invalid request', message });

    if (!name) return invalid('Enter a name');
    if (name.length > 120) return invalid('The name is too long');
    if (!isValidEmail(email)) return invalid('Enter a valid email address');
    if (phone === null) return invalid('Enter a 10-digit phone number, or start with the country code (like +44), or leave it empty');

    const taken = (message) => res.status(409).json({ error: 'Already registered', message });
    const existing = await findUserByEmail(email);
    if (existing) {
      return taken(
        existing.email_confirmed_at
          ? 'This email already has an account'
          : 'This person already signed up but never confirmed their email. Delete that user first, then add them here'
      );
    }

    const password = generatePassword();
    let user;
    try {
      user = await db.asSystem(async (client) => {
        const created = await createAccount({ email, password, metadata: { name, phone }, confirmed: true }, client);
        await client.query('update public.profiles set is_verified = true where id = $1', [created.id]);
        return created;
      });
    } catch (err) {
      if (err.code === '23505') return taken('This email already has an account');
      throw err;
    }

    auditService.logAction({
      action: 'create',
      resourceType: 'user',
      resourceId: user.id,
      details: { email, name, by: 'superadmin' }, // never the password
      req,
    });

    res.set('Cache-Control', 'no-store');
    res.status(201).json({ success: true, user: { id: user.id, name, email, phone: phone || null }, password });
  } catch (error) {
    console.error('[admin] create user failed:', error);
    res.status(500).json({ error: 'Could not create the account', message: error.message });
  }
};

/** Load the target user for a write action and refuse the superadmin / yourself */
async function loadTargetUser(userId, req) {
  if (!/^[0-9a-f-]{36}$/i.test(String(userId || ''))) return { status: 404, message: 'User not found' };
  const [profile, authUser] = await Promise.all([
    db.one('select id, email, role, company_id, is_active from public.profiles where id = $1', [userId]),
    db.one('select id, email, banned_until from auth.users where id = $1 and deleted_at is null', [userId]),
  ]);
  if (!profile && !authUser) return { status: 404, message: 'User not found' };
  if (userId === req.user.id) return { status: 400, message: 'You cannot do this to your own account' };
  if (profile?.role === 'platform_admin') return { status: 403, message: 'The superadmin account is protected' };
  return { profile, authUser, email: authUser?.email || profile?.email || null };
}

/**
 * POST /api/admin/users/:userId/status  { active: boolean }
 * Disables / re-enables sign-in: profiles.is_active (checked by the backend and app)
 * plus a ban on the login account (auth.users.banned_until) and an immediate sign-out
 * everywhere, so the user can't get a new session at all.
 */
const setUserStatus = async (req, res) => {
  try {
    const { userId } = req.params;
    const { active } = req.body || {};
    if (typeof active !== 'boolean') {
      return res.status(400).json({ error: 'Invalid request', message: '"active" must be true or false' });
    }

    const target = await loadTargetUser(userId, req);
    if (target.status) return res.status(target.status).json({ error: 'Not allowed', message: target.message });

    if (target.profile) {
      await db.query('update public.profiles set is_active = $2 where id = $1', [userId, active]);
    }
    if (target.authUser) {
      await db.query(
        `update auth.users set banned_until = ${active ? 'null' : BAN_FOREVER_SQL}, updated_at = now() where id = $1`,
        [userId]
      );
      if (!active) await revokeAllSessions(userId);
    }
    invalidateUserCache(userId);

    auditService.logAction({
      action: 'update',
      resourceType: 'user',
      resourceId: userId,
      details: { change: active ? 'enabled login' : 'disabled login', email: target.email, by: 'superadmin' },
      req,
    });

    res.json({ success: true, userId, isActive: active });
  } catch (error) {
    console.error('[admin] set user status failed:', error);
    res.status(500).json({ error: 'Could not change login access', message: error.message });
  }
};

/**
 * DELETE /api/admin/users/:userId  { confirmEmail }
 * Permanently deletes the account. Companies / projects / datasets the user created
 * are kept (their "created by" is cleared first).
 */
const deleteUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const confirmEmail = String(req.body?.confirmEmail || '').trim().toLowerCase();

    const target = await loadTargetUser(userId, req);
    if (target.status) return res.status(target.status).json({ error: 'Not allowed', message: target.message });
    if (!target.email || confirmEmail !== target.email.trim().toLowerCase()) {
      return res.status(400).json({ error: 'Confirmation failed', message: "Type the user's email exactly to confirm" });
    }

    // One transaction: keep everything the user created (clear created_by), then delete the account
    await db.asSystem(async (client) => {
      for (const table of ['companies', 'projects', 'datasets', 'company_invites']) {
        try {
          await client.query(`update public.${table} set created_by = null where created_by = $1`, [userId]);
        } catch (err) {
          throw new Error(`Could not detach ${table} from the user: ${err.message}`);
        }
      }
      if (target.authUser) {
        await client.query('delete from auth.users where id = $1', [userId]); // profile row is removed with it
      } else {
        await client.query('delete from public.profiles where id = $1', [userId]);
      }
    });
    invalidateUserCache(userId);

    auditService.logAction({
      action: 'delete',
      resourceType: 'user',
      resourceId: userId,
      details: { email: target.email, companyId: target.profile?.company_id || null, by: 'superadmin' },
      req,
    });

    res.json({ success: true, userId });
  } catch (error) {
    console.error('[admin] delete user failed:', error);
    res.status(500).json({ error: 'Could not delete user', message: error.message });
  }
};

/**
 * GET /api/admin/companies
 */
const listCompanies = async (req, res) => {
  try {
    const [companies, profiles, projects, subscriptions, datasetsBy, modelsBy, trainingBy, inferenceBy] = await Promise.all([
      selectAll('select id, name, description, admin_email, created_by, created_at from public.companies'),
      selectAll('select id, email, role, company_id, is_active from public.profiles'),
      selectAll('select id, company_id from public.projects'),
      selectAll('select * from public.company_subscriptions'),
      countBy(Dataset, 'company'),
      countBy(Model, 'company'),
      countBy(TrainingJob, 'company'),
      countBy(InferenceJob, 'company'),
    ]);

    const result = companies.map((c) => {
      const members = profiles.filter((p) => p.company_id === c.id);
      const sub = subscriptions.find((s) => s.company_id === c.id) || null;
      const creator = profiles.find((p) => p.id === c.created_by);
      return {
        id: c.id,
        name: c.name,
        description: c.description || null,
        adminEmail: c.admin_email || null,
        createdByEmail: creator?.email || null,
        createdAt: c.created_at,
        isGsn: isGsn(c.name),
        members: members.length,
        admins: members.filter((p) => ['workspace_admin', 'platform_admin'].includes(p.role)).map((p) => p.email),
        projects: projects.filter((p) => p.company_id === c.id).length,
        datasets: datasetsBy[c.name] || 0,
        models: modelsBy[c.name] || 0,
        trainingJobs: trainingBy[c.name] || 0,
        inferenceJobs: inferenceBy[c.name] || 0,
        subscription: sub
          ? {
              plan: sub.plan,
              planName: PLANS[sub.plan]?.name || (sub.plan === TRIAL.id ? TRIAL.name : null),
              status: sub.status,
              currentPeriodEnd: sub.current_period_end,
              isUnlimited: !!sub.is_unlimited,
              cancelAtPeriodEnd: !!sub.cancel_at_period_end,
              hasPaidSubscription: !!sub.razorpay_subscription_id,
              // Playground given by the superadmin, without a Razorpay subscription
              freePlayground: sub.plan === 'playground' && sub.status === 'active' && !sub.razorpay_subscription_id,
              // 1-day free trial: running until trialEndsAt, or ended (status stays 'trialing')
              onTrial: sub.plan === TRIAL.id,
              trialStartedAt: sub.trial_started_at || null,
              trialEndsAt: sub.plan === TRIAL.id ? sub.current_period_end : null,
            }
          : null,
      };
    });

    result.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    res.json({ companies: result });
  } catch (error) {
    console.error('[admin] list companies failed:', error);
    res.status(500).json({ error: 'Could not load companies', message: error.message });
  }
};

/**
 * PATCH /api/admin/companies/:companyId/unlimited  { isUnlimited: boolean }
 * Full access without paying (for GSN's own testing / special customers).
 */
const setCompanyUnlimited = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { isUnlimited } = req.body || {};
    if (typeof isUnlimited !== 'boolean') {
      return res.status(400).json({ error: 'Invalid request', message: '"isUnlimited" must be true or false' });
    }

    const company = await companyById(companyId);
    if (!company) return res.status(404).json({ error: 'Not found', message: 'Company not found' });

    await db.upsert('public.company_subscriptions', { company_id: companyId, is_unlimited: isUnlimited }, 'company_id');
    invalidateCompanyCache(companyId);

    auditService.logAction({
      action: 'update',
      resourceType: 'company',
      resourceId: companyId,
      details: { company: company.name, change: isUnlimited ? 'unlimited access on' : 'unlimited access off', by: 'superadmin' },
      req,
    });

    res.json({ success: true, companyId, isUnlimited });
  } catch (error) {
    console.error('[admin] set unlimited failed:', error);
    res.status(500).json({ error: 'Could not change unlimited access', message: error.message });
  }
};

/**
 * PATCH /api/admin/companies/:companyId/playground  { granted: boolean }
 * Gives a company the Playground plan without paying (no end date), or takes a free grant
 * away again. Companies paying through Razorpay are left alone: their plan follows Razorpay.
 */
const setCompanyPlaygroundAccess = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { granted } = req.body || {};
    if (typeof granted !== 'boolean') {
      return res.status(400).json({ error: 'Invalid request', message: '"granted" must be true or false' });
    }

    const company = await companyById(companyId);
    if (!company) return res.status(404).json({ error: 'Not found', message: 'Company not found' });

    const current = await db.one('select * from public.company_subscriptions where company_id = $1', [companyId]);
    if (current?.razorpay_subscription_id && current.status === 'active') {
      const message = `${company.name} pays for its plan through Razorpay, so it can't be changed here.`;
      return res.status(409).json({ error: message, message });
    }

    const update = granted
      ? {
          company_id: companyId,
          plan: 'playground',
          status: 'active',
          current_period_end: null,
          cancel_at_period_end: false,
          razorpay_subscription_id: null,
        }
      : { company_id: companyId, status: 'cancelled', current_period_end: null, cancel_at_period_end: false };

    await db.upsert('public.company_subscriptions', update, 'company_id');
    invalidateCompanyCache(companyId);

    auditService.logAction({
      action: 'update',
      resourceType: 'company',
      resourceId: companyId,
      details: {
        company: company.name,
        change: granted ? 'free Playground access on' : 'free Playground access off',
        by: 'superadmin',
      },
      req,
    });

    res.json({ success: true, companyId, granted });
  } catch (error) {
    console.error('[admin] set playground access failed:', error);
    res.status(500).json({ error: 'Could not change Playground access', message: error.message });
  }
};

/**
 * POST /api/admin/companies/:companyId/trial/extend
 * Gives an organisation's free trial one more day (from now, if it has already ended).
 */
const extendCompanyTrial = async (req, res) => {
  try {
    const { companyId } = req.params;
    const company = await companyById(companyId);
    if (!company) return res.status(404).json({ error: 'Not found', message: 'Company not found' });

    const { endsAt } = await extendTrial(companyId);
    invalidateCompanyCache(companyId);

    auditService.logAction({
      action: 'update',
      resourceType: 'company',
      resourceId: companyId,
      details: { company: company.name, change: `free trial extended to ${endsAt.toISOString()}`, by: 'superadmin' },
      req,
    });

    res.json({ success: true, companyId, trialEndsAt: endsAt });
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: error.message, message: error.message });
    console.error('[admin] extend trial failed:', error);
    res.status(500).json({ error: 'Could not extend the trial', message: error.message });
  }
};

/** Remove <base>/<companyName> on disk, refusing anything that resolves outside <base> */
async function removeCompanyFolder(baseDir, companyName) {
  const base = path.resolve(process.cwd(), baseDir);
  const target = path.resolve(base, companyName);
  if (!companyName.trim() || path.dirname(target) !== base) {
    throw new Error(`Refusing to remove unsafe path for company "${companyName}"`);
  }
  await fs.rm(target, { recursive: true, force: true });
  return target;
}

/**
 * Deletes everything a company has made, in MongoDB and on disk: datasets, models, jobs, results,
 * reports, level progress and this month's usage. The audit log stays as history.
 */
async function deleteCompanyData(companyName) {
  const datasetIds = (await Dataset.find({ company: companyName }).select('_id').lean()).map((d) => d._id);
  const testFolders = (await InferenceJob.find({ company: companyName }).select('customFolderPath').lean())
    .map((job) => job.customFolderPath)
    .filter(Boolean);
  const mongo = {};
  mongo.sampleLibraryEntries = await removeLibraryEntriesForDatasets(datasetIds);
  mongo.images = (await Image.deleteMany({ datasetId: { $in: datasetIds } })).deletedCount;
  mongo.annotations = (await Annotation.deleteMany({ datasetId: { $in: datasetIds } })).deletedCount;
  mongo.categories = (await Category.deleteMany({ datasetId: { $in: datasetIds } })).deletedCount;
  for (const [label, M] of Object.entries({
    datasets: Dataset,
    models: Model,
    trainingJobs: TrainingJob,
    inferenceJobs: InferenceJob,
    actionItems: ActionItem,
    observations: Observation,
    observationCounters: ObservationCounter,
    mobileInspectConfigs: MobileInspectConfig,
    levelProgress: PlaygroundLevelProgress,
    playgroundProgress: PlaygroundProgress,
    badges: PlaygroundBadge,
    reports: PlaygroundReport,
    usageCarryover: UsageCarryover,
    stationRuns: StationRun,
    stationDefects: StationDefect,
  })) {
    mongo[label] = (await M.deleteMany({ company: companyName })).deletedCount;
  }

  for (const dir of ['datasets', 'results', 'models', path.join('reports', 'playground')]) {
    await removeCompanyFolder(dir, companyName);
  }
  // Photos of tests still open, kept in one shared folder: only inside it
  const tempRoot = path.resolve(process.cwd(), 'uploads', 'inference-temp') + path.sep;
  for (const folder of testFolders) {
    const target = path.resolve(folder);
    if (target.startsWith(tempRoot)) await fs.rm(target, { recursive: true, force: true });
  }
  return mongo;
}

/**
 * POST /api/admin/companies/:companyId/reset  { confirmName }
 * Starts a company afresh: all it has made goes, and it's as if it had just signed up. The company,
 * its members and its plan stay, so nothing is charged, cancelled or lost there.
 */
const resetCompany = async (req, res) => {
  const steps = [];
  try {
    const { companyId } = req.params;
    const confirmName = String(req.body?.confirmName || '').trim().toLowerCase();

    const company = await companyById(companyId);
    if (!company) return res.status(404).json({ error: 'Not found', message: 'Company not found' });
    if (isGsn(company.name)) {
      return res.status(403).json({ error: 'Not allowed', message: 'The gsn company cannot be reset' });
    }
    if (confirmName !== company.name.trim().toLowerCase()) {
      return res.status(400).json({ error: 'Confirmation failed', message: 'Type the company name exactly to confirm' });
    }

    const companyName = company.name;
    const [activeTraining, activeInference, activeDatasets] = await Promise.all([
      TrainingJob.countDocuments({ company: companyName, status: { $in: ACTIVE_JOB_STATUSES } }),
      InferenceJob.countDocuments({ company: companyName, status: { $in: ACTIVE_JOB_STATUSES } }),
      Dataset.countDocuments({
        company: companyName,
        deletedAt: null,
        $or: [{ status: { $in: ['queued', 'processing'] } }, { augmentationStatus: 'running' }],
        updatedAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
      }),
    ]);
    if (activeTraining + activeInference + activeDatasets > 0) {
      return res.status(409).json({
        error: 'Work still running',
        message: `This company has ${activeTraining} training, ${activeInference} test and ${activeDatasets} dataset job(s) running. Wait for them or cancel them first.`,
      });
    }

    const mongo = await deleteCompanyData(companyName);
    steps.push('deleted datasets, models, jobs, reports, progress and files');

    await db.query('delete from public.projects where company_id = $1', [companyId]);
    steps.push('deleted projects');
    invalidateCompanyCache(companyId);

    auditService.logAction({
      action: 'delete',
      resourceType: 'company',
      resourceId: companyId,
      details: { company: companyName, change: 'account reset: all data deleted, plan kept', mongo, by: 'superadmin' },
      req,
    });

    res.json({ success: true, companyId, steps, deleted: mongo });
  } catch (error) {
    console.error('[admin] reset company failed:', error, 'completed steps:', steps);
    res.status(500).json({
      error: 'Could not finish resetting the company',
      message: error.message,
      completedSteps: steps,
    });
  }
};

/**
 * DELETE /api/admin/companies/:companyId  { confirmName }
 * Permanently deletes a company and everything it owns. Members keep their login
 * but are removed from the company (they can create or join another one).
 */
const deleteCompany = async (req, res) => {
  const steps = [];
  try {
    const { companyId } = req.params;
    const confirmName = String(req.body?.confirmName || '').trim().toLowerCase();

    const company = await companyById(companyId);
    if (!company) return res.status(404).json({ error: 'Not found', message: 'Company not found' });
    if (isGsn(company.name)) {
      return res.status(403).json({ error: 'Not allowed', message: 'The gsn company cannot be deleted' });
    }
    if (confirmName !== company.name.trim().toLowerCase()) {
      return res.status(400).json({ error: 'Confirmation failed', message: 'Type the company name exactly to confirm' });
    }

    const companyName = company.name;
    const [activeTraining, activeInference] = await Promise.all([
      TrainingJob.countDocuments({ company: companyName, status: { $in: ACTIVE_JOB_STATUSES } }),
      InferenceJob.countDocuments({ company: companyName, status: { $in: ACTIVE_JOB_STATUSES } }),
    ]);
    if (activeTraining + activeInference > 0) {
      return res.status(409).json({
        error: 'Jobs still running',
        message: `This company has ${activeTraining} training and ${activeInference} inference job(s) queued or running. Cancel them first.`,
      });
    }

    // 1) Stop billing first, so a deleted company is never charged again
    const sub = await db.one('select * from public.company_subscriptions where company_id = $1', [companyId]);
    if (sub?.razorpay_subscription_id && ['active', 'past_due'].includes(sub.status)) {
      await razorpay.cancelSubscriptionNow(sub.razorpay_subscription_id);
      steps.push('cancelled Razorpay subscription');
    }

    // 2) Members stay as users but leave the company
    const { rows: members } = await db.query(
      'update public.profiles set company_id = null, role = null where company_id = $1 returning id',
      [companyId]
    );
    (members || []).forEach((m) => invalidateUserCache(m.id));
    steps.push(`removed ${members?.length || 0} member(s) from the company`);

    // 3) Account rows: the company (projects, datasets, invites, subscription cascade) + join requests
    await db.asSystem(async (client) => {
      await client.query('delete from public.workspace_join_requests where company_name = $1', [companyName]);
      await client.query('delete from public.companies where id = $1', [companyId]);
    });
    steps.push('deleted company, projects and invites');

    // 4) MongoDB data and files on disk (audit log is kept as history)
    const mongo = await deleteCompanyData(companyName);
    steps.push('deleted datasets, models, jobs, results and files');

    auditService.logAction({
      action: 'delete',
      resourceType: 'company',
      resourceId: companyId,
      details: { company: companyName, members: members?.length || 0, mongo, by: 'superadmin' },
      req,
    });

    res.json({ success: true, companyId, steps, deleted: mongo });
  } catch (error) {
    console.error('[admin] delete company failed:', error, 'completed steps:', steps);
    res.status(500).json({
      error: 'Could not finish deleting the company',
      message: error.message,
      completedSteps: steps,
    });
  }
};

/**
 * GET /api/admin/revenue
 */
const getRevenue = async (req, res) => {
  try {
    res.json(await buildRevenue());
  } catch (error) {
    console.error('[admin] revenue failed:', error);
    res.status(500).json({ error: 'Could not load revenue', message: error.message });
  }
};

/**
 * GET /api/admin/jobs?type=training|inference&status=&company=
 * Latest 200 jobs across every company.
 */
const listJobs = async (req, res) => {
  try {
    const type = req.query.type === 'inference' ? 'inference' : 'training';
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.company) filter.company = String(req.query.company);

    let jobs;
    if (type === 'training') {
      const rows = await TrainingJob.find(filter)
        .sort({ createdAt: -1 })
        .limit(200)
        .select('jobId company project modelType modelSize status progress error createdAt startedAt completedAt')
        .lean();
      jobs = rows.map((j) => ({
        id: j.jobId,
        company: j.company,
        project: j.project,
        detail: [j.modelType, j.modelSize].filter(Boolean).join(' '),
        status: j.status,
        error: j.error?.message || (typeof j.error === 'string' ? j.error : null),
        createdAt: j.createdAt,
        startedAt: j.startedAt || null,
        completedAt: j.completedAt || null,
      }));
    } else {
      const rows = await InferenceJob.find(filter)
        .sort({ createdAt: -1 })
        .limit(200)
        .select('inferenceId company project modelId sourceType status error createdBy createdAt startedAt completedAt')
        .lean();
      jobs = rows.map((j) => ({
        id: j.inferenceId,
        company: j.company,
        project: j.project,
        detail: j.sourceType || null,
        status: j.status,
        error: j.error?.message || (typeof j.error === 'string' ? j.error : null),
        createdBy: j.createdBy || null,
        createdAt: j.createdAt,
        startedAt: j.startedAt || null,
        completedAt: j.completedAt || null,
      }));
    }

    res.json({ type, jobs });
  } catch (error) {
    console.error('[admin] list jobs failed:', error);
    res.status(500).json({ error: 'Could not load jobs', message: error.message });
  }
};

/**
 * GET /api/admin/audit
 * Latest 200 audit log entries across every company, with user emails.
 */
const listAudit = async (req, res) => {
  try {
    const logs = await AuditLog.find({}).sort({ timestamp: -1 }).limit(200).lean();
    const profiles = await selectAll('select id, email from public.profiles');
    const emailById = Object.fromEntries((profiles || []).map((p) => [p.id, p.email]));

    res.json({
      entries: logs.map((l) => ({
        id: l.logId,
        timestamp: l.timestamp,
        userId: l.userId,
        userEmail: emailById[l.userId] || null,
        company: l.company,
        project: l.project,
        action: l.action,
        resourceType: l.resourceType,
        resourceId: l.resourceId,
        details: l.details || {},
      })),
    });
  } catch (error) {
    console.error('[admin] list audit failed:', error);
    res.status(500).json({ error: 'Could not load activity', message: error.message });
  }
};

module.exports = {
  getOverview,
  listUsers,
  createUser,
  setUserStatus,
  deleteUser,
  listCompanies,
  setCompanyUnlimited,
  setCompanyPlaygroundAccess,
  extendCompanyTrial,
  deleteCompany,
  resetCompany,
  deleteCompanyData,
  getRevenue,
  listJobs,
  listAudit,
};

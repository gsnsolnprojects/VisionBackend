/**
 * Subscription plans and access rules
 *
 * Single source of truth for plan prices, limits and features. The Billing page
 * reads these through GET /api/subscription, so change them here only.
 *
 * Limits: null = no limit.
 *  - ownDatasets: datasets the company uploads itself (GSN sample links don't count)
 *  - imagesPerDataset / maxImageSizeMB: per uploaded dataset and per image file
 *  - minImageSizeKB / minImageSide / maxImageSide: per image file (utils/imageRules); missing = no rule
 *  - trainingRunsPerMonth / predictionsPerMonth: reset each calendar month (India time),
 *    failed or cancelled runs don't count; predictions count images, not batches
 */

const PLANS = {
  playground: {
    id: 'playground',
    name: 'Playground Edition',
    tagline: 'Explore AI inspection',
    bestFor: 'Teams exploring feasibility',
    priceMonthlyInr: 999,
    limits: {
      users: 1,
      projects: 1,
      liveCameraStreams: 0,
      ownDatasets: 1,
      imagesPerDataset: 500,
      maxImageSizeMB: 5,
      // Each photo: at least 10 KB, at least 320 px on its shorter side, at most 8000 px on its longer side
      minImageSizeKB: 10,
      minImageSide: 320,
      maxImageSide: 8000,
      trainingRunsPerMonth: 5,
      predictionsPerMonth: 1000,
    },
    features: {
      // One uploaded dataset of its own, plus GSN sample datasets
      trainOnOwnDatasets: true,
      uploadImagesForInference: true,
      inspectionDashboard: false,
      downloadableReports: false,
      defectTrends: false,
      shiftReports: false,
      configurableAlerts: false,
    },
    highlights: [
      '1 user · 1 project',
      '1 dataset of your own (up to 500 images, 5 MB each) plus GSN sample datasets',
      '5 training runs a month (nano and small models, latest 2 kept)',
      '1,000 image predictions a month (no live camera)',
      'Defect previews and confidence scores',
      'Email support',
    ],
  },
  pilot: {
    id: 'pilot',
    name: 'Pilot Edition',
    tagline: 'Validate on your line',
    bestFor: 'A single inspection use case',
    priceMonthlyInr: 9999,
    limits: {
      users: 3,
      projects: 1,
      liveCameraStreams: 1,
      ownDatasets: null,
      imagesPerDataset: null,
      maxImageSizeMB: null,
      trainingRunsPerMonth: null,
      predictionsPerMonth: null,
    },
    features: {
      trainOnOwnDatasets: true,
      uploadImagesForInference: true,
      inspectionDashboard: true,
      downloadableReports: true,
      defectTrends: false,
      shiftReports: false,
      configurableAlerts: false,
    },
    highlights: [
      'Up to 3 users',
      '1 configured inspection use case',
      '1 live camera stream',
      'Inspection dashboard and defect history',
      'Downloadable reports',
      'Remote onboarding and email support',
    ],
  },
  production: {
    id: 'production',
    name: 'Production Edition',
    tagline: 'Run live inspection',
    bestFor: 'A defined production checkpoint',
    priceMonthlyInr: 19999,
    limits: {
      users: 5,
      projects: 3,
      liveCameraStreams: 2,
      ownDatasets: null,
      imagesPerDataset: null,
      maxImageSizeMB: null,
      trainingRunsPerMonth: null,
      predictionsPerMonth: null,
    },
    features: {
      trainOnOwnDatasets: true,
      uploadImagesForInference: true,
      inspectionDashboard: true,
      downloadableReports: true,
      defectTrends: true,
      shiftReports: true,
      configurableAlerts: true,
    },
    highlights: [
      'Up to 5 users',
      'Up to 3 configured inspection use cases',
      'Up to 2 live camera streams',
      'Dashboard, defect trends and shift reports',
      'Reports and configurable alerts',
      'Priority remote support',
    ],
  },
};

const PLAN_ORDER = ['playground', 'pilot', 'production'];

/**
 * 1-day free trial for new organisations (not for sale, so not in PLANS / PLAN_ORDER).
 * Enough to label a few photos, train a nano model and test it; not enough for real use.
 * Its training runs and predictions count for the whole trial, not per month.
 * Keep the project limit in step with scripts/supabase-migration/004_free_trial.sql.
 */
const TRIAL_HOURS = 24;

const TRIAL = {
  id: 'trial',
  name: 'Free trial',
  hours: TRIAL_HOURS,
  limits: {
    ...PLANS.playground.limits,
    ownDatasets: 1,
    imagesPerDataset: 50,
    trainingRunsPerMonth: 2, // for the whole trial
    predictionsPerMonth: 100, // for the whole trial
    modelSizes: ['n'], // nano only (paid plans: nano and small)
  },
  features: { ...PLANS.playground.features },
  highlights: [
    '1 day, free',
    'GSN sample datasets and the guided Level 1',
    '1 dataset of your own (up to 50 images)',
    '2 training runs (nano models)',
    '100 image predictions',
  ],
};

/**
 * Work out what a company may do from its subscription row.
 *
 * mode:
 *  - 'full'      : active plan, running free trial (reason 'trial') or internal unlimited
 *                  access - normal use within limits
 *  - 'view_only' : no plan / payment stopped / trial over (reason 'trial_ended') - can view
 *                  data, can't create or run anything
 * A trial's access also carries trial: { startedAt, endsAt }.
 *
 * @param {Object|null} subscription - company_subscriptions row (or null if missing)
 * @param {Date} [now]
 */
function getCompanyAccess(subscription, now = new Date()) {
  const sub = subscription || {};
  const plan = PLANS[sub.plan] || null;

  if (sub.is_unlimited) {
    return {
      mode: 'full',
      reason: 'unlimited',
      plan: plan ? plan.id : null,
      limits: Object.fromEntries(Object.keys(PLANS.playground.limits).map((k) => [k, null])),
      features: Object.fromEntries(Object.keys(PLANS.production.features).map((f) => [f, true])),
    };
  }

  const periodEnd = sub.current_period_end ? new Date(sub.current_period_end) : null;

  if (sub.plan === TRIAL.id) {
    const trial = {
      startedAt: sub.trial_started_at ? new Date(sub.trial_started_at).toISOString() : null,
      endsAt: periodEnd ? periodEnd.toISOString() : null,
    };
    if (sub.status === 'trialing' && periodEnd && periodEnd > now) {
      return { mode: 'full', reason: 'trial', plan: TRIAL.id, limits: TRIAL.limits, features: TRIAL.features, trial };
    }
    return {
      mode: 'view_only',
      reason: 'trial_ended',
      plan: TRIAL.id,
      limits: TRIAL.limits,
      features: Object.fromEntries(Object.keys(PLANS.production.features).map((f) => [f, false])),
      trial,
    };
  }

  const paidUp = sub.status === 'active' && (!periodEnd || periodEnd > now);

  if (plan && paidUp) {
    return { mode: 'full', reason: 'active', plan: plan.id, limits: plan.limits, features: plan.features };
  }

  return {
    mode: 'view_only',
    reason: !plan ? 'no_plan' : sub.status === 'active' ? 'expired' : sub.status || 'no_plan',
    plan: plan ? plan.id : null,
    limits: plan ? plan.limits : Object.fromEntries(Object.keys(PLANS.playground.limits).map((k) => [k, 0])),
    features: Object.fromEntries(Object.keys(PLANS.production.features).map((f) => [f, false])),
  };
}

module.exports = {
  PLANS,
  PLAN_ORDER,
  TRIAL,
  TRIAL_HOURS,
  getCompanyAccess,
};

/**
 * 1-day free trial: access rules (utils/plans.js) and where its allowance is counted from
 * (utils/usage.js). No database needed:  node --test tests/free-trial-access.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getCompanyAccess, TRIAL, PLANS } = require('../utils/plans');
const { allowanceStart, startOfMonthIST } = require('../utils/usage');

const now = new Date('2026-12-06T10:00:00Z');
const trialRow = (endsInHours, status = 'trialing') => ({
  plan: 'trial',
  status,
  trial_started_at: new Date(now.getTime() - 3600000).toISOString(),
  current_period_end: new Date(now.getTime() + endsInHours * 3600000).toISOString(),
});

test('a running trial has full access with the trial limits', () => {
  const access = getCompanyAccess(trialRow(5), now);
  assert.equal(access.mode, 'full');
  assert.equal(access.reason, 'trial');
  assert.equal(access.plan, 'trial');
  assert.equal(access.limits.imagesPerDataset, 50);
  assert.equal(access.limits.trainingRunsPerMonth, 2);
  assert.equal(access.limits.predictionsPerMonth, 100);
  assert.deepEqual(access.limits.modelSizes, ['n']);
  assert.equal(access.limits.liveCameraStreams, 0);
  assert.ok(access.trial.endsAt && access.trial.startedAt);
});

test('an ended trial is view-only with reason trial_ended', () => {
  const access = getCompanyAccess(trialRow(-1), now);
  assert.equal(access.mode, 'view_only');
  assert.equal(access.reason, 'trial_ended');
  assert.ok(Object.values(access.features).every((f) => f === false));
});

test('a trial switched off by the superadmin is view-only', () => {
  assert.equal(getCompanyAccess(trialRow(5, 'cancelled'), now).mode, 'view_only');
});

test('unlimited access wins over a trial', () => {
  assert.equal(getCompanyAccess({ ...trialRow(-1), is_unlimited: true }, now).reason, 'unlimited');
});

test('the trial is not for sale and does not change the paid plans', () => {
  assert.equal(PLANS.trial, undefined);
  assert.equal(PLANS.playground.limits.imagesPerDataset, 500);
  assert.equal(PLANS.playground.limits.trainingRunsPerMonth, 5);
  assert.equal(PLANS.playground.limits.modelSizes, undefined);
  assert.equal(TRIAL.hours, 24);
  const paid = getCompanyAccess({ plan: 'playground', status: 'active' }, now);
  assert.equal(paid.reason, 'active');
  assert.equal(paid.limits.imagesPerDataset, 500);
});

test('trial allowance counts from the trial start; plans from the 1st of the month', () => {
  const access = getCompanyAccess(trialRow(5), now);
  assert.equal(allowanceStart(access).toISOString(), access.trial.startedAt);
  const paid = getCompanyAccess({ plan: 'playground', status: 'active' }, now);
  assert.equal(allowanceStart(paid).getTime(), startOfMonthIST().getTime());
  assert.equal(allowanceStart(undefined).getTime(), startOfMonthIST().getTime());
});

const { AsyncLocalStorage } = require('async_hooks');
const mongoose = require('mongoose');

/**
 * Private projects: what a request may see of its own organisation's data.
 *
 * Datasets, models, trainings, tests and reports are stored under company + project name. While a
 * request has a scope (middleware/projectScopeMiddleware.js), every query on such a collection is
 * narrowed here, so no single handler can forget it:
 *  - mode 'own'      a user: only their own projects, and what they started themselves
 *  - mode 'hide'     an admin's everyday screens: everything except the users' projects
 * Without a scope (superadmin, GSN, workers, background work) nothing changes. Other companies' rows
 * (GSN's samples) are left to the checks the handlers already make.
 *
 * Must be loaded before the models: mongoose applies a global plugin when a model is compiled.
 */
const storage = new AsyncLocalStorage();

const currentScope = () => storage.getStore() || null;
const runWithScope = (scope, fn) => storage.run(scope, fn);
/** For counts and checks that are about the whole organisation (plan allowances, shared files) */
// Awaited inside, as a mongoose query only runs (and gets narrowed) once something awaits it
const unscoped = (fn) => storage.run(null, async () => await fn());

const OWNER_FIELDS = ['createdBy', 'startedBy.userId', 'userId'];
/** Learn to label and Level 1 runs belong to the person, not to a project */
const PERSONAL_PURPOSES = ['practice', 'learning'];

const ownsName = (scope, name) => scope.projects.includes(String(name ?? '').trim());

function conditionFor(scope, owner) {
  const otherCompany = { company: { $ne: scope.company } };
  if (scope.mode === 'own') {
    return { $or: [otherCompany, { project: { $in: scope.projects } }, ...(owner ? [{ [owner]: scope.userId }] : [])] };
  }
  const notTheirs = { project: { $nin: scope.projects } };
  return { $or: [otherCompany, owner ? { $and: [notTheirs, { [owner]: { $nin: scope.userIds } }] } : notTheirs] };
}

function notYourProject() {
  const error = new Error('This project was not found.');
  error.status = 404;
  return error;
}

function checkNew(scope, doc) {
  if (!scope || scope.mode !== 'own' || doc.company !== scope.company) return;
  if (doc.project == null || ownsName(scope, doc.project) || PERSONAL_PURPOSES.includes(doc.purpose)) return;
  throw notYourProject();
}

const QUERIES = [
  'find', 'findOne', 'countDocuments', 'distinct', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace',
  'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
];

function projectScopePlugin(schema) {
  if (!schema.path('company') || !schema.path('project')) return;
  const owner = OWNER_FIELDS.find((field) => schema.path(field)) || null;

  schema.pre(QUERIES, { query: true, document: false }, function narrow() {
    const scope = currentScope();
    if (!scope) return;
    if (this.getOptions().upsert) checkNew(scope, this.getFilter());
    this.and([conditionFor(scope, owner)]);
  });
  schema.pre('aggregate', function narrow() {
    const scope = currentScope();
    if (scope) this.pipeline().unshift({ $match: conditionFor(scope, owner) });
  });
  schema.pre('validate', function check() {
    // The audit log records what was tried, whatever the project
    if (this.isNew && owner !== 'userId') checkNew(currentScope(), this);
  });
}

mongoose.plugin(projectScopePlugin);

module.exports = { currentScope, runWithScope, unscoped, ownsName, notYourProject };

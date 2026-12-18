const mongoose = require('mongoose');
const db = require('../db');
const { runWithScope, ownsName } = require('../utils/projectScope');
const { isGsnUser } = require('./customerAccessMiddleware');
const Dataset = require('../models/Dataset');
const Model = require('../models/Model');

/**
 * Private projects inside an organisation (a class): a user works only with the projects they
 * created; an admin's everyday screens show the admin's own, and the users' projects are looked at
 * in My Students. GSN's own team shares its projects as before. See utils/projectScope.js.
 */

const NOT_FOUND = { error: 'Project not found', message: 'This project was not found.' };

/** Screens that list the organisation's work without naming a project */
const ADMIN_LISTS = [
  /^\/api\/dashboard\/(overview|activity|projects|usage|learning-progress)\/?$/,
  /^\/api\/playground\/reports\/?$/,
  /^\/api\/station\/runs\/?$/,
  /^\/api\/analytics\//,
];

const isPrivateUser = (user) => user?.role === 'user' && !!user.company_id && !isGsnUser(user);

/**
 * The plan card of a user in a class without limits shows their own numbers, not the class's. With
 * limits the allowance is shared, so everyone sees the organisation's.
 */
const showsOwnUsage = (user) => isPrivateUser(user) && user.access?.limits?.trainingRunsPerMonth === null;

async function ownProjectNames(user) {
  const { rows } = await db.query('select name from public.projects where company_id = $1 and created_by = $2', [user.company_id, user.id]);
  return [...new Set(rows.flatMap((r) => [r.name, r.name.trim()]))];
}

/** The users in an admin's organisation and their projects; null when there are none */
async function usersWork(user) {
  const { rows } = await db.query(
    `select m.id, p.name from public.profiles m
       left join public.projects p on p.created_by = m.id and p.company_id = m.company_id
      where m.company_id = $1 and m.role = 'user'`,
    [user.company_id]
  );
  if (!rows.length) return null;
  return { userIds: [...new Set(rows.map((r) => r.id))], projects: [...new Set(rows.filter((r) => r.name).map((r) => r.name))] };
}

const namesOtherProject = (req, scope) =>
  [req.query?.project, req.body?.project].some((name) => typeof name === 'string' && name.trim() && !ownsName(scope, name));

/**
 * In GSN's shared projects a user could never delete what someone else made, and still can't:
 * only the projects they created.
 */
async function gsnUserMayDelete(req) {
  const path = req.baseUrl + req.path;
  const dataset = path.match(/^\/api\/dataset\/([0-9a-f]{24})\/?$/i);
  const model = path.match(/^\/api\/models\/([^/]+)\/?$/);
  let project = null;
  if (dataset && mongoose.Types.ObjectId.isValid(dataset[1])) project = (await Dataset.findById(dataset[1]).select('project').lean())?.project;
  else if (model) project = (await Model.findOne({ modelId: decodeURIComponent(model[1]) }).select('project').lean())?.project;
  else if (/^\/api\/dashboard\/project\/?$/.test(path)) project = req.query.project || req.body?.project;
  if (!project) return true; // another route, or nothing to delete: the route answers
  return (await ownProjectNames(req.user)).includes(String(project).trim());
}

async function projectScope(req, res, next) {
  try {
    const { user } = req;
    if (!user?.company_id) return next();

    if (isPrivateUser(user)) {
      const scope = { mode: 'own', company: user.company, userId: user.id, projects: await ownProjectNames(user) };
      req.projectScope = scope;
      if (namesOtherProject(req, scope)) return res.status(404).json(NOT_FOUND);
      return runWithScope(scope, next);
    }
    if (isGsnUser(user)) {
      if (user.role === 'user' && req.method === 'DELETE' && !(await gsnUserMayDelete(req))) {
        const message = 'You can delete only the projects you created, and what is in them.';
        return res.status(403).json({ error: message, message });
      }
      return next();
    }
    if (user.role === 'workspace_admin' && req.method === 'GET' && ADMIN_LISTS.some((re) => re.test(req.baseUrl + req.path))) {
      const hidden = await usersWork(user);
      if (!hidden) return next();
      const scope = { mode: 'hide', company: user.company, ...hidden };
      req.projectScope = scope;
      return runWithScope(scope, next);
    }
    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Put this after every multer upload: the form's fields are only known now, and reading the upload
 * can lose the request's scope.
 */
function keepProjectScope(req, res, next) {
  const scope = req.projectScope;
  if (!scope) return next();
  if (scope.mode === 'own' && namesOtherProject(req, scope)) return res.status(404).json(NOT_FOUND);
  return runWithScope(scope, next);
}

module.exports = { projectScope, keepProjectScope, isPrivateUser, showsOwnUsage };

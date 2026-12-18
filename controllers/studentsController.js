const db = require('../db');
const Dataset = require('../models/Dataset');
const Model = require('../models/Model');
const TrainingJob = require('../models/TrainingJob');
const InferenceJob = require('../models/InferenceJob');
const PlaygroundReport = require('../models/PlaygroundReport');
const PlaygroundBadge = require('../models/PlaygroundBadge');
const PlaygroundLevelProgress = require('../models/PlaygroundLevelProgress');
const { listLevels } = require('../services/playgroundLevelService');

/**
 * My Students: an organisation's admin follows the users in it. Read only. The web app shows the
 * page only when there are users, and everything here is limited to the admin's own organisation.
 */

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A student's tests: not practice, Level 1 tries or the live camera */
const REAL_TESTS = { purpose: { $nin: ['practice', 'learning'] }, sourceType: { $nin: ['live_camera', 'live'] } };

const latest = (...dates) => {
  const times = dates.filter(Boolean).map((d) => new Date(d).getTime());
  return times.length ? new Date(Math.max(...times)) : null;
};

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'workspace_admin' || !req.user.company_id) {
    const message = "Only the organisation's admin can see this page.";
    return res.status(403).json({ error: message, message });
  }
  next();
}

const loadUsers = async (companyId, userId = null) =>
  (
    await db.query(
      `select p.id, p.name, p.email, p.created_at, u.last_sign_in_at,
              (select max(t.created_at) from auth.refresh_tokens t where t.user_id = p.id) as last_session_at,
              (select count(*)::int from public.projects pr where pr.created_by = p.id and pr.company_id = p.company_id) as projects
         from public.profiles p join auth.users u on u.id = p.id
        where p.company_id = $1 and p.role = 'user' and u.deleted_at is null and ($2::uuid is null or p.id = $2)
        order by lower(coalesce(nullif(trim(p.name), ''), p.email))`,
      [companyId, userId]
    )
  ).rows;

/** Per user: how many, and the latest */
async function perUser(MongoModel, match, owner) {
  const rows = await MongoModel.aggregate([
    { $match: match },
    { $group: { _id: `$${owner}`, count: { $sum: 1 }, last: { $max: '$createdAt' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
}

const toPerson = (u) => ({ id: u.id, name: u.name || null, email: u.email });

/** GET /api/students/count - does the admin have users at all? (shows or hides the page) */
const countStudents = async (req, res) => {
  const { rows } = await db.query(
    "select count(*)::int as n from public.profiles where company_id = $1 and role = 'user'",
    [req.user.company_id]
  );
  res.json({ count: rows[0].n });
};

/** GET /api/students */
const listStudents = async (req, res) => {
  const { company } = req.user;
  const users = await loadUsers(req.user.company_id);
  const ids = users.map((u) => u.id);
  const [trainings, tests, badges, levels] = await Promise.all([
    perUser(TrainingJob, { company, 'startedBy.userId': { $in: ids } }, 'startedBy.userId'),
    perUser(InferenceJob, { company, createdBy: { $in: ids }, ...REAL_TESTS }, 'createdBy'),
    perUser(PlaygroundBadge, { company, userId: { $in: ids } }, 'userId'),
    PlaygroundLevelProgress.find({ company, userId: { $in: ids } }).select('userId level finishedAt updatedAt').lean(),
  ]);
  const students = users.map((u) => {
    const own = levels.filter((l) => l.userId === u.id);
    const finished = own.filter((l) => l.finishedAt);
    return {
      ...toPerson(u),
      projects: u.projects,
      level: own.length ? Math.max(...own.map((l) => l.level)) : null,
      levelsFinished: [1, 2].filter((n) => finished.some((l) => l.level === n)),
      badges: badges.get(u.id)?.count || 0,
      trainings: trainings.get(u.id)?.count || 0,
      tests: tests.get(u.id)?.count || 0,
      lastActiveAt: latest(
        u.last_sign_in_at,
        u.last_session_at,
        trainings.get(u.id)?.last,
        tests.get(u.id)?.last,
        ...own.map((l) => l.updatedAt)
      ),
    };
  });
  res.json({ students });
};

/** GET /api/students/:id - one student's levels, badges and projects with their results */
const getStudent = async (req, res) => {
  const { company } = req.user;
  const [user] = UUID.test(req.params.id) ? await loadUsers(req.user.company_id, req.params.id) : [];
  if (!user) {
    return res.status(404).json({ error: 'Student not found', message: 'This person is not a user in your organisation.' });
  }

  const { rows: projects } = await db.query(
    'select id, name, created_at from public.projects where company_id = $1 and created_by = $2 order by created_at desc',
    [req.user.company_id, user.id]
  );
  const scope = { company, project: { $in: projects.map((p) => p.name) } };
  const [levels, badges, datasets, models, trainings, tests, reports] = await Promise.all([
    listLevels({ id: user.id, company }),
    PlaygroundBadge.find({ company, userId: user.id }).select('badge tier mission detail createdAt').sort({ createdAt: 1 }).lean(),
    Dataset.find({ ...scope, deletedAt: null, isAugmented: { $ne: true } }).select('project totalImages').lean(),
    Model.find({ ...scope, linkedFrom: null })
      .select('project modelVersion modelType metrics.mAP50 createdAt')
      .sort({ createdAt: -1 })
      .lean(),
    TrainingJob.find({ company, 'startedBy.userId': user.id })
      .select('jobId project status createdAt completedAt')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean(),
    InferenceJob.find({ company, createdBy: user.id, ...REAL_TESTS }).select('project createdAt').sort({ createdAt: -1 }).lean(),
    PlaygroundReport.find({ company, createdBy: user.id, expiresAt: { $gt: new Date() } })
      .select('project title photos createdAt')
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const inProject = (rows, name) => rows.filter((r) => r.project === name);

  res.json({
    student: {
      ...toPerson(user),
      lastActiveAt: latest(
        user.last_sign_in_at,
        user.last_session_at,
        trainings[0]?.createdAt,
        tests[0]?.createdAt,
        ...levels.map((l) => l.updatedAt)
      ),
      levels: levels.map((l) => ({
        level: l.level,
        mission: l.mission,
        steps: l.steps.length,
        stepsDone: l.steps.filter((s) => l.completedSteps.includes(s)).length,
        practiceScore: l.practiceScore ?? null,
        finishedAt: l.finishedAt || null,
      })),
      badges: badges.map((b) => ({ id: b.badge, tier: b.tier || null, mission: b.mission, detail: b.detail, earnedAt: b.createdAt })),
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        createdAt: p.created_at,
        photos: inProject(datasets, p.name).reduce((sum, d) => sum + (d.totalImages || 0), 0),
        models: inProject(models, p.name).map((m) => ({
          name: m.modelVersion,
          type: m.modelType,
          score: m.metrics?.mAP50 ?? null,
          createdAt: m.createdAt,
        })),
        trainings: inProject(trainings, p.name).map((t) => ({ id: t.jobId, status: t.status, startedAt: t.createdAt })),
        tests: inProject(tests, p.name).length,
        lastTestAt: inProject(tests, p.name)[0]?.createdAt || null,
        reports: inProject(reports, p.name).map((r) => ({ id: String(r._id), title: r.title, photos: r.photos, createdAt: r.createdAt })),
      })),
    },
  });
};

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    console.error('[students] failed:', error);
    res.status(500).json({ error: 'Could not load your students', message: 'Could not load your students. Please try again.' });
  }
};

module.exports = {
  requireAdmin,
  countStudents: handle(countStudents),
  listStudents: handle(listStudents),
  getStudent: handle(getStudent),
};

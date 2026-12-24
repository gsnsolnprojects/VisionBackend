const express = require('express');
const { authenticateToken } = require('../middleware/authMiddleware');
const { requirePermission } = require('../middleware/authorizationMiddleware');
const {
  closeTest,
  createReport,
  listReports,
  downloadReport,
  downloadCsv,
  downloadAnnexure,
  reportPreview,
  deleteReport,
  startPracticeAutoLabel,
  getPracticeAutoLabel,
  practiceDone,
  startLevelOneTest,
  getIntro,
  postIntroDone,
  getLevels,
  postLevelStart,
  postLevelProgress,
  getBadges,
  postBadgesSeen,
} = require('../controllers/playgroundController');

/** Playground tests and reports (controllers/playgroundController.js) */
const router = express.Router();

router.post('/runs/:inferenceId/close', authenticateToken, requirePermission('runInference'), closeTest);
router.post('/runs/:inferenceId/report', authenticateToken, requirePermission('runInference'), createReport);
const { getIndustrySettings } = require('../controllers/playgroundIndustryController');

// Superadmin settings for the industry cards (difficulty)
router.get('/industries', authenticateToken, getIndustrySettings);
router.get('/reports', authenticateToken, requirePermission('viewInferenceResults'), listReports);
router.get('/reports/:id/download', authenticateToken, requirePermission('viewInferenceResults'), downloadReport);
router.get('/reports/:id/csv', authenticateToken, requirePermission('viewInferenceResults'), downloadCsv);
router.get('/annexure/:token', downloadAnnexure);
router.get('/reports/:id/preview', authenticateToken, requirePermission('viewInferenceResults'), reportPreview);
router.delete('/reports/:id', authenticateToken, requirePermission('runInference'), deleteReport);
router.post('/practice/auto-label', authenticateToken, requirePermission('runInference'), startPracticeAutoLabel);
router.post('/practice/done', authenticateToken, requirePermission('viewProjects'), practiceDone);
router.get('/practice/auto-label/:inferenceId', authenticateToken, requirePermission('viewInferenceResults'), getPracticeAutoLabel);
router.post('/level1/test', authenticateToken, requirePermission('runInference'), startLevelOneTest);
router.get('/intro', authenticateToken, requirePermission('viewProjects'), getIntro);
router.post('/intro/done', authenticateToken, requirePermission('viewProjects'), postIntroDone);
router.get('/levels', authenticateToken, requirePermission('viewProjects'), getLevels);
router.post('/levels/start', authenticateToken, requirePermission('viewProjects'), postLevelStart);
router.post('/levels/progress', authenticateToken, requirePermission('viewProjects'), postLevelProgress);
router.get('/badges', authenticateToken, requirePermission('viewProjects'), getBadges);
router.post('/badges/seen', authenticateToken, requirePermission('viewProjects'), postBadgesSeen);

module.exports = router;

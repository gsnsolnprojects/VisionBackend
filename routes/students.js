const express = require('express');
const { requireAdmin, countStudents, listStudents, getStudent } = require('../controllers/studentsController');

/** My Students (organisation admins), mounted at /api/students behind the global sign-in check */
const router = express.Router();
router.use(requireAdmin);
router.get('/count', countStudents);
router.get('/', listStudents);
router.get('/:id', getStudent);

module.exports = router;

const express = require('express');
const router = express.Router();
const appUpdateController = require('../controllers/AppUpdateController');

/**
 * @swagger
 * tags:
 *   name: Обновление приложения
 *   description: Проверка версии и раздача APK для ТСД
 */

/**
 * @swagger
 * /api/app/version:
 *   get:
 *     summary: Текущая опубликованная версия мобильного приложения
 *     tags: [Обновление приложения]
 *     responses:
 *       200:
 *         description: Номер версии и ссылка на APK
 */
router.get('/version', (req, res) => appUpdateController.version(req, res));

/**
 * @swagger
 * /api/app/download:
 *   get:
 *     summary: Скачать текущий APK
 *     tags: [Обновление приложения]
 *     responses:
 *       200:
 *         description: Файл APK
 *       404:
 *         description: APK ещё не опубликован
 */
router.get('/download', (req, res) => appUpdateController.download(req, res));

/**
 * @swagger
 * /api/app/release:
 *   post:
 *     summary: Опубликовать новый APK
 *     tags: [Обновление приложения]
 *     parameters:
 *       - in: header
 *         name: X-Update-Token
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: versionCode
 *         required: true
 *         schema:
 *           type: integer
 *       - in: query
 *         name: versionName
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: notes
 *         schema:
 *           type: string
 *       - in: query
 *         name: mandatory
 *         schema:
 *           type: boolean
 *     requestBody:
 *       required: true
 *       content:
 *         application/vnd.android.package-archive:
 *           schema:
 *             type: string
 *             format: binary
 *     responses:
 *       201:
 *         description: Версия опубликована
 *       401:
 *         description: Неверный токен
 */
router.post(
  '/release',
  express.raw({
    type: ['application/vnd.android.package-archive', 'application/octet-stream'],
    limit: '200mb'
  }),
  (req, res) => appUpdateController.publish(req, res)
);

module.exports = router;

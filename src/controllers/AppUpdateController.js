const crypto = require('crypto');
const logger = require('../utils/logger');
const appUpdateService = require('../services/AppUpdateService');

/**
 * Версия мобильного приложения и раздача APK для ТСД.
 */
class AppUpdateController {
  // Отдаёт номер версии, которую приложение сравнивает со своим versionCode.
  version(req, res) {
    try {
      const meta = appUpdateService.readVersion();
      const size = appUpdateService.apkSize();
      res.status(200).json({
        success: true,
        value: {
          versionCode: meta.versionCode,
          versionName: meta.versionName,
          mandatory: meta.mandatory,
          notes: meta.notes,
          hasApk: size > 0,
          size,
          apkUrl: `${req.protocol}://${req.get('host')}/api/app/download`
        },
        errorCode: 200
      });
    } catch (error) {
      sendError(res, error);
    }
  }

  // Отдаёт текущий APK.
  download(req, res) {
    try {
      if (appUpdateService.apkSize() <= 0) {
        return res.status(404).json({
          success: false,
          msg: 'APK не опубликован',
          errorCode: 404
        });
      }

      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.download(appUpdateService.apkFile(), appUpdateService.APK_NAME);
    } catch (error) {
      sendError(res, error);
    }
  }

  // Принимает APK целиком в теле запроса и публикует его как текущую версию.
  publish(req, res) {
    const auth = checkToken(req);
    if (!auth.ok) {
      return res.status(auth.status).json({
        success: false,
        msg: auth.msg,
        errorCode: auth.status
      });
    }

    try {
      const meta = appUpdateService.publish({
        versionCode: req.query.versionCode,
        versionName: req.query.versionName,
        notes: req.query.notes,
        mandatory: req.query.mandatory,
        bytes: req.body
      });
      logger.info(`Опубликована версия приложения ${meta.versionName} (${meta.versionCode})`);
      res.status(201).json({
        success: true,
        value: meta,
        errorCode: 201
      });
    } catch (error) {
      sendError(res, error);
    }
  }
}

function checkToken(req) {
  const expected = process.env.APP_UPDATE_TOKEN || '';
  if (!expected) {
    return {
      ok: false,
      status: 503,
      msg: 'Публикация отключена: задайте APP_UPDATE_TOKEN на сервере'
    };
  }

  const given = req.get('X-Update-Token') || '';
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
    return { ok: false, status: 401, msg: 'Неверный токен' };
  }

  return { ok: true };
}

function sendError(res, error) {
  const status = error.status || 500;
  if (status >= 500) {
    logger.error(`Ошибка сервиса обновлений: ${error.message}`);
  }
  res.status(status).json({
    success: false,
    msg: status >= 500 ? 'Внутренняя ошибка сервера' : error.message,
    errorCode: status
  });
}

module.exports = new AppUpdateController();

const fs = require('fs');
const path = require('path');

const APK_NAME = 'storage-mobile.apk';

// Каталог с текущим APK и version.json. На сервере 10.171.12.36 это ./releases сервиса.
function releasesDir() {
  return process.env.APP_RELEASES_DIR || path.resolve(__dirname, '../../releases');
}

function versionFile() {
  return path.join(releasesDir(), 'version.json');
}

function apkFile() {
  return path.join(releasesDir(), APK_NAME);
}

function fail(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Читает опубликованную версию. Если релиза ещё нет, отдаёт нулевую версию.
function readVersion() {
  const file = versionFile();
  if (!fs.existsSync(file)) {
    return emptyVersion();
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw fail('Файл версии повреждён', 500);
  }

  return {
    versionCode: Number(data.versionCode) || 0,
    versionName: String(data.versionName || ''),
    mandatory: Boolean(data.mandatory),
    notes: String(data.notes || ''),
    fileName: APK_NAME
  };
}

function emptyVersion() {
  return {
    versionCode: 0,
    versionName: '0',
    mandatory: false,
    notes: '',
    fileName: APK_NAME
  };
}

function apkSize() {
  if (!fs.existsSync(apkFile())) {
    return 0;
  }
  return fs.statSync(apkFile()).size;
}

// Сохраняет новый APK и только после этого обновляет version.json.
function publish({ versionCode, versionName, notes, mandatory, bytes }) {
  const code = Number(versionCode);
  if (!Number.isInteger(code) || code <= 0) {
    throw fail('versionCode должен быть целым числом больше 0', 400);
  }

  const name = String(versionName || '').trim();
  if (!name || name.length > 32) {
    throw fail('Укажите versionName длиной до 32 символов', 400);
  }

  if (!Buffer.isBuffer(bytes) || bytes.length < 4) {
    throw fail('Файл APK пустой', 400);
  }

  // APK — это zip, он начинается с сигнатуры PK.
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw fail('Файл не похож на APK', 400);
  }

  const dir = releasesDir();
  fs.mkdirSync(dir, { recursive: true });

  const tmpApk = path.join(dir, `${APK_NAME}.tmp`);
  fs.writeFileSync(tmpApk, bytes);
  replaceFile(tmpApk, apkFile());

  const meta = {
    versionCode: code,
    versionName: name,
    fileName: APK_NAME,
    mandatory: mandatory === true || mandatory === 'true',
    notes: String(notes || '').slice(0, 500)
  };

  const tmpMeta = `${versionFile()}.tmp`;
  fs.writeFileSync(tmpMeta, JSON.stringify(meta, null, 2));
  replaceFile(tmpMeta, versionFile());
  return meta;
}

function replaceFile(from, to) {
  if (fs.existsSync(to)) {
    fs.unlinkSync(to);
  }
  fs.renameSync(from, to);
}

module.exports = {
  APK_NAME,
  readVersion,
  apkFile,
  apkSize,
  publish
};

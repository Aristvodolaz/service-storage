const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

const releasesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-update-'));
process.env.APP_RELEASES_DIR = releasesDir;
process.env.APP_UPDATE_TOKEN = 'test-token';

const app = require('../app');

const apk = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('apk-body')]);

afterAll(() => {
  fs.rmSync(releasesDir, { recursive: true, force: true });
});

function clearReleases() {
  fs.rmSync(releasesDir, { recursive: true, force: true });
  fs.mkdirSync(releasesDir, { recursive: true });
}

describe('App update', () => {
  it('returns an empty release before the first publish', async () => {
    clearReleases();
    const response = await request(app).get('/api/app/version');
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.value.versionCode).toBe(0);
    expect(response.body.value.hasApk).toBe(false);
  });

  it('returns 404 for the apk before the first publish', async () => {
    clearReleases();
    const response = await request(app).get('/api/app/download');
    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
  });

  it('rejects publish without the token', async () => {
    const response = await request(app)
      .post('/api/app/release?versionCode=2&versionName=1.1')
      .set('Content-Type', 'application/vnd.android.package-archive')
      .send(apk);
    expect(response.status).toBe(401);
  });

  it('rejects a file that is not an apk', async () => {
    const response = await request(app)
      .post('/api/app/release?versionCode=2&versionName=1.1')
      .set('X-Update-Token', 'test-token')
      .set('Content-Type', 'application/vnd.android.package-archive')
      .send(Buffer.from('not-an-apk'));
    expect(response.status).toBe(400);
  });

  it('publishes an apk and then serves it', async () => {
    clearReleases();
    const published = await request(app)
      .post('/api/app/release?versionCode=2&versionName=1.1&notes=fix&mandatory=true')
      .set('X-Update-Token', 'test-token')
      .set('Content-Type', 'application/vnd.android.package-archive')
      .send(apk);

    expect(published.status).toBe(201);
    expect(published.body.value.versionCode).toBe(2);
    expect(published.body.value.mandatory).toBe(true);

    const version = await request(app).get('/api/app/version');
    expect(version.body.value.versionCode).toBe(2);
    expect(version.body.value.hasApk).toBe(true);
    expect(version.body.value.apkUrl).toContain('/api/app/download');

    const file = await request(app)
      .get('/api/app/download')
      .buffer(true)
      .parse((res, callback) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toContain('application/vnd.android.package-archive');
    expect(Buffer.compare(file.body, apk)).toBe(0);
  });
});

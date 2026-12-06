# Обновление мобильного приложения

Сервис обновлений — это тот же `service-storage` на порту `3006`. Отдельный процесс не нужен. Приложение при запуске запрашивает `GET /api/app/version`. Если на сервере `versionCode` больше, чем у установленной сборки, и рядом лежит APK, ТСД предлагает скачать и установить его.

Сервер: `10.171.12.36`  
Каталог на сервере: `/home/admin-lc/service-storage`  
Процесс pm2: `storage-service`  
Файл APK: `releases/storage-mobile.apk`

## Один раз

1. Ключ подписи уже создан: `storage_mobile/keystore/storage-release.jks`, псевдоним `storage`. Пароль лежит в `storage_mobile/keystore.properties`. Оба файла не коммитятся. Сохраните ключ и пароль отдельно: без них уже установленное приложение обновить нельзя.
2. На сервере в каталоге сервиса задайте токен публикации и перезапустите процесс. Команды вводите по одной строке:

```bash
export APP_UPDATE_TOKEN='свой-секрет'
pm2 restart storage-service --update-env
```

3. Проверьте, что процесс видит токен:

```bash
tr '\0' '\n' < /proc/$(pm2 pid storage-service)/environ | grep APP_UPDATE_TOKEN
```

4. Первую сборку с проверкой обновлений поставьте на ТСД вручную. Это должен быть release-APK, подписанный ключом `storage`. Сборка, установленная из Android Studio (debug), обновление с сервера не примет: подписи разные. После этой установки следующие версии ставятся уже с сервера.

`pm2 update` не запускайте. Эта команда перезапускает все процессы на сервере.

## Каждое обновление

### 1. Поднять номер версии

В `storage_mobile/app/build.gradle.kts` увеличьте оба значения. `versionCode` — целое число, каждый раз больше предыдущего. `versionName` — то, что увидит человек.

```kotlin
versionCode = 2
versionName = "1.1"
```

Пока `versionCode` не больше того, что уже стоит на ТСД, диалог обновления не появится.

### 2. Собрать release

В PowerShell из каталога приложения:

```powershell
cd D:\work\komus\storage\storage_mobile
.\gradlew.bat :app:assembleRelease
```

Без `.\` PowerShell команду не находит. Готовый файл:

`storage_mobile\app\build\outputs\apk\release\app-release.apk`

### 3. Опубликовать APK

Скопируйте файл на сервер и назовите его строго так:

`/home/admin-lc/service-storage/releases/storage-mobile.apk`

Другое имя сервис не отдаст. Рядом обновите `releases/version.json`. `versionCode` и `versionName` должны совпадать со сборкой:

```json
{
  "versionCode": 2,
  "versionName": "1.1",
  "fileName": "storage-mobile.apk",
  "mandatory": false,
  "notes": "что изменилось"
}
```

`mandatory: true` не даёт закрыть диалог кнопкой «Позже». `notes` показывается в диалоге.

Вместо ручного копирования можно отправить файл запросом. Токен — значение `APP_UPDATE_TOKEN`:

```bash
curl -X POST "http://127.0.0.1:3006/api/app/release?versionCode=2&versionName=1.1&notes=исправления&mandatory=false" \
  -H "X-Update-Token: свой-секрет" \
  -H "Content-Type: application/vnd.android.package-archive" \
  --data-binary "@app-release.apk"
```

Запрос сам записывает `storage-mobile.apk` и `version.json`. Перезапуск pm2 после публикации не нужен.

### 4. Проверить сервер

На сервере:

```bash
curl -sS http://127.0.0.1:3006/api/app/version
```

В ответе `hasApk` должен быть `true`, а `versionCode` — больше версии на ТСД. В логе процесса должна быть строка `Сервер запущен на порту 3006`:

```bash
pm2 logs storage-service --lines 40 --nostream
```

### 5. Обновить ТСД

Экраны первого подтверждения на устройстве: [docs/first-update/APPROVAL.md](docs/first-update/APPROVAL.md).

Полностью закройте приложение и откройте снова. При старте оно один раз спрашивает сервер. Если версия новее, появится диалог «Обновить». После загрузки нажмите «Установить». Если система спросит разрешение, нажмите «Разрешить», затем снова «Установить».

## Если обновление не появилось

| Что видно | Причина |
| --- | --- |
| В logcat `failed to connect to /10.171.12.36 (port 3006)` | С ТСД порт недоступен. На сервере проверьте `curl http://127.0.0.1:3006/api/app/version`. Если локально отвечает, а с ТСД нет, порт закрыт сетью между `10.221.0.0` и `10.171.12.36`. |
| Запрос версии отвечает, диалога нет | `versionCode` на сервере не больше установленного, либо нет файла `releases/storage-mobile.apk`. |
| Установка отклонена | На ТСД стоит сборка с другой подписью. Удалите приложение и поставьте release-APK ключом `storage`. Дальше обновляйте только этим ключом. |
| `POST /api/app/release` отвечает 503 | У процесса нет `APP_UPDATE_TOKEN`. Задайте переменную и выполните `pm2 restart storage-service --update-env`. |
| `POST` отвечает 401 | В заголовке `X-Update-Token` не тот секрет, который видит процесс. |
| `pm2 restart storage` пишет `not found` | Имя процесса — `storage-service`, не `storage`. |

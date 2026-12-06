-- Переводит Expiration_Date в [SPOe_rc].[dbo].[x_Storage_Full_Info] к виду dd.MM.yyyy (например 01.01.2999).
-- Колонка nvarchar(50). Start_Expiration_Date и End_Expiration_Date имеют тип date и не трогаются.
--
-- Порядок работы:
--   Шаг 0. Бэкап колонки (создаётся один раз; если таблица уже есть, не пересоздаётся).
--   Шаг 1. Только просмотр: что будет изменено и что не удаётся разобрать.
--   Шаг 2. UPDATE в транзакции. По умолчанию ROLLBACK: после проверки замените на COMMIT.
--   Шаг 3. Откат из бэкапа (только если уже сделан COMMIT и нужно вернуть как было).
--
-- Перед запуском: сервис storage-service должен быть остановлен или API не должен писать в таблицу,
-- иначе между бэкапом и UPDATE может появиться новая запись.
--
-- Совместимость: TRY_CONVERT недоступен на старых версиях SQL Server (до 2012).
-- Все CONVERT выполняются только при ISDATE = 1, иначе строка не падает, а остаётся без изменений.

USE [SPOe_rc];
GO

SET LANGUAGE us_english;
SET DATEFORMAT ymd;
GO

-- Шаг 0. Бэкап (создаётся один раз)
IF OBJECT_ID(N'[dbo].[x_Storage_Full_Info_Expiration_backup_20261206]', N'U') IS NULL
BEGIN
    SELECT ID, Expiration_Date AS Expiration_Date_before
    INTO [dbo].[x_Storage_Full_Info_Expiration_backup_20261206]
    FROM [dbo].[x_Storage_Full_Info];
    PRINT 'Бэкап создан: x_Storage_Full_Info_Expiration_backup_20261206';
END
GO

-- Шаг 1. Просмотр: что будет исправлено (значения, которых ещё нет в формате dd.MM.yyyy)
SELECT Expiration_Date AS val,
       CASE WHEN ISDATE(REPLACE(LTRIM(RTRIM(Expiration_Date)), '  ', ' ')) = 1
            THEN CONVERT(varchar(10), CONVERT(datetime, REPLACE(LTRIM(RTRIM(Expiration_Date)), '  ', ' ')), 104)
       END AS new_val,
       COUNT(*) AS cnt
FROM [dbo].[x_Storage_Full_Info]
WHERE Expiration_Date IS NOT NULL
  AND Expiration_Date NOT LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
GROUP BY Expiration_Date
ORDER BY cnt DESC;

-- Не удалось разобрать (эти строки UPDATE не тронет)
SELECT Expiration_Date AS unparsed, COUNT(*) AS cnt
FROM [dbo].[x_Storage_Full_Info]
WHERE Expiration_Date IS NOT NULL
  AND Expiration_Date NOT LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
  AND ISDATE(REPLACE(LTRIM(RTRIM(Expiration_Date)), '  ', ' ')) = 0
GROUP BY Expiration_Date;
GO

-- Шаг 2. Нормализация (в транзакции, по умолчанию откат)
BEGIN TRANSACTION;

UPDATE [dbo].[x_Storage_Full_Info]
SET Expiration_Date = CONVERT(varchar(10),
        CONVERT(datetime, REPLACE(LTRIM(RTRIM(Expiration_Date)), '  ', ' ')), 104)
WHERE Expiration_Date IS NOT NULL
  AND Expiration_Date NOT LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
  AND ISDATE(REPLACE(LTRIM(RTRIM(Expiration_Date)), '  ', ' ')) = 1;
PRINT 'Expiration_Date: строк обновлено ' + CAST(@@ROWCOUNT AS varchar(20));

-- Проверка: должны остаться только строки, которые не удалось разобрать
SELECT COUNT(*) AS left_nonstandard
FROM [dbo].[x_Storage_Full_Info]
WHERE Expiration_Date IS NOT NULL
  AND Expiration_Date NOT LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]';

-- Проверка: число строк 01.01.2999 после обновления и в бэкапе (ожидаем совпадение)
SELECT
    (SELECT COUNT(*) FROM [dbo].[x_Storage_Full_Info] WHERE Expiration_Date = N'01.01.2999') AS cnt_2999_after,
    (SELECT COUNT(*) FROM [dbo].[x_Storage_Full_Info_Expiration_backup_20261206]
     WHERE Expiration_Date_before IN (N'2999-01-01', N'Jan  1 2999 12:00AM', N'Jan 1 2999 12:00AM')) AS cnt_2999_before;

ROLLBACK TRANSACTION; -- после проверки замените на COMMIT TRANSACTION;
GO

-- Шаг 3. Откат из бэкапа (выполнять только если уже сделан COMMIT и нужно вернуть исходные значения)
-- UPDATE t
-- SET t.Expiration_Date = b.Expiration_Date_before
-- FROM [dbo].[x_Storage_Full_Info] t
-- JOIN [dbo].[x_Storage_Full_Info_Expiration_backup_20261206] b ON b.ID = t.ID;
-- GO

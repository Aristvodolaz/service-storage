-- Приводит сроки годности в [SPOe_rc].[dbo].[x_Storage_Full_Info] к виду yyyy-MM-dd (например 2999-01-01).
-- Шаг 1: только просмотр (выполняется сам по себе, ничего не меняет).
-- Шаг 2: блок UPDATE выполняется в транзакции и по умолчанию откатывается.
--        Проверили результат — замените ROLLBACK на COMMIT.

USE [SPOe_rc];
GO

-- Шаг 1. Типы колонок
SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_NAME = 'x_Storage_Full_Info'
  AND COLUMN_NAME IN ('Expiration_Date', 'Start_Expiration_Date', 'End_Expiration_Date');

-- Шаг 1. Что будет исправлено (по каждому значению)
SELECT 'Expiration_Date' AS col, CAST(Expiration_Date AS varchar(50)) AS val, COUNT(*) AS cnt
FROM [dbo].[x_Storage_Full_Info]
WHERE CAST(Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
GROUP BY CAST(Expiration_Date AS varchar(50))
UNION ALL
SELECT 'Start_Expiration_Date', CAST(Start_Expiration_Date AS varchar(50)), COUNT(*)
FROM [dbo].[x_Storage_Full_Info]
WHERE CAST(Start_Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
GROUP BY CAST(Start_Expiration_Date AS varchar(50))
UNION ALL
SELECT 'End_Expiration_Date', CAST(End_Expiration_Date AS varchar(50)), COUNT(*)
FROM [dbo].[x_Storage_Full_Info]
WHERE CAST(End_Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
GROUP BY CAST(End_Expiration_Date AS varchar(50))
ORDER BY 1, 3 DESC;
GO

-- Шаг 2. Нормализация
-- Формат «Jan  1 2999 12:00AM» разбирается через ISDATE/CONVERT (значения, которые не разобрать, не трогаются);
-- «dd.mm.yyyy» переставляется вручную.
BEGIN TRANSACTION;

UPDATE [dbo].[x_Storage_Full_Info]
SET Expiration_Date = CASE
        WHEN CAST(Expiration_Date AS varchar(50)) LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
            THEN SUBSTRING(CAST(Expiration_Date AS varchar(50)), 7, 4) + '-' + SUBSTRING(CAST(Expiration_Date AS varchar(50)), 4, 2) + '-' + SUBSTRING(CAST(Expiration_Date AS varchar(50)), 1, 2)
        ELSE CONVERT(varchar(10), CONVERT(datetime,REPLACE(LTRIM(RTRIM(CAST(Expiration_Date AS varchar(50)))), '  ', ' ')), 23)
    END
WHERE CAST(Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  AND (CAST(Expiration_Date AS varchar(50)) LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
       OR ISDATE(REPLACE(LTRIM(RTRIM(CAST(Expiration_Date AS varchar(50)))), '  ', ' ')) = 1);
PRINT 'Expiration_Date: строк обновлено ' + CAST(@@ROWCOUNT AS varchar(20));

UPDATE [dbo].[x_Storage_Full_Info]
SET Start_Expiration_Date = CASE
        WHEN CAST(Start_Expiration_Date AS varchar(50)) LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
            THEN SUBSTRING(CAST(Start_Expiration_Date AS varchar(50)), 7, 4) + '-' + SUBSTRING(CAST(Start_Expiration_Date AS varchar(50)), 4, 2) + '-' + SUBSTRING(CAST(Start_Expiration_Date AS varchar(50)), 1, 2)
        ELSE CONVERT(varchar(10), CONVERT(datetime,REPLACE(LTRIM(RTRIM(CAST(Start_Expiration_Date AS varchar(50)))), '  ', ' ')), 23)
    END
WHERE CAST(Start_Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  AND (CAST(Start_Expiration_Date AS varchar(50)) LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
       OR ISDATE(REPLACE(LTRIM(RTRIM(CAST(Start_Expiration_Date AS varchar(50)))), '  ', ' ')) = 1);
PRINT 'Start_Expiration_Date: строк обновлено ' + CAST(@@ROWCOUNT AS varchar(20));

UPDATE [dbo].[x_Storage_Full_Info]
SET End_Expiration_Date = CASE
        WHEN CAST(End_Expiration_Date AS varchar(50)) LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
            THEN SUBSTRING(CAST(End_Expiration_Date AS varchar(50)), 7, 4) + '-' + SUBSTRING(CAST(End_Expiration_Date AS varchar(50)), 4, 2) + '-' + SUBSTRING(CAST(End_Expiration_Date AS varchar(50)), 1, 2)
        ELSE CONVERT(varchar(10), CONVERT(datetime,REPLACE(LTRIM(RTRIM(CAST(End_Expiration_Date AS varchar(50)))), '  ', ' ')), 23)
    END
WHERE CAST(End_Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  AND (CAST(End_Expiration_Date AS varchar(50)) LIKE '[0-3][0-9].[0-1][0-9].[0-9][0-9][0-9][0-9]'
       OR ISDATE(REPLACE(LTRIM(RTRIM(CAST(End_Expiration_Date AS varchar(50)))), '  ', ' ')) = 1);
PRINT 'End_Expiration_Date: строк обновлено ' + CAST(@@ROWCOUNT AS varchar(20));

-- Проверка: должно быть 0 нестандартных значений
SELECT COUNT(*) AS left_nonstandard
FROM [dbo].[x_Storage_Full_Info]
WHERE CAST(Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
   OR CAST(Start_Expiration_Date AS varchar(50)) NOT LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';

ROLLBACK TRANSACTION; -- после проверки замените на COMMIT TRANSACTION;
GO

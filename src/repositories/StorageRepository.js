const { connectToDatabase } = require('../config/database');
const StorageItem = require('../models/StorageItem');
const logger = require('../utils/logger');
const sql = require('mssql');
const { sqlDateTimeToMskIso, isoToMskSqlDate } = require('../utils/mskTime');
const { toDbExpirationDate, fromDbExpirationDate } = require('../utils/expirationDate');

// В БД Expiration_Date хранится как dd.MM.yyyy (nvarchar); наружу отдаём yyyy-MM-dd.
const toApiExpiration = (value) => fromDbExpirationDate(value) ?? value;

class StorageRepository {
  constructor(pool) {
    this.pool = pool;

    // Справочник типов единиц хранения
    this.prunitTypes = {
      0: { name: 'не указан', brief: 'не указан' },
      1: { name: 'Единица', brief: 'Ед' },
      2: { name: 'Минимальная Упаковка', brief: 'Мин.Уп' },
      3: { name: 'Промежуточная Упаковка', brief: 'Пр.Уп' },
      10: { name: 'Фабричная Упаковка', brief: 'Фб.Уп' },
      11: { name: 'Паллет', brief: 'Паллет' }
    };
  }

  /**
   * Генерация нового ID для записи в x_Storage_Full_Info
   * @returns {Promise<string>} Новый ID
   */
  async generateId() {
    try {
      const query = `
        SELECT MAX(CAST(ID as INT)) as maxId
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
      `;

      const result = await this.pool.request().query(query);
      const maxId = result.recordset[0].maxId || 0;
      return (maxId + 1).toString();
    } catch (error) {
      logger.error('Ошибка при генерации ID:', error);
      throw error;
    }
  }

  /**
   * ШК и имя ячейки по штрихкоду или названию (например 18-05-06) из справочника.
   * inputs: locationId, idScklad
   * outputs: { shk, name }
   */
  async resolveCell(locationId, idScklad) {
    if (!locationId) {
      return { shk: locationId, name: locationId };
    }
    try {
      const request = this.pool.request()
        .input('locationId', sql.NVarChar, String(locationId));
      let query = `
        SELECT TOP 1 SHK, Name
        FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
        WHERE SHK = @locationId OR Name = @locationId
      `;
      if (idScklad !== null && idScklad !== undefined && idScklad !== '') {
        query += ` AND WR_House = @idScklad`;
        request.input('idScklad', idScklad);
      }
      const result = await request.query(query);
      if (result.recordset.length > 0) {
        return {
          shk: result.recordset[0].SHK || locationId,
          name: result.recordset[0].Name || locationId
        };
      }
    } catch (error) {
      logger.error('Ошибка при определении ячейки:', error);
    }
    return { shk: locationId, name: locationId };
  }

  /**
   * Поиск товара по ШК или артикулу
   */
  async findByShkOrArticle(params) {
    try {
      logger.info('Начало выполнения findByShkOrArticle');
      logger.info('Параметры поиска:', JSON.stringify(params));

      const { shk, article } = params;

      let query;

      if (shk) {
        query = `
          WITH wms_result AS (
            SELECT * FROM OPENQUERY(OW,
              'SELECT
                a.id,
                a.name,
                a.PIECE_GTIN as shk,
                a.article_id_real,
                COALESCE(a.qnt_in_pallet, 0) as qnt_in_pallet
              FROM wms.article a
              WHERE a.PIECE_GTIN = ''${shk}'''
            )
          )
          SELECT
            w.id, w.name, w.shk, w.article_id_real, w.qnt_in_pallet,
            s.CONDITION_STATE, s.REASON
          FROM wms_result w
          LEFT JOIN (
            SELECT ARTICLE, MAX(CONDITION_STATE) AS CONDITION_STATE,
              MAX(CASE WHEN REASON = N'Блокировка для использования' THEN REASON ELSE NULL END) AS REASON
            FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
            GROUP BY ARTICLE
          ) s ON s.ARTICLE = w.article_id_real
        `;
      } else if (article) {
        query = `
          WITH wms_result AS (
            SELECT * FROM OPENQUERY(OW,
              'SELECT
                a.id,
                a.name,
                a.PIECE_GTIN as shk,
                a.article_id_real,
                COALESCE(a.qnt_in_pallet, 0) as qnt_in_pallet
              FROM wms.article a
              WHERE a.id = ''${article}'''
            )
          )
          SELECT
            w.id, w.name, w.shk, w.article_id_real, w.qnt_in_pallet,
            s.CONDITION_STATE, s.REASON
          FROM wms_result w
          LEFT JOIN (
            SELECT ARTICLE, MAX(CONDITION_STATE) AS CONDITION_STATE,
              MAX(CASE WHEN REASON = N'Блокировка для использования' THEN REASON ELSE NULL END) AS REASON
            FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
            GROUP BY ARTICLE
          ) s ON s.ARTICLE = w.article_id_real
        `;
      }

      logger.info('Выполняемый SQL запрос:', query);
      const result = await this.pool.request().query(query);
      logger.info(`Получено записей: ${result.recordset.length}`);
      logger.info('Результаты поиска:', JSON.stringify(result.recordset));

      return result.recordset.map(row => ({
        ...row,
        CONDITION_STATE: row.CONDITION_STATE || null,
        REASON: row.REASON || null
      }));
    } catch (error) {
      logger.error('Ошибка при поиске товара:', error);
      throw error;
    }
  }


  /**
   * Получение информации о товаре из x_Storage_Full_Info
   */
  async getStorageInfo(params) {
    try {
      const { productId, shk } = params;

      let query = `
        SELECT *
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE 1=1
      `;

      if (productId) {
        query += ` AND ID = @productId`;
      }
      if (shk) {
        query += ` AND SHK = @shk`;
      }

      query += ` ORDER BY SUBSTRING(Expiration_Date, 7, 4) + SUBSTRING(Expiration_Date, 4, 2) + SUBSTRING(Expiration_Date, 1, 2) DESC`;

      const request = this.pool.request();
      if (productId) request.input('productId', productId);
      if (shk) request.input('shk', shk);

      const result = await request.query(query);
      return result.recordset.map(item => new StorageItem(item));
    } catch (error) {
      logger.error('Ошибка при получении информации о товаре:', error);
      throw error;
    }
  }

  /**
   * Создание новой записи в x_Storage_Full_Info
   */
  async create(data) {
    try {
      const query = `
        INSERT INTO [SPOe_rc].[dbo].[x_Storage_Full_Info]
        (ID, Name, Article, SHK, Product_QNT, Prunit_Name, Prunit_Id,
         WR_SHK, id_scklad, Expiration_Date, Start_Expiration_Date,
         End_Expiration_Date, Executor, Place_QNT, Condition_State, reason)
        VALUES
        (@id, @name, @article, @shk, @productQnt, @prunitName, @prunitId,
         @wrShk, @idScklad, @expirationDate, @startExpirationDate,
         @endExpirationDate, @executor, @placeQnt, @conditionState, @reason)
      `;

      const result = await this.pool.request()
        .input('id', data.id)
        .input('name', data.name)
        .input('article', data.article)
        .input('shk', data.shk)
        .input('productQnt', data.productQnt)
        .input('prunitName', data.prunitName)
        .input('prunitId', data.prunitId)
        .input('wrShk', data.wrShk)
        .input('idScklad', data.idScklad)
        .input('expirationDate', toDbExpirationDate(data.expirationDate))
        .input('startExpirationDate', data.startExpirationDate)
        .input('endExpirationDate', data.endExpirationDate)
        .input('executor', data.executor)
        .input('placeQnt', data.placeQnt)
        .input('conditionState', data.conditionState)
        .input('reason', data.reason)
        .query(query);

      return result.rowsAffected[0] > 0;
    } catch (error) {
      logger.error('Ошибка при создании записи:', error);
      throw error;
    }
  }

  /**
   * Обновление записи в x_Storage_Full_Info
   */
  async update(id, data) {
    try {
      let updateFields = `
        Product_QNT = @productQnt,
        Place_QNT = @placeQnt,
        Condition_State = @conditionState,
        Executor = @executor,
        id_scklad = @idScklad
      `;

      // Добавляем WR_SHK, если он указан
      if (data.wrShk) {
        updateFields += `, WR_SHK = @wrShk`;
      }

      // Добавляем Expiration_Date, если он указан
      if (data.expirationDate) {
        updateFields += `, Expiration_Date = @expirationDate`;
      }

      const query = `
        UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
        SET ${updateFields}
        WHERE ID = @id AND Prunit_Id = @prunitId
      `;

      const request = this.pool.request()
        .input('id', id)
        .input('prunitId', data.prunitId)
        .input('productQnt', data.productQnt)
        .input('placeQnt', data.placeQnt)
        .input('conditionState', data.conditionState)
        .input('executor', data.executor)
        .input('idScklad', data.idScklad);

      // Добавляем параметры, если они указаны
      if (data.wrShk) {
        request.input('wrShk', data.wrShk);
      }

      if (data.expirationDate) {
        request.input('expirationDate', toDbExpirationDate(data.expirationDate));
      }

      const result = await request.query(query);

      return result.rowsAffected[0] > 0;
    } catch (error) {
      logger.error('Ошибка при обновлении записи:', error);
      throw error;
    }
  }

  /**
   * Удаление записи из x_Storage_Full_Info
   */
  async delete(id, prunitId) {
    try {
      const query = `
        DELETE FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE ID = @id AND Prunit_Id = @prunitId
      `;

      const result = await this.pool.request()
        .input('id', id)
        .input('prunitId', prunitId)
        .query(query);

      return result.rowsAffected[0] > 0;
    } catch (error) {
      logger.error('Ошибка при удалении записи:', error);
      throw error;
    }
  }

  /**
   * Получить текстовое описание типа единицы хранения
   * @param {number} typeId - ID типа единицы хранения
   * @returns {Object} Объект с полным названием и кратким обозначением
   */
  getPrunitTypeText(typeId) {
    return this.prunitTypes[typeId] || this.prunitTypes[0];
  }

  /**
   * Суммарное число паллет в ячейке (EX): сумма Place_QNT / Product_QNT по строкам с Prunit_Name «паллет».
   * Используется для предупреждения при превышении лимита паллет на адрес.
   * @param {string} wrShk - ШК ячейки (WR_SHK)
   * @param {string|null|undefined} idScklad - Склад (id_scklad), если нужно сузить выборку
   * @returns {Promise<number>}
   */
  async countExPalletUnitsInCell(wrShk, idScklad) {
    try {
      if (!wrShk) {
        return 0;
      }

      const cell = await this.resolveCell(wrShk, idScklad);

      let query = `
        SELECT ISNULL(SUM(
          CASE
            WHEN Place_QNT > 0 AND Product_QNT > 0
              AND (
                LOWER(ISNULL(Prunit_Name, N'')) LIKE N'%паллет%'
                OR LOWER(ISNULL(Prunit_Name, N'')) LIKE N'%pallet%'
                OR LTRIM(RTRIM(CAST(Prunit_Id AS NVARCHAR(64)))) = N'11'
              )
            THEN CAST(Place_QNT AS FLOAT) / NULLIF(CAST(Product_QNT AS FLOAT), 0)
            ELSE 0
          END
        ), 0) AS palletUnits
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE (WR_SHK = @wrShk OR WR_SHK = @locationId OR name_wr_shk = @cellName)
          AND Place_QNT > 0
          AND ISNULL(reason, N'') <> N'Занято ЕХ паллетом'
      `;

      const request = this.pool.request()
        .input('wrShk', cell.shk)
        .input('locationId', wrShk)
        .input('cellName', cell.name);

      if (idScklad !== null && idScklad !== undefined && idScklad !== '') {
        query += ` AND id_scklad = @idScklad`;
        request.input('idScklad', idScklad);
      }

      const result = await request.query(query);
      const v = result.recordset[0]?.palletUnits;
      return typeof v === 'number' ? v : parseFloat(v) || 0;
    } catch (error) {
      logger.error('Ошибка при подсчёте паллет в ячейке:', error);
      return 0;
    }
  }

  /**
   * Получение списка единиц хранения для артикула
   */
  async getStorageUnits(productId) {
    try {
      logger.info('Начало поиска по productId:', productId);

      const query = `
        SELECT * FROM OPENQUERY(OW,
          'SELECT
            id,
            prunit_type_id,
            COALESCE(parent_qnt, 0) as parent_qnt,
            COALESCE(product_qnt, 0) as product_qnt,
            product_id
          FROM wms.prunit
          WHERE product_id = ''${productId}''
          AND rec_state = ''1'''
        )
      `;

      logger.info('SQL запрос:', query);

      const result = await this.pool.request().query(query);
      logger.info(`Получено записей: ${result.recordset.length}`);

      // Добавляем текстовое описание к каждой записи
      const records = result.recordset.map(record => {
        // Получаем тип из справочника по PRUNIT_TYPE_ID
        const typeId = parseInt(record.PRUNIT_TYPE_ID);
        const typeInfo = this.getPrunitTypeText(typeId);

        logger.info('Тип единицы хранения:', {
          typeId,
          originalValue: record.PRUNIT_TYPE_ID,
          typeInfo
        });

        return {
          id: record.ID,
          type: typeId,
          typeName: typeInfo.name,
          brief: typeInfo.brief,
          parentQnt: parseFloat(record.PARENT_QNT) || 0,
          productQnt: parseFloat(record.PRODUCT_QNT) || 0,
          productId: record.PRODUCT_ID
        };
      });

      return records;
    } catch (error) {
      logger.error('Ошибка при поиске по productId:', error);
      throw error;
    }
  }

  /**
   * Получение адресов комплектации для артикула
   */
  async getPickingLocations(productId) {
    try {
      const query = `
        SELECT
          l.Id_Scklad as locationId,
          l.Name_Scklad as locationName,
          l.Type_Scklad as locationType
        FROM x_Storage_Locations l
        JOIN x_Storage_Product_Locations pl ON l.Id_Scklad = pl.Location_Id
        WHERE pl.Product_Id = @productId
        AND l.Type_Scklad = 'picking'
      `;

      const request = this.pool.request();
      request.input('productId', sql.VarChar, productId);

      const result = await request.query(query);
      logger.info(`Получены адреса комплектации для товара ${productId}: ${result.recordset.length} записей`);
      return result.recordset;
    } catch (error) {
      logger.error('Ошибка при получении адресов комплектации:', error);
      throw error;
    }
  }

  /**
   * Получение остатков в буфере из x_Storage_Full_Info
   */
  async getBufferStock(productId) {
    try {
      logger.info('Получение остатков в буфере для товара:', productId);

      const query = `
        SELECT
          article as productId,
          Prunit_Id as prunitId,
          id_scklad as locationId,
          Product_QNT as quantity,
          Condition_State as conditionState,
          Expiration_Date as expirationDate,
          WR_SHK as wrShk
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE article = @productId
          AND WR_SHK IS NOT NULL
        ORDER BY SUBSTRING(Expiration_Date, 7, 4) + SUBSTRING(Expiration_Date, 4, 2) + SUBSTRING(Expiration_Date, 1, 2) DESC
      `;

      const result = await this.pool.request()
        .input('productId', productId)
        .query(query);

      return result.recordset.map(r => ({ ...r, expirationDate: toApiExpiration(r.expirationDate) }));
    } catch (error) {
      logger.error('Ошибка при получении остатков в буфере:', error);
      throw error;
    }
  }

  /**
   * Получение отчета по остаткам в буфере из x_Storage_Full_Info
   */
  async getBufferReport() {
    try {
      logger.info('Получение отчета по остаткам в буфере');

      const query = `
        SELECT
          p.ID as productId,
          p.Name as productName,
          p.Article as article,
          p.SHK as shk,
          p.Prunit_Id as prunitId,
          p.Product_QNT as quantity,
          p.id_scklad as locationId,
          p.WR_SHK as wrShk,
          p.Condition_State as conditionState,
          p.Expiration_Date as expirationDate,
          p.Create_Date as createdAt
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info] p
        WHERE p.Product_QNT > 0 AND p.WR_SHK IS NOT NULL
        ORDER BY p.Name, p.id_scklad
      `;

      logger.info('SQL запрос для получения отчета по остаткам в буфере:', query);
      const result = await this.pool.request().query(query);
      logger.info(`Получено записей: ${result.recordset.length}`);

      return result.recordset.map(r => ({ ...r, expirationDate: toApiExpiration(r.expirationDate) }));
    } catch (error) {
      logger.error('Error in getBufferReport:', error);
      throw error;
    }
  }

  /**
   * Проверка наличия товара в указанной ячейке
   */
  async getExistingItemInLocation(productId, prunitId, wrShk, idScklad) {
    try {
      logger.info('Проверка наличия товара в ячейке:', { productId, prunitId, wrShk, idScklad });

      const query = `
        SELECT
          ID,
          Prunit_Id,
          Product_QNT,
          Place_QNT,
          Condition_State,
          Expiration_Date,
          id_scklad,
          WR_SHK
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE article = @productId
        AND Prunit_Id = @prunitId
        AND WR_SHK = @wrShk
        AND id_scklad = @idScklad
      `;

      const result = await this.pool.request()
        .input('productId', productId)
        .input('prunitId', prunitId)
        .input('wrShk', wrShk)
        .input('idScklad', idScklad)
        .query(query);

      logger.info(`Найдено записей: ${result.recordset.length}`);

      return result.recordset;
    } catch (error) {
      logger.error('Ошибка при проверке наличия товара в ячейке:', error);
      throw error;
    }
  }

  async findItems(article) {
    try {
      logger.info('Начало выполнения findItems');
      logger.info('Поиск по артикулу:', article);

      const query = `
        SELECT * FROM OPENQUERY(OW,
          'SELECT
            a.id,
            a.name,
            a.PIECE_GTIN as shk,
            a.article_id_real,
            COALESCE(a.qnt_in_pallet, 0) as qnt_in_pallet
          FROM wms.article a
          WHERE CAST(a.id AS VARCHAR) = ''${article}''
          AND a.article_id_real = a.id'
        )
      `;

      logger.info('Выполняемый SQL запрос:', query);
      const result = await this.pool.request().query(query);
      logger.info(`Получено записей: ${result.recordset.length}`);
      logger.info('Результаты поиска:', JSON.stringify(result.recordset));

      return result.recordset;
    } catch (error) {
      logger.error('Ошибка в findItems:', error);
      throw error;
    }
  }

  async pickFromLocation(data) {
    // Старый endpoint снятия: делегируем в pickFromLocationBySkladId
    return this.pickFromLocationBySkladId(data);
  }

  /**
   * Снятие товара из ячейки с учетом поля sklad_id
   */
  async pickFromLocationBySkladId(data) {
    try {
      const { productId, locationId, prunitId, quantity, executor, sklad_id, productQnt } = data;

      logger.info('Забор товара из ячейки по sklad_id:', JSON.stringify(data));

      const cell = await this.resolveCell(locationId, sklad_id);

      // Ищем по ШК ячейки или по имени (18-05-06). Prunit и склад — предпочтение, не жёсткий фильтр.
      const checkQuery = `
        SELECT TOP 1 ID, Name, Article, SHK, Prunit_Id, Prunit_Name, Product_QNT, Place_QNT, id_scklad, Condition_State,
               Expiration_Date, Start_Expiration_Date, End_Expiration_Date, WR_SHK
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE LTRIM(RTRIM(CAST(Article AS NVARCHAR(50)))) = LTRIM(RTRIM(CAST(@productId AS NVARCHAR(50))))
          AND (
            WR_SHK = @locationId OR WR_SHK = @wrShk
            OR name_wr_shk = @locationId OR name_wr_shk = @cellName
          )
          AND Place_QNT > 0
          AND ISNULL(reason, N'') <> N'Занято ЕХ паллетом'
        ORDER BY
          CASE WHEN @sklad_id IS NOT NULL AND id_scklad = @sklad_id THEN 0 ELSE 1 END,
          CASE WHEN Prunit_Id = @prunitId THEN 0 ELSE 1 END,
          CASE WHEN WR_SHK = @wrShk THEN 0 ELSE 1 END
      `;

      logger.info('SQL запрос для проверки наличия товара:', checkQuery);

      const checkRequest = this.pool.request()
        .input('productId', productId)
        .input('prunitId', prunitId)
        .input('locationId', locationId)
        .input('wrShk', cell.shk)
        .input('cellName', cell.name)
        .input('sklad_id', sklad_id || null);

      const result = await checkRequest.query(checkQuery);

      if (result.recordset.length === 0) {
        logger.warn('Товар не найден в указанной ячейке', { productId, locationId, cell });
        return null;
      }

      const item = result.recordset[0];

      // Преобразуем формат даты истечения срока годности к формату Start_Expiration_Date
      let expirationDate = toApiExpiration(item.Expiration_Date);
      let startExpirationDate = item.Start_Expiration_Date;
      
      // Если есть Start_Expiration_Date, используем его в качестве основной даты истечения срока
      if (startExpirationDate) {
        expirationDate = startExpirationDate;
      }

      // Вложенность ЕХ берём из строки БД. Клиент часто шлёт Place_QNT вместо Product_QNT.
      const currentQuantity = parseFloat(item.Place_QNT) || 0;
      let unitsPerPack = parseFloat(item.Product_QNT);
      if (!unitsPerPack || unitsPerPack <= 0) {
        unitsPerPack = parseFloat(productQnt) || 1;
      }
      if (unitsPerPack <= 0) {
        unitsPerPack = 1;
      }
      const requestedQuantity = parseFloat(quantity) || 0;
      const actualRequestedQuantity = requestedQuantity * unitsPerPack;

      logger.info('Расчет количества:', {
        unitsPerPack,
        currentQuantity,
        requestedQuantity,
        actualRequestedQuantity,
        expirationDate,
        recordId: item.ID
      });

      if (currentQuantity < actualRequestedQuantity) {
        logger.warn(`Недостаточное количество товара: доступно ${currentQuantity}, запрошено ${actualRequestedQuantity}`);
        return {
          error: 'insufficient_quantity',
          available: currentQuantity,
          availablePacks: Math.floor(currentQuantity / unitsPerPack),
          unitsPerPack
        };
      }

      const newQuantity = currentQuantity - actualRequestedQuantity;
      const recordId = item.ID;

      if (newQuantity <= 0) {
        logger.info('Количество товара стало нулевым, удаляем запись по ID:', recordId);

        await this.pool.request()
          .input('id', recordId)
          .query(`DELETE FROM [SPOe_rc].[dbo].[x_Storage_Full_Info] WHERE ID = @id`);

        await this.logStorageOperation({
          operationType: 'PICK',
          productId: item.Article || productId,
          productName: item.Name,
          prunitId: item.Prunit_Id || prunitId,
          fromLocationId: item.WR_SHK || locationId,
          toLocationId: null,
          quantity: actualRequestedQuantity,
          expirationDate: expirationDate,
          conditionState: item.Condition_State,
          executor: executor
        });

        return {
          success: true,
          locationId: item.WR_SHK || locationId,
          prunitId: item.Prunit_Id || prunitId,
          name: item.Name,
          article: item.Article,
          shk: item.SHK,
          conditionState: item.Condition_State,
          expirationDate: expirationDate,
          previousQuantity: currentQuantity,
          newQuantity: 0,
          pickedQuantity: actualRequestedQuantity,
          requestedQuantity,
          unitsPerPack,
          pickedPacks: requestedQuantity,
          isDeleted: true
        };
      }

      logger.info('SQL запрос для обновления количества по ID:', recordId);

      await this.pool.request()
        .input('id', recordId)
        .input('newQuantity', newQuantity)
        .input('executor', executor)
        .query(`
          UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
          SET Place_QNT = @newQuantity,
              Update_Date = DATEADD(HOUR, 3, GETUTCDATE()),
              Executor = @executor
          WHERE ID = @id
        `);

      await this.logStorageOperation({
        operationType: 'PICK',
        productId: item.Article || productId,
        productName: item.Name,
        prunitId: item.Prunit_Id || prunitId,
        fromLocationId: item.WR_SHK || locationId,
        toLocationId: null,
        quantity: actualRequestedQuantity,
        expirationDate: expirationDate,
        conditionState: item.Condition_State,
        executor: executor
      });

      return {
        success: true,
        locationId: item.WR_SHK || locationId,
        prunitId: item.Prunit_Id || prunitId,
        name: item.Name,
        article: item.Article,
        shk: item.SHK,
        conditionState: item.Condition_State,
        expirationDate: expirationDate,
        previousQuantity: currentQuantity,
        newQuantity: newQuantity,
        pickedQuantity: actualRequestedQuantity,
        requestedQuantity,
        unitsPerPack,
        pickedPacks: requestedQuantity,
        isDeleted: false
      };
    } catch (error) {
      logger.error('Error in pickFromLocationBySkladId:', error);
      throw error;
    }
  }

  /**
   * Получение списка товаров в ячейке
   */
  async getLocationItems(locationId, id_scklad) {
    try {
      logger.info(`Получение списка товаров в ячейке: ${locationId}${id_scklad ? `, склад: ${id_scklad}` : ''}`);

      const cell = await this.resolveCell(locationId, id_scklad);

      // Все строковые поля отдаём через ISNULL('') — товары без ШК (SHK IS NULL)
      // должны показываться при инвентаризации так же, как остальные.
      // NULL в этих полях ломал разбор ответа/запись в БД на мобильном клиенте.
      let query = `
        SELECT
          id,
          ISNULL(name, N'')            AS name,
          ISNULL(article, N'')         AS article,
          ISNULL(shk, N'')             AS shk,
          prunit_id,
          ISNULL(prunit_name, N'')     AS prunit_name,
          ISNULL(Product_QNT, N'')     AS product_qnt,
          Place_QNT                    AS place_qnt,
          id_scklad,
          ISNULL(wr_shk, N'')          AS wr_shk,
          ISNULL(condition_state, N'') AS condition_state,
          ISNULL(reason, N'')          AS reason,
          expiration_date,
          start_expiration_date,
          end_expiration_date,
          ISNULL(name_wr_shk, N'')     AS name_wr_shk
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE (
          WR_SHK = @locationId OR WR_SHK = @wrShk
          OR name_wr_shk = @locationId OR name_wr_shk = @cellName
        )
        AND Place_QNT > 0
        AND ISNULL(reason, N'') <> N'Занято ЕХ паллетом'
      `;

      // Добавляем условие по id_scklad, если оно указано
      if (id_scklad) {
        query += ` AND id_scklad = @id_scklad`;
      }

      query += ` ORDER BY name`;

      // Создаем параметризованный запрос
      const request = this.pool.request()
        .input('locationId', locationId)
        .input('wrShk', cell.shk)
        .input('cellName', cell.name);

      // Добавляем параметр id_scklad, если он указан
      if (id_scklad) {
        request.input('id_scklad', id_scklad);
      }

      logger.info('SQL запрос для получения товаров в ячейке:', query);
      const result = await request.query(query);
      logger.info(`Получено записей: ${result.recordset.length}`);

      return result.recordset.map(r => ({ ...r, expiration_date: toApiExpiration(r.expiration_date) }));
    } catch (error) {
      logger.error('Error in getLocationItems:', error);
      throw error;
    }
  }

  /**
   * Получение списка ячеек, в которых хранится товар
   */
  async getArticleLocations(article) {
    try {
      logger.info(`Получение списка ячеек для товара: ${article}`);

      const query = `
        SELECT
          id,
          name,
          article,
          shk,
          prunit_id,
          prunit_name,
          product_qnt,
          place_qnt,
          id_scklad,
          wr_shk,
          condition_state,
          expiration_date,
          start_expiration_date,
          end_expiration_date
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE article = @article
        AND product_qnt > 0
        ORDER BY id_scklad
      `;

      logger.info('SQL запрос для получения ячеек товара:', query);
      const result = await this.pool.request()
        .input('article', article)
        .query(query);
      logger.info(`Получено записей: ${result.recordset.length}`);

      return result.recordset.map(r => ({ ...r, expiration_date: toApiExpiration(r.expiration_date) }));
    } catch (error) {
      logger.error('Error in getArticleLocations:', error);
      throw error;
    }
  }

  /**
   * Очистка ячейки (установка нулевого количества для всех товаров)
   */
  async clearLocation(locationId, id_scklad, executor) {
    try {
      logger.info(`Очистка ячейки: ${locationId}${id_scklad ? `, склад: ${id_scklad}` : ''}, исполнитель: ${executor}`);

      // Сначала получаем список товаров в ячейке
      const items = await this.getLocationItems(locationId, id_scklad);

      if (items.length === 0) {
        logger.info(`Ячейка ${locationId}${id_scklad ? `, склад: ${id_scklad}` : ''} пуста`);
        return { success: true, message: 'Ячейка пуста', clearedItems: [] };
      }

      // Обнуляем количество каждого товара
      const clearedItems = [];

      for (const item of items) {
        // Формируем запрос с учетом id_scklad
        let updateQuery = `
          EXEC OW.wms.sp_UpdateStorageQuantity
            @ProductId = '${item.id}',
            @LocationId = '${locationId}',
            @PrunitId = '${item.prunit_id}',
            @Quantity = 0,
            @Executor = '${executor}'`;

        // Добавляем параметр @SkladId, если id_scklad указан
        if (id_scklad) {
          updateQuery += `,
            @SkladId = '${id_scklad}'`;
        }

        logger.info('SQL запрос для обнуления количества:', updateQuery);
        await this.pool.request().query(updateQuery);

        clearedItems.push({
          id: item.id,
          name: item.name,
          article: item.article,
          shk: item.shk,
          prunitId: item.prunit_id,
          prunitName: item.prunit_name,
          previousQuantity: item.product_qnt,
          newQuantity: 0
        });
      }

      return { success: true, message: 'Ячейка очищена', clearedItems };
    } catch (error) {
      logger.error('Error in clearLocation:', error);
      throw error;
    }
  }

  /**
   * Логирование операции в x_Storage_Operations
   * inputs: тип, артикул, название, ЕХ, ячейки, кол-во, исполнитель
   * outputs: true если запись создана
   */
  async logStorageOperation(data) {
    try {
      logger.info('Логирование операции:', JSON.stringify(data));

      const parsedPrunit = data.prunitId != null && data.prunitId !== ''
        ? parseInt(String(data.prunitId), 10)
        : null;
      const parsedQty = data.quantity != null && data.quantity !== ''
        ? parseFloat(data.quantity)
        : null;
      let parsedExp = null;
      if (data.expirationDate) {
        const d = new Date(data.expirationDate);
        parsedExp = Number.isNaN(d.getTime()) ? null : d;
      }

      // Типы обязательны: mssql падает на null без sql.Int / sql.DateTime, и история молча не пишется
      const bindCommon = (request) => {
        request
          .input('operationType', sql.NVarChar(20), data.operationType || null)
          .input('productId', sql.NVarChar(100), data.productId != null ? String(data.productId) : null)
          .input('prunitId', sql.Int, Number.isFinite(parsedPrunit) ? parsedPrunit : null)
          .input('fromLocationId', sql.NVarChar(100), data.fromLocationId != null ? String(data.fromLocationId) : null)
          .input('toLocationId', sql.NVarChar(100), data.toLocationId != null ? String(data.toLocationId) : null)
          .input('quantity', sql.Float, Number.isFinite(parsedQty) ? parsedQty : null)
          .input('conditionState', sql.NVarChar(100), data.conditionState || null)
          .input('executor', sql.NVarChar(100), data.executor || null)
          .input('expirationDate', sql.DateTime, parsedExp);
        return request;
      };

      try {
        const request = bindCommon(this.pool.request())
          .input('productName', sql.NVarChar(500), data.productName ? String(data.productName).slice(0, 500) : null);

        const result = await request.query(`
          INSERT INTO [SPOe_rc].[dbo].[x_Storage_Operations]
          (operationType, productId, productName, prunitId, fromLocationId, toLocationId,
           quantity, expirationDate, conditionState, executor, executedAt)
          VALUES
          (@operationType, @productId, @productName, @prunitId, @fromLocationId, @toLocationId,
           @quantity, @expirationDate, @conditionState, @executor, DATEADD(HOUR, 3, GETUTCDATE()))
        `);
        return result.rowsAffected[0] > 0;
      } catch (columnError) {
        // Fallback: таблица без колонки productName
        logger.warn('Повтор логирования без productName:', columnError.message);
        const request = bindCommon(this.pool.request());
        const result = await request.query(`
          INSERT INTO [SPOe_rc].[dbo].[x_Storage_Operations]
          (operationType, productId, prunitId, fromLocationId, toLocationId,
           quantity, expirationDate, conditionState, executor, executedAt)
          VALUES
          (@operationType, @productId, @prunitId, @fromLocationId, @toLocationId,
           @quantity, @expirationDate, @conditionState, @executor, DATEADD(HOUR, 3, GETUTCDATE()))
        `);
        return result.rowsAffected[0] > 0;
      }
    } catch (error) {
      logger.error('Ошибка при логировании операции:', error);
      // Не выбрасываем ошибку, чтобы не прерывать основную операцию
      return false;
    }
  }

  /**
   * Получение истории складских операций с фильтрами и пагинацией
   * inputs: filters, limit, offset
   * outputs: { items, total, limit, offset }
   */
  async getStorageOperations(filters = {}, limit = 100, offset = 0) {
    try {
      const applyFilters = (request) => {
        if (filters.operationType) {
          request.input('operationType', sql.NVarChar, filters.operationType);
        }
        if (filters.productId) {
          request.input('productId', sql.NVarChar, `%${filters.productId}%`);
        }
        if (filters.locationId) {
          request.input('locationId', sql.NVarChar, `%${filters.locationId}%`);
        }
        if (filters.executor) {
          request.input('executor', sql.NVarChar, `%${filters.executor}%`);
        }
        if (filters.date_from) {
          request.input('dateFrom', sql.DateTime, isoToMskSqlDate(filters.date_from));
        }
        if (filters.date_to) {
          request.input('dateTo', sql.DateTime, isoToMskSqlDate(filters.date_to));
        }
        if (filters.id_sklad) {
          request.input('idSklad', sql.NVarChar, String(filters.id_sklad));
        }
        return request;
      };

      // alias: '' для COUNT, 'o.' для SELECT с join названий ячеек
      const buildWhereSql = (alias = '') => {
        const where = [];
        if (filters.operationType) where.push(`${alias}operationType = @operationType`);
        if (filters.productId) where.push(`${alias}productId LIKE @productId`);
        if (filters.locationId) {
          where.push(`(${alias}fromLocationId LIKE @locationId OR ${alias}toLocationId LIKE @locationId)`);
        }
        if (filters.executor) where.push(`${alias}executor LIKE @executor`);
        if (filters.date_from) where.push(`${alias}executedAt >= @dateFrom`);
        if (filters.date_to) where.push(`${alias}executedAt <= @dateTo`);
        // Склад операции определяем по её ячейкам: ШК ячейки есть в справочнике склада
        // IN вместо коррелированного EXISTS: ячейки склада считаются один раз, а не на каждую строку (~10 с -> быстро)
        if (filters.id_sklad) {
          const cellsOfWarehouse = `SELECT s.shk FROM [SPOe_rc].[dbo].[x_Storage_Scklads] s WHERE s.WR_House = @idSklad`;
          where.push(`(${alias}fromLocationId IN (${cellsOfWarehouse}) OR ${alias}toLocationId IN (${cellsOfWarehouse}))`);
        }
        return where.length ? `WHERE ${where.join(' AND ')}` : '';
      };

      const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 1000);
      const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

      const countResult = await applyFilters(this.pool.request()).query(`
        SELECT COUNT(*) as total
        FROM [SPOe_rc].[dbo].[x_Storage_Operations]
        ${buildWhereSql()}
      `);

      const listRequest = applyFilters(this.pool.request());
      listRequest.input('limit', sql.Int, safeLimit);
      listRequest.input('offset', sql.Int, safeOffset);

      // Названия ячеек берём из x_Storage_Scklads по ШК (как name_wr_shk в поиске)
      let itemsResult;
      try {
        itemsResult = await listRequest.query(`
          SELECT
            o.id,
            o.operationType,
            o.productId,
            o.productName,
            o.prunitId,
            o.fromLocationId,
            fs.name AS fromLocationName,
            o.toLocationId,
            ts.name AS toLocationName,
            o.quantity,
            o.expirationDate,
            o.conditionState,
            o.executor,
            o.executedAt
          FROM [SPOe_rc].[dbo].[x_Storage_Operations] o
          OUTER APPLY (
            SELECT TOP 1 name
            FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
            WHERE shk = o.fromLocationId
          ) fs
          OUTER APPLY (
            SELECT TOP 1 name
            FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
            WHERE shk = o.toLocationId
          ) ts
          ${buildWhereSql('o.')}
          ORDER BY o.executedAt DESC
          OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
        `);
      } catch (columnError) {
        // Fallback: таблица без колонки productName
        logger.warn('Чтение истории без productName:', columnError.message);
        const fallbackRequest = applyFilters(this.pool.request());
        fallbackRequest.input('limit', sql.Int, safeLimit);
        fallbackRequest.input('offset', sql.Int, safeOffset);
        itemsResult = await fallbackRequest.query(`
          SELECT
            o.id,
            o.operationType,
            o.productId,
            NULL as productName,
            o.prunitId,
            o.fromLocationId,
            fs.name AS fromLocationName,
            o.toLocationId,
            ts.name AS toLocationName,
            o.quantity,
            o.expirationDate,
            o.conditionState,
            o.executor,
            o.executedAt
          FROM [SPOe_rc].[dbo].[x_Storage_Operations] o
          OUTER APPLY (
            SELECT TOP 1 name
            FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
            WHERE shk = o.fromLocationId
          ) fs
          OUTER APPLY (
            SELECT TOP 1 name
            FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
            WHERE shk = o.toLocationId
          ) ts
          ${buildWhereSql('o.')}
          ORDER BY o.executedAt DESC
          OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
        `);
      }

      return {
        items: itemsResult.recordset.map((row) => ({
          ...row,
          executedAt: sqlDateTimeToMskIso(row.executedAt)
        })),
        total: countResult.recordset[0].total,
        limit: safeLimit,
        offset: safeOffset
      };
    } catch (error) {
      logger.error('Ошибка при получении истории операций:', error);
      throw error;
    }
  }

  /**
   * Выработка: количество операций по исполнителям и типам (PLACE/PICK/INVENTORY/MOVE)
   * inputs: filters { date_from, date_to, id_sklad }
   * outputs: [{ executor, operationType, cnt }]; executor NULL = системные операции
   */
  async getOutputByExecutor(filters = {}) {
    try {
      const request = this.pool.request();
      const where = [];

      if (filters.date_from) {
        where.push('o.executedAt >= @dateFrom');
        request.input('dateFrom', sql.DateTime, isoToMskSqlDate(filters.date_from));
      }
      if (filters.date_to) {
        where.push('o.executedAt <= @dateTo');
        request.input('dateTo', sql.DateTime, isoToMskSqlDate(filters.date_to));
      }
      // Группируем по паре ячеек и фильтруем по складу в памяти: EXISTS по ячейкам на большой таблице занимает ~10 с
      const result = await request.query(`
        SELECT o.executor, o.operationType, o.fromLocationId, o.toLocationId, COUNT(*) AS cnt
        FROM [SPOe_rc].[dbo].[x_Storage_Operations] o
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        GROUP BY o.executor, o.operationType, o.fromLocationId, o.toLocationId
      `);

      let rows = result.recordset;
      if (filters.id_sklad) {
        const cellRes = await this.pool.request()
          .input('idSklad', sql.NVarChar, String(filters.id_sklad))
          .query(`SELECT DISTINCT shk FROM [SPOe_rc].[dbo].[x_Storage_Scklads] WHERE WR_House = @idSklad`);
        // trim/upper: SQL сравнивает без учета пробелов в конце и регистра
        const norm = (v) => (v == null ? null : String(v).trim().toUpperCase());
        const cells = new Set(cellRes.recordset.map((c) => norm(c.shk)));
        rows = rows.filter((r) => cells.has(norm(r.fromLocationId)) || cells.has(norm(r.toLocationId)));
      }

      const agg = new Map();
      for (const r of rows) {
        const key = `${r.executor}\u0000${r.operationType}`;
        const cur = agg.get(key) || { executor: r.executor, operationType: r.operationType, cnt: 0 };
        cur.cnt += r.cnt;
        agg.set(key, cur);
      }
      return [...agg.values()];
    } catch (error) {
      logger.error('Ошибка при получении выработки по исполнителям:', error);
      throw error;
    }
  }

  /**
   * Добавление товара в буфер
   */
  async addToBuffer(data) {
    try {
      logger.info('Добавление товара в буфер:', JSON.stringify(data));

      // Проверяем существование ячейки в x_Storage_Scklads
      const checkLocationQuery = `
        SELECT name
        FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
        WHERE shk = @wrShk
        AND wr_house = @idScklad
      `;

      const locationResult = await this.pool.request()
        .input('wrShk', data.wrShk)
        .input('idScklad', data.sklad_id || null)
        .query(checkLocationQuery);

      if (locationResult.recordset.length === 0) {
        throw new Error('Указанная ячейка не найдена в справочнике складов');
      }

      const locationName = locationResult.recordset[0].name;

      // Определяем prunit_name из справочника
      const prunitInfo = this.prunitTypes[data.prunitId] || this.prunitTypes[0];
      const prunitName = prunitInfo.name;

      logger.info(`Определен тип единицы хранения: ${prunitName} для prunitId: ${data.prunitId}`);

      // Проверяем существование записи по article
      const checkQuery = `
        SELECT ID, Product_QNT, Place_QNT
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE Article = @article
        AND Prunit_Id = @prunitId
        AND WR_SHK = @wrShk
        AND (@idScklad IS NULL AND id_scklad IS NULL OR id_scklad = @idScklad)
      `;

      const checkResult = await this.pool.request()
        .input('article', data.article)
        .input('prunitId', data.prunitId)
        .input('wrShk', data.wrShk)
        .input('idScklad', data.sklad_id || null)
        .query(checkQuery);

      // Если найдена точно такая же запись - обновляем её
      if (checkResult.recordset.length > 0) {
        const record = checkResult.recordset[0];
        
        // Если новое количество будет равно 0, удаляем запись
        if (record.Place_QNT + data.quantity <= 0) {
          const deleteQuery = `
            DELETE FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
            WHERE ID = @id
          `;

          await this.pool.request()
            .input('id', record.ID)
            .query(deleteQuery);

          await this.logStorageOperation({
            operationType: 'PLACE',
            productId: data.article || data.productId,
            productName: data.name,
            prunitId: data.prunitId,
            fromLocationId: null,
            toLocationId: data.wrShk,
            quantity: data.quantity,
            expirationDate: data.expirationDate,
            conditionState: data.conditionState,
            executor: data.executor
          });

          return true;
        }

        const updateQuery = `
          UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
          SET Place_QNT = Place_QNT + @quantity,
              Update_Date = DATEADD(HOUR, 3, GETUTCDATE()),
              Executor = @executor,
              Condition_State = @conditionState,
              Expiration_Date = @expirationDate,
              reason = @reason,
              name_wr_shk = @nameWrShk
          WHERE ID = @id
        `;

        await this.pool.request()
          .input('id', record.ID)
          .input('quantity', data.quantity)
          .input('executor', data.executor)
          .input('conditionState', data.conditionState)
          .input('expirationDate', toDbExpirationDate(data.expirationDate))
          .input('reason', data.reason)
          .input('nameWrShk', locationName)
          .query(updateQuery);

        await this.logStorageOperation({
          operationType: 'PLACE',
          productId: data.article || data.productId,
          productName: data.name,
          prunitId: data.prunitId,
          fromLocationId: null,
          toLocationId: data.wrShk,
          quantity: data.quantity,
          expirationDate: data.expirationDate,
          conditionState: data.conditionState,
          executor: data.executor
        });

        return true;
      }

      // Если запись не найдена - создаем новую
      const id = await this.generateId();
      const insertQuery = `
        INSERT INTO [SPOe_rc].[dbo].[x_Storage_Full_Info]
        (ID, Name, Article, SHK, Product_QNT, Prunit_Name, Prunit_Id,
         WR_SHK, id_scklad, Expiration_Date, Start_Expiration_Date,
         End_Expiration_Date, Executor, Place_QNT, Condition_State, reason,
         Create_Date, Update_Date, name_wr_shk)
        VALUES
        (@id, @name, @article, @shk, @productQnt, @prunitName, @prunitId,
         @wrShk, @idScklad, @expirationDate, @startExpirationDate,
         @endExpirationDate, @executor, @placeQnt, @conditionState, @reason,
         DATEADD(HOUR, 3, GETUTCDATE()), DATEADD(HOUR, 3, GETUTCDATE()), @nameWrShk)
      `;

      await this.pool.request()
        .input('id', id)
        .input('name', data.name)
        .input('article', data.article)
        .input('shk', data.shk)
        .input('productQnt', data.productQnt !== undefined ? data.productQnt : data.quantity)
        .input('prunitName', prunitName)
        .input('prunitId', data.prunitId)
        .input('wrShk', data.wrShk)
        .input('idScklad', data.sklad_id || null)
        .input('expirationDate', toDbExpirationDate(data.expirationDate))
        .input('startExpirationDate', data.expirationDate)
        .input('endExpirationDate', data.expirationDate)
        .input('executor', data.executor)
        .input('placeQnt', data.quantity)
        .input('conditionState', data.conditionState)
        .input('reason', data.reason)
        .input('nameWrShk', locationName)
        .query(insertQuery);

      await this.logStorageOperation({
        operationType: 'PLACE',
        productId: data.article || data.productId,
        productName: data.name,
        prunitId: data.prunitId,
        fromLocationId: null,
        toLocationId: data.wrShk,
        quantity: data.quantity,
        expirationDate: data.expirationDate,
        conditionState: data.conditionState,
        executor: data.executor
      });

      return true;
    } catch (error) {
      logger.error('Ошибка при добавлении товара в буфер:', error);
      throw error;
    }
  }

  /**
   * Получение детальной информации о ячейке
   * @param {string} locationId - Штрих-код ячейки
   * @param {string} id_scklad - ID склада (опционально)
   * @returns {Promise<Object>} - Детальная информация о ячейке и товарах в ней
   */
  async getLocationDetails(locationId, id_scklad) {
    try {
      logger.info(`Получение детальной информации о ячейке: ${locationId}${id_scklad ? `, склад: ${id_scklad}` : ''}`);

      const cell = await this.resolveCell(locationId, id_scklad);

      // Агрегат без GROUP BY: SQL Server не принимает COUNT(DISTINCT) внутри OVER()
      const locationQuery = `
        SELECT
          MIN(WR_SHK) as locationId,
          MIN(id_scklad) as skladId,
          COUNT(*) as totalItems,
          ISNULL(SUM(TRY_CAST(product_qnt AS FLOAT)), 0) as totalQuantity,
          COUNT(DISTINCT article) as uniqueArticles
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE (
          WR_SHK = @locationId OR WR_SHK = @wrShk
          OR name_wr_shk = @locationId OR name_wr_shk = @cellName
        )
        ${id_scklad ? 'AND id_scklad = @id_scklad' : ''}
        AND Place_QNT > 0
        AND ISNULL(reason, N'') <> N'Занято ЕХ паллетом'
      `;

      const locationRequest = this.pool.request()
        .input('locationId', locationId)
        .input('wrShk', cell.shk)
        .input('cellName', cell.name);

      if (id_scklad) {
        locationRequest.input('id_scklad', id_scklad);
      }

      logger.info('SQL запрос для получения информации о ячейке:', locationQuery);
      const locationResult = await locationRequest.query(locationQuery);

      // Агрегат всегда возвращает одну строку, поэтому пустую ячейку определяем по количеству
      if (locationResult.recordset.length === 0 || locationResult.recordset[0].totalItems === 0) {
        logger.warn(`Ячейка ${locationId} не найдена или пуста`);
        return {
          locationId: cell.shk,
          locationName: cell.name,
          skladId: id_scklad || null,
          totalItems: 0,
          totalQuantity: 0,
          uniqueArticles: 0,
          items: []
        };
      }

      const locationInfo = locationResult.recordset[0];

      // Получаем список товаров в ячейке
      const items = await this.getLocationItems(locationId, id_scklad);

      // Группируем товары по артикулу для статистики
      const articleGroups = {};
      items.forEach(item => {
        if (!articleGroups[item.article]) {
          articleGroups[item.article] = {
            article: item.article,
            name: item.name,
            totalQuantity: 0,
            units: []
          };
        }

        articleGroups[item.article].totalQuantity += parseFloat(item.place_qnt) || 0;
        articleGroups[item.article].units.push({
          prunitId: item.prunit_id,
          prunitName: item.prunit_name,
          quantity: parseFloat(item.place_qnt) || 0,
          conditionState: item.condition_state,
          expirationDate: toApiExpiration(item.expiration_date)
        });
      });

      return {
        locationId: cell.shk || locationInfo.locationId,
        locationName: cell.name,
        skladId: locationInfo.skladId,
        totalItems: locationInfo.totalItems,
        totalQuantity: locationInfo.totalQuantity,
        uniqueArticles: locationInfo.uniqueArticles,
        items: items,
        articleGroups: Object.values(articleGroups)
      };
    } catch (error) {
      logger.error('Error in getLocationDetails:', error);
      throw error;
    }
  }

  /**
   * Получение детальной информации о товаре по артикулу
   * @param {string} article - Артикул товара
   * @returns {Promise<Object>} - Детальная информация о товаре и его размещении
   */
  async getArticleDetails(article) {
    try {
      logger.info(`Получение детальной информации о товаре по артикулу: ${article}`);

      // Получаем общую информацию о товаре
      const articleQuery = `
        SELECT
          article,
          name,
          shk,
          COUNT(DISTINCT wr_shk) as totalLocations,
          SUM(product_qnt) as totalQuantity,
          COUNT(DISTINCT prunit_id) as uniqueUnits
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE article = @article
        AND product_qnt > 0
        GROUP BY article, name, shk
      `;

      logger.info('SQL запрос для получения информации о товаре:', articleQuery);
      const articleResult = await this.pool.request()
        .input('article', article)
        .query(articleQuery);

      if (articleResult.recordset.length === 0) {
        logger.warn(`Товар с артикулом ${article} не найден`);
        return {
          article,
          totalLocations: 0,
          totalQuantity: 0,
          uniqueUnits: 0,
          locations: []
        };
      }

      const articleInfo = articleResult.recordset[0];

      // Получаем список ячеек, где хранится товар
      const locations = await this.getArticleLocations(article);

      // Группируем по ячейкам
      const locationGroups = {};
      locations.forEach(item => {
        const locationKey = `${item.wr_shk}_${item.id_scklad || 'null'}`;

        if (!locationGroups[locationKey]) {
          locationGroups[locationKey] = {
            locationId: item.wr_shk,
            skladId: item.id_scklad,
            totalQuantity: 0,
            units: []
          };
        }

        locationGroups[locationKey].totalQuantity += parseFloat(item.place_qnt) || 0;
        locationGroups[locationKey].units.push({
          prunitId: item.prunit_id,
          prunitName: item.prunit_name,
          quantity: parseFloat(item.place_qnt) || 0,
          conditionState: item.condition_state,
          expirationDate: toApiExpiration(item.expiration_date)
        });
      });

      // Группируем по единицам хранения
      const unitGroups = {};
      locations.forEach(item => {
        if (!unitGroups[item.prunit_id]) {
          unitGroups[item.prunit_id] = {
            prunitId: item.prunit_id,
            prunitName: item.prunit_name,
            totalQuantity: 0,
            locations: []
          };
        }

        unitGroups[item.prunit_id].totalQuantity += parseFloat(item.place_qnt) || 0;

        // Проверяем, есть ли уже такая ячейка в списке
        const existingLocation = unitGroups[item.prunit_id].locations.find(
          loc => loc.locationId === item.wr_shk && loc.skladId === item.id_scklad
        );

        if (existingLocation) {
          existingLocation.quantity += parseFloat(item.place_qnt) || 0;
        } else {
          unitGroups[item.prunit_id].locations.push({
            locationId: item.wr_shk,
            skladId: item.id_scklad,
            quantity: parseFloat(item.place_qnt) || 0,
            conditionState: item.condition_state
          });
        }
      });

      return {
        article: articleInfo.article,
        name: articleInfo.name,
        shk: articleInfo.shk,
        totalLocations: articleInfo.totalLocations,
        totalQuantity: articleInfo.totalQuantity,
        uniqueUnits: articleInfo.uniqueUnits,
        locations: locations,
        locationGroups: Object.values(locationGroups),
        unitGroups: Object.values(unitGroups)
      };
    } catch (error) {
      logger.error('Error in getArticleDetails:', error);
      throw error;
    }
  }

  /**
   * Создание записи инвентаризации
   * @param {Object} data - Данные инвентаризации
   * @returns {Promise<Object>} - Результат создания записи
   */
  async createInventoryRecord(data) {
    try {
      logger.info('Создание записи инвентаризации:', JSON.stringify(data));

      const query = `
        INSERT INTO [SPOe_rc].[dbo].[x_Storage_Inventory]
        (location_id, article, prunit_id, system_quantity, actual_quantity,
         difference, executor, inventory_date, status, notes, id_scklad)
        VALUES
        (@locationId, @article, @prunitId, @systemQuantity, @actualQuantity,
         @difference, @executor, DATEADD(HOUR, 3, GETUTCDATE()), @status, @notes, @idScklad)
      `;

      const result = await this.pool.request()
        .input('locationId', data.locationId)
        .input('article', data.article)
        .input('prunitId', data.prunitId)
        .input('systemQuantity', data.systemQuantity)
        .input('actualQuantity', data.actualQuantity)
        .input('difference', data.difference)
        .input('executor', data.executor)
        .input('status', data.status)
        .input('notes', data.notes || null)
        .input('idScklad', data.idScklad || null)
        .query(query);

      logger.info(`Запись инвентаризации создана. Затронуто строк: ${result.rowsAffected[0]}`);
      return result.rowsAffected[0] > 0;
    } catch (error) {
      logger.error('Ошибка при создании записи инвентаризации:', error);
      throw error;
    }
  }

  /**
   * Выполнение инвентаризации ячейки
   * @param {Object} data - Данные инвентаризации
   * @returns {Promise<Object>} - Результат инвентаризации
   */
  async performInventory(data) {
    try {
      const { locationId, items, executor, idScklad, updateQuantities } = data;

      logger.info(`Выполнение инвентаризации ячейки: ${locationId}${idScklad ? `, склад: ${idScklad}` : ''}`);
      logger.info(`Исполнитель: ${executor}, Обновлять количества: ${updateQuantities}`);

      // Получаем текущие данные о товарах в ячейке
      const currentItems = await this.getLocationItems(locationId, idScklad);

      if (currentItems.length === 0 && items.length === 0) {
        logger.info(`Ячейка ${locationId} пуста и в инвентаризации нет товаров`);
        return {
          locationId,
          idScklad,
          status: 'completed',
          message: 'Ячейка пуста и в инвентаризации нет товаров',
          inventoryResults: []
        };
      }

      // Создаем словарь текущих товаров для быстрого поиска
      const currentItemsMap = {};
      currentItems.forEach(item => {
        const key = `${item.article}_${item.prunit_id}`;
        currentItemsMap[key] = item;
      });

      // Обрабатываем каждый товар из инвентаризации
      const inventoryResults = [];
      const updatePromises = [];

      for (const item of items) {
        const key = `${item.article}_${item.prunitId}`;
        const currentItem = currentItemsMap[key];

        // Определяем системное количество (0, если товара нет в системе)
        const systemQuantity = currentItem ? parseFloat(currentItem.place_qnt) || 0 : 0;
        const actualQuantity = parseFloat(item.quantity) || 0;
        const difference = actualQuantity - systemQuantity;

        // Определяем статус инвентаризации
        let status = 'match'; // По умолчанию - совпадение
        if (difference > 0) {
          status = 'surplus'; // Излишек
        } else if (difference < 0) {
          status = 'shortage'; // Недостача
        } else if (!currentItem && actualQuantity === 0) {
          status = 'not_found'; // Товар не найден в системе и не обнаружен при инвентаризации
        }

        // Создаем запись инвентаризации
        const inventoryRecord = {
          locationId,
          article: item.article,
          prunitId: item.prunitId,
          systemQuantity,
          actualQuantity,
          difference,
          executor,
          status,
          notes: item.notes,
          idScklad
        };

        // Добавляем запись в результаты
        inventoryResults.push({
          article: item.article,
          name: currentItem ? currentItem.name : item.name || 'Неизвестный товар',
          prunitId: item.prunitId,
          prunitName: currentItem ? currentItem.prunit_name : this.getPrunitTypeText(item.prunitId).name,
          systemQuantity,
          actualQuantity,
          difference,
          status,
          notes: item.notes
        });

        // Создаем запись в таблице инвентаризации
        await this.createInventoryRecord(inventoryRecord);

        // Логируем операцию в общую историю складских операций, чтобы инвентаризация
        // была видна на странице "История операций" наравне с размещением/снятием
        if (difference !== 0) {
          await this.logStorageOperation({
            operationType: 'INVENTORY',
            productId: item.article,
            productName: currentItem ? currentItem.name : item.name,
            prunitId: item.prunitId,
            fromLocationId: locationId,
            toLocationId: locationId,
            quantity: actualQuantity,
            conditionState: currentItem ? currentItem.condition_state : item.conditionState,
            executor
          });
        }

        // Если нужно обновить количества и есть расхождения
        if (updateQuantities && difference !== 0) {
          if (currentItem) {
            // Товар существует - обновляем количество
            if (actualQuantity > 0) {
              // Обновляем количество
              const updateQuery = `
                UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
                SET Place_QNT = @actualQuantity,
                    Update_Date = DATEADD(HOUR, 3, GETUTCDATE()),
                    Executor = @executor
                WHERE article = @article
                AND Prunit_Id = @prunitId
                AND WR_SHK = @locationId
                AND (@idScklad IS NULL AND id_scklad IS NULL OR id_scklad = @idScklad)
              `;

              updatePromises.push(
                this.pool.request()
                  .input('article', item.article)
                  .input('prunitId', item.prunitId)
                  .input('locationId', locationId)
                  .input('actualQuantity', actualQuantity)
                  .input('executor', executor)
                  .input('idScklad', idScklad || null)
                  .query(updateQuery)
              );
            } else {
              // Если фактическое количество 0, устанавливаем place_qnt = 0
              const updateQuery = `
                UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
                SET Place_QNT = 0,
                    Update_Date = DATEADD(HOUR, 3, GETUTCDATE()),
                    Executor = @executor
                WHERE article = @article
                AND Prunit_Id = @prunitId
                AND WR_SHK = @locationId
                AND (@idScklad IS NULL AND id_scklad IS NULL OR id_scklad = @idScklad)
              `;

              updatePromises.push(
                this.pool.request()
                  .input('article', item.article)
                  .input('prunitId', item.prunitId)
                  .input('locationId', locationId)
                  .input('executor', executor)
                  .input('idScklad', idScklad || null)
                  .query(updateQuery)
              );
            }
          } else if (actualQuantity > 0) {
            // Товар не существует, но обнаружен при инвентаризации - создаем новую запись
            // Получаем максимальный ID из таблицы
            const getMaxIdQuery = `
              SELECT MAX(CAST(ID as INT)) as maxId
              FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
            `;

            const maxIdResult = await this.pool.request().query(getMaxIdQuery);
            const maxId = maxIdResult.recordset[0].maxId || 0;
            const newId = (maxId + 1).toString();

            // Определяем prunit_name из справочника
            const prunitInfo = this.prunitTypes[item.prunitId] || this.prunitTypes[0];
            const prunitName = prunitInfo.name;

            const insertQuery = `
              INSERT INTO [SPOe_rc].[dbo].[x_Storage_Full_Info]
              (ID, Name, Article, SHK, Product_QNT, Place_QNT, Prunit_Name, Prunit_Id,
               WR_SHK, id_scklad, Condition_State, Executor, Create_Date)
              VALUES
              (@newId, @name, @article, @shk, @quantity, @quantity, @prunitName, @prunitId,
               @wrShk, @idScklad, @conditionState, @executor, DATEADD(HOUR, 3, GETUTCDATE()))
            `;

            updatePromises.push(
              this.pool.request()
                .input('newId', newId)
                .input('name', item.name || 'Добавлено при инвентаризации')
                .input('article', item.article)
                .input('shk', item.shk || '')
                .input('quantity', actualQuantity)
                .input('prunitName', prunitName)
                .input('prunitId', item.prunitId)
                .input('wrShk', locationId)
                .input('idScklad', idScklad || null)
                .input('conditionState', item.conditionState || 'кондиция')
                .input('executor', executor)
                .query(insertQuery)
            );
          }
        }
      }

      // Проверяем товары, которые есть в системе, но не указаны в инвентаризации
      for (const currentItem of currentItems) {
        const key = `${currentItem.article}_${currentItem.prunit_id}`;
        const found = items.some(item => `${item.article}_${item.prunitId}` === key);

        if (!found) {
          // Товар есть в системе, но не указан в инвентаризации
          const systemQuantity = parseFloat(currentItem.place_qnt) || 0;

          // Создаем запись инвентаризации
          const inventoryRecord = {
            locationId,
            article: currentItem.article,
            prunitId: currentItem.prunit_id,
            systemQuantity,
            actualQuantity: 0, // Предполагаем, что товара нет, так как он не указан
            difference: -systemQuantity,
            executor,
            status: 'missing', // Товар не указан в инвентаризации
            notes: 'Товар не указан при инвентаризации',
            idScklad
          };

          // Добавляем запись в результаты
          inventoryResults.push({
            article: currentItem.article,
            name: currentItem.name,
            prunitId: currentItem.prunit_id,
            prunitName: currentItem.prunit_name,
            systemQuantity,
            actualQuantity: 0,
            difference: -systemQuantity,
            status: 'missing',
            notes: 'Товар не указан при инвентаризации'
          });

          // Создаем запись в таблице инвентаризации
          await this.createInventoryRecord(inventoryRecord);

          // Логируем операцию в общую историю складских операций
          if (systemQuantity !== 0) {
            await this.logStorageOperation({
              operationType: 'INVENTORY',
              productId: currentItem.article,
              productName: currentItem.name,
              prunitId: currentItem.prunit_id,
              fromLocationId: locationId,
              toLocationId: locationId,
              quantity: 0,
              conditionState: currentItem.condition_state,
              executor
            });
          }

          // Если нужно обновить количества
          if (updateQuantities) {
            // Устанавливаем place_qnt = 0
            const updateQuery = `
              UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
              SET Place_QNT = 0,
                  Update_Date = DATEADD(HOUR, 3, GETUTCDATE()),
                  Executor = @executor
              WHERE article = @article
              AND Prunit_Id = @prunitId
              AND WR_SHK = @locationId
              AND (@idScklad IS NULL AND id_scklad IS NULL OR id_scklad = @idScklad)
            `;

            updatePromises.push(
              this.pool.request()
                .input('article', currentItem.article)
                .input('prunitId', currentItem.prunit_id)
                .input('locationId', locationId)
                .input('executor', executor)
                .input('idScklad', idScklad || null)
                .query(updateQuery)
            );
          }
        }
      }

      // Выполняем все обновления
      if (updatePromises.length > 0) {
        await Promise.all(updatePromises);
      }

      // Определяем общий статус инвентаризации
      let overallStatus = 'match';
      if (inventoryResults.some(r => r.status === 'surplus' || r.status === 'shortage' || r.status === 'missing')) {
        overallStatus = 'discrepancy';
      }

      return {
        locationId,
        idScklad,
        status: overallStatus,
        message: overallStatus === 'match' ? 'Инвентаризация завершена без расхождений' : 'Инвентаризация завершена с расхождениями',
        inventoryResults
      };
    } catch (error) {
      logger.error('Ошибка при выполнении инвентаризации:', error);
      throw error;
    }
  }

  /**
   * Получение истории инвентаризаций
   * @param {Object} params - Параметры запроса
   * @returns {Promise<Array>} - История инвентаризаций
   */
  async getInventoryHistory(params = {}) {
    try {
      const { locationId, article, startDate, endDate, executor, status, limit } = params;

      logger.info('Получение истории инвентаризаций с параметрами:', JSON.stringify(params));

      let query = `
        SELECT
          i.id,
          i.location_id,
          i.article,
          i.prunit_id,
          i.system_quantity,
          i.actual_quantity,
          i.difference,
          i.executor,
          i.inventory_date,
          i.status,
          i.notes,
          i.id_scklad,
          p.name as product_name,
          p.prunit_name
        FROM [SPOe_rc].[dbo].[x_Storage_Inventory] i
        LEFT JOIN [SPOe_rc].[dbo].[x_Storage_Full_Info] p
          ON i.article = p.article AND i.prunit_id = p.prunit_id
        WHERE 1=1
      `;

      const request = this.pool.request();

      // Добавляем фильтры
      if (locationId) {
        query += ` AND i.location_id = @locationId`;
        request.input('locationId', locationId);
      }

      if (article) {
        query += ` AND i.article = @article`;
        request.input('article', article);
      }

      if (startDate) {
        query += ` AND i.inventory_date >= @startDate`;
        request.input('startDate', new Date(startDate));
      }

      if (endDate) {
        query += ` AND i.inventory_date <= @endDate`;
        request.input('endDate', new Date(endDate));
      }

      if (executor) {
        query += ` AND i.executor = @executor`;
        request.input('executor', executor);
      }

      if (status) {
        query += ` AND i.status = @status`;
        request.input('status', status);
      }

      // Сортировка по дате (сначала новые)
      query += ` ORDER BY i.inventory_date DESC`;

      // Ограничение количества записей
      if (limit) {
        query += ` OFFSET 0 ROWS FETCH NEXT @limit ROWS ONLY`;
        request.input('limit', limit);
      }

      logger.info('SQL запрос для получения истории инвентаризаций:', query);
      const result = await request.query(query);
      logger.info(`Получено записей: ${result.recordset.length}`);

      return result.recordset;
    } catch (error) {
      logger.error('Ошибка при получении истории инвентаризаций:', error);
      throw error;
    }
  }

  /**
   * Перемещение товара между ячейками (версия 2)
   * @param {Object} params - Параметры перемещения
   * @returns {Promise<Object>} - Результат перемещения
   */
  async moveItemBetweenLocationsV2(params) {
    try {
      const {
        productId,
        sourceLocationId,
        targetLocationId,
        targetWrShk,
        prunitId,
        quantity,
        conditionState,
        expirationDate,
        executor,
        productQnt,
        isFullMove,
        id_sklad,
        reason
      } = params;

      // Используем targetWrShk, если он указан, иначе используем targetLocationId
      const actualTargetWrShk = targetWrShk || targetLocationId;

      // Проверяем, что исходная и целевая ячейки не совпадают
      if (sourceLocationId === actualTargetWrShk) {
        return {
          error: 'same_location',
          msg: 'Исходная и целевая ячейки не могут совпадать'
        };
      }

      // Проверяем обязательные параметры
      if (!productId || !sourceLocationId || !actualTargetWrShk || !prunitId || !executor) {
        return {
          error: 'missing_params',
          msg: 'Не указаны обязательные параметры для перемещения'
        };
      }

      // Проверяем существование целевой ячейки в x_Storage_Scklads
      const checkLocationQuery = `
        SELECT name
        FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
        WHERE shk = @wrShk
        AND (@idScklad IS NULL OR wr_house = @idScklad)
      `;

      const locationResult = await this.pool.request()
        .input('wrShk', actualTargetWrShk)
        .input('idScklad', id_sklad)
        .query(checkLocationQuery);

      if (locationResult.recordset.length === 0) {
        return {
          error: 'invalid_location',
          msg: 'Указанная целевая ячейка не найдена в справочнике складов'
        };
      }

      const locationName = locationResult.recordset[0].name;

      // Получаем информацию о товаре в исходной ячейке
      const sourceQuery = `
        SELECT * FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE Article = @productId
        AND Prunit_Id = @prunitId
        AND WR_SHK = @sourceLocationId
        AND ((@idScklad IS NULL AND id_scklad IS NULL) OR id_scklad = @idScklad)
      `;

      const sourceResult = await this.pool.request()
        .input('productId', productId)
        .input('prunitId', prunitId)
        .input('sourceLocationId', sourceLocationId)
        .input('idScklad', id_sklad)
        .query(sourceQuery);

      if (sourceResult.recordset.length === 0) {
        return {
          error: 'not_found',
          msg: 'Товар не найден в исходной ячейке'
        };
      }

      const sourceItem = sourceResult.recordset[0];
      const sourceQuantity = parseFloat(sourceItem.Place_QNT) || 0;
      const requestedQuantity = parseFloat(quantity) || 0;
      const sourceProductQnt = parseFloat(sourceItem.Product_QNT) || 0;

      // Проверяем, что запрошенное количество кратно количеству в упаковке
      if (requestedQuantity % sourceProductQnt !== 0) {
        return {
          error: 'invalid_quantity_multiple',
          msg: `Количество должно быть кратно ${sourceProductQnt} (количество в упаковке)`,
          productQnt: sourceProductQnt,
          requestedQuantity: requestedQuantity
        };
      }

      // Проверяем, что запрошенное количество не превышает доступное
      if (sourceQuantity < requestedQuantity) {
        return {
          error: 'insufficient_quantity',
          available: sourceQuantity,
          msg: `Недостаточное количество товара. Доступно: ${sourceQuantity}, запрошено: ${requestedQuantity}`,
          productQnt: sourceProductQnt
        };
      }

      // Проверяем, есть ли товар с такими же параметрами в целевой ячейке
      const targetQuery = `
        SELECT * FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE Article = @productId
        AND Prunit_Id = @prunitId
        AND WR_SHK = @targetLocationId
        AND ((@idScklad IS NULL AND id_scklad IS NULL) OR id_scklad = @idScklad)
      `;

      const targetResult = await this.pool.request()
        .input('productId', productId)
        .input('prunitId', prunitId)
        .input('targetLocationId', actualTargetWrShk)
        .input('idScklad', id_sklad || sourceItem.id_scklad)
        .query(targetQuery);

      // Начинаем транзакцию
      const transaction = new sql.Transaction(this.pool);
      await transaction.begin();

      try {
        // Обновляем количество в исходной ячейке
        const newSourceQuantity = sourceQuantity - requestedQuantity;
        
        if (newSourceQuantity <= 0) {
          // Если количество стало 0 или меньше, удаляем запись
          const deleteSourceQuery = `
            DELETE FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
            WHERE ID = @id
          `;

          await new sql.Request(transaction)
            .input('id', sourceItem.ID)
            .query(deleteSourceQuery);
        } else {
          // Иначе обновляем количество
        const updateSourceQuery = `
          UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
          SET Place_QNT = @newQuantity,
              Update_Date = DATEADD(HOUR, 3, GETUTCDATE()),
              Executor = @executor
          WHERE ID = @id
        `;

        await new sql.Request(transaction)
          .input('newQuantity', newSourceQuantity)
          .input('executor', executor)
          .input('id', sourceItem.ID)
          .query(updateSourceQuery);
        }

        let targetItem;
        let isNewRecord = false;

        if (targetResult.recordset.length > 0) {
          // Товар с такими параметрами уже есть в целевой ячейке - обновляем количество
          targetItem = targetResult.recordset[0];
          const targetQuantity = parseFloat(targetItem.Place_QNT) || 0;
          const newTargetQuantity = targetQuantity + requestedQuantity;

          const updateTargetQuery = `
            UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
            SET Place_QNT = @newQuantity,
                Product_QNT = @productQnt,
                Update_Date = DATEADD(HOUR, 3, GETUTCDATE()),
                Executor = @executor,
                name_wr_shk = @nameWrShk,
                reason = @reason
            WHERE ID = @id
          `;

          await new sql.Request(transaction)
            .input('newQuantity', newTargetQuantity)
            .input('productQnt', sourceProductQnt)  // Use sourceProductQnt instead of productQnt
            .input('reason', reason)
            .input('executor', executor)
            .input('id', targetItem.ID)
            .input('nameWrShk', locationName)
            .query(updateTargetQuery);
        } else {
          // Товара с такими параметрами нет в целевой ячейке - создаем новую запись
          isNewRecord = true;

          // Получаем максимальный ID из таблицы
          const getMaxIdQuery = `
            SELECT MAX(CAST(ID as INT)) as maxId
            FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
          `;

          const maxIdResult = await new sql.Request(transaction).query(getMaxIdQuery);
          const maxId = maxIdResult.recordset[0].maxId || 0;
          const newId = (maxId + 1).toString();

          // Удалено определение useConditionState и useExpirationDate

          const insertTargetQuery = `
            INSERT INTO [SPOe_rc].[dbo].[x_Storage_Full_Info]
            (ID, Name, Article, SHK, Product_QNT, Place_QNT, Prunit_Name, Prunit_Id,
             WR_SHK, id_scklad, Condition_State, Expiration_Date, Executor, Create_Date,
             name_wr_shk, reason)
            VALUES
            (@newId, @name, @article, @shk, @productQnt, @quantity, @prunitName, @prunitId,
             @wrShk, @idScklad, @conditionState, @expirationDate, @executor, DATEADD(HOUR, 3, GETUTCDATE()),
             @nameWrShk, @reason)
          `;

          await new sql.Request(transaction)
            .input('newId', newId)
            .input('name', sourceItem.Name)
            .input('article', productId)
            .input('shk', sourceItem.SHK)
            .input('quantity', requestedQuantity)
            .input('productQnt', productQnt)
            .input('prunitName', sourceItem.Prunit_Name)
            .input('prunitId', prunitId)
            .input('reason', reason)
            .input('wrShk', actualTargetWrShk)
            .input('idScklad', id_sklad || sourceItem.id_scklad)
            .input('conditionState', conditionState || sourceItem.Condition_State)
            .input('expirationDate', toDbExpirationDate(expirationDate || sourceItem.Expiration_Date))
            .input('executor', executor)
            .input('nameWrShk', locationName)
            .query(insertTargetQuery);

          targetItem = {
            ID: newId,
            Name: sourceItem.Name,
            Article: productId,
            SHK: sourceItem.SHK,
            reason: reason,
            Product_QNT: productQnt,
            Place_QNT: requestedQuantity,
            Prunit_Name: sourceItem.Prunit_Name,
            Prunit_Id: prunitId,
            WR_SHK: actualTargetWrShk,
            id_scklad: id_sklad || sourceItem.id_scklad,
            Condition_State: conditionState || sourceItem.Condition_State,
            Expiration_Date: expirationDate || sourceItem.Expiration_Date,
            Executor: executor
          };
        }

        // Завершаем транзакцию
        await transaction.commit();

        // Пишем историю перемещения после успешного commit
        await this.logStorageOperation({
          operationType: 'MOVE',
          productId: productId,
          productName: sourceItem.Name,
          prunitId: prunitId,
          fromLocationId: sourceLocationId,
          toLocationId: actualTargetWrShk,
          quantity: requestedQuantity,
          expirationDate: expirationDate || sourceItem.Expiration_Date,
          conditionState: conditionState || sourceItem.Condition_State,
          executor: executor
        });

        return {
          success: true,
          sourceItem: {
            id: sourceItem.ID,
            name: sourceItem.Name,
            article: sourceItem.Article,
            shk: sourceItem.SHK,
            previousQuantity: sourceQuantity,
            newQuantity: newSourceQuantity,
            reason: reason,
            prunitId: sourceItem.Prunit_Id,
            prunitName: sourceItem.Prunit_Name,
            executor: executor
          },
          targetItem: {
            id: targetItem.ID,
            name: targetItem.Name,
            article: targetItem.Article,
            shk: targetItem.SHK,
            reason: reason,
            previousQuantity: isNewRecord ? 0 : parseFloat(targetItem.Place_QNT) || 0,
            newQuantity: isNewRecord ? requestedQuantity : (parseFloat(targetItem.Place_QNT) || 0) + requestedQuantity,
            prunitId: targetItem.Prunit_Id,
            prunitName: targetItem.Prunit_Name,
            isNewRecord,
            executor: executor
          },
          conditionState: targetItem.Condition_State,
          expirationDate: toApiExpiration(targetItem.Expiration_Date),
          isFullMove: isFullMove
        };
      } catch (error) {
        // В случае ошибки откатываем транзакцию
        await transaction.rollback();
        throw error;
      }
    } catch (error) {
      logger.error('Ошибка при перемещении товара:', error);
      throw error;
    }
  }

  /**
   * Получение информации о товаре по артикулу или ШК с фильтрацией по id_sklad
   * @param {Object} params - Параметры запроса
   * @param {string} params.article - Артикул товара (опционально)
   * @param {string} params.shk - Штрих-код товара (опционально)
   * @param {string} params.id_sklad - ID склада (опционально)
   * @returns {Promise<Array>} - Массив записей о товаре
   */
  async getArticleInfoBySklad(params) {
    try {
      const { article, shk, id_sklad } = params;

      // Проверяем, что указан хотя бы один параметр для поиска
      if (!article && !shk) {
        return {
          error: 'missing_params',
          msg: 'Необходимо указать артикул или штрих-код товара'
        };
      }

      let query = `
        SELECT *
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE 1=1
      `;

      const request = this.pool.request();

      // Добавляем условия поиска
      if (article) {
        query += ` AND Article = @article`;
        request.input('article', article);
      }

      if (shk) {
        query += ` AND SHK = @shk`;
        request.input('shk', shk);
      }

      // Добавляем фильтрацию по id_sklad, если указан
      if (id_sklad) {
        query += ` AND id_scklad = @id_sklad`;
        request.input('id_sklad', id_sklad);
      }

      // Сортировка по ячейке и дате
      query += ` ORDER BY WR_SHK, Create_Date DESC`;

      const result = await request.query(query);

      // Строковые поля отдаём без null (у товаров без ШК SHK IS NULL) —
      // иначе разбор ответа на мобильном клиенте падает и товар «пропадает».
      return result.recordset.map(item => ({
        id: item.ID,
        name: item.Name ?? '',
        article: item.Article ?? '',
        shk: item.SHK ?? '',
        productQnt: parseFloat(item.Product_QNT) || 0,
        placeQnt: parseFloat(item.Place_QNT) || 0,
        prunitId: item.Prunit_Id,
        prunitName: item.Prunit_Name ?? '',
        wrShk: item.WR_SHK ?? '',
        idScklad: item.id_scklad,
        conditionState: item.Condition_State ?? '',
        expirationDate: toApiExpiration(item.Expiration_Date),
        createDate: sqlDateTimeToMskIso(item.Create_Date),
        updateDate: sqlDateTimeToMskIso(item.Update_Date),
        executor: item.Executor ?? '',
        name_wr_shk: item.name_wr_shk ?? '',
        reason: item.reason ?? ''
      }));
    } catch (error) {
      throw error;
    }
  }

  /**
   * Получение списка пустых ячеек
   * @param {Object} params - Параметры запроса
   * @param {string} params.id_sklad - ID склада (WR_House) для фильтрации (опционально)
   * @returns {Promise<Array>} - Массив пустых ячеек
   */
  async getEmptyCells(params = {}) {
    try {
      const { id_sklad } = params;

      let query = `
        SELECT s.[ID], s.[Name], s.[SHK], s.[WR_House]
        FROM [SPOe_rc].[dbo].[x_Storage_Scklads] s
        WHERE NOT EXISTS (
          SELECT 1
          FROM [SPOe_rc].[dbo].[x_Storage_Full_Info] i
          WHERE i.WR_SHK = s.SHK
          AND i.Place_QNT > 0
        )
      `;

      // Добавляем фильтрацию по WR_House, если указан id_sklad
      if (id_sklad) {
        query += ` AND s.[WR_House] = @id_sklad`;
      }

      query += ` ORDER BY s.[WR_House], s.[Name]`;

      const request = this.pool.request();

      if (id_sklad) {
        request.input('id_sklad', id_sklad);
      }

      const result = await request.query(query);

      return result.recordset.map(item => ({
        id: item.ID,
        name: item.Name,
        shk: item.SHK,
        wrHouse: item.WR_House
      }));
    } catch (error) {
      throw error;
    }
  }

  /**
   * Найти N ячеек, следующих по имени за ячейкой wrShk в том же WR_House.
   * Используется для многоадресного размещения ЕХ паллет.
   */
  async getAdjacentCells(wrShk, count, skladId) {
    try {
      const findCurrentQuery = `
        SELECT [Name], [WR_House]
        FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
        WHERE [SHK] = @wrShk
          AND (@skladId IS NULL OR [WR_House] = @skladId)
      `;
      const currentResult = await this.pool.request()
        .input('wrShk', wrShk)
        .input('skladId', skladId || null)
        .query(findCurrentQuery);

      if (currentResult.recordset.length === 0) {
        return [];
      }

      const { Name: currentName, WR_House: wrHouse } = currentResult.recordset[0];

      const adjacentQuery = `
        SELECT TOP (@count) [ID], [Name], [SHK], [WR_House]
        FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
        WHERE [WR_House] = @wrHouse
          AND [Name] > @currentName
        ORDER BY [Name]
      `;
      const adjacentResult = await this.pool.request()
        .input('count', sql.Int, count)
        .input('wrHouse', wrHouse)
        .input('currentName', currentName)
        .query(adjacentQuery);

      return adjacentResult.recordset.map(r => ({
        id: r.ID,
        name: r.Name,
        shk: r.SHK,
        wrHouse: r.WR_House
      }));
    } catch (error) {
      logger.error('Ошибка при поиске соседних ячеек:', error);
      throw error;
    }
  }

  /**
   * Создать запись-заглушку "Занято ЕХ паллетом" в x_Storage_Full_Info.
   * Place_QNT=1 гарантирует, что ячейка не попадёт в список пустых.
   */
  async addOccupancyRecord(data) {
    try {
      const { wrShk, skladId, name, article, shk, executor, expirationDate } = data;

      const locationResult = await this.pool.request()
        .input('wrShk', wrShk)
        .input('skladId', skladId || null)
        .query(`
          SELECT [Name]
          FROM [SPOe_rc].[dbo].[x_Storage_Scklads]
          WHERE [SHK] = @wrShk
            AND (@skladId IS NULL OR [WR_House] = @skladId)
        `);
      const locationName = locationResult.recordset[0]?.Name || wrShk;

      // Если запись-заглушка уже существует — не дублируем
      const existsResult = await this.pool.request()
        .input('wrShk', wrShk)
        .input('skladId', skladId || null)
        .query(`
          SELECT 1 FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
          WHERE WR_SHK = @wrShk
            AND reason = N'Занято ЕХ паллетом'
            AND (@skladId IS NULL AND id_scklad IS NULL OR id_scklad = @skladId)
            AND Place_QNT > 0
        `);
      if (existsResult.recordset.length > 0) {
        return true;
      }

      const id = await this.generateId();
      await this.pool.request()
        .input('id', id)
        .input('name', name || 'Занято ЕХ паллетом')
        .input('article', article || '')
        .input('shk', shk || '')
        .input('wrShk', wrShk)
        .input('idScklad', skladId || null)
        .input('expirationDate', toDbExpirationDate(expirationDate))
        .input('isoExpirationDate', expirationDate || null)
        .input('executor', executor)
        .input('nameWrShk', locationName)
        .query(`
          INSERT INTO [SPOe_rc].[dbo].[x_Storage_Full_Info]
          (ID, Name, Article, SHK, Product_QNT, Prunit_Name, Prunit_Id,
           WR_SHK, id_scklad, Expiration_Date, Start_Expiration_Date,
           End_Expiration_Date, Executor, Place_QNT, Condition_State, reason,
           Create_Date, Update_Date, name_wr_shk)
          VALUES
          (@id, @name, @article, @shk, 0, N'ЕХ', 11,
           @wrShk, @idScklad, @expirationDate, @isoExpirationDate,
           @isoExpirationDate, @executor, 1, N'кондиция', N'Занято ЕХ паллетом',
           DATEADD(HOUR, 3, GETUTCDATE()), DATEADD(HOUR, 3, GETUTCDATE()), @nameWrShk)
        `);
      return true;
    } catch (error) {
      logger.error('Ошибка при создании записи-заглушки:', error);
      throw error;
    }
  }

  /**
   * Получение всей информации из таблицы x_Storage_Full_Info
   * @param {Object} params - Параметры запроса
   * @param {number} params.limit - Ограничение количества записей (опционально)
   * @param {number} params.offset - Смещение для пагинации (опционально)
   * @param {string} params.id_sklad - ID склада для фильтрации (опционально)
   * @returns {Promise<Object>} - Объект с данными и общим количеством записей
   */
  async getAllStorageInfo(params = {}) {
    try {
      const { limit = 100000, offset = 0, id_sklad, includeZero = false } = params;

      // Строим базовый запрос
      let countQuery = `
        SELECT COUNT(*) as total
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE 1=1
      `;

      // Только поля, которые маппятся ниже: меньше данных по сети и из БД, чем SELECT *
      let dataQuery = `
        SELECT ID, Name, Article, SHK, Product_QNT, Place_QNT, Prunit_Id, Prunit_Name,
               WR_SHK, id_scklad, Condition_State, Expiration_Date, Create_Date, Update_Date,
               Executor, reason, name_wr_shk
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE 1=1
      `;

      // Фильтры для обоих запросов (COUNT и выборка) — свои объекты запроса,
      // mssql не даёт использовать один Request для двух параллельных запросов
      const buildRequest = () => {
        const req = this.pool.request();
        if (id_sklad) req.input('id_sklad', id_sklad);
        return req;
      };

      // Добавляем фильтрацию по id_sklad, если указан
      if (id_sklad) {
        countQuery += ` AND id_scklad = @id_sklad`;
        dataQuery += ` AND id_scklad = @id_sklad`;
      }

      // Скрываем ячейки, обнулённые инвентаризацией (Place_QNT = 0), если явно не запрошено иное
      if (!includeZero) {
        countQuery += ` AND Place_QNT > 0`;
        dataQuery += ` AND Place_QNT > 0`;
      }

      // Добавляем сортировку и пагинацию
      dataQuery += `
        ORDER BY ID
        OFFSET @offset ROWS
        FETCH NEXT @limit ROWS ONLY
      `;

      const countRequest = buildRequest();
      const dataRequest = buildRequest();
      dataRequest.input('offset', offset);
      dataRequest.input('limit', limit);

      // Счетчик и данные идут параллельно: ответ быстрее на время COUNT
      const [countResult, dataResult] = await Promise.all([
        countRequest.query(countQuery),
        dataRequest.query(dataQuery),
      ]);
      const total = countResult.recordset[0].total;

      return {
        items: dataResult.recordset.map(item => ({
          id: item.ID,
          name: item.Name,
          article: item.Article,
          shk: item.SHK,
          productQnt: parseFloat(item.Product_QNT) || 0,
          placeQnt: parseFloat(item.Place_QNT) || 0,
          prunitId: item.Prunit_Id,
          prunitName: item.Prunit_Name,
          wrShk: item.WR_SHK,
          idScklad: item.id_scklad,
          conditionState: item.Condition_State,
          expirationDate: toApiExpiration(item.Expiration_Date),
          createDate: sqlDateTimeToMskIso(item.Create_Date),
          updateDate: sqlDateTimeToMskIso(item.Update_Date),
          executor: item.Executor,
          reason: item.reason,
          name_wr_shk: item.name_wr_shk
        })),
        total,
        limit,
        offset
      };
    } catch (error) {
      throw error;
    }
  }

  /**
   * Получение записи из x_Storage_Full_Info по ID
   * @param {string} id - ID записи
   * @returns {Promise<Object>} - Запись из базы данных
   */
  async getStorageRecordById(id) {
    try {
      const query = `
        SELECT *
        FROM [SPOe_rc].[dbo].[x_Storage_Full_Info]
        WHERE ID = @id
      `;

      const result = await this.pool.request()
        .input('id', id)
        .query(query);

      return result.recordset[0];
    } catch (error) {
      logger.error('Ошибка при получении записи по ID:', error);
      throw error;
    }
  }

  /**
   * Обновление записи в x_Storage_Full_Info
   * @param {Object} data - Данные для обновления
   * @returns {Promise<boolean>} - Результат обновления
   */
  async updateStorageRecord(data) {
    try {
      let updateFields = [];
      const request = this.pool.request();

      // Формируем список обновляемых полей
      if (data.place_qnt !== undefined) {
        updateFields.push('Place_QNT = @placeQnt');
        request.input('placeQnt', data.place_qnt);
      }
      if (data.expiration_date !== undefined) {
        updateFields.push('Expiration_Date = @expirationDate');
        request.input('expirationDate', sql.VarChar(10), toDbExpirationDate(data.expiration_date));
      }
      if (data.condition_state !== undefined) {
        updateFields.push('Condition_State = @conditionState');
        request.input('conditionState', data.condition_state);
      }
      if (data.reason !== undefined) {
        updateFields.push('reason = @reason');
        request.input('reason', data.reason);
      }
      if (data.update_date) {
        updateFields.push('Update_Date = @updateDate');
        request.input('updateDate', data.update_date);
      }

      if (updateFields.length === 0) {
        return true; // Нечего обновлять
      }

      const query = `
        UPDATE [SPOe_rc].[dbo].[x_Storage_Full_Info]
        SET ${updateFields.join(', ')}
        WHERE ID = @id
      `;

      request.input('id', data.id);
      const result = await request.query(query);

      return result.rowsAffected[0] > 0;
    } catch (error) {
      logger.error('Ошибка при обновлении записи:', error);
      throw error;
    }
  }
}

module.exports = StorageRepository;
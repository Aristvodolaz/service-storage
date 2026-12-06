const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const pad = (n) => String(n).padStart(2, '0');

/** Собирает yyyy-MM-dd и проверяет, что такая дата существует (31.02 не пропускаем). */
function toIsoDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

/**
 * Приводит срок годности к единому виду yyyy-MM-dd (например 2999-01-01).
 * Понимает: yyyy-MM-dd, yyyy-MM-ddTHH:mm..., dd.MM.yyyy, нативный вывод SQL Server
 * «Jan  1 2999 12:00AM» и Date. Возвращает null, если дату разобрать нельзя.
 * Время и часовой пояс не переносим: дата берётся как записана (иначе полночь MSK уходит на день назад).
 */
function normalizeExpirationDate(value) {
  if (value === null || value === undefined || value === '') return null;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return toIsoDate(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }

  const text = String(value).trim();

  let m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(text);
  if (m) return toIsoDate(+m[1], +m[2], +m[3]);

  m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text);
  if (m) return toIsoDate(+m[3], +m[2], +m[1]);

  m = /^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})\s+\d{1,2}:\d{2}\s*(AM|PM)$/i.exec(text);
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    return month ? toIsoDate(+m[3], month, +m[2]) : null;
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return toIsoDate(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
}

/**
 * Значение для записи в Expiration_Date (nvarchar): dd.MM.yyyy, например 01.01.2999.
 * Вход любой, который понимает normalizeExpirationDate. Возвращает null, если дату не разобрать.
 */
function toDbExpirationDate(value) {
  const iso = normalizeExpirationDate(value);
  if (!iso) return null;
  const [year, month, day] = iso.split('-');
  return `${day}.${month}.${year}`;
}

/** Значение из БД (dd.MM.yyyy) или любой другой формат → yyyy-MM-dd для API и мобильного приложения. */
const fromDbExpirationDate = normalizeExpirationDate;

module.exports = { normalizeExpirationDate, toDbExpirationDate, fromDbExpirationDate };

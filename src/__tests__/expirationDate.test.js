const { normalizeExpirationDate } = require('../utils/expirationDate');

describe('normalizeExpirationDate', () => {
  test.each([
    ['2999-01-01', '2999-01-01'],
    ['2999-01-01T00:00:00.000Z', '2999-01-01'],
    ['01.01.2999', '2999-01-01'],
    ['31.12.2025', '2025-12-31'],
    ['Jan  1 2999 12:00AM', '2999-01-01'],
    ['Jan 1 2999 12:00AM', '2999-01-01'],
    ['Dec 31 2025 12:00AM', '2025-12-31'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeExpirationDate(input)).toBe(expected);
  });

  test('полночь по локальному времени не сдвигается на день назад', () => {
    expect(normalizeExpirationDate(new Date(2999, 0, 1))).toBe('2999-01-01');
  });

  test.each([null, undefined, '', 'абв', '31.02.2025', '2025-02-30', 'Foo 1 2999 12:00AM'])(
    'отклоняет %p',
    (input) => {
      expect(normalizeExpirationDate(input)).toBeNull();
    }
  );
});

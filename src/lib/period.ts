export const MONTH_NAMES = [
  'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
  'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'
];

export function getYearMonth(
  dateValue: string | undefined,
  fallbackYear: number,
  fallbackMonth: number
): { year: number; month: number } {
  const match = dateValue?.match(/^(\d{4})-(\d{1,2})/);
  if (!match) return { year: fallbackYear, month: fallbackMonth };

  const year = Number(match[1]);
  const month = Number(match[2]);
  return month >= 1 && month <= 12
    ? { year, month }
    : { year: fallbackYear, month: fallbackMonth };
}

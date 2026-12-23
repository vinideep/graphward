const DAY = 86_400_000;

export const toDay = date => Date.parse(`${date}T00:00:00Z`) / DAY;
export const fromDay = day => new Date(day * DAY).toISOString().slice(0, 10);

/** The anchor plus some months; a day the month does not have becomes its last day. */
function monthsAfter(anchor, months) {
  const [year, month, day] = anchor.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, lastDay))).toISOString().slice(0, 10);
}

/** The start (included) and end (excluded) of billing period `index`, always counted from the anchor. */
export function periodAt(anchor, index, interval = 'month') {
  const months = interval === 'year' ? 12 : 1;
  return { start: monthsAfter(anchor, index * months), end: monthsAfter(anchor, (index + 1) * months) };
}

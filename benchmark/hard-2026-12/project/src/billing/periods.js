const DAY = 86_400_000;

export const toDay = date => Date.parse(`${date}T00:00:00Z`) / DAY;
export const fromDay = day => new Date(day * DAY).toISOString().slice(0, 10);

/** The start (included) and end (excluded) of billing period `index`, counted from the anchor date. */
export function periodAt(anchor, index) {
  const start = new Date(`${anchor}T00:00:00Z`);
  const monthsLater = months => {
    const date = new Date(start);
    date.setUTCMonth(date.getUTCMonth() + months);
    return date.toISOString().slice(0, 10);
  };
  return { start: monthsLater(index), end: monthsLater(index + 1) };
}

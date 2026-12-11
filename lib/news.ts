export const newsTones = {
  good: "Хорошая новость",
  info: "Информация",
  warn: "Внимание",
  bad: "Проблема",
} as const;

export type NewsSeverity = keyof typeof newsTones;
export type NewsRestaurant = { id: string; name: string };

export const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const dayMs = 86_400_000;
const moscowOffsetMs = 3_600_000 * 3;

export function moscowDate(now = new Date()) {
  return new Date(now.getTime() + moscowOffsetMs).toISOString().slice(0, 10);
}

export function shiftDate(date: string, days: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * dayMs)
    .toISOString().slice(0, 10);
}

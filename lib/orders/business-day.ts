const londonDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const londonHour = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  hourCycle: "h23",
});

export function londonDay(at = new Date()): string {
  const parts = londonDate.formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function londonMidnightIso(at = new Date()): string {
  const utcMidnight = Date.parse(`${londonDay(at)}T00:00:00Z`);
  // UK clock changes happen at 01:00 UTC. At 00:00 UTC the London hour
  // still gives the offset at local midnight, even on a transition day.
  const hoursAhead = Number(londonHour.format(utcMidnight));
  return new Date(utcMidnight - hoursAhead * 3_600_000).toISOString();
}

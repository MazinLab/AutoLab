/** datetime-local text for an ISO instant, built from local date parts so
 * it stays right across a daylight saving change; "" when unparseable. */
export function toDatetimeLocal(value: unknown): string {
  if (typeof value !== "string" || !value) {
    return "";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return "";
  }
  const pad = (part: number) => String(part).padStart(2, "0");
  return (
    `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-` +
    `${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  );
}

export function datetimeLocalNow(): string {
  return toDatetimeLocal(new Date().toISOString());
}

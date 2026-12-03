/**
 * The canonical IANA name of a time zone (for example `America/Mexico_City`
 * for `america/mexico_city`). Throws a RangeError for an unknown name.
 */
export function canonicalTimeZone(timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions()
    .timeZone;
}

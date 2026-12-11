/**
 * k6 is Go runtime. Intl is not supported. The toolkit uses `Intl.DateTimeFormat`.
 *
 */

type DateTimeFormatPart = { type: string; value: string };

/** Formats a date in UTC as `MM/DD/YYYY`, as `Intl.DateTimeFormat("en-US")` does with 2-digit months and days. */
class DateTimeFormat {
  formatToParts(date: Date | number = Date.now()): DateTimeFormatPart[] {
    const [year, month, day] = new Date(date)
      .toISOString()
      .slice(0, 10)
      .split("-");

    return [
      { type: "month", value: month },
      { type: "literal", value: "/" },
      { type: "day", value: day },
      { type: "literal", value: "/" },
      { type: "year", value: year },
    ];
  }

  format(date?: Date | number): string {
    return this.formatToParts(date)
      .map(({ value }) => value)
      .join("");
  }
}

if (typeof Intl === "undefined") {
  Object.assign(globalThis, { Intl: { DateTimeFormat } });
}

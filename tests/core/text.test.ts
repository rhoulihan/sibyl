import { describe, expect, it } from "vitest";
import { localDate } from "../../src/core/text";
import { withTimeZone } from "../helpers/tz";

describe("localDate", () => {
  it("gives the calendar date in the user's time zone, not the UTC date", async () => {
    // 18:51 CST on 8 December is already 9 December in UTC.
    await withTimeZone("America/Chicago", () =>
      expect(localDate("2026-12-09T00:51:38.000Z")).toBe("2026-12-08"),
    );
    await withTimeZone("UTC", () =>
      expect(localDate("2026-12-09T00:51:38.000Z")).toBe("2026-12-09"),
    );
    await withTimeZone("Asia/Tokyo", () =>
      expect(localDate("2026-12-08T20:00:00.000Z")).toBe("2026-12-09"),
    );
  });

  it("pads the month and day to two digits", async () => {
    await withTimeZone("UTC", () =>
      expect(localDate("2026-03-05T12:00:00.000Z")).toBe("2026-03-05"),
    );
  });
});

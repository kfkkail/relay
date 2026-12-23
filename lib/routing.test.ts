import { describe, expect, it } from "vitest";
import { parseMyWorkFilter, parseTaskFilter, safeReturnPath } from "./routing";

describe("route parsing", () => {
  it("accepts supported filters and falls back for unknown values", () => {
    expect(parseTaskFilter("active")).toBe("active");
    expect(parseTaskFilter("ready")).toBe("ready");
    expect(parseTaskFilter("waiting")).toBe("waiting");
    expect(parseTaskFilter("unknown")).toBe("active");
    expect(parseTaskFilter("inbox")).toBe("active");
    expect(parseTaskFilter(undefined)).toBe("active");
    expect(parseMyWorkFilter("snoozed")).toBe("snoozed");
    expect(parseMyWorkFilter(undefined)).toBe("active");
  });

  it("allows local sign-in return paths only", () => {
    expect(safeReturnPath("/tasks/123?status=waiting")).toBe(
      "/tasks/123?status=waiting",
    );
    expect(safeReturnPath("https://evil.example/tasks")).toBe("/tasks");
    expect(safeReturnPath("//evil.example/tasks")).toBe("/tasks");
    expect(safeReturnPath(null)).toBe("/tasks");
  });

  it("supports route-specific fallbacks and array query values", () => {
    expect(safeReturnPath(["/my-work?status=done"], "/my-work")).toBe(
      "/my-work?status=done",
    );
    expect(safeReturnPath("https://evil.example", "/my-work")).toBe("/my-work");
  });
});

import { describe, expect, test } from "bun:test"
import { contentType, publishedPrefix, publishId } from "./pages"

describe("pages", () => {
  test("content types come from the extension", () => {
    expect(contentType("index.html")).toBe("text/html; charset=utf-8")
    expect(contentType("a/b/app.MJS")).toBe("text/javascript; charset=utf-8")
    expect(contentType("shot.png")).toBe("image/png")
    expect(contentType("report.pdf")).toBe("application/pdf")
    expect(contentType("font.woff2")).toBe("font/woff2")
    expect(contentType("dir.d/README")).toBe("application/octet-stream")
  })

  test("publish ids sort by time, and only prefixes a publish made are ever deleted", () => {
    const id = publishId(new Date("2026-10-22T02:40:05.123Z"), Uint8Array.from([1, 2, 3, 4]))
    expect(id).toBe("20261022t024005z-01020304")
    expect(publishedPrefix(`report/${id}/`)).toBe(true)
    expect(publishedPrefix(`_/${id}/`)).toBe(true)
    for (const prefix of ["", "/", `${id}/`, `${id}/${id}/x/`, "report/", `report/${id}`, `a/b/${id}/`, `Report/${id}/`, `report/${id}/x/`]) expect(publishedPrefix(prefix)).toBe(false)
  })
})

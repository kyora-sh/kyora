import { describe, expect, test } from "bun:test"
import { computerAction, parseDisplay, parseRegion } from "./computer"

describe("parsing", () => {
  test("display, region and actions", () => {
    expect(parseDisplay("1280x800")).toEqual({ width: 1280, height: 800 })
    expect(parseDisplay("720p")).toEqual({ width: 1280, height: 720 })
    expect(parseDisplay("1080p")).toEqual({ width: 1920, height: 1080 })
    expect(parseDisplay("1440p")).toEqual({ width: 2560, height: 1440 })
    expect(parseRegion("0,0,640,400")).toEqual([0, 0, 640, 400])
    expect(computerAction("zoom", ["10", "20", "30", "40"])).toEqual({ action: "zoom", region: [10, 20, 30, 40] })
    expect(computerAction("screenshot", [], { scale: 0.5 })).toEqual({ action: "screenshot", scale: 0.5 })
    expect(computerAction("screenshot", [], { screenshot: true })).toEqual({ action: "screenshot" })
  })
})

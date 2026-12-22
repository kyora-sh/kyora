import { expect, test } from "bun:test"
import { mergeSubscriptions } from "./opencode"

const go = (key: string) => ({ type: "api", key })

test("mergeSubscriptions does not mutate the live entries", () => {
  const live = { "opencode-go": go("sk-go-work-0001") }
  mergeSubscriptions(live, { "opencode-go": go("sk-go-home-0002") })
  expect(live).toEqual({ "opencode-go": go("sk-go-work-0001") })
})

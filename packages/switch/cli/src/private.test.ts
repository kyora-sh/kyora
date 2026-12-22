import { expect, test } from "bun:test"
import { MASK, scrub, scrubDeep, setPrivate } from "./types"

test("provider free text (quota labels and details) loses emails, orgs and account ids in private mode only", () => {
  const identity = { account: "alice@example.com", org: "Acme Inc", plan: "max" }
  const quota = { remainingPct: 40, detail: "Acme Inc · alice@example.com", windows: [{ label: "acct 123e4567-e89b-12d3-a456-426614174000 bob@corp.io", usedPct: 60 }] }
  setPrivate(true)
  try {
    const shown = JSON.stringify(scrubDeep(quota, identity))
    for (const secret of ["alice", "Acme", "bob@corp.io", "123e4567"]) expect(shown).not.toContain(secret)
    expect(scrub("5h window, alice@example.com", identity)).toBe(`5h window, ${MASK}`)
  } finally {
    setPrivate(false)
  }
  expect(scrubDeep(quota, identity)).toBe(quota)
})

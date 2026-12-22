import { expect, test } from "bun:test"
import { keychainSupported } from "../keychain"
import { mergeAccountIntoConfig, refreshCredentials } from "./claude"

test("mergeAccountIntoConfig does not mutate its input", () => {
  const config = { oauthAccount: { emailAddress: "old@work.dev" }, modelAccessCache: {} }
  mergeAccountIntoConfig(config, { oauthAccount: { emailAddress: "new@home.dev" } })
  expect(config.oauthAccount).toEqual({ emailAddress: "old@work.dev" })
  expect(config).toHaveProperty("modelAccessCache")
})

test("the keychain is unreachable from tests, whatever directory they run in", () => {
  expect(keychainSupported()).toBe(false)
})

test("refreshCredentials rejects a blob it cannot use, and says why", async () => {
  expect(await refreshCredentials("{not json")).toEqual({ failure: "the stored login is unreadable: log in again and save" })
  expect(await refreshCredentials(JSON.stringify({ claudeAiOauth: { accessToken: "a" } }))).toEqual({ failure: "no refresh token is stored: log in again and save" })
})

import { expect, test } from "bun:test"
import { join } from "node:path"
import { saveLogin } from "./credentials"
import { cli, platformEnv } from "../test/support/fixtures"
import { authorizations, root, server, useTokens } from "../test/support/tokens"

useTokens()

test("explicit org token management sends the stored personal credential after org use", async () => {
  const origin = server.url.origin
  await saveLogin(join(root, ".config", "kyora", "credentials.json"), origin, { token: "kyora_personal", login: "owner", url: origin, use: "acme", orgs: { acme: { token: "kyora_active_org", id: "usr_acme", login: "acme", actor: "owner", expiresAt: null } } })
  const env = platformEnv(server.url.href, { HOME: root, KYORA_TOKEN: undefined })
  for (const args of [["ls"], ["create", "deploy", "--scope", "vms:write"], ["revoke", "tok_deploy"]]) {
    expect((await cli(["tokens", ...args, "--org", "acme", "--json"], { cwd: root, env })).code).toBe(0)
  }
  expect(authorizations).toEqual(["Bearer kyora_personal", "Bearer kyora_personal", "Bearer kyora_personal"])
})

test("explicit environment credentials keep precedence for org token management", async () => {
  const origin = server.url.origin
  await saveLogin(join(root, ".config", "kyora", "credentials.json"), origin, { token: "kyora_personal", login: "owner", url: origin, use: "acme", orgs: { acme: { token: "kyora_active_org", id: "usr_acme", login: "acme", actor: "owner", expiresAt: null } } })
  expect((await cli(["tokens", "ls", "--org", "acme", "--json"], { cwd: root, env: platformEnv(server.url.href, { HOME: root, KYORA_TOKEN: "kyora_explicit" }) })).code).toBe(0)
  expect(authorizations).toEqual(["Bearer kyora_explicit"])
})

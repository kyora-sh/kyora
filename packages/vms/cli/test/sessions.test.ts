import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { rm, stat, symlink, utimes } from "node:fs/promises"
import { basename, join } from "node:path"
import { sh, transcripts, waitFor, WINDOWS, write } from "./support/fixtures"
import {
  agent, asGit, bareSandbox, bin, callsTo, checkout, cloud, conversation, execs, fakeExport, fingerprint, git, hasRef, home, inJson, inVm, json, kyora, kyoraJson, linkLogin, login, makeRepo, MODEL,
  open, program, projectName, repo, rev, root, saveState, SESSION, SESSION_TOKEN, setup, sha256, slot, slotFile, spawnKyora, state, stateFiles, statePath, supervisor, text, transcriptPath,
  uploadsPath, useSessions, vmd, vmHome, vmSays, vmSession,
} from "./support/sessions"

/** kyora session, detach and back against a fake kyora cloud, whose VMs run the session's own scripts with an agent the test writes. */

// a session starts two sandboxed scripts and a supervisor that answers in seconds
setDefaultTimeout(60_000)

afterAll(() => {
  // whatever a command printed, no login or session token was in it
  for (const said of transcripts) for (const secret of ["sk-ant-", SESSION_TOKEN]) expect(said).not.toContain(secret)
})

const FORK = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe("usage", () => {
  useSessions()

  test("help, however it is asked for", async () => {
    const help = await kyora(["session", "--help"], { cwd: root })
    expect(help).toMatchObject({ code: 0, stderr: "" })
    expect(help.stdout).toStartWith("kyora session: move a coding agent's session (repo and conversation) to a kyora VM, let it run, sync it back\n\nthe short way:\n  kyora detach [name] ")
    for (const line of ["--permission-mode MODE  the agent's permission mode in the VM (default bypassPermissions)", "  kyora back [name] ", "--unsafe-copy-credentials SLOT ", "refs/kyora/<name>-remote when kyora/<name> moved here too.\n"]) expect(help.stdout).toContain(line)
    for (const args of [["session"], ["session", "help"], ["session", "-h"], ["session", "up", "--help"], ["help", "session"], ["detach", "--help"], ["back", "-h"], ["vms", "session", "--help"]]) {
      expect(await kyora(args, { cwd: root })).toEqual(help)
    }
  })

  test("wrong shapes say what is wrong, and nothing is asked of the server", async () => {
    const wrong: [string[], string][] = [
      [["session", "nope"], 'unknown session command "nope"; run `kyora session --help`'],
      [["session", "up", "here"], "session up takes no arguments, got here"],
      [["session", "up", "--stop"], "session up does not take --stop"],
      [["session", "status", "--slot", "a"], "session status does not take --slot"],
      [["session", "up", "--session", SESSION, "--latest"], "--session and --latest don't go together"],
      [["session", "up", "--agent", "gemini"], "--agent must be one of claude, codex"],
      [["session", "up", "--network", "none"], "--network must be registries or open"],
      [["session", "up", "--image", "Not/One"], "--image must be a short lowercase name, e.g. desktop"],
      [["session", "up", "--wait", "1m", "--no-wait"], "--wait and --no-wait don't go together"],
      [["session", "up", "--checkpoint", "30s"], "--checkpoint must be at least 60s"],
      [["session", "pull", "--force"], "--force goes with --stop"],
      [["detach", "a", "b"], "detach takes one name, as the first argument or --name"],
      [["detach", "a", "--name", "b"], "detach takes one name, as the first argument or --name"],
      [["detach", "--stop"], "session detach does not take --stop"],
      [["back", "a", "b"], "back takes one session name, got a b"],
      [["back", "--keep", "--force"], "--force goes with ending the session, not --keep"],
      [["back", "--stop"], "session back does not take --stop"],
      [["session", "creds"], "usage: kyora session creds sync|list|return|rm"],
      [["session", "creds", "list", "more"], "unexpected more"],
      [["session", "creds", "sync"], "creds sync needs --slot NAME (repeatable) or --all"],
      [["session", "creds", "sync", "--all", "--slot", "a"], "--all and --slot don't go together"],
      [["session", "creds", "sync", "--provider", "gemini", "--all"], "--provider must be claude or codex"],
      [["session", "creds", "sync", "--setup-token", "--api-key", "--name", "a"], "--setup-token and --api-key don't go together"],
      [["session", "creds", "sync", "--setup-token"], "--setup-token needs --name for the credential"],
      [["session", "creds", "return"], "creds return needs --slot NAME"],
      [["session", "creds", "rm"], "creds rm needs --slot NAME"],
    ]
    for (const [args, message] of wrong) {
      expect({ args, ...(await kyora(args, { cwd: root })) }).toEqual({ args, code: 125, stdout: "", stderr: `[kyora] ${message}\n[kyora] run \`kyora session --help\` for usage\n` })
    }
    const unknown = await kyora(["session", "up", "--nope"], { cwd: root })
    expect(unknown.code).toBe(125)
    expect(unknown.stderr).toContain("'--nope'")
    expect(vmd.requests).toEqual([])
  })
})

describe("a session's round trip", () => {
  useSessions()

  test("detach moves the repo and its newest conversation; attach shows the agent; back brings its work home and ends the VM", async () => {
    await makeRepo()
    linkLogin()
    await slot("work", "SLOT")
    await write(home, ".claude/.credentials.json", login("LIVE"))
    const file = await conversation()
    const older = await conversation({ id: "1a2b3c4d-1111-4222-8333-944455556666" })
    await utimes(older, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const before = await checkout()
    const said = [
      { type: "system", subtype: "init", session_id: SESSION, model: MODEL },
      { type: "system", subtype: "status" },
      { type: "assistant", message: { content: [{ type: "text", text: " working on it \n" }, { type: "tool_use", name: "Bash", input: { command: "bun test\nmore" } }, { type: "tool_use", name: "Todo", input: {} }] } },
      { type: "user", message: { content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "exit 1" }, { type: "text", text: "here\nlong" }] }, { type: "tool_result", content: "fine" }] } },
      { type: "result", subtype: "success", num_turns: 3, total_cost_usd: 0.4249, result: "all done\n" },
    ]
    const raw = `${[...said.map((line) => JSON.stringify(line)), "plain text", '{"no":"type"}'].join("\n")}\n`
    await write(root, "said.jsonl", raw)
    await agent(`cat "${root}/said.jsonl"; echo 'export const a = 3' > src/app.ts; git commit -qam "agent: a is 3"; echo later > later.txt; echo '{"type":"assistant","sessionId":"${SESSION}","n":1}' >> "$T"`)

    const up = await kyora(["detach", "one"])
    expect(up).toMatchObject({ code: 0 })
    const saved = await json(statePath("one"))
    const id = saved.sandbox as string
    expect(up.stdout).toBe(
      [
        `one: Claude Code session ${SESSION} runs in ${id} on kyora/one (at ${repo})`,
        "  ttl 480m00s · checkpoint every 10m00s · login credentials stay out of the VM",
        "  untracked files that went up (on kyora/one now, and in a --pr):",
        "    notes/todo.md",
        "  kyora session attach one   watch it",
        "  kyora session status one   where it stands",
        "  kyora session pull one     its commits and conversation back here (--stop ends it, --pr opens a PR)",
        "",
      ].join("\n"),
    )
    expect(up.stderr).toContain("[kyora] --ttl 720m00s is over what kyora cloud gives a session (480m00s); using that\n")
    expect(up.stderr).toContain(`[kyora] ${id}: pushing ${asGit(repo)} at ${saved.base.slice(0, 12)} (kyora/one)\n`)

    // the laptop: its checkout as it was, the working tree as a commit on kyora/one, and a private record of the session
    expect(await checkout()).toEqual(before)
    expect(rev("kyora/one")).toBe(saved.base)
    expect(rev("kyora/one^")).toBe(before.commit)
    expect(git("show", "kyora/one:README.md")).toBe("hello, staged and then edited")
    expect(git("ls-tree", "-r", "--name-only", "kyora/one").split("\n")).toEqual([".gitignore", "README.md", "notes/todo.md", "src/app.ts"])
    expect(saved).toEqual({
      version: 1, name: "one", id: "ses_one", url: vmd.url, repo, agent: "claude", agentSession: SESSION,
      local: { id: SESSION, file, extra: file.slice(0, -".jsonl".length), hash: sha256(await text(file)) },
      remoteFiles: { file: `.claude/projects/${projectName(repo)}/${SESSION}.jsonl`, extra: `.claude/projects/${projectName(repo)}/${SESSION}` },
      map: { local: repo, remote: repo }, mode: "same-path", base: rev("kyora/one"), head: before.commit, upstream: "main", sandbox: id, exec: [...vmd.commands.keys()][0], driver: "cloud",
      slots: {}, createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), pulledAt: null, stoppedAt: null,
    })
    if (!WINDOWS) expect((await stat(statePath("one"))).mode & 0o777).toBe(0o600)

    // kyora cloud: the session, then its sandbox, then what runs in it
    expect(cloud.calls.map((call) => call.route)).toEqual(["GET /v1/credentials", "POST /v1/sessions", "PATCH /v1/sessions/ses_one", "PATCH /v1/sessions/ses_one"])
    expect(callsTo("POST /v1/sessions")[0]!.body).toEqual({ name: "one", agent: "claude", agentSession: SESSION, repo, branch: "kyora/one", base: saved.base, ttlSeconds: 12 * 3600 })
    expect(callsTo("PATCH /v1/sessions/ses_one").map((call) => call.body)).toEqual([{ sandboxId: id }, { execId: saved.exec, state: "running", driver: "cloud", mode: "same-path" }])
    expect(vmd.created[0]).toMatchObject({ network: "registries", ttlSeconds: 8 * 3600, idleSeconds: 8 * 3600, labels: { "kyora.session": "one" }, session: "ses_one", wait: 900 })

    // the VM: the agent's version asked for, the supervisor told what to run, and no login anywhere
    expect(setup()).toMatchObject({ cwd: "/work", env: { GIT_TERMINAL_PROMPT: "0" }, timeoutSeconds: 1200 })
    expect(setup().cmd.slice(3)).toEqual(["kyora-session-setup", repo, "claude", "@anthropic-ai/claude-code", "2.1.287", `${vmd.url}/v1/health`])
    const { cmd, env, ...rest } = supervisor()
    expect(rest).toEqual({ cwd: "/work", timeoutSeconds: 8 * 3600, resumable: true })
    expect(cmd.slice(3)).toEqual([
      "kyora-session", "claude", "-p", "--resume", SESSION, "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions",
      "--setting-sources", "user", "--strict-mcp-config", "--mcp-config", "/work/.home/.kyora-session/mcp.json", "--model", MODEL,
      "You are now running unattended in a kyora cloud VM: the same repository at the same path, on branch kyora/one. Continue the task from this conversation where it left off. Nobody is there to answer questions, so make reasonable decisions and note them. Commit your work on kyora/one as you reach milestones; it is synced back to the user's laptop from there.",
    ])
    expect(env).toEqual({
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", ANTHROPIC_BASE_URL: `${vmd.url}/v1/broker/anthropic`, ANTHROPIC_AUTH_TOKEN: SESSION_TOKEN,
      KYORA_SESSION_CWD: repo, KYORA_SESSION_BRANCH: "refs/heads/kyora/one", KYORA_SESSION_BASE: saved.base, KYORA_SESSION_FILE: saved.remoteFiles.file, KYORA_SESSION_EXTRA: saved.remoteFiles.extra,
      KYORA_CHECKPOINT_S: "600", GIT_TERMINAL_PROMPT: "0", KYORA_SESSION_API: `${vmd.url}/v1/sessions/ses_one`, KYORA_SESSION_TOKEN: SESSION_TOKEN, KYORA_VMS_URL: vmd.url, KYORA_TOKEN: SESSION_TOKEN,
    })
    const box = vmHome(id)
    expect(await text(join(box, saved.remoteFiles.extra, "subagents/agent-1.jsonl"))).toBe(await text(join(saved.local.extra, "subagents/agent-1.jsonl")))
    expect(await json(join(box, ".claude.json"))).toEqual({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, projects: { [repo]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } })
    expect(await json(join(box, ".claude/settings.json"))).toEqual({})
    expect(await json(join(box, ".kyora-session/mcp.json"))).toEqual({ mcpServers: {} })
    expect(existsSync(join(box, ".claude/.credentials.json"))).toBe(false)
    expect(JSON.stringify([execs, cloud.calls, vmd.created])).not.toContain("sk-ant-")

    await vmSays(id, "agent=exited")
    const status = await kyora(["session", "status"])
    expect(status).toMatchObject({ code: 0, stderr: "" })
    expect(status.stdout).toMatch(
      new RegExp(
        [
          `^one · Claude Code ${SESSION} · driven from the cloud`,
          `  repo      ${asGit(repo)} on kyora/one \\(from ${saved.base.slice(0, 12)}, main\\)`,
          `  sandbox   ${id} · running`,
          "  agent     exited \\(exit 0\\) · since 0m ago · transcript \\d KB",
          "  checkpoint [0-9a-f]{12} 0m ago · tip [0-9a-f]{12}",
          "  reported  stored at \\S+Z",
          "  login     slot claude/work\n$",
        ].join("\n"),
      ),
    )

    await write(vmSession(id), "control/stop", "")
    await vmSays(id, "final=done")
    const attached = await kyora(["session", "attach", "one"])
    expect(attached.code).toBe(0)
    expect(attached.stdout).toBe(`── ${SESSION} · ${MODEL}\nworking on it\n▸ Bash: bun test\n▸ Todo\n  ✗ exit 1 here\n── done · 3 turns · $0.42\nall done\nplain text\n{"no":"type"}\n`)
    expect(attached.stderr).toBe(`[kyora] attached to one in ${id}; Ctrl-C lets go (the agent runs on)\n[kyora] the session's supervisor ended (exit 0); \`kyora session pull one\` brings its work back\n`)
    // the supervisor is gone, so no file moves under the scan; 1 is grep's "no match", 2 a scan that failed
    expect(Bun.spawnSync(["grep", "-rl", "sk-ant-", vmd.sandboxes.get(id)!.root]).exitCode).toBe(1)
    expect((await kyora(["session", "attach", "one", "--raw"])).stdout).toBe(raw)
    // the sandbox kept only the end of it
    vmd.options.keepBytes = 30
    const late = await kyora(["session", "attach", "one", "--raw"])
    expect(late.stdout).toBe(raw.slice(-30))
    expect(late.stderr).toContain(`[kyora] (the sandbox kept only the latest 8 MiB; ${Buffer.byteLength(raw) - 30} earlier bytes of stdout are not shown)\n`)

    const back = await kyora(["back"])
    expect(back).toMatchObject({ code: 0, stderr: "" })
    const tip = rev("kyora/one")
    expect(back.stdout).toBe(`kyora/one: fast-forwarded 2 commits to ${tip.slice(0, 12)}\nconversation: brought up to date: claude --resume ${SESSION}\nstopped one; destroyed ${id}\n`)
    expect(git("log", "--format=%s", `${saved.base}..kyora/one`)).toBe("kyora checkpoint: the agent finished (exit 0)\nagent: a is 3")
    expect(git("show", "kyora/one:src/app.ts")).toBe("export const a = 3")
    expect(git("show", "kyora/one:later.txt")).toBe("later")
    expect(git("ls-tree", "-r", "--name-only", "kyora/one")).not.toContain(".home")
    expect(await checkout()).toEqual(before)
    expect(hasRef("refs/kyora")).toBe(false)
    expect(await text(file)).toEndWith(`{"type":"assistant","sessionId":"${SESSION}","n":1}\n`)
    expect(callsTo("POST /v1/sessions/ses_one/end").map((call) => call.body)).toEqual([{ destroy: true, reason: "kyora session pull --stop" }])
    expect(vmd.destroyed).toEqual([id])
    expect(await json(statePath("one"))).toMatchObject({ driver: "local", local: { id: SESSION, hash: sha256(await text(file)) }, pulledAt: expect.any(String), stoppedAt: expect.any(String) })

    // it is the laptop's again: the same conversation may go up once more, and the ended one has nothing left but its checkpoint
    expect((await kyora(["session", "status", "one"])).stdout).toContain("driven from the local (stopped 0m ago)")
    const again = await kyora(["back", "one"])
    expect(again).toMatchObject({ code: 0 })
    expect(again.stdout).toBe(`from the last checkpoint kyora cloud kept\nkyora/one: no new commits (at ${tip.slice(0, 12)})\nconversation: unchanged: claude --resume ${SESSION}\nstopped one\n`)
  })

  test("where the image can't have the laptop's path, the conversation moves to /work and back", async () => {
    await makeRepo()
    linkLogin()
    await program("sudo", "exit 1")
    // half a surrogate pair, as a tool result cut in the middle of an emoji leaves; a line that isn't an object, or ran elsewhere, stays byte for byte
    const odd = `{ "cwd": "${inJson(join(repo, "src"))}", "n": 1.0, "tiny": 1e-7, "s": "\\u00e9\\u2028\\/\\ud83d", "10": "b", "2": "a", "cwd2": "${inJson(repo)}", "sessionId": "${SESSION}" }`
    const lines = [{ type: "user", sessionId: SESSION, cwd: repo, version: "2.1.287", message: { content: `see ${repo}/README.md` } }, odd, "not json", `[ "${inJson(repo)}" ]`, { sessionId: SESSION, cwd: `${repo}-other` }]
    const file = await conversation({ lines })
    const original = await text(file)
    await agent(`printf '%s\\n' '{"cwd":"/work/src","sessionId":"${SESSION}","said":"done"}' >> "$T"; echo '{"cwd":"/work/sub","turn":2}' >> "$HOME/$KYORA_SESSION_EXTRA/subagents/agent-1.jsonl"`)

    const up = await kyora(["detach", "--name", "mapped", "--prompt", "go on", "--model", "opus", "--permission-mode", "plan", "--ttl", "2h", "--checkpoint", "5m"])
    expect(up.code).toBe(0)
    const saved = await json(statePath("mapped"))
    const id = saved.sandbox as string
    expect(up.stdout).toContain(`runs in ${id} on kyora/mapped (at /work, paths mapped)\n  ttl 120m00s · checkpoint every 5m00s · `)
    expect(up.stderr).toContain(`[kyora] ${id}'s image can't put the repo at ${repo}: it stays at /work, and the conversation's paths are rewritten to match (and back on pull)\n`)
    expect(saved).toMatchObject({ mode: "mapped", map: { local: repo, remote: "/work" }, remoteFiles: { file: `.claude/projects/-work/${SESSION}.jsonl`, extra: `.claude/projects/-work/${SESSION}` } })
    const { cmd, env, timeoutSeconds } = supervisor()
    expect(cmd.slice(-3)).toEqual(["--model", "opus", "go on"])
    expect(cmd).toContain("plan")
    expect(env).toMatchObject({ KYORA_SESSION_CWD: "/work", KYORA_CHECKPOINT_S: "300" })
    expect(timeoutSeconds).toBe(7200)

    await vmSays(id, "agent=exited")
    const went = original.trimEnd().split("\n")
    const whole = async (path: string) => {
      const all = await text(path)
      expect(all).toEndWith("}\n")
      return all.trimEnd().split("\n")
    }
    /** the first two lines by what they say, the rest as they are */
    const lines_ = async (path: string) => {
      const all = await whole(path)
      return { moved: all.slice(0, 2).map((line) => JSON.parse(line)), kept: all.slice(2, 5), added: all.slice(5).map((line) => JSON.parse(line)) }
    }
    const [first, second] = went.slice(0, 2).map((line) => JSON.parse(line))
    const done = { sessionId: SESSION, said: "done" }
    expect(await lines_(join(vmHome(id), saved.remoteFiles.file))).toEqual({ moved: [{ ...first, cwd: "/work" }, { ...second, cwd: "/work/src" }], kept: went.slice(2), added: [{ ...done, cwd: "/work/src" }] })
    const subagent = async (extra: string) => (await whole(join(extra, "subagents/agent-1.jsonl"))).map((line) => JSON.parse(line))
    expect(await subagent(join(vmHome(id), saved.remoteFiles.extra))).toEqual([{ sessionId: SESSION, cwd: "/work/sub" }, { cwd: "/work/sub", turn: 2 }])

    expect((await kyora(["back", "kyora/mapped"])).code).toBe(0)
    expect(await lines_(file)).toEqual({ moved: [first, second], kept: went.slice(2), added: [{ ...done, cwd: join(repo, "src") }] })
    expect(await subagent(file.slice(0, -".jsonl".length))).toEqual([{ sessionId: SESSION, cwd: join(repo, "sub") }, { cwd: join(repo, "sub"), turn: 2 }])
  })

  test("pull keeps a running session going; Ctrl-C lets go of attach; back interrupts the agent", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    await agent(`trap 'echo stopped > stopped.txt; exit 130' INT; echo first; echo one > one.txt; gate go; echo second; gate never`)
    const { session } = await kyoraJson(["session", "up", "--name", "live"])
    const id = session.sandbox as string

    const watching = spawnKyora(["session", "attach"])
    let ended: number
    try {
      await waitFor(() => watching.stdout() === "first\n", 20_000, "the agent's first line")
      // a stream that breaks is taken up where it was
      expect(vmd.cut()).toBeGreaterThan(0)
      await open("go")
      await waitFor(() => watching.stdout() === "first\nsecond\n", 20_000, "the agent's second line, once")
    } finally {
      watching.proc.kill("SIGINT")
      const stuck = setTimeout(() => watching.proc.kill("SIGKILL"), 10_000)
      ended = (await watching.done).code
      clearTimeout(stuck)
    }
    expect(ended).toBe(0)
    expect(vmd.cancels).toEqual([])

    const pulled = await kyoraJson(["session", "pull"])
    const tip = rev("kyora/live")
    expect(pulled).toEqual({
      session: "live", source: "the sandbox", commits: { kind: "fast-forward", ref: "refs/heads/kyora/live", from: session.base, commit: tip, commits: 1 },
      conversation: { kind: "unchanged", id: SESSION, file: asGit(transcriptPath()), hash: session.local.hash }, pr: null, destroyed: [], stopped: false,
    })
    expect(git("show", "kyora/live:one.txt")).toBe("one")
    const kept = await kyora(["back", "--keep"])
    expect(kept).toMatchObject({ code: 0, stderr: "" })
    expect(kept.stdout).toBe(`kyora/live: no new commits (at ${tip.slice(0, 12)})\nconversation: unchanged: claude --resume ${SESSION}\nlive keeps running in the cloud; \`kyora session pull live --stop\` ends it\n`)
    expect(vmd.destroyed).toEqual([])
    expect((await kyoraJson(["session", "status"])).remote).toMatchObject({ agent: "running", supervisor: "running" })

    // what the agent did as it was interrupted comes back too
    expect(await kyoraJson(["session", "down", "live", "--stop"])).toMatchObject({ commits: { kind: "fast-forward", from: tip, commits: 1 }, destroyed: [id], stopped: true })
    expect(git("show", "kyora/live:stopped.txt")).toBe("stopped")
    expect(vmd.destroyed).toEqual([id])
  })

  test("what moved on this laptop meanwhile stays: the VM's commits wait beside the branch, its conversation under a new id", async () => {
    await makeRepo()
    linkLogin()
    const file = await conversation()
    await agent(`echo vm > vm.txt; echo '{"sessionId":"${SESSION}","said":"in the vm"}' >> "$T"`)
    const { session } = await kyoraJson(["detach", "both"])
    await vmSays(session.sandbox, "agent=exited")
    const side = join(root, "side")
    git("worktree", "add", "-q", side, "kyora/both")
    await write(side, "laptop.txt", "laptop\n")
    sh(["git", "add", "-A"], side)
    sh(["git", "commit", "-q", "-m", "laptop"], side)
    const mine = rev("kyora/both")
    const here = `${await text(file)}{"sessionId":"${SESSION}","said":"here"}\n`
    await write(file, "", here)

    const status = await kyoraJson(["session", "status"])
    expect(status).toMatchObject({ resumedHere: true, rotated: [], behind: [], remote: { agent: "exited", agentExit: 0, supervisor: "running", final: null, seq: 0 }, cloud: { id: "ses_both", state: "running" } })
    expect((await kyora(["session", "status"])).stderr).toBe("[kyora] the conversation was resumed on this laptop while the cloud drives it; a pull keeps both (the VM's comes back under a new id)\n")

    const pull = await kyora(["session", "pull"])
    expect(pull.code).toBe(0)
    const tip = rev("refs/kyora/both-remote")
    const saved = await json(statePath("both"))
    const fork = saved.local.id as string
    expect(fork).toMatch(FORK)
    expect(fork).not.toBe(SESSION)
    expect(pull.stdout).toBe(
      [
        `kyora/both has commits the VM doesn't; the VM's 1 commit are at refs/kyora/both-remote (${tip.slice(0, 12)}). Merge them with: git merge refs/kyora/both-remote`,
        `conversation: it was resumed on this laptop too, so the VM's went in beside it as ${fork}`,
        `  claude --resume ${fork}   (the laptop's own stays ${SESSION})`,
        "both keeps running in the cloud; `kyora session pull both --stop` ends it",
        "",
      ].join("\n"),
    )
    expect(rev("kyora/both")).toBe(mine)
    expect(git("show", `${tip}:vm.txt`)).toBe("vm")
    expect(await text(file)).toBe(here)
    const forked = await text(transcriptPath(repo, fork))
    expect(forked).toContain(`{"sessionId":"${fork}","said":"in the vm"}`)
    expect(forked).not.toContain(SESSION)
    expect(await text(join(transcriptPath(repo, fork).slice(0, -".jsonl".length), "subagents/agent-1.jsonl"))).toContain(`"sessionId":"${fork}"`)
    expect(saved).toMatchObject({ agentSession: SESSION, local: { file: asGit(transcriptPath(repo, fork)), extra: asGit(transcriptPath(repo, fork)).slice(0, -".jsonl".length), hash: sha256(forked) } })

    // the next one goes on with the fork, and a branch that is only checked out is left alone too
    git("update-ref", "refs/heads/kyora/both", session.base)
    const back = await kyoraJson(["back"])
    expect(back).toMatchObject({ commits: { kind: "kept-remote", ref: "refs/kyora/both-remote", branch: "refs/heads/kyora/both", commit: tip, commits: 1, reason: "checked-out" }, conversation: { kind: "unchanged", id: fork } })
  })

  test("a sandbox that is gone: the last checkpoint kyora cloud kept stands in", async () => {
    await makeRepo()
    linkLogin()
    const file = await conversation()
    await agent(`echo kept > kept.txt; echo '{"kept":true}' >> "$T"`)
    // unnamed: it gets a name of its own
    const { session } = await kyoraJson(["detach"])
    const name = session.name as string
    expect(name).toMatch(/^s[0-9a-f]{6}$/)
    await waitFor(() => cloud.checkpoints.has(`ses_${name}`), 20_000, "the checkpoint's report")
    vmd.sandboxes.delete(session.sandbox)

    const status = await kyora(["session", "status"])
    expect(status.stdout).toMatch(/\n {2}agent {5}unreachable \(the sandbox is gone or busy\) · last checkpoint [0-9a-f]{12} 0m ago, kept by kyora cloud: `kyora session pull` gets it\n/)
    const attach = await kyora(["session", "attach"])
    expect(attach.code).toBe(125)
    expect(attach.stderr).toEndWith("[kyora] lost the session's stream: the sandbox no longer has the session's command (it ended over 10 minutes ago, or the sandbox is gone)\n")

    const back = await kyora(["back"])
    expect(back).toMatchObject({ code: 0, stderr: "" })
    expect(back.stdout).toStartWith(`from the last checkpoint kyora cloud kept\nkyora/${name}: fast-forwarded 1 commit to `)
    expect(back.stdout).toEndWith(`\nstopped ${name}\n`)
    expect(git("show", `kyora/${name}:kept.txt`)).toBe("kept")
    expect(await text(file)).toEndWith('{"kept":true}\n')
  })

  test("--pr pushes only kyora/<name> with the laptop's git, and opens the pull request through gh", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    const origin = join(root, "origin.git")
    sh(["git", "init", "-q", "--bare", origin])
    git("remote", "add", "origin", origin)
    await agent("trap 'echo more > more.txt; exit 130' INT; echo pr > pr.txt; gate never")
    const { session } = await kyoraJson(["detach", "pr"])
    await waitFor(() => existsSync(join(vmd.work(session.sandbox), "pr.txt")), 20_000, "the agent's work")
    const onOrigin = () => sh(["git", "for-each-ref", "--format=%(refname) %(objectname)"], origin)

    // the branch has someone else's commit there: refused, nothing opened, the session as it was
    await write(bin, "gh", `#!/bin/sh\necho called > "${root}/gh-args"\necho "no default repo" >&2\nexit 1\n`, 0o755)
    const theirs = git("commit-tree", "-p", "main", "-m", "theirs", "main^{tree}")
    git("push", "-q", "origin", `${theirs}:refs/heads/kyora/pr`)
    const over = await kyora(["back", "--pr"])
    expect(over).toMatchObject({ code: 125, stdout: "" })
    expect(over.stderr).toStartWith("[kyora] pushing kyora/pr to origin failed: ")
    expect(onOrigin()).toBe(`refs/heads/kyora/pr ${theirs}`)
    expect(existsSync(join(root, "gh-args"))).toBe(false)
    expect(vmd.destroyed).toEqual([])
    expect(await json(statePath("pr"))).toMatchObject({ driver: "cloud", stoppedAt: null })
    git("push", "-q", "origin", ":refs/heads/kyora/pr")

    const byHand = await kyora(["session", "pull", "--pr", "--base", "next"])
    expect(byHand.code).toBe(0)
    expect(byHand.stderr).toBe("[kyora] pushed kyora/pr; `gh pr create --head kyora/pr --base next` didn't work (no default repo), open the PR by hand\n")
    expect(onOrigin()).toBe(`refs/heads/kyora/pr ${rev("kyora/pr")}`)

    await write(bin, "gh", `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/gh-args"\necho Creating\necho https://example.com/pull/7\n`, 0o755)
    // gone from origin, and kyora/pr moved on here: what goes there is still the VM's
    git("push", "-q", "origin", ":refs/heads/kyora/pr")
    git("update-ref", "refs/heads/kyora/pr", theirs)
    const opened = await kyora(["back", "--pr"])
    expect(opened.code).toBe(0)
    expect(opened.stdout).toContain("\npull request: https://example.com/pull/7\nstopped pr; ")
    expect((await text(join(root, "gh-args"))).split("\n")).toEqual([
      "pr", "create", "--head", "kyora/pr", "--base", "main", "--title", "kyora session pr", "--body", `Work from the kyora cloud session pr (Claude Code ${SESSION}), started from ${session.base.slice(0, 12)}.`, "",
    ])
    expect(rev("kyora/pr")).toBe(theirs)
    expect(onOrigin()).toBe(`refs/heads/kyora/pr ${rev("refs/kyora/pr-remote")}`)
    expect(git("ls-tree", "--name-only", "refs/kyora/pr-remote").split("\n")).toEqual(expect.arrayContaining(["more.txt", "pr.txt"]))
  })
})

describe("a pull whose pull request is refused", () => {
  useSessions()

  test("what it brought back is remembered: the next pull goes on from there, with no second copy of the conversation", async () => {
    await makeRepo()
    linkLogin()
    const file = await conversation()
    const origin = join(root, "origin.git")
    sh(["git", "init", "-q", "--bare", origin])
    git("remote", "add", "origin", origin)
    git("push", "-q", "origin", `${git("commit-tree", "-p", "main", "-m", "theirs", "main^{tree}")}:refs/heads/kyora/no`)
    await agent(`echo '{"sessionId":"${SESSION}","n":1}' >> "$T"`)
    const { session } = await kyoraJson(["detach", "no"])
    await vmSays(session.sandbox, "agent=exited")

    const refused = await kyora(["back", "--pr"])
    expect(refused).toMatchObject({ code: 125, stdout: "" })
    expect(refused.stderr).toStartWith("[kyora] pushing kyora/no to origin failed: ")
    expect(await text(file)).toEndWith('"n":1}\n')
    const kept = await json(statePath("no"))
    expect(kept).toMatchObject({ driver: "cloud", stoppedAt: null, local: { id: SESSION, file: asGit(file), hash: sha256(await text(file)) } })
    expect(kept.pulledAt).not.toBeNull()

    expect((await kyoraJson(["session", "status"])).resumedHere).toBe(false)
    expect((await kyoraJson(["back"])).conversation).toEqual({ kind: "unchanged", id: SESSION, file: asGit(file), hash: kept.local.hash })
    expect(await json(statePath("no"))).toMatchObject({ driver: "local" })
  })
})

describe("what goes up", () => {
  useSessions()

  /** a session that went up from `cwd`; the files it put in the VM's HOME, and what it said it left out */
  async function sent(args: string[] = [], cwd = repo) {
    const up = await kyora(["detach", "up", "--json", ...args], { cwd })
    if (up.code !== 0) throw new Error(up.stderr)
    const { session, dropped, ...rest } = JSON.parse(up.stdout)
    return { ...rest, session, stderr: up.stderr, dropped: dropped as string[], box: vmHome(session.sandbox), work: vmd.work(session.sandbox) }
  }

  test("the project's settings and MCP servers, less what is this laptop's or a secret", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    await write(repo, ".claude/settings.json", JSON.stringify({
      permissions: { allow: ["Bash(curl -H 'x: tok_nope')"] },
      hooks: {
        PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "bun $CLAUDE_PROJECT_DIR/scripts/fmt.ts" }, { type: "command", command: "/Users/me/bin/notify" }] }],
        Stop: [{ hooks: [{ type: "command", command: "~/.claude/stop.sh" }] }],
      },
      env: { NODE_OPTIONS: "--max-old-space-size=4096", ANTHROPIC_API_KEY: "nope" },
      apiKeyHelper: "/Users/me/bin/key",
      enabledPlugins: { "x@y": true },
      statusLine: { command: "date" },
      enableAllProjectMcpServers: true,
      outputStyle: "terse",
    }))
    await write(repo, ".claude/settings.local.json", JSON.stringify({ env: { GITHUB_TOKEN: "nope" }, hooks: { Stop: [{ hooks: [] }] }, permissions: { allow: [] }, includeCoAuthoredBy: false }))
    await write(home, ".claude/settings.json", JSON.stringify({ enabledMcpjsonServers: ["docs", "local", "dev", "remote", "repo", "arg", "flag", "path", "off"], disabledMcpjsonServers: ["off"] }))
    await write(repo, ".mcp.json", JSON.stringify({ mcpServers: {
      docs: { command: "npx", args: ["-y", "@acme/docs-mcp"], env: { TOKEN: "${DOCS_TOKEN}", OTHER: "nope" } },
      local: { command: "/Users/me/tools/mcp-server" },
      dev: { type: "http", url: "http://localhost:3000/mcp" },
      remote: { type: "http", url: "https://me:nope@mcp.example.com/mcp?key=nope#x", headers: { Authorization: "${AUTH}", "X-Key": "nope" } },
      repo: { command: "bun", args: [`${repo}/tools/mcp.ts`] },
      arg: { command: "npx", args: ["server", "API_KEY=nope"] },
      flag: { command: "npx", args: ["server", "--token", "nope"] },
      path: { type: "sse", url: "https://mcp.example.com/0f2b3c4d-1111-4222-8333-944455556666/sse" },
      off: { command: "npx" },
      asked: { command: "npx" },
    } }))
    const { dropped, box, stderr, untracked, secrets, leftOut, warning } = await sent()
    expect(await json(join(box, ".claude/settings.json"))).toEqual({
      env: { NODE_OPTIONS: "--max-old-space-size=4096" },
      outputStyle: "terse",
      includeCoAuthoredBy: false,
      hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "bun $CLAUDE_PROJECT_DIR/scripts/fmt.ts" }] }] },
    })
    expect(await json(join(box, ".kyora-session/mcp.json"))).toEqual({ mcpServers: {
      docs: { command: "npx", args: ["-y", "@acme/docs-mcp"], env: { TOKEN: "${DOCS_TOKEN}" } },
      remote: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "${AUTH}" } },
      ...(WINDOWS ? {} : { repo: { command: "bun", args: [`${repo}/tools/mcp.ts`] } }),
    } })
    expect(dropped).toEqual([
      ".claude/settings.json: permissions (rules are command lines, and can carry tokens; the VM runs with its own --permission-mode)",
      ".claude/settings.json: PostToolUse hook (Edit) `/Users/me/bin/notify` (names /Users/me/bin/notify, which is on this laptop only)",
      ".claude/settings.json: Stop hook `~/.claude/stop.sh` (names ~, which is on this laptop only)",
      ".claude/settings.json: env ANTHROPIC_API_KEY (local credentials are not copied)",
      ".claude/settings.json: apiKeyHelper (credential helpers are not copied)",
      ".claude/settings.json: enabledPlugins (plugins aren't installed in the VM)",
      ".claude/settings.local.json: env (1 variable; the local file is where secrets live)",
      ".claude/settings.local.json: hooks (the local file is personal; its commands stay here)",
      ".claude/settings.local.json: permissions (rules are command lines, and can carry tokens; the VM runs with its own --permission-mode)",
      ".mcp.json: docs env OTHER (a value of its own, not a ${VAR} reference: secrets stay here)",
      ".mcp.json: local (names /Users/me/tools/mcp-server, which is on this laptop only)",
      ".mcp.json: dev (http://localhost:3000/mcp is this laptop's)",
      ".mcp.json: remote headers X-Key (a value of its own, not a ${VAR} reference: secrets stay here)",
      ".mcp.json: remote url's user, password and query (where tokens go)",
      ...(WINDOWS ? [`.mcp.json: repo (names ${repo}/tools/mcp.ts, which is on this laptop only)`] : []),
      ".mcp.json: arg (its command line carries a secret: API_KEY=…; pass it as a ${VAR} in env instead)",
      ".mcp.json: flag (its command line carries a secret: --token …; pass it as a ${VAR} in env instead)",
      ".mcp.json: path (its URL's path carries a credential: such a server stays here)",
      ".mcp.json: off (disabled in your settings here)",
      ".mcp.json: asked (not approved in your settings here)",
    ])
    expect({ warning, untracked, secrets, leftOut }).toEqual({ warning: null, untracked: [".claude/settings.json", ".mcp.json", "notes/todo.md"], secrets: [".mcp.json"], leftOut: [".claude/settings.local.json"] })
    expect(stderr).toContain("[kyora] untracked files that look like secrets went up with the snapshot: .mcp.json. They are in the VM and on kyora/up, and `pull --pr` would push them; add them to .gitignore")
  })

  // the VM has the repo at /work, so there even the repo's own path with a drive is missing
  test.if(WINDOWS)("a hook, a skill or an MCP server that names a path with a drive stays on this laptop", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    const hook = (command: string) => ({ hooks: [{ type: "command", command }] })
    const own = "bun $CLAUDE_PROJECT_DIR/scripts/check.ts --to=dist:/tmp"
    await write(repo, ".claude/settings.json", JSON.stringify({ hooks: { Stop: ["C:\\Users\\me\\bin\\notify.exe --done", "c:/tools/x.exe", 'node "D:\\x.js"', `bun ${repo}\\x.ts`, own].map(hook) } }))
    await write(repo, ".claude/skills/notify/SKILL.md", "---\nname: notify\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: C:\\Users\\me\\bin\\notify.exe\n---\n")
    await write(home, ".claude/settings.json", JSON.stringify({ enabledMcpjsonServers: ["local", "arg", "fine"] }))
    await write(repo, ".mcp.json", JSON.stringify({ mcpServers: {
      local: { command: "C:\\Users\\me\\bin\\mcp.exe" },
      arg: { command: "node", args: ["--config=C:/tools/mcp.json"] },
      fine: { command: "npx", args: ["-y", "@acme/docs-mcp"] },
    } }))
    const { dropped, box } = await sent()
    const stays = (what: string, path: string) => `${what}names ${path}, which is on this laptop only)`
    expect(dropped).toEqual([
      stays(".claude/settings.json: Stop hook `C:\\Users\\me\\bin\\notify.exe --done` (", "C:\\Users\\me\\bin\\notify.exe"),
      stays(".claude/settings.json: Stop hook `c:/tools/x.exe` (", "c:/tools/x.exe"),
      stays('.claude/settings.json: Stop hook `node "D:\\x.js"` (', "D:\\x.js"),
      stays(`.claude/settings.json: Stop hook \`${`bun ${repo}\\x.ts`.slice(0, 80)}\` (`, `${repo}\\x.ts`),
      stays(".mcp.json: local (", "C:\\Users\\me\\bin\\mcp.exe"),
      stays(".mcp.json: arg (", "C:/tools/mcp.json"),
      stays(".claude/skills/notify/ (a hook ", "C:\\Users\\me\\bin\\notify.exe"),
    ])
    expect((await json(join(box, ".claude/settings.json"))).hooks).toEqual({ Stop: [hook(own)] })
    expect(await json(join(box, ".kyora-session/mcp.json"))).toEqual({ mcpServers: { fine: { command: "npx", args: ["-y", "@acme/docs-mcp"] } } })
  })

  test("untracked personal settings stay here, tracked ones go as they are; files named like secrets are pointed out", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    await write(repo, "pkg/.claude/settings.local.json", '{"committed":"old"}\n')
    git("add", "pkg")
    git("commit", "-q", "-m", "pkg", "pkg")
    await write(repo, "pkg/.claude/settings.local.json", '{"committed":"edited"}\n')
    for (const path of ["a b/.claude/settings.local.json", "[x]/.claude/settings.local.json", ".env.local", "certs/server.pem", "config/app.key", "deploy/id_ed25519"]) await write(repo, path, "{}\n")
    const up = await kyora(["detach", "up"])
    expect(up.code).toBe(0)
    expect(up.stdout).toContain("\n  left here, untracked and personal: [x]/.claude/settings.local.json, a b/.claude/settings.local.json\n")
    expect(up.stderr).toContain("went up with the snapshot: .env.local, certs/server.pem, config/app.key, deploy/id_ed25519. ")
    const personal = (files: string) => files.split("\n").filter((file) => file.endsWith("settings.local.json"))
    expect(personal(git("ls-tree", "-r", "--name-only", "kyora/up"))).toEqual(["pkg/.claude/settings.local.json"])
    expect(git("show", "kyora/up:pkg/.claude/settings.local.json")).toBe('{"committed":"edited"}')
    const work = vmd.work((await json(statePath("up"))).sandbox)
    expect(personal(sh(["find", ".", "-name", "settings.local.json"], work))).toEqual(["./pkg/.claude/settings.local.json"])
    expect(existsSync(join(work, ".env.local"))).toBe(true)
    expect(existsSync(join(work, "secret.env"))).toBe(false)
  })

  test("the project's instructions, rules, skills, agents, commands and styles; nothing through a symlink out of the repo", async () => {
    await makeRepo()
    linkLogin()
    const cwd = join(repo, "packages/api")
    await conversation({ cwd })
    await write(root, "outside.md", "LAPTOP-ONLY\n")
    await write(repo, "CLAUDE.md", "# root\n")
    await write(repo, "packages/api/.claude/CLAUDE.md", "api\n")
    await write(repo, "packages/api/src/CLAUDE.md", "src\n")
    await write(repo, "packages/web/CLAUDE.md", "elsewhere\n")
    await write(repo, "packages/api/CLAUDE.local.md", "mine\n")
    await write(repo, ".gitignore", "secret.env\nbuild/\nCLAUDE.local.md\n")
    await write(repo, ".claude/rules/testing.md", "use bun test\n")
    await write(repo, "packages/api/.claude/rules/http.md", "http\n")
    await write(repo, ".claude/skills/release/SKILL.md", "---\nname: release\n---\nrelease\n")
    await write(repo, ".claude/skills/release/scripts/tag.sh", "git tag\n")
    await write(repo, ".claude/skills/notify/SKILL.md", "---\nname: notify\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: /Users/me/bin/notify\n---\n")
    await write(repo, ".claude/skills/notify/more.md", "more\n")
    await write(repo, ".claude/commands/ship.md", "ship\n")
    await write(repo, ".claude/output-styles/terse.md", "terse\n")
    await write(repo, ".claude/agents/big.md", "x".repeat(512 * 1024 + 1))
    await symlink(join(root, "outside.md"), join(repo, ".claude/rules/style.md"))
    await symlink("../../../outside.md", join(repo, ".claude/commands/deploy.md"))
    await symlink("../../README.md", join(repo, ".claude/agents/doc.md"))
    const { dropped, box } = await sent([], cwd)
    expect(supervisor().env!.KYORA_SESSION_CWD).toBe(inVm(cwd))
    expect(sh(["find", ".claude", "-type", "f", "!", "-path", "*/projects/*"], box).split("\n").sort()).toEqual([
      ".claude/CLAUDE.md", ".claude/agents/doc.md", ".claude/commands/ship.md", ".claude/output-styles/terse.md", ".claude/rules/kyora-project/nested/packages-api-src-CLAUDE-md.md",
      ".claude/rules/kyora-project/packages-api/http.md", ".claude/rules/kyora-project/root/testing.md", ".claude/settings.json", ".claude/skills/release/SKILL.md", ".claude/skills/release/scripts/tag.sh",
    ])
    expect(await text(join(box, ".claude/CLAUDE.md"))).toBe(
      `<!-- the project's instructions, imported from the repo by kyora session up (the VM runs Claude Code with --setting-sources user) -->\n@${inVm(repo)}/CLAUDE.md\n@${inVm(cwd)}/.claude/CLAUDE.md\n<!-- the project's CLAUDE.local.md, brought along by kyora session up -->\nmine\n\n`,
    )
    expect(await text(join(box, ".claude/rules/kyora-project/nested/packages-api-src-CLAUDE-md.md"))).toBe(`---\npaths:\n  - "src/**"\n---\n@${inVm(cwd)}/src/CLAUDE.md\n`)
    expect(await text(join(box, ".claude/agents/doc.md"))).toBe("hello, staged and then edited\n")
    expect(dropped.sort()).toEqual([
      ".claude/agents/big.md (too large to copy into the VM's ~/.claude)",
      ".claude/commands/deploy.md (a symlink out of the repo)",
      ".claude/rules/style.md (a symlink out of the repo)",
      ".claude/skills/notify/ (a hook names /Users/me/bin/notify, which is on this laptop only)",
    ])
  })

  test("a deep path with letters of every kind is found by the name Claude Code gives it", async () => {
    const deep = join(root, "repo", "very-long-directory-name/".repeat(9), "naïve-😀_v2")
    await write(deep, ".keep", "")
    await makeRepo(deep)
    linkLogin()
    await conversation({ cwd: deep })
    expect(projectName(deep).length).toBeGreaterThan(200)
    const { session } = await sent([], deep)
    expect(await vmSays(session.sandbox, "agent=exited")).toContain("\nagent_exit=0\n")
    expect(session).toMatchObject({ repo: deep, local: { file: transcriptPath(deep) }, remoteFiles: { file: `.claude/projects/${projectName(deep)}/${SESSION}.jsonl` } })
  })

  test("--session names a conversation, wherever in the repo it ran; sizes, image and history as asked", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    const other = "1a2b3c4d-1111-4222-8333-944455556666"
    await conversation({ cwd: join(repo, "src"), id: other })
    const { session } = await sent(["--session", other, "--image", "desktop", "--cpus", "2", "--memory", "4g", "--disk", "20g", "--network", "open", "--no-share", "--no-wait", "--ttl", "1h", "--git-depth", "1"])
    expect(session).toMatchObject({ agentSession: other, local: { id: other } })
    expect(supervisor().env!.KYORA_SESSION_CWD).toBe(inVm(join(repo, "src")))
    expect(vmd.created[0]).toMatchObject({ image: "desktop", vcpus: 2, memoryMb: 4096, diskGb: 20, network: "open", shareable: false, ttlSeconds: 3600, idleSeconds: 3600 })
    expect(vmd.created[0]!.wait ?? 0).toBe(0)
    expect(sh(["git", "log", "--format=%s", "kyora/up"], vmd.work(session.sandbox))).toBe("kyora session up: the working tree as it moved to the cloud")
  })

  test("a repo kept at /work in the VM: a conversation's paths go there however they are spelled, and come back", async () => {
    const at = join(root, "my code", "repo")
    await makeRepo(at)
    linkLogin()
    await program("sudo", "exit 1")
    const lower = at.charAt(0).toLowerCase() + at.slice(1)
    for (const [index, top] of (WINDOWS ? [at, lower] : [at]).entries()) {
      const name = `spelled${index}`
      const line = (cwd: string) => ({ type: "user", sessionId: SESSION, cwd, version: "2.1.287" })
      const spelled = WINDOWS ? [top, at, lower, at.replaceAll("\\", "/")] : [top]
      const elsewhere = line(`${at}-other`)
      const file = await conversation({ cwd: join(top, "src"), lines: [...spelled.map((path) => line(join(path, "src"))), ...spelled.map((path) => line(`${path}/my docs`)), line(at), elsewhere] })
      const up = await kyora(["detach", name, "--json"], { cwd: join(top, "src") })
      expect(up).toMatchObject({ code: 0 })
      const { session } = JSON.parse(up.stdout)
      expect(session).toMatchObject({ mode: "mapped", map: { local: top, remote: "/work" } })
      expect(supervisor().env!.KYORA_SESSION_CWD).toBe("/work/src")

      const { file: remote, extra } = session.remoteFiles
      const read = async (path: string) => (await text(path)).trimEnd().split("\n").slice(0, spelled.length * 2 + 2).map((line) => JSON.parse(line))
      const moved = (root: string, src: string, docs: string) => [...spelled.map(() => line(src)), ...spelled.map(() => line(docs)), line(root), elsewhere]
      expect(await read(join(vmHome(session.sandbox), remote))).toEqual(moved("/work", "/work/src", "/work/my docs"))

      // the VM's work comes back from an export the test plays, whatever its supervisor does meanwhile
      const id = await bareSandbox()
      const there = await text(join(vmHome(session.sandbox), remote))
      await fakeExport(id, 1, "seq=0\nagent=stopped\nsupervisor=stopped\nfinal=done\n", {
        [`home/${remote}`]: `${there.split("\n").slice(0, spelled.length * 2 + 2).join("\n")}\n${JSON.stringify({ ...line("/work/new dir"), said: "done" })}\n`,
        [`home/${extra}/subagents/agent-1.jsonl`]: `${JSON.stringify({ sessionId: SESSION, cwd: "/work/src/sub" })}\n`,
      })
      await saveState({ ...session, sandbox: id })
      const back = await kyora(["back", name], { cwd: at })
      expect(back).toMatchObject({ code: 0 })
      expect(await read(file)).toEqual(moved(top, join(top, "src"), join(top, "my docs")))
      expect(JSON.parse((await text(file)).trimEnd().split("\n").at(-1)!)).toEqual({ ...line(join(top, "new dir")), said: "done" })
      expect(await json(join(file.slice(0, -".jsonl".length), "subagents/agent-1.jsonl"))).toEqual({ sessionId: SESSION, cwd: join(top, "src", "sub") })
    }
  })

  test("the agent is installed at the laptop's version when the image has another", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    await agent("true", "1.0.0")
    await program("npm", `printf '%s\\n' "$@" > "${root}/npm-args"; mkdir -p "$HOME/.local/bin"; printf '#!/bin/sh\\necho 2.1.287\\n' > "$HOME/.local/bin/claude"; chmod +x "$HOME/.local/bin/claude"`)
    await sent()
    expect((await text(join(root, "npm-args"))).trim().split("\n").at(-1)).toBe("@anthropic-ai/claude-code@2.1.287")
  })
})

describe("a session that can't start", () => {
  useSessions()

  /** nothing left behind: no branch, no sandbox, no session here or in the cloud */
  async function refused(args: string[], message: string | RegExp) {
    const up = await kyora(["session", "up", ...args])
    expect(up).toMatchObject({ code: 125, stdout: "" })
    if (typeof message === "string") expect(up.stderr).toEndWith(`[kyora] ${message}\n`)
    else expect(up.stderr).toMatch(message)
    expect(hasRef("refs/heads/kyora/new")).toBe(false)
    expect(vmd.sandboxes.size).toBe(0)
    expect((await stateFiles()).filter((file) => file.startsWith("new@"))).toEqual([])
  }

  test("no conversation, no login, a name that won't do", async () => {
    await makeRepo()
    const projects = join(home, ".claude/projects")
    await refused(["--name", "new"], `no Claude Code session for ${asGit(repo)} under ${asGit(projects)} (start one with \`claude\` first, or pass --session <id>)`)
    await conversation()
    await refused(["--name", "new"], "no Claude login linked: run `kyora session creds sync --slot <name>`")
    linkLogin("spent", { state: "revoked" })
    linkLogin("back", { cloudOwned: false })
    await refused(["--name", "new"], "no Claude login linked: run `kyora session creds sync --slot <name>`")
    linkLogin()
    await refused(["--name", "New"], "--name New: lowercase letters, digits, . _ - (at most 48)")
    await refused(["--session", "../../etc"], "--session ../../etc: a Claude Code session id is a UUID")
    await refused(["--session", "1a2b3c4d-1111-4222-8333-944455556666"], `no Claude Code session 1a2b3c4d-1111-4222-8333-944455556666 under ${asGit(projects)}`)
    await refused(["--agent", "codex"], `no Codex session for ${asGit(repo)} under ${asGit(join(home, ".codex/sessions"))}`)
    const elsewhere = join(root, "elsewhere")
    await conversation({ cwd: elsewhere, id: "1a2b3c4d-1111-4222-8333-944455556666" })
    await refused(["--session", "1a2b3c4d-1111-4222-8333-944455556666"], `session 1a2b3c4d-1111-4222-8333-944455556666 ran in ${elsewhere}, which is not inside ${asGit(repo)}`)
    await refused(["--repo", home], new RegExp(`\\[kyora\\] ${asGit(home)} is not in a git repository: fatal: `))
    expect(cloud.sessions.size).toBe(0)
    git("branch", "kyora/taken")
    await refused(["--name", "taken"], "kyora/taken exists already; pick another --name")
    await saveState(state("cloudy"))
    await refused(["--name", "new"], `Claude Code session ${SESSION} already runs in the cloud as cloudy (\`kyora session status cloudy\`)`)
  })

  test("a VM that can't be set up is undone: the branch, the sandbox and the cloud's session go", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    await agent("true", "1.0.0")
    await program("npm", "exit 1")
    await refused(["--name", "new"], /\[kyora\] setting up the session in sb_\w+ failed \(exit 3\): installing @anthropic-ai\/claude-code@2\.1\.287 \/ npm could not install @anthropic-ai\/claude-code \(the sandbox needs network registries\)\n$/)
    expect(vmd.destroyed).toHaveLength(1)
    expect(callsTo("POST /v1/sessions/ses_new/end").map((call) => call.body)).toEqual([{ destroy: true, reason: "up failed" }])
  })

  test("a VM that can't keep a command running on its own is undone too", async () => {
    await makeRepo()
    linkLogin()
    await conversation()
    vmd.options.oldAgent = true
    await refused(["--name", "new"], /\[kyora\] sb_\w+ does not support detached commands, which sessions require\n$/)
    expect(vmd.destroyed).toHaveLength(1)
    expect(cloud.sessions.get("ses_new")!.state).toBe("ended")
  })
})

describe("stopping a session", () => {
  useSessions("vmd")

  async function session(name: string, status: string | null): Promise<string> {
    const id = await bareSandbox()
    if (status !== null) await fakeExport(id, 1, status)
    await write(home, "t.jsonl", "{}\n")
    await saveState(state(name, { id, sandbox: id, local: { id: SESSION, file: join(home, "t.jsonl"), extra: null, hash: sha256("{}\n") } }))
    return id
  }
  const kept = (name: string, id: string) =>
    `[kyora] not stopped: ${id}'s supervisor never confirmed its last checkpoint, so the sandbox may hold work the export above lacks. It keeps running: \`kyora session pull ${name} --stop\` tries again, \`--force\` destroys it anyway\n`

  test("a last checkpoint that was skipped, or a sandbox that can't be asked, keeps the sandbox; done or --force ends it", async () => {
    await makeRepo()
    const skipped = "skipped: HEAD is not on refs/heads/kyora/st"
    const id = await session("st", `seq=0\nagent=stopped\nsupervisor=stopped\nfinal=${skipped}\n`)
    const back = await kyora(["back", "st"])
    expect(back).toEqual({ code: 125, stdout: "kyora/st: no new commits\n", stderr: `[kyora] the session's supervisor stopped without its last checkpoint (${skipped})\n${kept("st", id)}` })
    expect(existsSync(vmSession(id, "control/stop"))).toBe(true)
    expect(await json(statePath("st"))).toMatchObject({ driver: "cloud", stoppedAt: null })

    await fakeExport(id, 2, "seq=0\nagent=stopped\nsupervisor=stopped\nfinal=done\n")
    vmd.options.refuseUpload = () => Response.json({ error: "busy", message: "not now" }, { status: 409 })
    expect(await kyoraJson(["session", "pull", "st", "--stop"], 125)).toEqual({ session: "st", source: "the sandbox", commits: null, conversation: null, pr: null, destroyed: [], stopped: false, kept: id })
    vmd.options.refuseUpload = undefined
    expect(vmd.destroyed).toEqual([])
    expect(await kyora(["back", "st"])).toEqual({ code: 0, stdout: `kyora/st: no new commits\nstopped st; destroyed ${id}\n`, stderr: "" })
    expect(vmd.destroyed).toEqual([id])

    const other = await session("fo", `seq=0\nagent=stopped\nsupervisor=stopped\nfinal=${skipped}\n`)
    expect(await kyoraJson(["back", "fo", "--force"])).toMatchObject({ destroyed: [other], stopped: true })
    expect(await json(statePath("fo"))).toMatchObject({ driver: "local", stoppedAt: expect.any(String) })
  })

  test("no export, or one that isn't whole: nothing is taken, and the sandbox stays", async () => {
    await makeRepo()
    const id = await session("ne", null)
    await write(vmSession(id), "status/state", "seq=0\nagent=stopped\nsupervisor=stopped\nexport=7\nfinal=skipped: the export failed (no room)\n")
    const none = await kyora(["back", "ne"])
    expect(none.code).toBe(125)
    expect(none.stderr).toEndWith(`[kyora] nothing to pull for ne yet: ${id} holds no export (skipped: the export failed (no room)) and kyora cloud no checkpoint; the sandbox is kept (\`--stop --force\` destroys it)\n`)
    // a manifest that lists more than what arrived
    await fakeExport(id, 7, "seq=0\nagent=stopped\nsupervisor=stopped\nfinal=done\n")
    await write(vmSession(id), "export.7/manifest", "4 history.bundle\n")
    const cut = await kyora(["back", "ne"])
    expect(cut).toMatchObject({ code: 125, stdout: "" })
    expect(cut.stderr).toBe("[kyora] ne's export kept changing under the download; try again\n")
    expect(vmd.destroyed).toEqual([])
    vmd.sandboxes.clear()
    expect((await kyora(["back", "ne"])).stderr).toBe("[kyora] nothing to pull for ne: its sandbox is gone and kyora cloud has no checkpoint of it\n")
  })

  test("an export replaced while it is fetched: the one after it is taken", async () => {
    await makeRepo()
    const done = "seq=0\nagent=stopped\nsupervisor=stopped\nfinal=done\n"
    const id = await session("sw", done)
    let asked = 0
    vmd.options.intercept = async (route, request) => {
      if (route !== `GET /v1/sandboxes/${id}/files` || !decodeURIComponent(request.url).includes("/export.1")) return null
      asked++
      await rm(vmSession(id, "export.1"), { recursive: true, force: true })
      await fakeExport(id, 2, done, { "home/.claude/projects/x/t.jsonl": '{}\n{"second":true}\n' })
      return null
    }
    expect(await kyora(["back", "sw"])).toEqual({ code: 0, stdout: `kyora/sw: no new commits\nconversation: brought up to date: claude --resume ${SESSION}\nstopped sw; destroyed ${id}\n`, stderr: "" })
    expect(asked).toBe(1)
    expect(await text(join(home, "t.jsonl"))).toBe('{}\n{"second":true}\n')
  })

  test("a server without the sessions API takes a session only with a login copied into its VM", async () => {
    await makeRepo()
    await conversation()
    expect((await kyora(["detach", "own"])).stderr).toBe("[kyora] sessions require kyora cloud; set KYORA_VMS_URL to https://api.kyora.sh, or pass --unsafe-copy-credentials <slot>\n")
    expect((await kyora(["detach", "own", "--unsafe-copy-credentials", "none"])).stderr).toBe("[kyora] no kyora-switch slot claude/none\n")
    await slot("work", "COPIED")
    const up = await kyora(["detach", "own", "--unsafe-copy-credentials", "work"])
    expect(up.code).toBe(0)
    const warning = "--unsafe-copy-credentials: the login in claude/work is readable by everything in the VM and may sign this laptop out. Revoke it if the VM ran code you do not trust."
    expect(up.stderr).toContain("[kyora] --ttl 720m00s exceeds the default limit; using 480m00s\n")
    expect(up.stderr).toEndWith(`[kyora] ${warning}\n`)
    expect(up.stdout).toContain(" · credentials copied into the VM\n")
    const saved = await json(statePath("own"))
    expect(saved).toMatchObject({ id: saved.sandbox })
    expect(saved.slots).toBeUndefined()
    expect(await text(join(vmHome(saved.sandbox), ".claude/.credentials.json"))).toBe(login("COPIED"))
    expect(Object.keys(supervisor().env!).filter((key) => /TOKEN|ANTHROPIC|_API$|KYORA_VMS/.test(key))).toEqual([])
    expect((await kyora(["back"])).stdout).toContain(`stopped own; destroyed ${saved.sandbox}\n`)
  })

  test("a Codex conversation goes up with its login copied, and forks under its own file name", async () => {
    await makeRepo()
    const rollout = (id: string) => join(home, `.codex/sessions/2026/12/02/rollout-2026-12-02T01-02-03-${id}.jsonl`)
    const line = JSON.stringify({ type: "session_meta", payload: { id: SESSION, cwd: repo, cli_version: "0.50.0" } })
    await write(rollout(SESSION), "", `${line}\n${JSON.stringify({ type: "turn_context", payload: { cwd: repo } })}\n`)
    expect((await kyora(["detach", "cx", "--agent", "codex", "--unsafe-copy-credentials", "key"])).stderr).toBe("[kyora] no kyora-switch slot codex/key\n")
    await write(slotFile("key", "slot.json", "codex"), "", JSON.stringify({ name: "key", provider: "codex", identity: {}, createdAt: 1, updatedAt: 1 }))
    await write(slotFile("key", "auth.json", "codex"), "", '{"OPENAI_API_KEY":"key"}')
    await program("codex", `if [ "$1" = --version ]; then echo "codex-cli 0.50.0"; exit 0; fi\necho '{"type":"event_msg"}' >> "$HOME/$KYORA_SESSION_FILE"`)
    const { session } = await kyoraJson(["detach", "cx", "--agent", "codex", "--unsafe-copy-credentials", "key", "--prompt", "go on"])
    expect(session).toMatchObject({ agent: "codex", agentSession: SESSION, local: { file: asGit(rollout(SESSION)), extra: null }, remoteFiles: { file: `.codex/sessions/2026/12/02/rollout-2026-12-02T01-02-03-${SESSION}.jsonl`, extra: null } })
    expect(setup().cmd.slice(5)).toEqual(["codex", "@openai/codex", "0.50.0", ""])
    expect(supervisor().cmd.slice(4)).toEqual(["codex", "exec", "resume", SESSION, "--json", "--dangerously-bypass-approvals-and-sandbox", "go on"])
    expect(await text(join(vmHome(session.sandbox), ".codex/auth.json"))).toBe('{"OPENAI_API_KEY":"key"}')
    await vmSays(session.sandbox, "agent=exited")
    const [, context] = (await text(rollout(SESSION))).split("\n")
    await write(rollout(SESSION), "", `${line}\n{"here":true}\n`)
    const { conversation } = await kyoraJson(["back"])
    expect(conversation).toMatchObject({ kind: "forked", from: SESSION, file: asGit(rollout(conversation.id)) })
    expect(conversation.id).toMatch(FORK)
    expect(conversation.id).not.toBe(SESSION)
    expect(await text(rollout(SESSION))).toBe(`${line}\n{"here":true}\n`)
    expect(await text(conversation.file)).toBe(`${line.replace(SESSION, conversation.id)}\n${context}\n{"type":"event_msg"}\n`)
  })
})

describe("the sessions this laptop knows", () => {
  useSessions()

  test("list, and the one a command means", async () => {
    await makeRepo()
    expect(await kyora(["session", "list"])).toEqual({ code: 0, stdout: "no sessions; `kyora session up` starts one\n", stderr: "" })
    expect((await kyora(["session", "status"])).stderr).toBe(`[kyora] no session for ${asGit(repo)}; \`kyora session up\` starts one\n`)
    expect((await kyora(["session", "status"], { cwd: home })).stderr).toBe("[kyora] no sessions; `kyora session up` starts one\n")
    const createdAt = new Date(Date.now() - 65 * 60_000).toISOString()
    const one = state("one", { createdAt })
    const two = state("two", { driver: "local", sandbox: "sb_two", stoppedAt: createdAt, createdAt: new Date(Date.now() - 20 * 60_000).toISOString() })
    await saveState(one)
    await saveState(two)
    expect((await kyora(["session", "list"])).stdout).toBe(`one         cloud  sb_none                 ${asGit(repo)}  (1h5m ago)\ntwo         local  sb_two                  ${asGit(repo)}  (20m ago)\n`)
    expect((await kyoraJson(["session", "list"])).sessions).toEqual([one, two])

    const named = async (args: string[], cwd = repo) => {
      const result = await kyora(["session", "status", ...args, "--json"], { cwd })
      return result.code === 0 ? JSON.parse(result.stdout).session.name : result.stderr
    }
    expect(await named([])).toBe("one")
    expect(await named(["kyora/two"], home)).toBe("two")
    expect(await named(["nope"])).toBe("[kyora] no session nope here (`kyora session list` shows them)\n")
    await saveState(state("three"))
    expect(await named([])).toBe("[kyora] 2 sessions of this repo run in the cloud (one, three); name one\n")
    // one name in two repos: each finds its own
    const other = join(root, "other")
    await makeRepo(other)
    await saveState(state("one", { repo: asGit(other), sandbox: "sb_other" }))
    const found = async (args: string[], cwd: string) => (({ repo, sandbox }) => ({ repo, sandbox }))((await kyora(["session", "status", "one", ...args, "--json"], { cwd }).then((result) => JSON.parse(result.stdout))).session)
    const [mine, others] = [{ repo: asGit(repo), sandbox: "sb_none" }, { repo: asGit(other), sandbox: "sb_other" }]
    expect(await Promise.all([found([], repo), found([], other), found(["--repo", repo], other), found(["--repo", other], home)])).toEqual([mine, others, mine, others])
    expect(await named(["one"], home)).toMatch(/^\[kyora\] session one exists in 2 repos \(.+, .+\); run this from the one you mean, or pass --repo\n$/)
  })

  test("a state file from before the repo was in its name is moved over", async () => {
    await makeRepo()
    const old = state("old")
    await write(join(statePath("old"), ".."), "old.json", `${JSON.stringify(old)}\n`)
    expect((await kyoraJson(["session", "list"])).sessions).toEqual([old])
    expect(await stateFiles()).toEqual([basename(statePath("old"))])
    expect(await text(statePath("old"))).toBe(`${JSON.stringify(old, null, 2)}\n`)
  })

  test("guard warns when a conversation the cloud drives is resumed here, and never fails a start", async () => {
    await makeRepo()
    await saveState(state("gu", { sandbox: "sb_7" }))
    const warning = "kyora: this conversation is being driven in the cloud (session gu, sb_7). Changes made here and there will diverge; `kyora session pull gu` keeps both."
    expect(await kyora(["session", "guard"], { stdin: JSON.stringify({ session_id: SESSION, source: "resume" }) })).toEqual({
      code: 0, stdout: `${JSON.stringify({ systemMessage: warning, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: warning } })}\n`, stderr: "",
    })
    // the fork a pull made is driven as well; one that ended is not
    const [fork, ended] = ["9f9f9f9f-1111-4222-8333-944455556666", "8e8e8e8e-1111-4222-8333-944455556666"]
    await saveState(state("gu", { local: { id: fork, file: join(home, "t.jsonl"), extra: null, hash: "h" } }))
    await saveState(state("en", { agentSession: ended, local: { id: ended, file: join(home, "t.jsonl"), extra: null, hash: "h" }, driver: "local" }))
    for (const id of [SESSION, fork]) expect((await kyora(["session", "guard"], { stdin: JSON.stringify({ session_id: id }) })).stdout).toContain("(session gu, ")
    for (const stdin of [JSON.stringify({ session_id: ended }), JSON.stringify({ session_id: "other" }), "{}", "not json", ""]) expect(await kyora(["session", "guard"], { stdin })).toEqual({ code: 0, stdout: "", stderr: "" })
    expect(vmd.requests).toEqual([])
  })
})

describe("logins in kyora cloud", () => {
  useSessions()

  const creds = (...args: string[]) => kyora(["session", "creds", ...args], { cwd: root })
  const mark = async (name: string) => (await json(slotFile(name, "slot.json"))).cloudOwned

  test("sync uploads the slots it is told to and marks them; a refusal leaves the rest recorded", async () => {
    for (const name of ["a", "b", "c"]) await slot(name, name.toUpperCase())
    cloud.refuse = (key) => key === "claude/b"
    const all = await creds("sync", "--all")
    expect(all).toMatchObject({ code: 125, stderr: "" })
    expect(all.stdout).toStartWith(
      ["a", "c"].map((name) => `uploaded claude/${name} (oauth, ${name}@example.com) · version 1 · in use by kyora cloud until \`kyora session creds return\`\n`).join("") +
        "not uploaded claude/b: upload credential claude/b: kyora cloud's broker owns claude/b",
    )
    expect(callsTo("PUT /v1/credentials/claude/a")[0]!.body).toEqual({ kind: "oauth", credential: login("A"), fingerprint: fingerprint("sk-ant-ort01-A"), identity: { account: "a@example.com" }, position: 0 })
    expect(callsTo("PUT /v1/credentials/claude/c")[0]!.body).toMatchObject({ position: 2 })
    expect(await json(uploadsPath())).toEqual({ "claude/a": { fingerprint: fingerprint("sk-ant-ort01-A"), version: 1 }, "claude/c": { fingerprint: fingerprint("sk-ant-ort01-C"), version: 1 } })
    expect(await mark("a")).toEqual({ at: expect.any(Number), by: "kyora session creds sync", fingerprint: fingerprint("sk-ant-ort01-A") })
    expect(await mark("b")).toBeUndefined()
    expect(await text(slotFile("a", "credentials.json"))).toBe(login("A"))
    if (!WINDOWS) expect((await stat(slotFile("a", "slot.json"))).mode & 0o777).toBe(0o600)

    // the same login again: nothing is sent, unless kyora cloud no longer holds it
    const puts = () => callsTo("PUT /v1/credentials/claude/a").map((call) => call.body!)
    expect(await creds("sync", "--slot", "a")).toEqual({ code: 0, stdout: "claude/a: kyora cloud has this very login already; nothing sent\n", stderr: "" })
    expect(puts()).toHaveLength(1)
    cloud.credentials.delete("claude/a")
    expect(await kyoraJson(["session", "creds", "sync", "--slot", "a"])).toMatchObject({ credentials: [{ name: "a", version: 1 }], refused: [], unchanged: [] })
    // a new login goes over the version this laptop put there; --force says so
    await slot("a", "A2")
    expect((await creds("sync", "--slot", "a")).code).toBe(0)
    expect(puts().at(-1)).toMatchObject({ expectVersion: 1, fingerprint: fingerprint("sk-ant-ort01-A2") })
    expect(puts().at(-1)!.force).toBeUndefined()
    expect((await creds("sync", "--slot", "a", "--force")).code).toBe(0)
    expect(puts().at(-1)).toMatchObject({ expectVersion: 2, force: true })
    expect((await creds("sync", "--slot", "none")).stderr).toBe("[kyora] no kyora-switch slot claude/none\n")
    expect((await creds("sync", "--slot", "../a")).stderr).toBe('[kyora] invalid slot name "../a"\n')
    expect((await creds("sync", "--all", "--provider", "codex")).stderr).toBe("[kyora] no kyora-switch slots for codex; `kyora-switch codex save <name>` makes one\n")
  })

  test("the login this laptop uses is refused, unless it is told to take it", async () => {
    await slot("laptop", "LIVE")
    await write(home, ".claude/.credentials.json", login("LIVE"))
    const live = await creds("sync", "--slot", "laptop")
    expect(live.code).toBe(125)
    expect(live.stderr).toStartWith("[kyora] slot claude/laptop is in use locally; syncing it may sign this laptop out. Log in once more for the cloud (`/login`, then `kyora-switch claude save cloud-…`), or use `claude setup-token`; --allow-live takes it anyway\n")
    expect(cloud.credentials.size).toBe(0)
    expect((await creds("sync", "--slot", "laptop", "--allow-live")).code).toBe(0)
  })

  test("a token or key from stdin, with no slot of its own", async () => {
    const sync = (args: string[], stdin: string) => kyora(["session", "creds", "sync", ...args], { cwd: root, stdin })
    expect(await sync(["--setup-token", "--name", "ci"], "tok-1\n")).toEqual({ code: 0, stdout: "uploaded claude/ci (oauth-token) · version 1 · in use by kyora cloud until `kyora session creds return`\n", stderr: "" })
    expect(callsTo("PUT /v1/credentials/claude/ci")[0]!.body).toEqual({ kind: "oauth-token", credential: "tok-1", fingerprint: fingerprint("tok-1"), identity: {} })
    expect((await sync(["--api-key", "--name", "key", "--provider", "codex"], "k")).code).toBe(0)
    expect(callsTo("PUT /v1/credentials/codex/key")[0]!.body).toMatchObject({ kind: "api-key" })
    expect((await sync(["--setup-token", "--name", "ci"], " \n")).stderr).toStartWith("[kyora] nothing on stdin: pipe the token in, e.g. `claude setup-token | kyora session creds sync --setup-token --name ci`\n")
    expect((await sync(["--setup-token", "--name", "a/b"], "x")).stderr).toStartWith("[kyora] --name a/b: letters, digits, . _ -\n")
  })

  test("return writes the refreshed login back and lets the slot go, unless the slot moved on here", async () => {
    cloud.returned = () => login("ROTATED")
    for (const name of ["work", "other"]) await slot(name, "ORIGINAL")
    expect((await creds("sync", "--all")).code).toBe(0)
    expect(await creds("return", "--slot", "work")).toEqual({ code: 0, stdout: "claude/work: returned (the slot holds the latest cloud login)\n", stderr: "" })
    expect(await text(slotFile("work", "credentials.json"))).toBe(login("ROTATED"))
    if (!WINDOWS) expect((await stat(slotFile("work", "credentials.json"))).mode & 0o777).toBe(0o600)
    expect(await json(slotFile("work", "slot.json"))).toEqual({ name: "work", provider: "claude", identity: { account: "work@example.com" }, createdAt: 1, updatedAt: expect.any(Number) })
    expect(Object.keys(await json(uploadsPath()))).toEqual(["claude/other"])

    await write(slotFile("other", "credentials.json"), "", login("HERE"))
    expect(await creds("return", "--slot", "other")).toEqual({
      code: 125, stderr: "", stdout: "claude/other: returned to you, not written (the local login changed while in use by kyora cloud; log in again, or use --force to keep the cloud login)\n",
    })
    expect(await text(slotFile("other", "credentials.json"))).toBe(login("HERE"))
    expect(await kyoraJson(["session", "creds", "return", "--slot", "other", "--force"])).toEqual({ returned: [{ name: "other", written: true, why: "the slot holds the latest cloud login" }] })
    expect(await text(slotFile("other", "credentials.json"))).toBe(login("ROTATED"))
    linkLogin("gone")
    expect((await creds("return", "--slot", "gone")).stdout).toBe("claude/gone: returned to you, not written (no such slot here; the value is not written anywhere)\n")
  })

  test("list shows what kyora cloud holds, and a copy that moved on after it was taken back; rm deletes it", async () => {
    expect(await creds("list")).toEqual({ code: 0, stdout: "kyora cloud holds no credentials; `kyora session creds sync` uploads kyora-switch slots\n", stderr: "" })
    cloud.returned = () => login("ROTATED")
    for (const name of ["work", "spare"]) await slot(name, name)
    await creds("sync", "--all")
    await creds("return", "--slot", "work")
    linkLogin("busy", { kind: "oauth-token", state: "cooling", cooldownUntil: "2026-12-22T12:00:00Z" })
    linkLogin("bad", { state: "revoked", lastError: "signed out" })
    const listed = [
      "claude/spare              oauth        cloud     ok",
      "claude/work               oauth        returned  ok",
      "claude/busy               oauth-token  cloud     rate-limited until 2026-12-22T12:00:00Z",
      "claude/bad                oauth        cloud     revoked: signed out",
      "",
    ].join("\n")
    expect(await creds("list")).toEqual({ code: 0, stdout: listed, stderr: "" })
    cloud.credentials.get("claude/work")!.version++
    const behind = "[kyora] claude/work: a newer login is available in kyora cloud; run `kyora session creds return --slot work` again\n"
    expect(await creds("list")).toEqual({ code: 0, stdout: listed, stderr: behind })
    expect((await kyoraJson(["session", "creds", "list"])).credentials.map((held: { name: string }) => held.name)).toEqual(["spare", "work", "busy", "bad"])

    expect(await creds("rm", "--slot", "spare", "--slot", "bad")).toEqual({ code: 0, stdout: "deleted claude/spare from kyora cloud\ndeleted claude/bad from kyora cloud\n", stderr: "" })
    expect([...cloud.credentials.keys()]).toEqual(["claude/work", "claude/busy"])
    expect(await mark("spare")).toBeUndefined()
    expect(await json(uploadsPath())).toEqual({})
  })

  test("status says when a login in use by the cloud changed here", async () => {
    await makeRepo()
    await slot("work", "ORIGINAL")
    await saveState(state("ro"))
    expect((await creds("sync", "--slot", "work")).code).toBe(0)
    expect((await json(statePath("ro"))).slots).toEqual({ "claude/work": fingerprint("sk-ant-ort01-ORIGINAL") })
    await write(slotFile("work", "credentials.json"), "", login("HERE"))
    const status = await kyora(["session", "status", "ro"])
    expect(status.code).toBe(0)
    expect(status.stderr).toBe("[kyora] slot claude/work: its login changed on this laptop while in use by kyora cloud; the local or cloud login may be signed out\n")
    expect(status.stdout).toContain("\n  agent     unreachable (the sandbox is gone or busy)\n")
  })
})

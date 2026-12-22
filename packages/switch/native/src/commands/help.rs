/// names `kyora-switch` where the command is named
pub const HELP: &str = "\
kyora-switch: hot-swap Claude Code, Codex, OpenCode, Muse, Grok Build and Antigravity logins

usage:
  kyora-switch claude save <slot>       store the Claude account you are logged into
  kyora-switch claude load <slot>       log Claude Code back into a stored account
  kyora-switch claude list              slots for Claude Code
  kyora-switch claude usage             how much quota each stored account has left
  kyora-switch claude refresh           renew the live login and stale slots, then show usage
  kyora-switch claude sync              copy the live login back into its slot
  kyora-switch claude clear             sign out locally, without revoking the account
  kyora-switch claude rm <slot>         delete a slot
  kyora-switch claude rename <a> <b>    rename a slot

  kyora-switch codex save <slot>        same commands for Codex
  kyora-switch codex load <slot>

  kyora-switch opencode save <slot>     and for OpenCode Go / Zen keys, leaving
  kyora-switch opencode load <slot>     every other opencode provider login alone

  kyora-switch muse save <slot>         same commands for Muse
  kyora-switch muse load <slot>
  kyora-switch muse team <slot> <id>    the dev.meta.ai team whose usage the slot shows
  kyora-switch muse team <slot> [unset] show the slot's team, or clear it
  kyora-switch muse web-login <slot>    keep a dev.meta.ai browser session for the slot's usage
  kyora-switch muse web-logout <slot>   forget the slot's browser session

  kyora-switch grok save <slot>         and for Grok Build
  kyora-switch grok load <slot>

  kyora-switch agy save <slot>          and for Antigravity (agy): manual loads only,
  kyora-switch agy load <slot>          never switched automatically

  kyora-switch tokens --since <time>    tokens every harness on this machine used since then,
                                        by message time, per model, hour and session
  kyora-switch status                   which account each CLI is logged into, and its data collection
  kyora-switch usage                    remaining quota across every stored account
  kyora-switch refresh                  renew the live logins and stale slots, then show usage
  kyora-switch sync                     copy each live login back into its slot
  kyora-switch doctor                   where each CLI keeps its auth on this machine
  kyora-switch private on|off           hide account emails everywhere, show only the plan

status, list, usage and load update the slot for the current local login.
Only refresh renews logins: usage reads quota and never calls a token server.
A renewal that failed is retried after an hour, or at once by
`kyora-switch <cli> refresh`; a refused refresh token only after a new save.

A slot uploaded with `kyora session creds sync` is in use by kyora cloud until
`kyora session creds return`: local sync and refresh skip it,
and load, save and rename refuse it (load and save take --force).

options:
  --json         machine-readable output (list, status, usage)
  --refresh      usage: run refresh first
  --no-renew     accepted and ignored: usage never renews a login
  --force        load or save a slot in use by kyora cloud, or load agy while it runs
  --private      hide account emails for this command (KYORA_SWITCH_PRIVATE=1 too)
  --reveal       show them for this command, even in private mode
  --since, --until  tokens: an ISO 8601 time (local time without an offset) or now
  --prices openrouter  tokens --since: price each model at OpenRouter's public list
  --project <dir>  tokens --since: only sessions run in this directory or below it
  -y, --yes      skip the confirmation on rm
  -h, --help     this help

Slots live in ~/.kyora/switch/<provider> (override with KYORA_SWITCH_DIR). Every
load backs the outgoing login up first, so a switch made before saving is still
recoverable.";

#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { runKyora } from "./kyora-main"
import { setNoteName } from "./output"

// kyora-vms, the deprecated name: `kyora-vms <args…>` is `kyora vm <args…>`
setNoteName("kyora-vms")
runKyora(["vm", ...process.argv.slice(2)])

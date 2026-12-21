#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { runKyora } from "./kyora-main"

runKyora(process.argv.slice(2))

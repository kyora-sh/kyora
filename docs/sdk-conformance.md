# SDK conformance

[The interface](../packages/sdk/conformance/interface.yaml) names the public methods and their behavior.
Wire types refer to [OpenAPI](../packages/sdk/typescript/openapi.yaml).
The driver starts an HTTP server on loopback for each call. Only the driver sees the expected requests, results and errors.

From the repository root, install with `bun install --frozen-lockfile`. Run one case from the suite directory.

```sh
cd packages/sdk/conformance
bun run conformance --adapter "bun ../typescript/conformance/adapter.ts" --case exec-stream
```

The TypeScript SDK also runs in workerd, the runtime of Cloudflare Workers. Build it first (`bun run build` in `packages/sdk/typescript`), then use the adapter `bun ../typescript/conformance/workerd-adapter.ts`. Its arguments are compatibility flags.

Quote globs such as `'exec-*'`. Omit `--case` for all cases. Run `bun test` here to check coverage, case structure and driver failures.

The suite leaves default and doubled poll intervals, the exact lost-poll limit, transport exception redaction, header limits on error reads and replay callback cleanup to SDK tests.
The driver watches for late requests for 80 ms after the final reply in each case.

## Add a method

1. Give the method a neutral camelCase name in `interface.yaml`. List its operation ids, typed arguments, options and result. Mark streams, paging, waits and idempotency. Remove any corresponding deferral. Add numbered rules for new behavior.
2. Add JSON under `cases/` following [the schema](../packages/sdk/conformance/case.schema.json). Cite rule ids. Each call scripts one request and reply per attempt. Assert the decoded path segments, query pairs, relevant headers and body. Authorization and idempotency headers must be absent unless specified. A header given as `null` must be absent too. A header value like `$key:first` binds a generated key for reuse in the case. For large request bodies give the size and SHA-256 digest.
3. Expect a result or typed error and any ordered events. Keep fixtures language independent. Use small delays and allow for slow machines.
4. Implement the method in every SDK and expose it in each adapter. Run the new case against each.

## Add an SDK

Generate the wire types, operations and error catalog from the same OpenAPI file. Check the generated output for drift in CI.
Write a small program using only the public SDK and [the JSON lines protocol](../packages/sdk/conformance/PROTOCOL.md).
Report the SDK's own methods and defaults. Map calls and values without adding retries, polling or assertions.
Cases exercise client and call timeouts. The suite compares fixed defaults without waiting for them to expire. This leaves exec recovery by key after the start limit unproven by the suite.
Use a fake clock or injected timers in each SDK to test that it applies the timeout policy. Test rejection of non-boolean force in SDKs that allow such inputs.
Run all cases with its adapter command. Add the SDK, setup steps and command to the `conformance` matrix in `.github/workflows/ci.yml`. Every method and rule applies to every SDK.

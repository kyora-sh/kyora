# SDK conformance

[The interface](../packages/sdk/conformance/interface.yaml) names the public methods and their behavior.
Wire types refer to [OpenAPI](../packages/sdk/typescript/openapi.yaml).
The driver starts an HTTP server on loopback for each case. Only the driver sees the expected requests, results and errors.

From the repository root, install with `bun install --frozen-lockfile`. Run one case from the suite directory.

```sh
cd packages/sdk/conformance
bun run conformance --adapter "bun ../typescript/conformance/adapter.ts" --case exec-stream
```

Quote globs such as `'exec-*'`. Omit `--case` for all cases. Run `bun test` here to check coverage, case structure and driver failures.

## Add a method

1. Give the method a neutral camelCase name in `interface.yaml`. List its operation ids, typed arguments, options and result. Mark streams, paging, waits and idempotency. Remove any corresponding deferral. Add numbered rules for new behavior.
2. Add JSON under `cases/` following [the schema](../packages/sdk/conformance/case.schema.json). Cite rule ids. Each call scripts one request and reply per attempt. Assert the decoded path segments, query pairs, relevant headers and body. Authorization and idempotency headers must be absent unless specified. A header value like `$key:first` binds a generated key for reuse in the case. For large request bodies give the size and SHA-256 digest.
3. Expect a result or typed error and any ordered events. Keep fixtures language independent. Use small delays and allow for slow machines.
4. Implement the method in every SDK and expose it in each adapter. Run the new case against each.

## Add an SDK

Generate the wire types, operations and error catalog from the same OpenAPI file. Check the generated output for drift in CI.
Write a small program using only the public SDK and [the JSON lines protocol](../packages/sdk/conformance/PROTOCOL.md).
Report the SDK's own methods and defaults. Map calls and values without adding retries, polling or assertions.
Run all cases with its adapter command. Add the SDK, setup steps and command to the `conformance` matrix in `.github/workflows/ci.yml`. Every method and rule applies to every SDK.

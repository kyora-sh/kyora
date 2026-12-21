# kyora SDK for Java

The kyora API for Java: create sandboxes, run commands in them, move files in and out, snapshot and restore them, expose their ports and manage tokens. Typed from the API's OpenAPI document, with typed errors, retries that honour `Retry-After`, automatic idempotency keys and a deadline on every call that waits.

## Install

Java 17 or later. Add the kyora repository and the SDK dependency. The SDK uses `jackson-core` from Maven Central for JSON.

Maven

```xml
<repositories>
  <repository>
    <id>kyora</id>
    <url>https://maven.kyora.sh</url>
  </repository>
</repositories>

<dependencies>
  <dependency>
    <groupId>sh.kyora</groupId>
    <artifactId>kyora-sdk</artifactId>
    <version>0.4.0</version>
  </dependency>
</dependencies>
```

Gradle (Kotlin DSL)

```kotlin
repositories {
    mavenCentral()
    maven("https://maven.kyora.sh") {
        content { includeGroup("sh.kyora") }
    }
}

dependencies {
    implementation("sh.kyora:kyora-sdk:0.4.0")
}
```

## Example

```java
import java.time.Duration;
import java.util.Map;
import sh.kyora.sdk.*;
import sh.kyora.sdk.model.*;

Kyora kyora = Kyora.create();

Sandbox sandbox = kyora.sandboxes().create(CreateSandboxRequest.builder()
        .vcpus(2).memoryMb(4096).network(NetworkMode.NONE).ttlSeconds(900).labels(Map.of("app", "doc-agent"))
        .build());
try {
    kyora.files().upload(sandbox.id(), Map.of("inbox/contract.txt", document));

    ExecResult result = kyora.exec().run(sandbox.id(),
            ExecRequest.builder().cmd("sh", "-c", "wc -w inbox/* > summary.txt").cwd("/work").build(),
            ExecOptions.builder().timeout(Duration.ofMinutes(5)).build());
    if (!result.succeeded()) throw new IllegalStateException(result.stderrText());

    byte[] summary = kyora.files().read(sandbox.id(), "/work/summary.txt");
} finally {
    kyora.sandboxes().delete(sandbox.id());
}
```

`Kyora.create()` takes the token from `KYORA_TOKEN`. `Kyora.builder()` sets `token`, `baseUrl` (default `KYORA_VMS_URL` when set, then `https://api.kyora.sh`), `region`, `timeout`, `retry` and an `httpClient` of your own. One client serves many threads.

## Errors

Every failure of a call is an unchecked `KyoraException`:

| method | |
| --- | --- |
| `code()` | the API's error code (`ErrorCodes` lists them), or one of the SDK's own: `timeout`, `network_error`, `bad_response`, `stream_lost`, `exec_error` |
| `status()` | the HTTP status, 0 when nothing answered |
| `errorClass()` | `TRANSIENT`, `LIMIT`, `CONFLICT`, `NOT_FOUND`, `AUTH`, `INVALID` or `UNAVAILABLE` |
| `retryable()` | the same request can succeed later |
| `retryAfter()` | the least wait kyora asked for, when it did |
| `operation()` | the API operation that failed |

Branch on `code()` or `errorClass()`, never on the message. A code newer than the SDK is classed by its status. Arguments that can't be sent are an `IllegalArgumentException`.

## Retries, deadlines and cancellation

A call that fails with a retryable error is repeated, up to 4 tries, after the `Retry-After` kyora sends (or a backoff from 250 ms). Only requests that are safe to repeat are: reads, `PUT`, `PATCH` and `DELETE`, and creates, which carry an idempotency key. Other writes are repeated only after a 429. `RetryOptions.NONE` makes one try.

Options take a `timeout` and a `deadline`; the earlier one bounds the whole call, waits and retries included. Calls that don't stream default to 30 s, creates to 2 min, and waiting for a state to an hour.

Calls block. Interrupting the thread stops the request and ends the call with a `CancellationException`. `async` runs a call on its own thread. Calling `cancel(true)` on the future interrupts the call. Calling `cancel(false)` lets a running call finish.

```java
CompletableFuture<Snapshot> snapshot = kyora.async(k -> k.snapshots().create(sandbox.id()));
```

## Streaming a command

```java
try (ExecStream stream = kyora.exec().stream(sandbox.id(), ExecRequest.builder().cmd("pytest", "-q").build())) {
    while (stream.hasNext()) System.out.writeBytes(stream.next().data());
    System.out.println(stream.result().exitCode());
}
```

A piece of output may end mid-line or mid-character. Closing the stream early stops the command; `detach()` leaves it running. `run` with `onOutput` does the same with a callback.

Every command runs under a key. When its stream breaks the command keeps running, and the SDK reattaches from the bytes it already has, for up to 2 minutes. At its deadline `run` throws an `ExecDetachedException` with the command's `execId()`, `key()` and `offsets()`, and the command keeps running: get the rest with `exec().attach(...)`, or run the same request with the same key again. The result keeps up to 16 MiB of each stream (`maxOutputBytes`); `stdoutTruncated()` and `stderrTruncated()` say when output is missing.

## Listings

```java
ListOptions options = ListOptions.builder().labels(Map.of("run", "42")).build();
for (Sandbox found : kyora.sandboxes().iterate(options)) kyora.sandboxes().delete(found.id());
```

`iterate` follows the cursors; `list` answers one page.

## Models

Models are immutable, with builders. Optional and nullable fields are `Optional`. Fields and enum values newer than the SDK never fail a call: `toMap()` has every field, and enums compare by value (`NetworkMode.of("...")`).

`kyora.call(Operation, CallInput)` sends any operation of the API with the same errors and retries. Without a method of their own yet: computer use and live views, terminals and account images.

## Developing

```bash
./mvnw package                    # compile, test, jar, sources and javadoc
bun scripts/generate.ts           # models, operations and error codes from ../typescript/openapi.yaml
bun scripts/generate.ts --check
```

`conformance/` holds the adapter for the suite in `../conformance`. It is not part of the package.

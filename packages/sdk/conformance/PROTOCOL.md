# SDK adapter protocol v1

Run one long-lived process. Read UTF-8 JSON objects, one per line on stdin.
Write and flush exactly one JSON line per request on stdout. Diagnostics go
to stderr. There is only one outstanding request. No greeting, request ids,
network setup, test data or assertions in the adapter. Finish each operation
before reading the next line, including callbacks, stream reads and cleanup.
A cleanup the SDK leaves in the background has to go on while the adapter waits
for that line.
Use the public SDK. Resolve futures or block, and handle returned errors just
like exceptions. Each call gets a fresh client. The driver clears KYORA_TOKEN
unless a case sets envToken. It starts a separate adapter process with that
KYORA_TOKEN. Leave token lookup and explicit token precedence to the SDK.

## Describe

First request and example reply (method list abbreviated).

```json
{"op":"describe"}
{"methods":["health","sandboxes.create"],"defaults":{"baseUrl":"https://example.org","timeoutMs":30000,"retry":{"maxAttempts":4,"baseDelayMs":250,"maxDelayMs":5000,"maxRetryAfterMs":30000},"timeouts":{"createMs":120000,"queueGraceMs":60000,"pollMs":3600000,"transferMs":600000,"streamMs":null,"execStartMs":120000,"execAttachMs":30000,"execIdleMs":60000,"reattachWindowMs":120000}}}
```

If description requires a client, pass a valid explicit token since the environment token may be invalid.
Report every implemented method using the exact names in interface.yaml,
once each in any order. Report the SDK's own defaults, in milliseconds,
including its real base URL. The driver resolves the expected URL from the
first OpenAPI server. Do not fetch it. Report all defaults.timeouts fields
from the SDK. Null means unbounded. See timeoutPolicy in interface.yaml for
the methods each timeout applies to.

## Call

```json
{"op":"call","client":{"baseUrl":"http://127.0.0.1:12345","token":"test"},"method":"sandboxes.get","args":{"id":"sb_a"},"options":{"timeoutMs":5000}}
```

All four fields are present. Pass client fields to the constructor. Use
only the supplied baseUrl. Omitted options retain SDK defaults. Map args by
name to method parameters and options to flags, keyword arguments, builders
or an options struct. The interface defines names and types. Method options
default to Call. An absent streams, pages, waits or idempotencyKey flag
means false. For raw call, "*" selects args.operation by OpenAPI operationId.
Use its parameters, request body, response, stream and header definitions.
For raw calls, input.headers override options.headers case-insensitively.
Input path maps names to strings or integers, query to strings, numbers,
booleans or string arrays. Headers and stringMap have string values.
fileMap maps paths to strings or bytes. Wire names refer to
../typescript/openapi.yaml at #/components/schemas/Name for wire.Name,
with .property selecting a property and -field excluding a field. A trailing
? means optional, [] means array, | means union, extends includes base fields.
Preserve explicit null, false and zero. Use wire spelling for model fields
and neutral camelCase for SDK-only fields. Exclude unset fields. Use JSON
objects or maps for unsupported model types, strings for enum values, and
arrays for iterables. Do not infer defaults from the test server.

Durations are milliseconds. deadlineMs is a signed offset from now.
Convert once at call start to an absolute SDK deadline. cancelAfterMs arms
a separate caller cancellation (zero means already cancelled). Use the
SDK's signal, context, task cancellation or thread interruption. Dispose
timers after completion. Let the SDK perform waits, retries and cleanup.
The adapter must never implement polling or issue cleanup requests itself.

A scripted tar entry expects text with mode 0644 by default. A case may
use {"text":"echo hi","mode":493} for an explicit mode. The adapter only
receives the input files.

## Reply

```json
{"result":{"items":[],"nextCursor":null},"events":[]}
{"error":{"code":"not_found","class":"not_found","status":404,"retryable":false,"retryAfterMs":null,"operation":"getSandbox","message":"getSandbox: missing"},"events":[]}
```

Exactly one of result and error, plus events (always an array). Preserve
ordered callback events even on error. Use null for void, empty optional
results and absent nullable fields. Use a single object {"base64":"AP8="}
for bytes anywhere, standard padded base64. Input byteStream is
{"chunks":["AA==","/w=="]} with base64 chunks. Anywhere an input accepts bytes or byteStream, also
accept {"fill":0,"size":67108865}. Supply exactly size copies of the byte
fill (0 to 255) as bytes or a stream. The driver also expands fill and size
in expectations and stdoutBytes in scripted chunks and expected events
(stdout frames of x bytes, split every 32768 bytes). Replies always carry actual base64, including captures of 16 MiB.
Drain binary result streams
to a single bytes object, ignoring transport chunk boundaries. For raw
binary, HEAD or NDJSON responses return {"status":200,"body":{"base64":""}}
with actual status and all bytes. Raw JSON and void use regular results.
Page<T> is {"items":[...],"nextCursor":string or null}. Include prefixes
on ObjectPage. Iterate returns one flat array in order. Never return partial
results on failure.

Always collect these events where supported by the method, in observed order.

- exec.run and exec.attach emit {"type":"stdout","data":{"base64":"YQ=="}} or
  the stderr equivalent per output callback. The result is ExecResult,
  including both captured byte fields. No event for control frames.
  With top-level "failOutput":true, record the first output event and fail
  that callback with a distinct error. For an event iterator, fail the consumer
  and stop reading at that event. Report the propagated error as callback_error
  with the other caller_error fields. Never synthesize it after a successful call.
  With top-level "outputDelayMs", record each output event first, then wait that
  long in its callback. For an event iterator, wait before reading the next event.
- sandboxes.create and snapshots.restore emit {"type":"replayed","value":true}
  (or false or null) and {"type":"queued","value":<ticket>} for each ticket.
- sandboxes.waitUntilRunning, snapshots.create and snapshots.restore emit
  {"type":"progress","value":<model>} for each progress callback, including
  initial and terminal values when waiting.

SDK errors carry all seven fields above. Use status 0 without HTTP status,
operationId or null, and retryAfterMs null when absent. Preserve the SDK's
message and unknown codes. Include sandboxId for failed restores left in place and omit it after cleanup,
and execId, key (each nullable) and offsets on every terminal SDK error after an exec starts,
and on one that ends recovery while it is unclear whether the exec started.
Normalize only an SDK argument error with no SDK code to code "caller_error",
class "invalid", status 0, retryable false, operation and retryAfterMs null.
A caller cancellation has the same shape with code "cancelled". Use a
nonempty diagnostic message for both. Preserve coded SDK validation errors.
Unexpected adapter errors must fail the process with a diagnostic on stderr.
If requested with top-level "inspect":true, include an additional reply
field "inspection" containing the SDK client's normal string or debug
representation as a string, without adapter redaction.

## Shutdown

Reply {"ok":true} to {"op":"shutdown"}, flush and exit successfully.
On EOF release resources and exit without an extra line.

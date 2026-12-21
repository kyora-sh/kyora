# kyora for Go

Create sandboxes, run commands, transfer files and manage kyora resources. Requires Go 1.24 or newer and uses only the standard library.

## Install from a checkout

From your application's Go module, point the replacement at this directory.

```sh
go mod edit -replace github.com/kyora-sh/kyora/packages/sdk/go=../kyora/packages/sdk/go
go get github.com/kyora-sh/kyora/packages/sdk/go
```

## Run a command

Set `KYORA_TOKEN` or supply `Options.Token` with `kyora.Ptr(token)`. The client uses `KYORA_VMS_URL` or the OpenAPI server by default.

```go
package main

import (
    "context"
    "fmt"
    "log"
    "time"

    "github.com/kyora-sh/kyora/packages/sdk/go"
)

func main() {
    if err := run(); err != nil {
        log.Fatal(err)
    }
}

func run() error {
    client, err := kyora.New(kyora.Options{})
    if err != nil {
        return err
    }
    ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
    defer cancel()
    spec := kyora.CreateSandboxRequest{TTLSeconds: kyora.Ptr(900)}
    box, err := client.Sandboxes.Create(ctx, spec, kyora.CreateOptions{})
    if err != nil {
        return err
    }
    defer client.Sandboxes.Delete(context.WithoutCancel(ctx), box.ID, kyora.CallOptions{})

    cmd := kyora.ExecRequest{Cmd: []string{"echo", "hello"}}
    result, err := client.Exec.Run(ctx, box.ID, cmd, kyora.ExecOptions{})
    if err != nil {
        return err
    }
    fmt.Print(string(result.Stdout))
    return nil
}
```

## Errors and deadlines

Use `var apiErr *kyora.Error` and `errors.As(err, &apiErr)` to read `Code`, `Class`, `Status`, `Operation`, `Retryable` and `RetryAfterMs`. Safe requests get up to four attempts. Use `RetryOptions{Disabled: true}` for a single attempt. A context deadline bounds reads, retries and waits.

An exec deadline detaches from the command. If the error carries `ExecID` and `Offsets`, resume with `Exec.Attach` and `AttachOptions{From: *apiErr.Offsets}`. Cancelling the context asks kyora to stop a known command unless `CancelOnAbort` is set to `kyora.Ptr(false)`.

## Streaming

```go
for event, err := range client.Exec.Events(ctx, box.ID, cmd, kyora.ExecOptions{}) {
    if err != nil {
        return err
    }
    if event.Result != nil {
        break
    }
    fmt.Printf("%s: %s", event.Stream, event.Data)
}
```

`Exec.Events` and `Exec.AttachEvents` yield each output chunk and a final collected result. The default capture limit is 16 MiB per stream. Use `Sandboxes.Iterate`, `Snapshots.Iterate` and `Storage.Objects.Iterate` to follow cursors. For uploads from a stream, pass an `io.ReadCloser` whose `Close` interrupts a blocked read so cancellation can stop it. Close the readers from `Files.DownloadTar` and `Storage.Objects.GetStream` after use.

`Client.Call` takes an OpenAPI operation ID and `kyora.Input`. For HEAD, binary and NDJSON responses it returns an `*http.Response` whose body the caller closes.

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"maps"
	"net/http"
	"os"
	"slices"
	"time"

	k "github.com/kyora-sh/kyora/packages/sdk/go"
)

type object = map[string]any
type raw = json.RawMessage

type request struct {
	Op, Method string
	Inspect    bool
	Client     struct {
		BaseURL, Region, UserAgent string
		Token                      *string
		TimeoutMs                  *int64
		Retry                      raw
	}
	Args struct {
		ID, Ticket, Snapshot, ExecID string
Operation, Month, Label, Name string
Key, Bucket, Hostname, Path string
Binding, Delivery string
		Region                                                                                                      *string
		Spec                                                                                                        k.CreateSandboxRequest
		Request, Change, Files, Data, Archive, Sandbox                                                              raw
		Input                                                                                                       k.Input
		Paths, Origins                                                                                              []string
		Target                                                                                                      k.DomainTarget
		Port                                                                                                        int
		Wait                                                                                                        *int
	}
	Options struct {
		TimeoutMs, DeadlineMs, CancelAfterMs *int64
IntervalMs, ReattachWindowMs, IdleMs *int64
		Retry                                                                      raw
		Headers, Labels                                                            map[string]string
		Cursor, Prefix, Dest string
ContentType, IdempotencyKey, Org                     string
		Name, Region, DCV                                                          *string
		Wait, CancelOnAbort, Public, Trusted                                       *bool
		Force                                                                      bool
		Limit                                                                      int
		MaxOutputBytes                                                             *int
		From                                                                       k.Offsets
	}
}

func parse[T any](data raw) T {
	var out T
	if len(data) > 0 {
		if err := json.Unmarshal(data, &out); err != nil {
			panic(err)
		}
	}
	return out
}

func ms(v *int64) *time.Duration {
	if v == nil {
		return nil
	}
	return k.Ptr(time.Duration(*v) * time.Millisecond)
}

func retry(data raw) k.RetryOptions {
	if string(data) == "false" {
		return k.RetryOptions{Disabled: true}
	}
	r := parse[struct {
		MaxAttempts                              int
		BaseDelayMs, MaxDelayMs, MaxRetryAfterMs *int64
	}](data)
	return k.RetryOptions{MaxAttempts: r.MaxAttempts, BaseDelay: ms(r.BaseDelayMs), MaxDelay: ms(r.MaxDelayMs), MaxRetryAfter: ms(r.MaxRetryAfterMs)}
}

func binary(b []byte) object { return object{"base64": base64.StdEncoding.EncodeToString(b)} }

func input(v any) any {
	m, ok := v.(object)
	if !ok {
		return v
	}
	decode := func(s any) []byte {
		b, err := base64.StdEncoding.DecodeString(s.(string))
		if err != nil {
			panic(err)
		}
		return b
	}
	if b, ok := m["base64"]; ok {
		return decode(b)
	}
	if b, ok := m["fill"]; ok {
		return bytes.Repeat([]byte{byte(b.(float64))}, int(m["size"].(float64)))
	}
	if chunks, ok := m["chunks"]; ok {
		var readers []io.Reader
		for _, chunk := range chunks.([]any) {
			readers = append(readers, bytes.NewReader(decode(chunk)))
		}
		return io.MultiReader(readers...)
	}
	return m
}

func fileBytes(v any) []byte {
	if s, ok := v.(string); ok {
		return []byte(s)
	}
	return input(v).([]byte)
}

func collect[T any](it iter.Seq2[T, error]) ([]T, error) {
	out := []T{}
	for item, err := range it {
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, nil
}

func drain(r io.ReadCloser) (any, error) {
	defer r.Close()
	b, err := io.ReadAll(r)
	return binary(b), err
}

func result(v any) (any, error) {
	switch x := v.(type) {
	case k.Placement:
		if x.Sandbox != nil {
			return x.Sandbox, nil
		}
		return x.QueueTicket, nil
	case []byte:
		return binary(x), nil
	case io.ReadCloser:
		return drain(x)
	case *http.Response:
		b, err := drain(x.Body)
		return object{"status": x.StatusCode, "body": b}, err
	case k.ExecResult:
		return object{"exitCode": x.ExitCode, "signal": x.Signal, "durationMs": x.DurationMs, "timedOut": x.TimedOut, "stdout": binary(x.Stdout), "stderr": binary(x.Stderr), "truncated": x.Truncated, "execId": x.ExecID, "key": x.Key}, nil
	case []k.Entry:
		entries := []object{}
		for _, e := range x {
			entries = append(entries, object{"name": e.Name, "type": e.Type, "linkname": e.Linkname, "mode": e.Mode, "mtime": e.Mtime, "size": e.Size, "data": binary(e.Data)})
		}
		return entries, nil
	}
	return v, nil
}

func describe() object {
	retry := k.DefaultRetry()
	var req request
	return object{
		"methods": slices.Sorted(maps.Keys(req.methods(context.Background(), nil, nil))),
		"defaults": object{
			"baseUrl": k.DefaultBaseURL, "timeoutMs": k.DefaultTimeout.Milliseconds(),
			"retry": object{"maxAttempts": retry.MaxAttempts, "baseDelayMs": retry.BaseDelay.Milliseconds(), "maxDelayMs": retry.MaxDelay.Milliseconds(), "maxRetryAfterMs": retry.MaxRetryAfter.Milliseconds()},
			"timeouts": object{
				"createMs": k.CreateTimeout.Milliseconds(), "queueGraceMs": k.QueueGrace.Milliseconds(), "pollMs": k.PollTimeout.Milliseconds(), "transferMs": k.TransferTimeout.Milliseconds(), "streamMs": nil,
				"execStartMs": k.ExecStartTimeout.Milliseconds(), "execAttachMs": k.ExecAttachTimeout.Milliseconds(), "execIdleMs": k.ExecIdleTimeout.Milliseconds(), "reattachWindowMs": k.ReattachWindow.Milliseconds(),
			},
		},
	}
}

func (q request) call() object {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if d := ms(q.Options.DeadlineMs); d != nil {
		var release context.CancelFunc
		ctx, release = context.WithDeadline(ctx, time.Now().Add(*d))
		defer release()
	}
	if d := ms(q.Options.CancelAfterMs); d != nil {
		if *d <= 0 {
			cancel()
		} else {
			timer := time.AfterFunc(*d, cancel)
			defer timer.Stop()
		}
	}
	c := q.Client
	client, err := k.New(k.Options{BaseURL: c.BaseURL, Token: c.Token, Region: c.Region, UserAgent: c.UserAgent, Timeout: ms(c.TimeoutMs), Retry: retry(c.Retry)})
	out := object{}
	events := []object{}
	if q.Inspect {
		out["inspection"] = fmt.Sprintf("%#v", client)
	}
	var v any
	if err == nil {
		v, err = q.methods(ctx, client, func(event object) { events = append(events, event) })[q.Method]()
	}
	if err == nil {
		v, err = result(v)
	}
	if err == nil {
		out["result"] = v
	} else {
		var e *k.Error
		if !errors.As(err, &e) {
			panic(err)
		}
		detail := object{"code": e.Code, "class": e.Class, "status": e.Status, "retryable": e.Retryable, "retryAfterMs": e.RetryAfterMs, "message": e.Error(), "operation": nil}
		if e.Operation != "" {
			detail["operation"] = e.Operation
		}
		if e.SandboxID != "" {
			detail["sandboxId"] = e.SandboxID
		}
		if e.Offsets != nil {
			detail["execId"] = e.ExecID
			detail["key"] = e.Key
			detail["offsets"] = e.Offsets
		}
		out["error"] = detail
	}
	out["events"] = events
	return out
}

func main() {
	dec, enc := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var q request
		if err := dec.Decode(&q); err == io.EOF {
			return
		} else if err != nil {
			panic(err)
		}
		var response object
		switch q.Op {
		case "describe":
			response = describe()
		case "call":
			response = q.call()
		case "shutdown":
			response = object{"ok": true}
		default:
			panic("unexpected operation")
		}
		if err := enc.Encode(response); err != nil {
			panic(err)
		}
		if q.Op == "shutdown" {
			return
		}
	}
}

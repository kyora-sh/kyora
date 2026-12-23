package kyora

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"iter"
	"net/http"
	"time"
)

type Exec struct{ t *transport }

type Offsets struct {
	Stdout int64 `json:"stdout"`
	Stderr int64 `json:"stderr"`
}

type Truncated struct {
	Stdout bool `json:"stdout"`
	Stderr bool `json:"stderr"`
}

type ExecResult struct {
	ExitCode       *int
	Signal         any
	TimedOut       bool
	DurationMs     float64
	Stdout, Stderr []byte
	Truncated      Truncated
	ExecID, Key    *string
}

type ExecOptions struct {
	Timeout, ReattachWindow, Idle *time.Duration
	MaxOutputBytes                *int
	CancelOnAbort                 *bool
	OnOutput                      func(stream string, data []byte) error
	emit                          func(ExecEvent) bool
}

type AttachOptions struct {
	ExecOptions
	From Offsets
}

type ExecEvent struct {
	Stream      string
	Data        []byte
	ExecID, Key string
	Offsets     Offsets
	Result      *ExecResult
}

func (x Exec) Run(ctx context.Context, sandbox string, request ExecRequest, o ExecOptions) (ExecResult, error) {
	if request.Key == nil {
		request.Key = Ptr(randomKey())
	} else if *request.Key == "" {
		return ExecResult{}, caller("empty exec key")
	}
	request.Resumable = Ptr(true)
	return x.drive(ctx, sandbox, &request, nil, Offsets{}, o)
}

func (x Exec) Attach(ctx context.Context, sandbox, id string, o AttachOptions) (ExecResult, error) {
	return x.drive(ctx, sandbox, nil, &id, o.From, o.ExecOptions)
}

func (x Exec) Events(ctx context.Context, sandbox string, request ExecRequest, o ExecOptions) iter.Seq2[ExecEvent, error] {
	return events(o, func(opts ExecOptions) (ExecResult, error) { return x.Run(ctx, sandbox, request, opts) })
}

func (x Exec) AttachEvents(ctx context.Context, sandbox, id string, o AttachOptions) iter.Seq2[ExecEvent, error] {
	return events(o.ExecOptions, func(opts ExecOptions) (ExecResult, error) {
		return x.Attach(ctx, sandbox, id, AttachOptions{opts, o.From})
	})
}

func events(options ExecOptions, run func(ExecOptions) (ExecResult, error)) iter.Seq2[ExecEvent, error] {
	return func(yield func(ExecEvent, error) bool) {
		o := options
		stopped := false
		o.emit = func(event ExecEvent) bool {
			stopped = !yield(event, nil)
			return !stopped
		}
		result, err := run(o)
		if stopped {
			return
		}
		if err != nil {
			yield(ExecEvent{}, err)
			return
		}
		yield(ExecEvent{Result: &result}, nil)
	}
}

func (x Exec) Cancel(ctx context.Context, sandbox, id string, o CallOptions) (ExecCancelResponse, error) {
	var answer ExecCancelResponse
	in := Input{Path: Params{"id": sandbox, "execId": id}}
	_, e := x.t.request(ctx, "cancelExec", in, o, func(r *http.Response, b []byte, _ int) *Error {
		var body struct {
			Cancelled *bool
			Running   Nullable[bool]
		}
		if json.Unmarshal(b, &body) != nil || body.Cancelled == nil {
			return bad("cancelExec", r.StatusCode, "missing cancellation result")
		}
		running, present := body.Running.Get()
		if present && running == nil {
			return bad("cancelExec", r.StatusCode, "invalid running flag")
		}
		answer = ExecCancelResponse{Cancelled: *body.Cancelled, Running: running}
		return nil
	})
	if e != nil {
		return ExecCancelResponse{}, e
	}
	return answer, nil
}

type collector struct {
	ExecResult
	offsets Offsets
	started bool
	options ExecOptions
}

func (c *collector) channels(stream string) (*int64, *[]byte, *bool) {
	if stream == "stdout" {
		return &c.offsets.Stdout, &c.Stdout, &c.Truncated.Stdout
	}
	return &c.offsets.Stderr, &c.Stderr, &c.Truncated.Stderr
}

func (c *collector) output(stream string, data []byte) error {
	offset, out, truncated := c.channels(stream)
	*offset += int64(len(data))
	room := max(0, value(c.options.MaxOutputBytes, 16<<20)-len(*out))
	*out = append(*out, data[:min(room, len(data))]...)
	if room < len(data) {
		*truncated = true
	}
	if c.options.OnOutput != nil {
		if err := c.options.OnOutput(stream, data); err != nil {
			e := caller("output callback failed")
			e.Code = "callback_error"
			e.cause = &callerCause{err}
			return e
		}
	}
	if c.options.emit != nil {
		event := ExecEvent{Stream: stream, Data: data, ExecID: value(c.ExecID, ""), Key: value(c.Key, ""), Offsets: c.offsets}
		if !c.options.emit(event) {
			return context.Canceled
		}
	}
	return nil
}

func (c *collector) exit(f ExecFrame) {
	c.ExitCode, _ = f.Code.Get()
	c.Signal = f.Signal
	c.DurationMs = value(f.DurationMs, 0)
	c.TimedOut = value(f.TimedOut, false)
	if f.Bytes != nil {
		c.Truncated.Stdout = c.Truncated.Stdout || f.Bytes.Stdout > c.offsets.Stdout
		c.Truncated.Stderr = c.Truncated.Stderr || f.Bytes.Stderr > c.offsets.Stderr
	}
}

type idleReader struct {
	io.ReadCloser
	armed, cloud bool
	idle         time.Duration
	machine      time.Time
}

func (r *idleReader) Read(b []byte) (int, error) {
	if !r.armed {
		return r.ReadCloser.Read(b)
	}
	wait := r.idle
	if r.cloud {
		wait -= time.Since(r.machine)
	}
	if wait <= 0 {
		return 0, io.ErrNoProgress
	}
	timer := time.AfterFunc(wait, func() { r.Close() })
	defer timer.Stop()
	return r.ReadCloser.Read(b)
}

func (c *collector) read(ctx context.Context, t *transport, r *http.Response) (done, progress bool, err error) {
	defer r.Body.Close()
	reader := &idleReader{
		ReadCloser: r.Body,
		idle:       value(c.options.Idle, ExecIdleTimeout),
		armed:      r.Header.Get("X-Kyora-Keepalive-Ms") != "" || c.ExecID != nil,
		machine:    time.Now(),
	}
	lines := bufio.NewScanner(reader)
	lines.Buffer(nil, 64<<20)
	for lines.Scan() && ctx.Err() == nil {
		line := lines.Bytes()
		var f ExecFrame
		if json.Unmarshal(line, &f) == nil && f.Type != "" {
			if f.Type == "ping" && f.From == "cloud" {
				reader.cloud = true
			} else {
				reader.machine = time.Now()
			}
			switch f.Type {
			case "started", "attached":
				reader.armed = true
				c.started = true
				if f.ID != nil && (f.Type == "attached" || value(f.Resumable, false)) {
					c.ExecID = f.ID
				}
				if f.Key != nil {
					c.Key = f.Key
				}
			case "ping":
				reader.armed = true
				if f.From != "cloud" && c.ExecID != nil {
					progress = true
				}
			case "stdout", "stderr":
				c.started = true
				data := []byte(value(f.Data, ""))
				if f.B64 != nil {
					data, err = base64.StdEncoding.DecodeString(*f.B64)
					if err != nil {
						return false, progress, nil
					}
				}
				progress = progress || len(data) > 0
				handed := time.Now()
				if err = c.output(f.Type, data); err != nil {
					return false, progress, err
				}
				reader.machine = reader.machine.Add(time.Since(handed))
			case "gap":
				stream := string(value(f.Stream, ""))
				if stream == "stdout" || stream == "stderr" {
					offset, _, truncated := c.channels(stream)
					if f.To != nil && *f.To > *offset {
						*offset = *f.To
						*truncated = true
						progress = true
					}
				}
			case "exit":
				c.exit(f)
				return true, progress, nil
			case "error":
				return false, progress, newError("execCommand", "exec_error", "unavailable", 0, t.redact(value(f.Message, "command failed")))
			case "detached":
				return false, progress, nil
			}
		}
	}
	return false, progress, nil
}

func (c *collector) detached(t *transport, e *Error) *Error {
	if c.ExecID != nil {
		e.ExecID = Ptr(t.redact(*c.ExecID))
	}
	if c.Key != nil {
		e.Key = Ptr(t.redact(*c.Key))
	}
	e.Offsets = Ptr(c.offsets)
	return e
}

func (c *collector) input(sandbox string, request *ExecRequest) (string, Input) {
	if c.ExecID != nil {
		from := fmt.Sprintf("%d,%d", c.offsets.Stdout, c.offsets.Stderr)
		return "attachExec", Input{Path: Params{"id": sandbox, "execId": *c.ExecID}, Query: Params{"from": from}, headerTimeout: ExecAttachTimeout}
	}
	stdin := len(value(request.Stdin, ""))
	return "execCommand", Input{Path: Params{"id": sandbox}, Body: *request, keyed: true, headerTimeout: ExecStartTimeout + time.Duration((stdin+15)/16)*time.Millisecond}
}

func (x Exec) drive(ctx context.Context, sandbox string, request *ExecRequest, id *string, from Offsets, o ExecOptions) (result ExecResult, err error) {
	ctx, cancel := bounded(ctx, o.Timeout)
	defer cancel()
	c := collector{options: o, offsets: from}
	c.ExecID = id
	defer func() {
		if e, ok := err.(*Error); ok && (c.started || c.ExecID != nil) && e.Offsets == nil {
			c.detached(x.t, e)
		}
	}()
	if request != nil {
		c.Key = request.Key
	}
	var until time.Time
	var delay time.Duration
	var asked *Error
	lost := func() *Error { return c.detached(x.t, failure("execCommand", "stream_lost", 0, "lost command stream")) }
	for ctx.Err() == nil {
		op, in := c.input(sandbox, request)
		recovery := !until.IsZero()
		if recovery {
			wait := delay
			if asked != nil {
				ms := *asked.RetryAfterMs
				if ms >= time.Until(until).Milliseconds() || ms > x.t.retry.MaxRetryAfter.Milliseconds() || !fits(ctx, time.Duration(ms)*time.Millisecond) {
					return ExecResult{}, c.detached(x.t, asked)
				}
				wait = time.Duration(ms) * time.Millisecond
				asked = nil
			}
			if !pause(ctx, min(wait, time.Until(until))) {
				break
			}
			delay = min(10*time.Second, 2*delay)
			if time.Until(until) <= 0 {
				return ExecResult{}, lost()
			}
			in.headerTimeout = max(time.Nanosecond, min(in.headerTimeout, time.Until(until)))
		}
		r, e := x.t.request(ctx, op, in, CallOptions{Retry: RetryOptions{Disabled: recovery}}, nil)
		progress := false
		if e != nil {
			if ctx.Err() != nil {
				break
			}
			failedRecovery := recovery && (e.startExpired || e.damagedBody)
			if e.isLocal("timeout") && !failedRecovery && !(e.startExpired && op == "execCommand") {
				if recovery && !time.Now().Before(until) {
					return ExecResult{}, lost()
				}
				return ExecResult{}, c.detached(x.t, e)
			}
			ambiguous := e.startExpired || e.isLocal("network_error") || e.Status == 500 || e.Status == 502 || e.Status == 504 || e.Code == "do_reset"
			retry := failedRecovery || recovery && (e.Retryable || e.Code == "exec_key_unknown") || op == "execCommand" && ambiguous
			if !retry || e.refused {
				return ExecResult{}, e
			}
			if e.RetryAfterMs != nil {
				asked = e
			}
		} else {
			var done bool
			var err error
			done, progress, err = c.read(ctx, x.t, r)
			if err != nil {
				return ExecResult{}, err
			}
			if done {
				return c.ExecResult, nil
			}
			if ctx.Err() != nil {
				break
			}
		}
		if c.ExecID == nil && (c.started || c.offsets != (Offsets{})) {
			return ExecResult{}, lost()
		}
		if !recovery || progress {
			until = time.Now().Add(value(o.ReattachWindow, ReattachWindow))
			delay = 250 * time.Millisecond
		}
	}
	if ctx.Err() == context.Canceled {
		if c.ExecID != nil && value(o.CancelOnAbort, true) {
			_, _ = x.Cancel(context.WithoutCancel(ctx), sandbox, *c.ExecID, CallOptions{})
		}
		return ExecResult{}, interrupted(ctx, "execCommand")
	}
	return ExecResult{}, c.detached(x.t, timeout("execCommand"))
}

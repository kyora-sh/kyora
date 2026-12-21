//go:build go1.25

package kyora

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"
)

type stalledBody struct{ ctx context.Context }

func (b stalledBody) Read([]byte) (int, error) {
	<-b.ctx.Done()
	return 0, b.ctx.Err()
}

func TestDefaultTimeouts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		transport := roundTrip(func(req *http.Request) (*http.Response, error) {
			if req.Body != nil {
				defer req.Body.Close()
			}
			<-req.Context().Done()
			return nil, req.Context().Err()
		})
		client, err := New(Options{Transport: transport})
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		check := func(want time.Duration, err error) {
			t.Helper()
			if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != want {
				t.Fatalf("expected deadline at %v, got %v at %v", want, err, time.Since(start))
			}
			start = time.Now()
		}
		_, err = client.Me(ctx, CallOptions{})
		check(30*time.Second, err)
		_, err = client.Sandboxes.Create(ctx, CreateSandboxRequest{}, CreateOptions{})
		check(2*time.Minute, err)
		_, err = client.Sandboxes.Create(ctx, CreateSandboxRequest{Wait: Ptr(10)}, CreateOptions{})
		check(70*time.Second, err)
		_, err = client.Snapshots.Create(ctx, "box", CreateSnapshotRequest{}, SnapshotOptions{})
		check(2*time.Minute, err)
		_, err = client.Files.UploadTar(ctx, "box", strings.NewReader("archive"), UploadOptions{})
		check(10*time.Minute, err)
		_, err = client.Exec.Run(ctx, "box", ExecRequest{Cmd: []string{"cat"}, Stdin: Ptr("input")}, ExecOptions{ReattachWindow: Ptr(time.Duration(0))})
		var lost *Error
		if !errors.As(err, &lost) || lost.Code != "stream_lost" || time.Since(start) != 2*time.Minute+time.Millisecond {
			t.Fatalf("exec start limit: %v after %v", err, time.Since(start))
		}
		start = time.Now()
		_, err = client.Exec.Attach(ctx, "box", "exec", AttachOptions{})
		check(30*time.Second, err)
	})
}

func TestPollingDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var seen time.Duration
		client, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
			deadline, _ := req.Context().Deadline()
			seen = time.Until(deadline)
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"id":"box","status":"running"}`))}, nil
		}), Timeout: Ptr(2 * time.Hour)})
		if err != nil {
			t.Fatal(err)
		}
		_, err = client.Sandboxes.WaitUntilRunning(t.Context(), "box", PollOptions{})
		if err != nil || seen != time.Hour {
			t.Fatalf("poll bound %v, error %v", seen, err)
		}
	})
}

func TestStreamTimeouts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
			if req.Body != nil {
				defer req.Body.Close()
			}
			body := stalledBody{req.Context()}
			if strings.HasSuffix(req.URL.Path, "/exec") && strings.Contains(req.URL.Path, "/blocked/") {
				return &http.Response{StatusCode: 500, Body: io.NopCloser(body)}, nil
			}
			if strings.HasSuffix(req.URL.Path, "/exec") {
				start := strings.NewReader("{\"type\":\"started\",\"resumable\":true,\"id\":\"exec\"}\n")
				return &http.Response{StatusCode: 200, Body: io.NopCloser(io.MultiReader(start, body))}, nil
			}
			if strings.HasSuffix(req.URL.Path, "/stream") {
				return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
			}
			time.Sleep(time.Minute)
			return &http.Response{StatusCode: 403, Body: io.NopCloser(body)}, nil
		})})
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		_, err = client.Storage.Objects.GetStream(t.Context(), "bucket", "key", CallOptions{})
		if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != 90*time.Second {
			t.Fatalf("stalled error body: %v after %v", err, time.Since(start))
		}
		start = time.Now()
		_, err = client.Exec.Run(t.Context(), "blocked", ExecRequest{Cmd: []string{"echo"}}, ExecOptions{})
		if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != 30*time.Second {
			t.Fatalf("stalled exec error body: %v after %v", err, time.Since(start))
		}
		start = time.Now()
		_, err = client.Exec.Run(t.Context(), "box", ExecRequest{Cmd: []string{"echo"}}, ExecOptions{})
		var e *Error
		if !errors.As(err, &e) || e.Code != "stream_lost" || time.Since(start) != 3*time.Minute {
			t.Fatalf("idle and reattach: %v after %v", err, time.Since(start))
		}
	})
}

func TestBlockedSourceTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader, writer := io.Pipe()
		defer writer.Close()
		c, err := New(Options{})
		if err != nil {
			t.Fatal(err)
		}
		_, err = c.Storage.Objects.Put(t.Context(), "b", "key", io.LimitReader(reader, 50), PutOptions{CallOptions: CallOptions{Timeout: Ptr(time.Second)}})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("blocked source: %v", err)
		}
	})
}

func TestExecStartRecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var bodies []string
		client, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
			defer req.Body.Close()
			b, err := io.ReadAll(req.Body)
			if err != nil {
				return nil, err
			}
			bodies = append(bodies, string(b))
			if len(bodies) == 1 {
				<-req.Context().Done()
				return nil, req.Context().Err()
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"type":"started","resumable":true,"id":"exec"}
{"type":"exit","code":0}
`))}, nil
		})})
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		result, err := client.Exec.Run(t.Context(), "box", ExecRequest{Cmd: []string{"echo"}, Key: Ptr("recover")}, ExecOptions{})
		if err != nil || value(result.ExecID, "") != "exec" || len(bodies) != 2 || bodies[0] != bodies[1] || !strings.Contains(bodies[0], `"key":"recover"`) || time.Since(start) != 2*time.Minute+250*time.Millisecond {
			t.Fatalf("exec recovery: %v, bodies %v after %v", err, bodies, time.Since(start))
		}
	})
}

func TestExecReattachErrors(t *testing.T) {
	for _, test := range []struct {
		name     string
		code     string
		attempts int
	}{
		{"cut 500", "", 2},
		{"stalled 503", "", 2},
		{"stalled headers", "", 2},
		{"late success", "", 2},
		{"refusal", "denied", 1},
		{"window", "stream_lost", 1},
		{"deadline", "timeout", 1},
		{"cancel", "cancelled", 1},
		{"callback", "callback_error", 0},
		{"frame", "exec_error", 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				opts := ExecOptions{CancelOnAbort: Ptr(false)}
				callbackErr := errors.New("output rejected")
				switch test.name {
				case "window":
					opts.ReattachWindow = Ptr(time.Second)
				case "deadline":
					opts.Timeout = Ptr(time.Second)
				case "cancel":
					time.AfterFunc(time.Second, cancel)
				case "callback":
					opts.OnOutput = func(string, []byte) error { return callbackErr }
				}
				attempts := 0
				client, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
					if req.Body != nil {
						defer req.Body.Close()
					}
					status := 200
					var body io.Reader
					if req.Method == http.MethodPost {
						start := `{"type":"started","resumable":true,"id":"job"}
{"type":"stdout","data":"hi"}
`
						if test.name == "frame" {
							start += `{"type":"error","message":"failed"}`
						}
						body = strings.NewReader(start)
					} else {
						attempts++
						if req.URL.Query().Get("from") != "2,0" || !strings.HasSuffix(req.URL.Path, "/execs/job/stream") {
							t.Fatalf("unexpected reattach %s", req.URL)
						}
						switch {
						case attempts > 1:
							body = strings.NewReader(`{"type":"exit","code":0}`)
						case test.name == "stalled headers":
							<-req.Context().Done()
							return nil, req.Context().Err()
						case test.name == "late success":
							<-req.Context().Done()
							return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
						case test.name == "cut 500":
							status = 500
							body = io.MultiReader(strings.NewReader(`{"error":`), iotest.ErrReader(io.ErrUnexpectedEOF))
						case test.name == "refusal":
							status = 500
							body = strings.NewReader(`{"error":"denied","retryable":false}`)
						default:
							status = 503
							body = stalledBody{req.Context()}
						}
					}
					return &http.Response{StatusCode: status, Body: io.NopCloser(body)}, nil
				})})
				if err != nil {
					t.Fatal(err)
				}
				result, err := client.Exec.Run(ctx, "box", ExecRequest{Cmd: []string{"echo"}, Key: Ptr("join")}, opts)
				if attempts != test.attempts {
					t.Fatalf("got %d reattach attempts, want %d, err %v", attempts, test.attempts, err)
				}
				if test.code == "" {
					if err != nil || string(result.Stdout) != "hi" || value(result.ExitCode, -1) != 0 {
						t.Fatalf("failed recovery: %+v, %v", result, err)
					}
					return
				}
				var e *Error
				if !errors.As(err, &e) || e.Code != test.code || value(e.ExecID, "") != "job" || value(e.Key, "") != "join" || value(e.Offsets, Offsets{}) != (Offsets{Stdout: 2}) {
					t.Fatalf("missing error or recovery position: %#v", err)
				}
				if test.name == "callback" && !errors.Is(err, callbackErr) {
					t.Fatal("lost callback error")
				}
			})
		})
	}
}

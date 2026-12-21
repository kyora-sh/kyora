package kyora

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestGeneratedModels(t *testing.T) {
	var kind SnapshotKind = SnapshotKindFull
	request := CreateSnapshotRequest{Kind: &kind}
	if *request.Kind != "full" || SnapshotKindFs != "fs" {
		t.Fatal("unexpected snapshot kinds")
	}
	var stats SandboxStats
	if err := json.Unmarshal([]byte(`{"at":1766300000000}`), &stats); err != nil || stats.At != 1766300000000 {
		t.Fatal("timestamp", err)
	}
	var sb Sandbox
	if err := json.Unmarshal([]byte(`{"status":"new_state"}`), &sb); err != nil || sb.Status != "new_state" {
		t.Fatal("unknown status", err)
	}
	for _, expires := range []Nullable[int64]{{}, Null[int64](), Some[int64](1766300000000)} {
		b, err := json.Marshal(CreateSecretDeliveryRequest{ExpiresAt: expires})
		if err != nil {
			t.Fatal(err)
		}
		var result CreateSecretDeliveryRequest
		if err := json.Unmarshal(b, &result); err != nil {
			t.Fatal(err)
		}
		got, set := result.ExpiresAt.Get()
		want, present := expires.Get()
		if set != present || (got == nil) != (want == nil) || got != nil && *got != *want {
			t.Fatalf("expiry changed in %s", b)
		}
	}
	for _, request := range []any{SetBucketCORSRequest{}, ExecRequest{}, CreateSecretRequest{}, CreateTokenRequest{}} {
		b, err := json.Marshal(request)
		if err != nil || !bytes.Contains(b, []byte("[]")) || bytes.Contains(b, []byte("null")) {
			t.Fatalf("empty array in %T: %s (%v)", request, b, err)
		}
	}
}

func TestRawParams(t *testing.T) {
	type labels []string
	in := Input{Path: Params{"id": Ptr("a/b")}, Query: Params{"v": labels{"x", "y"}, "i": []int{1, 2}, "n": float64(2000000), "q": Ptr("month")}}
	var month *string
	in.Query["month"] = month
	path, e := in.url("getSandbox")
	if e != nil || path != "/v1/sandboxes/a%2Fb?i=1&i=2&n=2000000&q=month&v=x&v=y" {
		t.Fatalf("path %q %v", path, e)
	}
	if _, e := (Input{Query: Params{"x": map[string]string{}}}).url("getMe"); e == nil {
		t.Fatal("unexpected object query accepted")
	}
	var cycle any
	cycle = &cycle
	if _, e := (Input{Query: Params{"x": cycle}}).url("getMe"); e == nil || e.Code != "caller_error" {
		t.Fatal("cyclic query accepted")
	}
}

func TestBlankQueueTicket(t *testing.T) {
	c, err := New(Options{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 202, Body: io.NopCloser(strings.NewReader(`{"status":"queued","ticket":"  "}`))}, nil
	})})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Sandboxes.Ticket(t.Context(), "t1", nil, CallOptions{})
	var e *Error
	if !errors.As(err, &e) || e.Code != "bad_response" || e.Status != 202 {
		t.Fatalf("blank ticket: %v", err)
	}
}

func TestInvalidQueueTicketPath(t *testing.T) {
	requests := 0
	c, err := New(Options{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		requests++
		return &http.Response{StatusCode: 202, Body: io.NopCloser(strings.NewReader(`{"status":"queued","ticket":".."}`))}, nil
	})})
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	_, err = c.Sandboxes.Create(t.Context(), CreateSandboxRequest{}, CreateOptions{})
	var e *Error
	if !errors.As(err, &e) || !e.isLocal("invalid_request") || time.Since(start) > 400*time.Millisecond || requests != 1 {
		t.Fatalf("got %v after %v and %d requests", err, time.Since(start), requests)
	}
}

func TestMultipartLimits(t *testing.T) {
	for _, test := range []struct {
		archive bool
		limit   string
		want    int
	}{
		{false, `"maxPartBytes":5368709120,"maxParts":10000`, singleUpload},
		{true, `"maxPartBytes":8388608,"partSize":5368709120`, 8388608},
		{true, `"maxPartBytes":5368709120,"partSize":5368709120`, 0},
	} {
		c, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
			if req.Body != nil {
				defer req.Body.Close()
			}
			body := strings.NewReader(`{"uploadId":"upload",` + test.limit + `}`)
			return &http.Response{StatusCode: 200, Body: io.NopCloser(body)}, nil
		})})
		if err != nil {
			t.Fatal(err)
		}
		u := upload{t: c.t, path: object("bucket", "key").Path}
		if test.archive {
			u.path = byID("box").Path
		}
		m, err := u.start(t.Context(), test.archive)
		if test.want == 0 {
			var e *Error
			if !errors.As(err, &e) || e.Code != "bad_response" || m.id != "upload" {
				t.Fatalf("oversized part: %v", err)
			}
		} else if err != nil || m.size != test.want {
			t.Fatalf("limits %s: got %d, want %d, err %v", test.limit, m.size, test.want, err)
		}
	}
}

func TestSourceAndTransportDiagnostics(t *testing.T) {
	const token = "sample-token"
	errDisk := &os.PathError{Op: "read", Path: token, Err: io.ErrUnexpectedEOF}
	c, err := New(Options{Token: Ptr(token), Retry: RetryOptions{Disabled: true}, Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
		return nil, errors.New("transport " + token)
	})})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Storage.Objects.Put(t.Context(), "bucket", "key", iotest.ErrReader(errDisk), PutOptions{})
	var e *Error
	var pathErr *os.PathError
	if !errors.As(err, &e) || !errors.As(err, &pathErr) || pathErr != errDisk || !errors.Is(err, errDisk) || e.Retryable || strings.Contains(fmt.Sprintf("%v %#v", err, err), token) {
		t.Fatalf("unexpected source error %v", err)
	}
	_, err = c.Me(t.Context(), CallOptions{})
	if !errors.As(err, &e) || !strings.Contains(err.Error(), "transport") || strings.Contains(err.Error(), token) {
		t.Fatalf("unexpected transport error %v", err)
	}
}

func TestPostOnStaleConnection(t *testing.T) {
	t.Run("key", func(t *testing.T) { testPostOnStaleConnection(t, "Idempotency-Key", "sample") })
	t.Run("empty", func(t *testing.T) { testPostOnStaleConnection(t, "Idempotency-Key", "") })
	t.Run("empty alternate", func(t *testing.T) { testPostOnStaleConnection(t, "X-Idempotency-Key", "") })
}

func testPostOnStaleConnection(t *testing.T, header, key string) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			io.WriteString(w, "{}")
			return
		}
		if values := r.Header.Values(header); len(values) != 1 || values[0] != key {
			t.Error("missing key")
		}
		calls.Add(1)
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		conn.Close()
	}))
	defer server.Close()
	c, err := New(Options{BaseURL: server.URL, Retry: RetryOptions{Disabled: true}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Me(t.Context(), CallOptions{}); err != nil {
		t.Fatal(err)
	}
	_, err = c.Ports.Login(t.Context(), "box", "label", CallOptions{Headers: map[string]string{header: key}})
	if err == nil || calls.Load() != 1 {
		t.Fatalf("requests %d, err %v", calls.Load(), err)
	}
}

func TestEventResumePosition(t *testing.T) {
	var calls int
	client, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		calls++
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"type":"started","resumable":true,"id":"exec","key":"join"}
{"type":"stdout","data":"hello"}
{"type":"stderr","data":"more"}
`))}, nil
	})})
	if err != nil {
		t.Fatal(err)
	}
	var first ExecEvent
	for event, err := range client.Exec.Events(t.Context(), "box", ExecRequest{Cmd: []string{"echo"}}, ExecOptions{}) {
		if err != nil {
			t.Fatal(err)
		}
		first = event
		break
	}
	if calls != 1 || first.ExecID != "exec" || first.Key != "join" || first.Offsets != (Offsets{Stdout: 5}) || string(first.Data) != "hello" {
		t.Fatalf("first event %#v, requests %d", first, calls)
	}
}

func TestServerErrorNames(t *testing.T) {
	for _, code := range []string{"network_error", "timeout", "exec_error", "stream_lost", "bad_response", "caller_error"} {
		t.Run(code, func(t *testing.T) {
			attempts := 0
			c, err := New(Options{Retry: RetryOptions{MaxAttempts: 2, BaseDelay: Ptr(time.Duration(0))}, Transport: roundTrip(func(*http.Request) (*http.Response, error) {
				attempts++
				status := 503
				if attempts > 1 {
					status = 401
				}
				body := strings.NewReader(`{"error":"` + code + `"}`)
				return &http.Response{StatusCode: status, Body: io.NopCloser(body)}, nil
			})})
			if err != nil {
				t.Fatal(err)
			}
			_, err = c.Me(t.Context(), CallOptions{})
			var e *Error
			if !errors.As(err, &e) || e.Code != code || e.Class != "auth" || e.Status != 401 || e.Retryable || attempts != 2 {
				t.Fatalf("attempts %d, error %#v", attempts, err)
			}
		})
	}
}

func TestRawKeyOverride(t *testing.T) {
	c, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		if req.Header.Get("Idempotency-Key") != "raw" || req.Header.Get("X-Example") != "kept" {
			t.Fatal("missing raw key or option header")
		}
		return &http.Response{StatusCode: 201, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})})
	if err != nil {
		t.Fatal(err)
	}
	in := Input{Headers: map[string]string{"idempotency-key": "raw"}, Body: CreateSandboxRequest{}}
	opts := CallOptions{Headers: map[string]string{"Idempotency-Key": "option", "X-Example": "kept"}}
	if _, err := c.Call(t.Context(), "createSandbox", in, opts); err != nil {
		t.Fatal(err)
	}
}

type redirectBody struct{ closed bool }

func (*redirectBody) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }
func (b *redirectBody) Close() error {
	b.closed = true
	return nil
}

func TestRedirectBody(t *testing.T) {
	for _, location := range []string{"/next?token=sample%2Btoken", "/bad%/next?token=sample%2Btoken"} {
		body := &redirectBody{}
		c, err := New(Options{Token: Ptr("sample+token"), Retry: RetryOptions{Disabled: true}, Transport: roundTrip(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 307, Header: http.Header{"Location": {location}}, Body: body}, nil
		})})
		if err != nil {
			t.Fatal(err)
		}
		_, err = c.Me(t.Context(), CallOptions{})
		var e *Error
		if !errors.As(err, &e) || e.Code != "bad_response" || e.Status != 307 || strings.Contains(err.Error(), "next") || strings.Contains(err.Error(), "sample") || !body.closed {
			t.Fatalf("redirect: %v, closed: %v", err, body.closed)
		}
	}
}

func TestCancelNullRunning(t *testing.T) {
	c, err := New(Options{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		body := strings.NewReader(`{"cancelled":true,"running":null}`)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(body)}, nil
	})})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Exec.Cancel(t.Context(), "box", "id", CallOptions{})
	var e *Error
	if !errors.As(err, &e) || e.Code != "bad_response" || e.Status != 200 {
		t.Fatalf("null running flag: %v", err)
	}
}

func TestExecServerNetworkError(t *testing.T) {
	c, err := New(Options{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		return &http.Response{StatusCode: 401, Body: io.NopCloser(strings.NewReader(`{"error":"network_error"}`))}, nil
	})})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Exec.Run(t.Context(), "box", ExecRequest{Cmd: []string{"echo"}}, ExecOptions{ReattachWindow: Ptr(time.Duration(0))})
	var e *Error
	if !errors.As(err, &e) || e.Code != "network_error" || e.Class != "auth" || e.Status != 401 {
		t.Fatalf("exec refusal: %v", err)
	}
}

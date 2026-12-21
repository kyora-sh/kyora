package kyora

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/iotest"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestGeneratedModels(t *testing.T) {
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
	path, e := in.url("getSandbox")
	if e != nil || path != "/v1/sandboxes/a%2Fb?i=1&i=2&n=2000000&q=month&v=x&v=y" {
		t.Fatalf("path %q %v", path, e)
	}
	if _, e := (Input{Query: Params{"x": map[string]string{}}}).url("getMe"); e == nil {
		t.Fatal("unexpected object query accepted")
	}
}

func TestSourceAndTransportDiagnostics(t *testing.T) {
	const token = "sample-token"
	errDisk := errors.New("source " + token)
	c, err := New(Options{Token: Ptr(token), Retry: RetryOptions{Disabled: true}, Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
		return nil, errors.New("transport " + token)
	})})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Storage.Objects.Put(t.Context(), "bucket", "key", iotest.ErrReader(errDisk), PutOptions{})
	var e *Error
	if !errors.As(err, &e) || !errors.Is(err, errDisk) || e.Retryable || strings.Contains(fmt.Sprintf("%v %#v", err, err), token) {
		t.Fatalf("unexpected source error %v", err)
	}
	_, err = c.Me(t.Context(), CallOptions{})
	if !errors.As(err, &e) || !strings.Contains(err.Error(), "transport") || strings.Contains(err.Error(), token) {
		t.Fatalf("unexpected transport error %v", err)
	}
}

func TestPostOnStaleConnection(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			io.WriteString(w, "{}")
			return
		}
		if r.Header.Get("Idempotency-Key") != "sample" {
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
	_, err = c.Ports.Login(t.Context(), "box", "label", CallOptions{Headers: map[string]string{"Idempotency-Key": "sample"}})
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

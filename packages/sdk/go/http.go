package kyora

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Params map[string]any

type Input struct {
	Path, Query          Params
	Headers              map[string]string
	ContentType          string
	Body                 any
	key                  string
	keyed, acceptMissing bool
	headerTimeout        time.Duration
}

func byID(id string) Input { return Input{Path: Params{"id": id}} }

func randomKey() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("sdk-%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

var placeholder = regexp.MustCompile(`\{([A-Za-z0-9_]+)\}`)

func param(v reflect.Value) reflect.Value {
	for depth := 0; v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface; depth++ {
		if depth == 16 {
			return v
		}
		v = v.Elem()
	}
	return v
}

func scalar(v reflect.Value) (string, bool) {
	switch v.Kind() {
	case reflect.String:
		return v.String(), true
	case reflect.Bool:
		return strconv.FormatBool(v.Bool()), true
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return strconv.FormatInt(v.Int(), 10), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return strconv.FormatUint(v.Uint(), 10), true
	case reflect.Float32, reflect.Float64:
		n := v.Float()
		if !math.IsNaN(n) && !math.IsInf(n, 0) {
			return strconv.FormatFloat(n, 'f', -1, v.Type().Bits()), true
		}
	}
	return "", false
}

func (in Input) url(op string) (string, *Error) {
	var invalid *Error
	path := placeholder.ReplaceAllStringFunc(operations[op].path, func(text string) string {
		name := text[1 : len(text)-1]
		raw := param(reflect.ValueOf(in.Path[name]))
		v, ok := scalar(raw)
		if raw.IsValid() && (!ok || raw.Kind() == reflect.Bool || (raw.Kind() == reflect.Float32 || raw.Kind() == reflect.Float64) && math.Trunc(raw.Float()) != raw.Float()) {
			invalid = caller("expected a string or integer path parameter")
			return ""
		}
		if v == "" {
			invalid = failure(op, "invalid_request", 0, name+" is required")
			return ""
		}
		segments := []string{v}
		if name == "objectKey" {
			segments = strings.Split(segments[0], "/")
		}
		for i, part := range segments {
			if part == "." || part == ".." {
				invalid = failure(op, "invalid_request", 0, "invalid path segment")
				return ""
			}
			segments[i] = url.PathEscape(part)
		}
		return strings.Join(segments, "/")
	})
	q := url.Values{}
	for name, v := range in.Query {
		x := param(reflect.ValueOf(v))
		if !x.IsValid() {
			continue
		}
		if x.Kind() == reflect.Slice || x.Kind() == reflect.Array {
			for i := 0; i < x.Len(); i++ {
				text, ok := scalar(param(x.Index(i)))
				if !ok {
					return "", caller("invalid query parameter")
				}
				q.Add(name, text)
			}
		} else {
			text, ok := scalar(x)
			if !ok {
				return "", caller("invalid query parameter")
			}
			q.Set(name, text)
		}
	}
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	return path, invalid
}

func callerKey(explicit string, headers map[string]string) (string, *Error) {
	for k, v := range headers {
		if strings.EqualFold(k, "Idempotency-Key") && v != "" {
			if explicit != "" && explicit != v {
				return "", caller("conflicting idempotency keys")
			}
			explicit = v
		}
	}
	return explicit, nil
}

type payload struct {
	data   []byte
	stream io.Reader
}

func (in Input) prepare(spec operation, h http.Header) (payload, *Error) {
	if in.Body == nil || spec.contentType == "" {
		return payload{}, nil
	}
	if spec.contentType == "application/json" {
		h.Set("Content-Type", spec.contentType)
		data, err := json.Marshal(in.Body)
		if err != nil {
			return payload{}, caller("invalid JSON body")
		}
		return payload{data: data}, nil
	}
	if in.ContentType == "" {
		in.ContentType = spec.contentType
	}
	h.Set("Content-Type", in.ContentType)
	switch v := in.Body.(type) {
	case []byte:
		return payload{data: v}, nil
	case string:
		return payload{data: []byte(v)}, nil
	case io.Reader:
		return payload{stream: v}, nil
	default:
		return payload{}, caller("expected bytes, a string or an io.Reader")
	}
}

func pause(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

func fits(ctx context.Context, d time.Duration) bool {
	deadline, ok := ctx.Deadline()
	return !ok || time.Until(deadline) > d
}

type readResponse func(*http.Response, []byte, int) *Error

func (t *transport) request(ctx context.Context, op string, in Input, o CallOptions, read readResponse) (*http.Response, *Error) {
	spec := operations[op]
	streamed := spec.response == "binary" || spec.response == "ndjson"
	if o.Timeout != nil || !streamed {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, value(o.Timeout, t.timeout))
		if read != nil {
			defer cancel()
		} else {
			return t.open(ctx, cancel, op, in, o)
		}
	}
	return t.attempts(ctx, op, in, o, read)
}

func (t *transport) open(ctx context.Context, cancel context.CancelFunc, op string, in Input, o CallOptions) (*http.Response, *Error) {
	r, e := t.attempts(ctx, op, in, o, nil)
	if e != nil {
		cancel()
		return nil, e
	}
	r.Body = &cancelBody{r.Body, cancel}
	return r, nil
}

type cancelBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *cancelBody) Close() error {
	b.cancel()
	return b.ReadCloser.Close()
}

type streamBody struct {
	cancelBody
	ctx context.Context
	op  string
}

func (b *streamBody) Close() error {
	if b.cancelBody.Close() != nil {
		return failure(b.op, "network_error", 0, "could not close response")
	}
	return nil
}

func (b *streamBody) Read(p []byte) (int, error) {
	if b.ctx.Err() != nil {
		return 0, interrupted(b.ctx, b.op)
	}
	n, err := b.ReadCloser.Read(p)
	if b.ctx.Err() != nil {
		return 0, interrupted(b.ctx, b.op)
	}
	if err != nil && err != io.EOF {
		return n, interrupted(b.ctx, b.op)
	}
	return n, err
}

type downloadBody struct {
	source   *streamBody
	ctx      context.Context
	done     chan struct{}
	closeErr error

	mu         sync.Mutex
	changed    *sync.Cond
	buf        [64 << 10]byte
	head, size int
	err        error
}

func (b *streamBody) download(ctx context.Context) io.ReadCloser {
	d := &downloadBody{source: b, ctx: ctx, done: make(chan struct{})}
	d.changed = sync.NewCond(&d.mu)
	go d.run()
	return d
}

func (d *downloadBody) run() {
	defer close(d.done)
	closed := make(chan struct{})
	stop := context.AfterFunc(d.source.ctx, func() {
		d.mu.Lock()
		d.changed.Broadcast()
		d.mu.Unlock()
		d.closeErr = d.source.Close()
		close(closed)
	})
	d.fill()
	if stop() {
		d.closeErr = d.source.Close()
	} else {
		<-closed
	}
}

// read directly into the unused region of the ring while the consumer drains it.
func (d *downloadBody) fill() {
	d.mu.Lock()
	defer d.mu.Unlock()
	for d.err == nil {
		if d.source.ctx.Err() != nil {
			d.err = interrupted(d.source.ctx, d.source.op)
			d.changed.Broadcast()
			return
		}
		if d.size == len(d.buf) {
			d.changed.Wait()
			continue
		}
		tail := (d.head + d.size) % len(d.buf)
		free := d.buf[tail : tail+min(len(d.buf)-tail, len(d.buf)-d.size)]
		d.mu.Unlock()
		n, err := d.source.Read(free)
		d.mu.Lock()
		if d.err == nil {
			d.size += n
			d.err = err
			d.changed.Broadcast()
		}
	}
}

func (d *downloadBody) Read(p []byte) (int, error) {
	d.mu.Lock()
	for d.size == 0 && d.err == nil {
		d.changed.Wait()
	}
	if d.ctx.Err() != nil && (d.err == nil || d.err == io.EOF && d.size > 0) {
		d.err = interrupted(d.ctx, d.source.op)
		d.changed.Broadcast()
	}
	if e, ok := d.err.(*Error); ok && !e.isLocal("network_error") {
		d.size = 0
	}
	if d.size == 0 {
		err := d.err
		d.mu.Unlock()
		<-d.done
		return 0, err
	}
	n := copy(p, d.buf[d.head:d.head+min(d.size, len(d.buf)-d.head)])
	d.head = (d.head + n) % len(d.buf)
	d.size -= n
	d.changed.Broadcast()
	d.mu.Unlock()
	return n, nil
}

func (d *downloadBody) Close() error {
	d.mu.Lock()
	d.size = 0
	if d.err == nil {
		d.err = io.ErrClosedPipe
	}
	d.changed.Broadcast()
	d.mu.Unlock()
	d.source.cancel()
	<-d.done
	return d.closeErr
}

func (t *transport) attempts(ctx context.Context, op string, in Input, o CallOptions, read readResponse) (*http.Response, *Error) {
	spec := operations[op]
	path, e := in.url(op)
	if e != nil {
		return nil, e
	}
	h := http.Header{}
	h.Set("User-Agent", t.userAgent)
	var keyHeaders map[string]string
	for _, headers := range []map[string]string{o.Headers, in.Headers} {
		for k, v := range headers {
			h.Set(k, v)
			if strings.EqualFold(k, "Idempotency-Key") {
				keyHeaders = headers
			}
		}
	}
	if t.token != "" {
		h.Set("Authorization", "Bearer "+t.token)
	}
	if spec.keyed {
		key, e := callerKey(in.key, keyHeaders)
		if e != nil {
			return nil, e
		}
		if key == "" {
			key = randomKey()
		}
		h.Set("Idempotency-Key", key)
	}
	body, e := in.prepare(spec, h)
	if e != nil {
		return nil, e
	}
	retry := t.retry.with(o.Retry)
	delay := min(*retry.BaseDelay, *retry.MaxDelay)
	for attempt := 1; ; attempt++ {
		if ctx.Err() != nil {
			return nil, interrupted(ctx, op)
		}
		var reader io.Reader
		if body.stream != nil {
			reader = body.stream
		} else if body.data != nil {
			reader = bytes.NewReader(body.data)
		}
		req, err := http.NewRequestWithContext(ctx, spec.method, t.baseURL+path, reader)
		if err != nil {
			return nil, caller("invalid request")
		}
		req.Header = h.Clone()
		if body.stream != nil || spec.method == "POST" {
			req.GetBody = nil
		}
		if spec.method == "POST" && (req.Body == nil || req.Body == http.NoBody) && (h.Values("Idempotency-Key") != nil || h.Values("X-Idempotency-Key") != nil) {
			// an empty one-shot body prevents net/http replaying a keyed post on a stale connection.
			req.Body = io.NopCloser(strings.NewReader(""))
		}
		r, e := t.once(op, req, in, read, attempt)
		if e == nil {
			return r, nil
		}
		if ctx.Err() != nil {
			return nil, interrupted(ctx, op)
		}
		unkeyedPost := spec.method == "POST" && !spec.keyed && !in.keyed
		if !e.Retryable || e.isLocal("timeout") || retry.Disabled || attempt >= retry.MaxAttempts ||
			body.stream != nil || unkeyedPost && e.Status != 429 {
			return nil, e
		}
		wait := delay
		if e.RetryAfterMs != nil {
			if *e.RetryAfterMs > retry.MaxRetryAfter.Milliseconds() {
				return nil, e
			}
			wait = time.Duration(*e.RetryAfterMs) * time.Millisecond
		}
		if !fits(ctx, wait) {
			return nil, e
		}
		if !pause(ctx, wait) {
			return nil, interrupted(ctx, op)
		}
		delay = min(2*delay, *retry.MaxDelay)
	}
}

func (t *transport) once(op string, req *http.Request, in Input, read readResponse, attempt int) (*http.Response, *Error) {
	ctx, cancel := context.WithCancel(req.Context())
	var timer *time.Timer
	if in.headerTimeout > 0 {
		timer = time.AfterFunc(in.headerTimeout, cancel)
		defer timer.Stop()
	}
	r, err := t.http.RoundTrip(req.WithContext(ctx))
	if err != nil && r != nil && r.Body != nil {
		r.Body.Close()
	}
	if err == nil && (r == nil || r.Body == nil && r.ContentLength > 0 && req.Method != http.MethodHead) {
		err = io.ErrUnexpectedEOF
	}
	if err == nil && r.Body == nil {
		r.Body = http.NoBody
	}
	ok := err == nil && (r.StatusCode >= 200 && r.StatusCode < 300 || in.acceptMissing && r.StatusCode == 404)
	if (err != nil || ok) && timer != nil && !timer.Stop() {
		cancel()
		if err == nil {
			r.Body.Close()
		}
		e := timeout(op)
		e.startExpired = true
		return nil, e
	}
	if err != nil {
		cancel()
		e := interrupted(req.Context(), op)
		if e.Code == "network_error" {
			if failure, ok := err.(*url.Error); ok {
				err = failure.Err
			}
			e.Message += " (" + t.redact(err.Error()) + ")"
		}
		return nil, e
	}
	status := r.StatusCode
	if read == nil && ok {
		r.Request = nil
		body := &streamBody{cancelBody{r.Body, cancel}, ctx, op}
		r.Body = body
		if operations[op].response == "binary" {
			r.Body = body.download(req.Context())
		}
		return r, nil
	}
	defer cancel()
	defer r.Body.Close()
	if status >= 300 && status < 400 {
		return nil, bad(op, status, "unexpected redirect")
	}
	if in.acceptMissing && ok {
		return r, read(r, nil, attempt)
	}
	var body io.Reader = r.Body
	if !ok {
		if _, bounded := req.Context().Deadline(); !bounded {
			limit := time.AfterFunc(DefaultTimeout, cancel)
			defer limit.Stop()
		}
		body = io.LimitReader(r.Body, 1<<20)
	}
	data, err := io.ReadAll(body)
	if req.Context().Err() != nil {
		return nil, interrupted(req.Context(), op)
	}
	if !ok {
		if ctx.Err() != nil || timer != nil && !timer.Stop() {
			e := timeout(op)
			e.damagedBody = true
			return nil, e
		}
		if err != nil {
			data = nil
		}
		e := t.responseError(op, r, data)
		e.damagedBody = err != nil
		return nil, e
	}
	if err != nil {
		return nil, interrupted(ctx, op)
	}
	return r, read(r, data, attempt)
}

func (t *transport) stream(ctx context.Context, op string, in Input, o CallOptions) (*http.Response, error) {
	r, e := t.request(ctx, op, in, o, nil)
	if e != nil {
		return nil, e
	}
	return r, nil
}

func decode(op string, status int, data []byte, out any) *Error {
	if status == 204 {
		return nil
	}
	if json.Unmarshal(data, out) != nil {
		return bad(op, status, "invalid JSON response")
	}
	return nil
}

func send[T any](ctx context.Context, t *transport, op string, in Input, o CallOptions) (T, error) {
	var result T
	_, e := t.request(ctx, op, in, o, func(r *http.Response, data []byte, _ int) *Error {
		return decode(op, r.StatusCode, data, &result)
	})
	if e != nil {
		var zero T
		return zero, e
	}
	return result, nil
}

func (t *transport) void(ctx context.Context, op string, in Input, o CallOptions) error {
	_, e := t.request(ctx, op, in, o, func(*http.Response, []byte, int) *Error { return nil })
	if e != nil {
		return e
	}
	return nil
}

func (t *transport) deleted(ctx context.Context, op string, path Params, o CallOptions) (bool, error) {
	var result bool
	_, e := t.request(ctx, op, Input{Path: path, acceptMissing: true}, o, func(r *http.Response, _ []byte, attempt int) *Error {
		result = r.StatusCode != 404 || attempt > 1
		return nil
	})
	if e != nil {
		return false, e
	}
	return result, nil
}

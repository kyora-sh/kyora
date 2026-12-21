package kyora

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

type Error struct {
	Code, Class, Operation, Message string
	Status                          int
	Retryable                       bool
	RetryAfterMs                    *int64
	SandboxID                       string
	ExecID, Key                     *string
	Offsets                         *Offsets
	refused, startExpired           bool
	damagedBody                     bool
	cause                           error
}

func (e *Error) Error() string { return e.Message }
func (e *Error) Unwrap() error { return e.cause }

type callerCause struct{ cause error }

func (*callerCause) Error() string          { return "caller operation failed" }
func (c *callerCause) Is(target error) bool { return errors.Is(c.cause, target) }
func (c *callerCause) As(target any) bool   { return errors.As(c.cause, target) }

func (e *Error) isLocal(code string) bool { return e.Status == 0 && e.Code == code }

func newError(op, code, class string, status int, detail string) *Error {
	e := &Error{Operation: op, Code: code, Class: class, Status: status, Message: detail}
	if op != "" {
		e.Message = op + ": " + detail
	}
	return e
}

func failure(op, code string, status int, detail string) *Error {
	e := newError(op, code, "", status, detail)
	if entry, ok := catalog[code]; ok {
		e.Class = entry.class
		e.Retryable = entry.retryable || slices.Contains(entry.retryAt, status)
		return e
	}
	switch {
	case status == 401 || status == 403:
		e.Class = "auth"
	case status == 402 || status == 413:
		e.Class = "limit"
	case status == 404 || status == 410:
		e.Class = "not_found"
	case status == 409:
		e.Class = "conflict"
	case status == 0 || status == 429 || status == 502 || status == 503 || status == 504:
		e.Class = "transient"
		e.Retryable = true
	case status >= 500:
		e.Class = "unavailable"
	default:
		e.Class = "invalid"
	}
	return e
}

func caller(detail string) *Error { return newError("", "caller_error", "invalid", 0, detail) }
func bad(op string, status int, detail string) *Error {
	return newError(op, "bad_response", "unavailable", status, detail)
}

func interrupted(ctx context.Context, op string) *Error {
	switch ctx.Err() {
	case context.Canceled:
		e := caller("request cancelled")
		e.Code = "cancelled"
		e.cause = context.Canceled
		return e
	case context.DeadlineExceeded:
		return timeout(op)
	default:
		return failure(op, "network_error", 0, "connection failed or response interrupted")
	}
}

func timeout(op string) *Error {
	e := failure(op, "timeout", 0, "deadline exceeded")
	e.cause = context.DeadlineExceeded
	return e
}

func retryAfter(body any, header string) *int64 {
	ms, ok := body.(float64)
	if !ok || ms < 0 || math.IsNaN(ms) || math.IsInf(ms, 0) {
		header = strings.TrimSpace(header)
		seconds, err := strconv.ParseFloat(header, 64)
		if err != nil {
			date, err := http.ParseTime(header)
			if err != nil {
				return nil
			}
			return Ptr(max(int64(0), time.Until(date).Milliseconds()))
		}
		if seconds < 0 || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
			return nil
		}
		ms = seconds * 1000
	}
	if ms >= math.MaxInt64 {
		return Ptr(int64(math.MaxInt64))
	}
	return Ptr(int64(math.Round(ms)))
}

func (t *transport) responseError(op string, r *http.Response, data []byte) *Error {
	var fields map[string]any
	_ = json.Unmarshal(data, &fields)
	code, _ := fields["error"].(string)
	if code == "" {
		code = fmt.Sprintf("http_%d", r.StatusCode)
	}
	detail, _ := fields["message"].(string)
	if detail == "" {
		detail = strings.TrimSpace(string(data))
		if detail == "" || strings.HasPrefix(detail, "<") {
			detail = fmt.Sprintf("HTTP %d", r.StatusCode)
		}
		runes := []rune(t.redact(detail))
		detail = string(runes[:min(200, len(runes))])
	} else {
		detail = t.redact(detail)
	}
	e := failure(op, t.redact(code), r.StatusCode, detail)
	if retry, ok := fields["retryable"].(bool); ok {
		e.Retryable = retry
		e.refused = !retry
		if !retry && e.Class == "transient" {
			e.Class = "limit"
		}
	}
	e.RetryAfterMs = retryAfter(fields["retryAfterMs"], r.Header.Get("Retry-After"))
	return e
}

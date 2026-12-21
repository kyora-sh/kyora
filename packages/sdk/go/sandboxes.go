package kyora

import (
	"context"
	"encoding/json"
	"iter"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
)

type Sandboxes struct{ t *transport }
type Snapshots struct{ t *transport }

type CreateOptions struct {
	CallOptions
	IdempotencyKey string
	OnReplayed     func(*bool)
	OnQueued       func(QueueTicket)
}

type ListOptions struct {
	CallOptions
	Labels map[string]string
	Cursor string
	Limit  int
}

type ListPage[T any] struct {
	Items      []T     `json:"items"`
	NextCursor *string `json:"nextCursor"`
}

func page[T any](items []T, next *string) ListPage[T] {
	if items == nil {
		items = []T{}
	}
	if next != nil && *next == "" {
		next = nil
	}
	return ListPage[T]{items, next}
}

func (o ListOptions) query() Params {
	q := Params{}
	var labels []string
	for _, k := range slices.Sorted(maps.Keys(o.Labels)) {
		labels = append(labels, k+"="+o.Labels[k])
	}
	if len(labels) > 0 {
		q["label"] = labels
	}
	if o.Cursor != "" {
		q["cursor"] = o.Cursor
	}
	if o.Limit != 0 {
		q["limit"] = o.Limit
	}
	return q
}

func follow[T any](ctx context.Context, op string, cursor string, fetch func(context.Context, string) (ListPage[T], error)) iter.Seq2[T, error] {
	return func(yield func(T, error) bool) {
		seen := map[string]bool{}
		var zero T
		for next := cursor; ; {
			p, err := fetch(ctx, next)
			if err != nil {
				yield(zero, err)
				return
			}
			for _, item := range p.Items {
				if !yield(item, nil) {
					return
				}
			}
			if p.NextCursor == nil {
				return
			}
			next = *p.NextCursor
			if seen[next] {
				yield(zero, bad(op, 0, "repeated next cursor"))
				return
			}
			seen[next] = true
		}
	}
}

func bounded(ctx context.Context, d *time.Duration) (context.Context, context.CancelFunc) {
	if d == nil {
		return context.WithCancel(ctx)
	}
	return context.WithTimeout(ctx, *d)
}

func (s Sandboxes) List(ctx context.Context, o ListOptions) (ListPage[Sandbox], error) {
	a, err := send[SandboxList](ctx, s.t, "listSandboxes", Input{Query: o.query()}, o.CallOptions)
	rows := slices.DeleteFunc(a.Sandboxes, func(sb Sandbox) bool {
		for k, v := range o.Labels {
			if actual, ok := sb.Labels[k]; !ok || actual != v {
				return true
			}
		}
		return false
	})
	return page(rows, a.NextCursor), err
}

func (s Sandboxes) Iterate(ctx context.Context, o ListOptions) iter.Seq2[Sandbox, error] {
	return follow(ctx, "listSandboxes", o.Cursor, func(ctx context.Context, cursor string) (ListPage[Sandbox], error) {
		opts := o
		opts.Cursor = cursor
		return s.List(ctx, opts)
	})
}

func (s Sandboxes) Get(ctx context.Context, id string, o CallOptions) (Sandbox, error) {
	return send[Sandbox](ctx, s.t, "getSandbox", byID(id), o)
}

func (s Sandboxes) Delete(ctx context.Context, id string, o CallOptions) (bool, error) {
	return s.t.deleted(ctx, "deleteSandbox", Params{"id": id}, o)
}

func (s Sandboxes) Stats(ctx context.Context, o CallOptions) (SandboxStats, error) {
	return send[SandboxStats](ctx, s.t, "listSandboxes", Input{Query: Params{"stats": 1}}, o)
}

func (s Sandboxes) Update(ctx context.Context, id string, change UpdateSandboxRequest, o CallOptions) (Sandbox, error) {
	return send[Sandbox](ctx, s.t, "updateSandbox", Input{Path: Params{"id": id}, Body: change}, o)
}

func (s Sandboxes) Resolve(ctx context.Context, id string, o CallOptions) (ResolveResponse, error) {
	return send[ResolveResponse](ctx, s.t, "resolveSandbox", byID(id), o)
}

func (s Sandboxes) SetNetwork(ctx context.Context, id string, change NetworkUpdateRequest, o CallOptions) (NetworkUpdateResponse, error) {
	return send[NetworkUpdateResponse](ctx, s.t, "setSandboxNetwork", Input{Path: Params{"id": id}, Body: change}, o)
}

func (s Sandboxes) CancelTicket(ctx context.Context, ticket string, o CallOptions) error {
	return s.t.void(ctx, "cancelQueueTicket", Input{Path: Params{"ticket": ticket}}, o)
}

type Placement struct {
	QueueTicket *QueueTicket
	Sandbox     *Sandbox
}

func (s Sandboxes) placement(ctx context.Context, op string, in Input, o CallOptions) (Placement, *bool, *Error) {
	var p Placement
	var replayed *bool
	_, e := s.t.request(ctx, op, in, o, func(r *http.Response, b []byte, _ int) *Error {
		switch strings.ToLower(strings.TrimSpace(r.Header.Get("Idempotent-Replayed"))) {
		case "true":
			replayed = Ptr(true)
		case "false":
			replayed = Ptr(false)
		}
		var ticket QueueTicket
		if r.StatusCode == 202 && json.Unmarshal(b, &ticket) == nil && ticket.Status == "queued" {
			if strings.TrimSpace(ticket.Ticket) == "" {
				return bad(op, r.StatusCode, "missing queue ticket")
			}
			p.QueueTicket = &ticket
			return nil
		}
		var sb Sandbox
		if json.Unmarshal(b, &sb) != nil || sb.ID == "" {
			return bad(op, r.StatusCode, "expected a sandbox or queue ticket")
		}
		p.Sandbox = &sb
		return nil
	})
	return p, replayed, e
}

func (s Sandboxes) Ticket(ctx context.Context, ticket string, wait *int, o CallOptions) (Placement, error) {
	in := Input{Path: Params{"ticket": ticket}}
	if wait != nil {
		in.Query = Params{"wait": *wait}
	}
	p, _, e := s.placement(ctx, "getQueueTicket", in, o)
	if e != nil {
		return Placement{}, e
	}
	return p, nil
}

func (s Sandboxes) Create(ctx context.Context, spec CreateSandboxRequest, o CreateOptions) (Sandbox, error) {
	sb, _, err := s.create(ctx, spec, o)
	return sb, err
}

func (s Sandboxes) create(ctx context.Context, spec CreateSandboxRequest, o CreateOptions) (Sandbox, bool, error) {
	key, e := callerKey(o.IdempotencyKey, o.Headers)
	if e != nil {
		return Sandbox{}, false, e
	}
	if spec.Region == nil && s.t.region != "" {
		spec.Region = Ptr(s.t.region)
	}
	limit := CreateTimeout
	if spec.Wait != nil && *spec.Wait > 0 {
		limit = time.Duration(*spec.Wait)*time.Second + QueueGrace
	}
	limit = value(o.Timeout, limit)
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	o.Timeout = &limit
	p, replay, e := s.placement(ctx, "createSandbox", Input{Body: spec, key: key}, o.CallOptions)
	if e != nil {
		return Sandbox{}, false, e
	}
	owned := key == "" || replay != nil && !*replay
	if o.OnReplayed != nil {
		o.OnReplayed(replay)
	}
	if p.Sandbox != nil {
		return *p.Sandbox, owned, nil
	}
	sb, err := s.queue(ctx, *p.QueueTicket, o)
	if err != nil && owned {
		_ = s.CancelTicket(context.WithoutCancel(ctx), p.QueueTicket.Ticket, CallOptions{})
	}
	return sb, owned, err
}

func (s Sandboxes) queue(ctx context.Context, ticket QueueTicket, o CreateOptions) (Sandbox, error) {
	deadline, _ := ctx.Deadline()
	if o.OnQueued != nil {
		o.OnQueued(ticket)
	}
	failures := 0
	for {
		if ctx.Err() != nil {
			return Sandbox{}, interrupted(ctx, "createSandbox")
		}
		left := time.Until(deadline)
		if left <= time.Second {
			return Sandbox{}, timeout("createSandbox")
		}
		wait := max(1, min(25, int(left/time.Second)-1))
		in := Input{Path: Params{"ticket": ticket.Ticket}, Query: Params{"wait": wait}}
		call := CallOptions{Timeout: Ptr(time.Duration(wait+30) * time.Second), Retry: RetryOptions{Disabled: true}}
		p, _, e := s.placement(ctx, "getQueueTicket", in, call)
		if e != nil {
			lost := e.Status == 0 || e.Status == 502 || e.Status == 504 || e.Code == "do_reset" || e.Retryable && strings.HasPrefix(e.Code, "http_")
			failures++
			if ctx.Err() != nil || e.refused || e.isLocal("timeout") || !lost || failures > 8 {
				return Sandbox{}, e
			}
			delay := min(5*time.Second, 250*time.Millisecond<<failures)
			if e.RetryAfterMs != nil {
				if *e.RetryAfterMs > s.t.retry.with(o.Retry).MaxRetryAfter.Milliseconds() || *e.RetryAfterMs >= time.Until(deadline).Milliseconds() {
					return Sandbox{}, e
				}
				delay = time.Duration(*e.RetryAfterMs) * time.Millisecond
			}
			pause(ctx, delay)
			continue
		}
		failures = 0
		if p.Sandbox != nil {
			return *p.Sandbox, nil
		}
		if o.OnQueued != nil {
			o.OnQueued(*p.QueueTicket)
		}
	}
}

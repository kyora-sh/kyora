package kyora

import (
	"context"
	"errors"
	"iter"
	"time"
)

type PollOptions struct {
	Timeout, Interval *time.Duration
	OnProgress        func(Sandbox)
}

type SnapshotOptions struct {
	CallOptions
	Wait       *bool
	Interval   *time.Duration
	OnProgress func(Snapshot)
}

type RestoreOptions struct {
	CreateOptions
	Wait       *bool
	Interval   *time.Duration
	OnProgress func(Sandbox)
}

func poll[T any](ctx context.Context, op string, current T, interval *time.Duration, progress func(T), state func(T) (bool, error), get func() (T, error)) (T, error) {
	var zero T
	delay := value(interval, time.Second)
	for {
		if progress != nil {
			progress(current)
		}
		if ctx.Err() != nil {
			return zero, interrupted(ctx, op)
		}
		done, err := state(current)
		if err != nil {
			return zero, err
		}
		if done {
			return current, nil
		}
		if !fits(ctx, delay) {
			return zero, timeout(op)
		}
		if !pause(ctx, delay) {
			return zero, interrupted(ctx, op)
		}
		delay = min(5*time.Second, 2*delay)
		current, err = get()
		if err != nil {
			return zero, err
		}
	}
}

func (s Sandboxes) WaitUntilRunning(ctx context.Context, id string, o PollOptions) (Sandbox, error) {
	ctx, cancel := context.WithTimeout(ctx, value(o.Timeout, PollTimeout))
	defer cancel()
	sb, err := s.Get(ctx, id, CallOptions{})
	if err != nil {
		return Sandbox{}, err
	}
	return s.WaitFrom(ctx, sb, o)
}

func (s Sandboxes) WaitFrom(ctx context.Context, sb Sandbox, o PollOptions) (Sandbox, error) {
	ctx, cancel := context.WithTimeout(ctx, value(o.Timeout, PollTimeout))
	defer cancel()
	return poll(ctx, "getSandbox", sb, o.Interval, o.OnProgress, func(current Sandbox) (bool, error) {
		switch current.Status {
		case "failed", "lost", "destroyed":
			return false, failure("getSandbox", "sandbox_ended", 0, s.t.redact("sandbox "+current.ID+" is "+string(current.Status)))
		}
		return current.Status == "running", nil
	}, func() (Sandbox, error) {
		return s.Get(ctx, sb.ID, CallOptions{})
	})
}

func (s Snapshots) Get(ctx context.Context, id string, o CallOptions) (Snapshot, error) {
	return send[Snapshot](ctx, s.t, "getSnapshot", byID(id), o)
}

func (s Snapshots) Delete(ctx context.Context, id string, o CallOptions) (bool, error) {
	return s.t.deleted(ctx, "deleteSnapshot", Params{"id": id}, o)
}

func (s Snapshots) List(ctx context.Context, o ListOptions) (ListPage[Snapshot], error) {
	a, err := send[SnapshotList](ctx, s.t, "listSnapshots", Input{Query: o.query()}, o.CallOptions)
	return page(a.Snapshots, a.NextCursor), err
}

func (s Snapshots) Iterate(ctx context.Context, o ListOptions) iter.Seq2[Snapshot, error] {
	return follow(ctx, "listSnapshots", o.Cursor, func(ctx context.Context, cursor string) (ListPage[Snapshot], error) {
		opts := o
		opts.Cursor = cursor
		return s.List(ctx, opts)
	})
}

func (s Snapshots) Create(ctx context.Context, sandbox string, request CreateSnapshotRequest, o SnapshotOptions) (Snapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, value(o.Timeout, PollTimeout))
	defer cancel()
	o.Timeout = Ptr(CreateTimeout)
	snap, err := send[Snapshot](ctx, s.t, "createSnapshot", Input{Path: Params{"id": sandbox}, Body: request}, o.CallOptions)
	if err != nil || !value(o.Wait, true) {
		return snap, err
	}
	return poll(ctx, "getSnapshot", snap, o.Interval, o.OnProgress, func(current Snapshot) (bool, error) {
		switch current.Status {
		case "failed":
			return false, failure("getSnapshot", "snapshot_failed", 0, s.t.redact("snapshot "+current.ID+" failed: "+value(current.Error, "no reason given")))
		case "deleted":
			return false, failure("getSnapshot", "not_found", 404, "snapshot deleted")
		}
		return current.Status == "ready", nil
	}, func() (Snapshot, error) {
		return s.Get(ctx, snap.ID, CallOptions{})
	})
}

func (s Snapshots) Restore(ctx context.Context, snapshot string, spec CreateSandboxRequest, o RestoreOptions) (Sandbox, error) {
	ctx, cancel := context.WithTimeout(ctx, value(o.Timeout, PollTimeout))
	defer cancel()
	boxes := Sandboxes(s)
	spec.Image = nil
	spec.FromSnapshot = &snapshot
	create := o.CreateOptions
	create.Timeout = nil
	sb, owned, err := boxes.create(ctx, spec, create)
	if err != nil || !value(o.Wait, true) {
		return sb, err
	}
	result, err := boxes.WaitFrom(ctx, sb, PollOptions{Interval: o.Interval, Timeout: o.Timeout, OnProgress: o.OnProgress})
	if err != nil {
		var e *Error
		if owned {
			_, _ = boxes.Delete(context.WithoutCancel(ctx), sb.ID, CallOptions{})
		} else if errors.As(err, &e) {
			e.SandboxID = s.t.redact(sb.ID)
		}
	}
	return result, err
}

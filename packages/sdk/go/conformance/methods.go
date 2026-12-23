package main

import (
	"context"
	"time"

	k "github.com/kyora-sh/kyora/packages/sdk/go"
)

type method func() (any, error)

func (q request) methods(ctx context.Context, c *k.Client, emit func(object)) map[string]method {
	a, o := q.Args, q.Options
	call := k.CallOptions{Timeout: ms(o.TimeoutMs), Retry: retry(o.Retry), Headers: o.Headers}
	event := func(name string, v any) { emit(object{"type": name, "value": v}) }
	create := k.CreateOptions{CallOptions: call, IdempotencyKey: o.IdempotencyKey, OnReplayed: func(v *bool) { event("replayed", v) }, OnQueued: func(v k.QueueTicket) { event("queued", v) }}
	progress := func(v k.Sandbox) { event("progress", v) }
	list := k.ListOptions{CallOptions: call, Labels: o.Labels, Cursor: o.Cursor, Limit: o.Limit}
	scope := k.ScopeOptions{CallOptions: call, Org: o.Org}
	objects := k.ObjectListOptions{CallOptions: call, Limit: o.Limit, Cursor: o.Cursor, Prefix: o.Prefix}
	upload := k.UploadOptions{CallOptions: call, Dest: o.Dest, ContentType: o.ContentType}
	exec := k.ExecOptions{
		Timeout: call.Timeout, Idle: ms(o.IdleMs), ReattachWindow: ms(o.ReattachWindowMs),
		MaxOutputBytes: o.MaxOutputBytes, CancelOnAbort: o.CancelOnAbort,
		OnOutput: func(stream string, b []byte) error {
			emit(object{"type": stream, "data": binary(b)})
			if q.FailOutput {
				return errOutput
			}
			time.Sleep(time.Duration(q.OutputDelayMs) * time.Millisecond)
			return nil
		},
	}
	sandbox := func() string { return parse[string](a.Sandbox) }
	return map[string]method{
		"health":           func() (any, error) { return c.Health(ctx, call) },
		"regions":          func() (any, error) { return c.Regions(ctx, call) },
		"me":               func() (any, error) { return c.Me(ctx, call) },
		"usage":            func() (any, error) { return c.Usage(ctx, a.Month, call) },
		"setDefaultRegion": func() (any, error) { return c.SetDefaultRegion(ctx, a.Region, call) },
		"call": func() (any, error) {
			in := a.Input
			if binaryRequest[a.Operation] {
				in.Body = input(in.Body)
			}
			return c.Call(ctx, a.Operation, in, call)
		},
		"sandboxes.create":       func() (any, error) { return c.Sandboxes.Create(ctx, a.Spec, create) },
		"sandboxes.ticket":       func() (any, error) { return c.Sandboxes.Ticket(ctx, a.Ticket, a.Wait, call) },
		"sandboxes.cancelTicket": func() (any, error) { return nil, c.Sandboxes.CancelTicket(ctx, a.Ticket, call) },
		"sandboxes.get":          func() (any, error) { return c.Sandboxes.Get(ctx, a.ID, call) },
		"sandboxes.list":         func() (any, error) { return c.Sandboxes.List(ctx, list) },
		"sandboxes.iterate":      func() (any, error) { return collect(c.Sandboxes.Iterate(ctx, list)) },
		"sandboxes.stats":        func() (any, error) { return c.Sandboxes.Stats(ctx, call) },
		"sandboxes.update": func() (any, error) {
			return c.Sandboxes.Update(ctx, a.ID, parse[k.UpdateSandboxRequest](a.Change), call)
		},
		"sandboxes.resolve": func() (any, error) { return c.Sandboxes.Resolve(ctx, a.ID, call) },
		"sandboxes.setNetwork": func() (any, error) {
			return c.Sandboxes.SetNetwork(ctx, a.ID, parse[k.NetworkUpdateRequest](a.Change), call)
		},
		"sandboxes.delete": func() (any, error) { return c.Sandboxes.Delete(ctx, a.ID, call) },
		"sandboxes.waitUntilRunning": func() (any, error) {
			opts := k.PollOptions{Timeout: call.Timeout, Interval: ms(o.IntervalMs), OnProgress: progress}
			if len(a.Sandbox) > 0 && a.Sandbox[0] == '{' {
				return c.Sandboxes.WaitFrom(ctx, parse[k.Sandbox](a.Sandbox), opts)
			}
			return c.Sandboxes.WaitUntilRunning(ctx, sandbox(), opts)
		},
		"snapshots.create": func() (any, error) {
			return c.Snapshots.Create(ctx, sandbox(), parse[k.CreateSnapshotRequest](a.Request), k.SnapshotOptions{CallOptions: call, Interval: ms(o.IntervalMs), Wait: o.Wait, OnProgress: func(v k.Snapshot) { event("progress", v) }})
		},
		"snapshots.get":     func() (any, error) { return c.Snapshots.Get(ctx, a.ID, call) },
		"snapshots.list":    func() (any, error) { return c.Snapshots.List(ctx, list) },
		"snapshots.iterate": func() (any, error) { return collect(c.Snapshots.Iterate(ctx, list)) },
		"snapshots.delete":  func() (any, error) { return c.Snapshots.Delete(ctx, a.ID, call) },
		"snapshots.restore": func() (any, error) {
			return c.Snapshots.Restore(ctx, a.Snapshot, a.Spec, k.RestoreOptions{CreateOptions: create, Interval: ms(o.IntervalMs), Wait: o.Wait, OnProgress: progress})
		},
		"exec.run": func() (any, error) { return c.Exec.Run(ctx, sandbox(), parse[k.ExecRequest](a.Request), exec) },
		"exec.attach": func() (any, error) {
			return c.Exec.Attach(ctx, sandbox(), a.ExecID, k.AttachOptions{ExecOptions: exec, From: o.From})
		},
		"exec.cancel": func() (any, error) { return c.Exec.Cancel(ctx, sandbox(), a.ExecID, call) },
		"files.upload": func() (any, error) {
			if a.Files[0] == '{' {
				files := map[string][]byte{}
				for path, v := range parse[object](a.Files) {
					files[path] = fileBytes(v)
				}
				return c.Files.UploadMap(ctx, sandbox(), files, upload)
			}
			var list []k.File
			for _, f := range parse[[]struct {
				Path string
				Data any
				Mode *int64
			}](a.Files) {
				list = append(list, k.File{Path: f.Path, Data: fileBytes(f.Data), Mode: f.Mode})
			}
			return c.Files.Upload(ctx, sandbox(), list, upload)
		},
		"files.uploadTar":   func() (any, error) { return c.Files.UploadTar(ctx, sandbox(), source(parse[any](a.Archive)), upload) },
		"files.downloadTar": func() (any, error) { return c.Files.DownloadTar(ctx, sandbox(), a.Paths, call) },
		"files.download":    func() (any, error) { return c.Files.Download(ctx, sandbox(), a.Paths, call) },
		"files.read":        func() (any, error) { return c.Files.Read(ctx, sandbox(), a.Path, call) },
		"ports.expose": func() (any, error) {
			return c.Ports.Expose(ctx, sandbox(), a.Port, k.ExposeOptions{CallOptions: call, Name: o.Name, Public: o.Public, Trusted: o.Trusted})
		},
		"ports.list":           func() (any, error) { return c.Ports.List(ctx, sandbox(), call) },
		"ports.held":           func() (any, error) { return c.Ports.Held(ctx, call) },
		"ports.unexpose":       func() (any, error) { return nil, c.Ports.Unexpose(ctx, sandbox(), a.Label, call) },
		"ports.release":        func() (any, error) { return nil, c.Ports.Release(ctx, a.Label, call) },
		"ports.login":          func() (any, error) { return c.Ports.Login(ctx, sandbox(), a.Label, call) },
		"storage.audit":        func() (any, error) { return c.Storage.Audit(ctx, k.AuditOptions{CallOptions: call, Limit: o.Limit}) },
		"storage.buckets.list": func() (any, error) { return c.Storage.Buckets.List(ctx, call) },
		"storage.buckets.create": func() (any, error) {
			return c.Storage.Buckets.Create(ctx, a.Name, k.BucketOptions{CallOptions: call, Region: o.Region})
		},
		"storage.buckets.get": func() (any, error) { return c.Storage.Buckets.Get(ctx, a.Name, call) },
		"storage.buckets.delete": func() (any, error) {
			return c.Storage.Buckets.Delete(ctx, a.Name, k.DeleteBucketOptions{CallOptions: call, Force: o.Force})
		},
		"storage.buckets.cors":      func() (any, error) { return c.Storage.Buckets.CORS(ctx, a.Name, call) },
		"storage.buckets.setCors":   func() (any, error) { return c.Storage.Buckets.SetCORS(ctx, a.Name, a.Origins, call) },
		"storage.buckets.clearCors": func() (any, error) { return c.Storage.Buckets.ClearCORS(ctx, a.Name, call) },
		"storage.objects.list":      func() (any, error) { return c.Storage.Objects.List(ctx, a.Bucket, objects) },
		"storage.objects.iterate":   func() (any, error) { return collect(c.Storage.Objects.Iterate(ctx, a.Bucket, objects)) },
		"storage.objects.get":       func() (any, error) { return c.Storage.Objects.Get(ctx, a.Bucket, a.Key, call) },
		"storage.objects.getStream": func() (any, error) { return c.Storage.Objects.GetStream(ctx, a.Bucket, a.Key, call) },
		"storage.objects.head":      func() (any, error) { return c.Storage.Objects.Head(ctx, a.Bucket, a.Key, call) },
		"storage.objects.put": func() (any, error) {
			return c.Storage.Objects.Put(ctx, a.Bucket, a.Key, source(parse[any](a.Data)), k.PutOptions{CallOptions: call, ContentType: o.ContentType})
		},
		"storage.objects.delete": func() (any, error) { return nil, c.Storage.Objects.Delete(ctx, a.Bucket, a.Key, call) },
		"storage.objects.presign": func() (any, error) {
			return c.Storage.Objects.Presign(ctx, a.Bucket, parse[k.PresignRequest](a.Request), call)
		},
		"storage.keys.list": func() (any, error) { return c.Storage.Keys.List(ctx, call) },
		"storage.keys.create": func() (any, error) {
			return c.Storage.Keys.Create(ctx, parse[k.CreateStorageKeyRequest](a.Request), call)
		},
		"storage.keys.revoke": func() (any, error) { return c.Storage.Keys.Revoke(ctx, a.ID, call) },
		"domains.create": func() (any, error) {
			return c.Domains.Create(ctx, a.Hostname, a.Target, k.DomainOptions{CallOptions: call, DCV: o.DCV})
		},
		"domains.list":    func() (any, error) { return c.Domains.List(ctx, call) },
		"domains.get":     func() (any, error) { return c.Domains.Get(ctx, a.Hostname, call) },
		"domains.delete":  func() (any, error) { return c.Domains.Delete(ctx, a.Hostname, call) },
		"pages.publish":   func() (any, error) { return c.Pages.Publish(ctx, parse[k.PublishPageRequest](a.Request), call) },
		"pages.list":      func() (any, error) { return c.Pages.List(ctx, call) },
		"pages.get":       func() (any, error) { return c.Pages.Get(ctx, a.Name, call) },
		"pages.delete":    func() (any, error) { return c.Pages.Delete(ctx, a.Name, call) },
		"pages.login":     func() (any, error) { return c.Pages.Login(ctx, a.Name, call) },
		"tokens.list":     func() (any, error) { return c.Tokens.List(ctx, scope) },
		"tokens.create":   func() (any, error) { return c.Tokens.Create(ctx, parse[k.CreateTokenRequest](a.Request), scope) },
		"tokens.delete":   func() (any, error) { return nil, c.Tokens.Delete(ctx, a.ID, scope) },
		"networks.list":   func() (any, error) { return c.Networks.List(ctx, call) },
		"networks.create": func() (any, error) { return c.Networks.Create(ctx, parse[k.CreateNetworkRequest](a.Request), call) },
		"networks.get":    func() (any, error) { return c.Networks.Get(ctx, a.ID, call) },
		"networks.delete": func() (any, error) { return nil, c.Networks.Delete(ctx, a.ID, call) },
		"secrets.list":    func() (any, error) { return c.Secrets.List(ctx, call) },
		"secrets.get":     func() (any, error) { return c.Secrets.Get(ctx, a.ID, call) },
		"secrets.create":  func() (any, error) { return c.Secrets.Create(ctx, parse[k.CreateSecretRequest](a.Request), call) },
		"secrets.rotate":  func() (any, error) { return c.Secrets.Rotate(ctx, a.ID, parse[k.RotateSecretRequest](a.Request), call) },
		"secrets.delete":  func() (any, error) { return nil, c.Secrets.Delete(ctx, a.ID, call) },
		"secrets.createBinding": func() (any, error) {
			return c.Secrets.CreateBinding(ctx, a.ID, parse[k.CreateSecretBindingRequest](a.Request), call)
		},
		"secrets.updateBinding": func() (any, error) {
			return c.Secrets.UpdateBinding(ctx, a.ID, a.Binding, parse[k.UpdateSecretGrantRequest](a.Change), call)
		},
		"secrets.deleteBinding": func() (any, error) { return nil, c.Secrets.DeleteBinding(ctx, a.ID, a.Binding, call) },
		"secrets.createDelivery": func() (any, error) {
			return c.Secrets.CreateDelivery(ctx, a.ID, parse[k.CreateSecretDeliveryRequest](a.Request), call)
		},
		"secrets.updateDelivery": func() (any, error) {
			return c.Secrets.UpdateDelivery(ctx, a.ID, a.Delivery, parse[k.UpdateSecretGrantRequest](a.Change), call)
		},
		"secrets.deleteDelivery": func() (any, error) { return nil, c.Secrets.DeleteDelivery(ctx, a.ID, a.Delivery, call) },
	}
}

package kyora

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"
	"time"
)

const singleUpload = 64 << 20

type PutOptions struct {
	CallOptions
	ContentType string
}

type upload struct {
	t                 *transport
	path              Params
	call              CallOptions
	contentType, dest string
}

func (f Files) UploadTar(ctx context.Context, sandbox string, archive io.Reader, o UploadOptions) (PushFilesResponse, error) {
	if o.ContentType == "" {
		o.ContentType = "application/x-tar"
	}
	u := upload{f.t, Params{"id": sandbox}, o.CallOptions, o.ContentType, o.Dest}
	return transfer[PushFilesResponse](ctx, u, archive, true)
}

func (s Objects) Put(ctx context.Context, bucket, key string, data io.Reader, o PutOptions) (PutObjectResponse, error) {
	u := upload{s.t, object(bucket, key).Path, o.CallOptions, o.ContentType, ""}
	return transfer[PutObjectResponse](ctx, u, data, false)
}

type uploadReader struct {
	ctx    context.Context
	source io.Reader
}

func (r uploadReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.source.Read(b)
}

func (u upload) read(ctx context.Context, op string, source io.Reader, size int) ([]byte, error) {
	type chunk struct {
		data []byte
		err  error
	}
	done := make(chan chunk, 1)
	go func() {
		data, err := io.ReadAll(io.LimitReader(uploadReader{ctx, source}, int64(size)))
		done <- chunk{data, err}
	}()
	select {
	case <-ctx.Done():
		return nil, interrupted(ctx, op)
	case part := <-done:
		if ctx.Err() != nil {
			return nil, interrupted(ctx, op)
		}
		if part.err != nil {
			e := caller(u.t.redact("upload source: " + part.err.Error()))
			e.cause = &callerCause{part.err}
			return nil, e
		}
		return part.data, nil
	}
}

func transfer[T any](ctx context.Context, u upload, data io.Reader, archive bool) (T, error) {
	var zero T
	ctx, cancel := bounded(ctx, u.call.Timeout)
	defer cancel()
	u.call.Timeout = Ptr(TransferTimeout)
	op := "putObject"
	if archive {
		op = "pushFiles"
	}
	in := Input{Path: u.path, ContentType: u.contentType}
	if u.dest != "" {
		in.Query = Params{"dest": u.dest}
	}
	if _, e := in.url(op); e != nil {
		return zero, e
	}
	if data == nil {
		return zero, caller("missing upload source")
	}
	if closer, ok := data.(io.ReadCloser); ok {
		stop := context.AfterFunc(ctx, func() { closer.Close() })
		defer stop()
	}
	first, err := u.read(ctx, op, data, singleUpload+1)
	if err != nil {
		return zero, err
	}
	if len(first) <= singleUpload {
		in.Body = first
		return send[T](ctx, u.t, op, in, u.call)
	}
	source := io.MultiReader(bytes.NewReader(first), data)
	session, err := u.start(ctx, archive)
	if session.id != "" {
		defer func() {
			if !session.complete {
				session.abort(context.WithoutCancel(ctx))
			}
		}()
	}
	if err != nil {
		return zero, err
	}
	for n := 1; ; n++ {
		part, readErr := u.read(ctx, op, source, session.size)
		if readErr != nil {
			return zero, readErr
		}
		if len(part) == 0 {
			break
		}
		if err := session.part(ctx, n, part); err != nil {
			return zero, err
		}
		if len(part) < session.size {
			break
		}
	}
	op, in = session.finish()
	answer, err := send[T](ctx, u.t, op, in, u.call)
	session.complete = err == nil
	return answer, err
}

type multipart struct {
	upload
	archive, complete bool
	id                string
	size, maxParts    int
	files             CompleteUploadRequest
	objects           CompleteMultipartObjectRequest
}

func (u upload) start(ctx context.Context, archive bool) (*multipart, error) {
	m := &multipart{upload: u, archive: archive}
	op := "multipartObject"
	in := Input{Path: u.path, Query: Params{"uploads": ""}}
	if archive {
		op = "createUpload"
		body := CreateUploadRequest{ContentType: &u.contentType}
		if u.dest != "" {
			body.Dest = &u.dest
		}
		in = Input{Path: u.path, Body: body}
	} else if u.contentType != "" {
		in.Headers = map[string]string{"Content-Type": u.contentType}
	}
	_, e := u.t.request(ctx, op, in, u.call, func(r *http.Response, b []byte, _ int) *Error {
		var a struct {
			UploadID               string
			MaxParts               int
			MaxPartBytes, PartSize int64
		}
		decodeErr := decode(op, r.StatusCode, b, &a)
		if strings.TrimSpace(a.UploadID) == "" {
			return bad(op, r.StatusCode, "missing upload ID")
		}
		m.id = a.UploadID
		if decodeErr != nil {
			return decodeErr
		}
		size := min(singleUpload, a.MaxPartBytes)
		m.maxParts = a.MaxParts
		if archive {
			size = min(a.PartSize, a.MaxPartBytes)
		}
		if size < 64<<10 || size > 256<<20 || !archive && m.maxParts < 1 {
			return bad(op, r.StatusCode, "invalid upload limits")
		}
		m.size = int(size)
		return nil
	})
	if e != nil {
		return m, e
	}
	return m, nil
}

func (m *multipart) part(ctx context.Context, n int, data []byte) error {
	op := "putObject"
	in := Input{Path: m.path, Body: data, Query: Params{"uploadId": m.id, "partNumber": n}}
	if m.archive {
		op = "uploadPart"
		in = Input{Path: Params{"id": m.path["id"], "upload": m.id, "n": n}, Body: data}
	} else if n > m.maxParts {
		return failure(op, "invalid_request", 0, "too many upload parts")
	}
	_, e := m.t.request(ctx, op, in, m.call, func(r *http.Response, b []byte, _ int) *Error {
		var receipt struct {
			N, PartNumber int
			ETag          string
		}
		if e := decode(op, r.StatusCode, b, &receipt); e != nil {
			return e
		}
		if strings.TrimSpace(receipt.ETag) == "" || m.archive && receipt.N != n || !m.archive && receipt.PartNumber != n {
			return bad(op, r.StatusCode, "invalid part receipt")
		}
		if m.archive {
			m.files.Parts = append(m.files.Parts, UploadPart{N: n, ETag: receipt.ETag})
		} else {
			m.objects.Parts = append(m.objects.Parts, ObjectPart{PartNumber: n, ETag: receipt.ETag})
		}
		return nil
	})
	if e != nil {
		return e
	}
	return nil
}

func (m *multipart) finish() (string, Input) {
	if m.archive {
		return "completeUpload", Input{Path: Params{"id": m.path["id"], "upload": m.id}, Body: m.files}
	}
	return "multipartObject", Input{Path: m.path, Query: Params{"uploadId": m.id}, Body: m.objects}
}

func (m *multipart) abort(ctx context.Context) {
	o := CallOptions{Timeout: Ptr(5 * time.Second), Retry: RetryOptions{Disabled: true}, Headers: m.call.Headers}
	if m.archive {
		_ = m.t.void(ctx, "abortUpload", Input{Path: Params{"id": m.path["id"], "upload": m.id}}, o)
	} else {
		_ = m.t.void(ctx, "deleteObject", Input{Path: m.path, Query: Params{"uploadId": m.id}}, o)
	}
}

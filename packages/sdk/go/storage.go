package kyora

import (
	"context"
	"encoding/json"
	"io"
	"iter"
	"math"
	"net/http"
	"strconv"
)

type Storage struct {
	t       *transport
	Buckets Buckets
	Objects Objects
	Keys    StorageKeys
}

type AuditOptions struct {
	CallOptions
	Limit int
}

func (s Storage) Audit(ctx context.Context, o AuditOptions) ([]StorageEvent, error) {
	in := Input{}
	if o.Limit != 0 {
		in.Query = Params{"limit": o.Limit}
	}
	a, err := send[StorageAudit](ctx, s.t, "getStorageAudit", in, o.CallOptions)
	return a.Events, err
}

type BucketOptions struct {
	CallOptions
	Region *string
}

func (s Buckets) Create(ctx context.Context, name string, o BucketOptions) (Bucket, error) {
	if o.Region == nil && s.t.region != "" {
		o.Region = Ptr(s.t.region)
	}
	return send[Bucket](ctx, s.t, "createBucket", Input{Body: CreateBucketRequest{Name: name, Region: o.Region}}, o.CallOptions)
}

func (s Buckets) SetCORS(ctx context.Context, name string, origins []string, o CallOptions) (BucketCORS, error) {
	return send[BucketCORS](ctx, s.t, "setBucketCors", Input{Path: Params{"name": name}, Body: SetBucketCORSRequest{Origins: origins}}, o)
}

type DeleteBucketOptions struct {
	CallOptions
	Force bool
}

func (s Buckets) Delete(ctx context.Context, name string, o DeleteBucketOptions) (DeleteBucketResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, value(o.Timeout, s.t.timeout))
	defer cancel()
	in := Input{Path: Params{"name": name}}
	if o.Force {
		in.Query = Params{"force": true}
	}
	var total int64
	for {
		var p struct {
			Name           string
			Done, Deleted  *bool
			ObjectsDeleted *int64
		}
		_, e := s.t.request(ctx, "deleteBucket", in, o.CallOptions, func(r *http.Response, b []byte, _ int) *Error {
			complete := r.StatusCode == http.StatusOK
			if !complete && (!o.Force || r.StatusCode != http.StatusAccepted) ||
				json.Unmarshal(b, &p) != nil || p.Done == nil || p.Deleted == nil || *p.Done != complete || *p.Deleted != complete ||
				p.ObjectsDeleted == nil || *p.ObjectsDeleted < 0 || *p.ObjectsDeleted > math.MaxInt64-total {
				return bad("deleteBucket", r.StatusCode, "invalid deletion progress")
			}
			return nil
		})
		if e != nil {
			return DeleteBucketResponse{}, e
		}
		total += *p.ObjectsDeleted
		if *p.Done {
			return DeleteBucketResponse{Name: p.Name, Done: true, Deleted: true, ObjectsDeleted: total}, nil
		}
	}
}

type Objects struct{ t *transport }

type ObjectListOptions struct {
	CallOptions
	Prefix, Cursor string
	Limit          int
}

type ObjectPage struct {
	ListPage[StoredObject]
	Prefixes []string `json:"prefixes"`
}

type ObjectInfo struct {
	Size         int64   `json:"size"`
	ETag         *string `json:"etag"`
	ContentType  *string `json:"contentType"`
	LastModified *string `json:"lastModified"`
}

func (s Objects) List(ctx context.Context, bucket string, o ObjectListOptions) (ObjectPage, error) {
	q := Params{}
	if o.Prefix != "" {
		q["prefix"] = o.Prefix
	}
	if o.Cursor != "" {
		q["cursor"] = o.Cursor
	}
	if o.Limit != 0 {
		q["limit"] = o.Limit
	}
	a, err := send[ObjectList](ctx, s.t, "listObjects", Input{Path: Params{"name": bucket}, Query: q}, o.CallOptions)
	if a.Prefixes == nil {
		a.Prefixes = []string{}
	}
	return ObjectPage{page(a.Objects, a.Cursor), a.Prefixes}, err
}

func (s Objects) Iterate(ctx context.Context, bucket string, o ObjectListOptions) iter.Seq2[StoredObject, error] {
	return follow(ctx, "listObjects", o.Cursor, func(ctx context.Context, cursor string) (ListPage[StoredObject], error) {
		opts := o
		opts.Cursor = cursor
		a, err := s.List(ctx, bucket, opts)
		return a.ListPage, err
	})
}

func object(bucket, key string) Input { return Input{Path: Params{"name": bucket, "objectKey": key}} }

func (s Objects) Get(ctx context.Context, bucket, key string, o CallOptions) ([]byte, error) {
	var data []byte
	_, e := s.t.request(ctx, "getObject", object(bucket, key), o, func(_ *http.Response, b []byte, _ int) *Error { data = b; return nil })
	if e != nil {
		return nil, e
	}
	return data, nil
}

func (s Objects) GetStream(ctx context.Context, bucket, key string, o CallOptions) (io.ReadCloser, error) {
	r, err := s.t.stream(ctx, "getObject", object(bucket, key), o)
	if err != nil {
		return nil, err
	}
	return r.Body, nil
}

func (s Objects) Head(ctx context.Context, bucket, key string, o CallOptions) (ObjectInfo, error) {
	in := object(bucket, key)
	in.acceptMissing = true
	var info ObjectInfo
	_, e := s.t.request(ctx, "headObject", in, o, func(r *http.Response, _ []byte, _ int) *Error {
		if r.StatusCode == 404 {
			return failure("headObject", "not_found", 404, "object not found")
		}
		if v := r.Header.Get("Content-Length"); v != "" {
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil || n < 0 {
				return bad("headObject", r.StatusCode, "invalid object length")
			}
			info.Size = n
		}
		header := func(k string) *string {
			if r.Header.Values(k) == nil {
				return nil
			}
			return Ptr(r.Header.Get(k))
		}
		info.ETag = header("ETag")
		info.ContentType = header("Content-Type")
		info.LastModified = header("Last-Modified")
		return nil
	})
	if e != nil {
		return ObjectInfo{}, e
	}
	return info, nil
}

func (s Objects) Delete(ctx context.Context, bucket, key string, o CallOptions) error {
	return s.t.void(ctx, "deleteObject", object(bucket, key), o)
}
func (s Objects) Presign(ctx context.Context, bucket string, request PresignRequest, o CallOptions) (PresignResponse, error) {
	return send[PresignResponse](ctx, s.t, "presignObject", Input{Path: Params{"name": bucket}, Body: request}, o)
}

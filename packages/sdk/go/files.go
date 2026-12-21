package kyora

import (
	"archive/tar"
	"bytes"
	"context"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
)

type Files struct{ t *transport }

type File struct {
	Path string
	Data []byte
	Mode *int64
}

type Entry struct {
	Name, Type, Linkname string
	Mode, Size, Mtime    int64
	Data                 []byte
}

type UploadOptions struct {
	CallOptions
	Dest, ContentType string
}

func pack(files []File) ([]byte, error) {
	var buf bytes.Buffer
	writer := tar.NewWriter(&buf)
	dirs := map[string]bool{}
	now := time.Now().Truncate(time.Second)
	add := func(name string, kind byte, mode int64, data []byte) error {
		h := &tar.Header{Name: name, Mode: mode & 07777, Typeflag: kind, Uid: 1000, Gid: 1000, Size: int64(len(data)), ModTime: now}
		if writer.WriteHeader(h) != nil {
			return caller("invalid archive header")
		}
		if _, err := writer.Write(data); err != nil {
			return caller("invalid file data")
		}
		return nil
	}
	for _, file := range files {
		var parts []string
		for _, part := range strings.Split(strings.ReplaceAll(file.Path, "\\", "/"), "/") {
			switch part {
			case "", ".":
				continue
			case "..":
				return nil, caller("file path leaves destination")
			default:
				parts = append(parts, part)
			}
		}
		if len(parts) == 0 {
			return nil, caller("empty file path")
		}
		for i := 1; i < len(parts); i++ {
			name := strings.Join(parts[:i], "/") + "/"
			if !dirs[name] {
				if err := add(name, tar.TypeDir, 0755, nil); err != nil {
					return nil, err
				}
				dirs[name] = true
			}
		}
		if err := add(strings.Join(parts, "/"), tar.TypeReg, value(file.Mode, 0644), file.Data); err != nil {
			return nil, err
		}
	}
	if writer.Close() != nil {
		return nil, caller("cannot close archive")
	}
	return buf.Bytes(), nil
}

func unpack(data []byte) ([]Entry, error) {
	input := bytes.NewReader(data)
	reader := tar.NewReader(input)
	entries := []Entry{}
	for {
		before := input.Len()
		h, err := reader.Next()
		if err == io.EOF {
			if before < 512 {
				return nil, io.ErrUnexpectedEOF
			}
			return entries, nil
		}
		if err != nil {
			return nil, err
		}
		name := h.Name
		for strings.HasPrefix(name, "./") {
			name = strings.TrimPrefix(name, "./")
		}
		entry := Entry{Name: name, Mode: h.Mode, Size: h.Size, Mtime: h.ModTime.Unix(), Linkname: h.Linkname}
		switch h.Typeflag {
		case tar.TypeReg, tar.TypeCont:
			entry.Type = "file"
			entry.Data, err = io.ReadAll(reader)
			if err != nil {
				return nil, err
			}
		case tar.TypeDir:
			entry.Type = "dir"
		case tar.TypeLink:
			entry.Type = "hardlink"
		case tar.TypeSymlink:
			entry.Type = "symlink"
		case tar.TypeXGlobalHeader:
			continue
		default:
			entry.Type = "other"
		}
		entries = append(entries, entry)
	}
}

func (f Files) Upload(ctx context.Context, sandbox string, files []File, o UploadOptions) (PushFilesResponse, error) {
	ctx, cancel := bounded(ctx, o.Timeout)
	defer cancel()
	data, err := pack(files)
	if err != nil {
		return PushFilesResponse{}, err
	}
	o.ContentType = "application/x-tar"
	return f.UploadTar(ctx, sandbox, bytes.NewReader(data), o)
}

func (f Files) UploadMap(ctx context.Context, sandbox string, files map[string][]byte, o UploadOptions) (PushFilesResponse, error) {
	list := make([]File, 0, len(files))
	for _, path := range slices.Sorted(maps.Keys(files)) {
		list = append(list, File{Path: path, Data: files[path]})
	}
	return f.Upload(ctx, sandbox, list, o)
}

func pull(sandbox string, paths []string) Input {
	return Input{Path: Params{"id": sandbox}, Query: Params{"path": paths}}
}

func (f Files) DownloadTar(ctx context.Context, sandbox string, paths []string, o CallOptions) (io.ReadCloser, error) {
	r, err := f.t.stream(ctx, "pullFiles", pull(sandbox, paths), o)
	if err != nil {
		return nil, err
	}
	return r.Body, nil
}

func (f Files) Download(ctx context.Context, sandbox string, paths []string, o CallOptions) ([]Entry, error) {
	var entries []Entry
	_, e := f.t.request(ctx, "pullFiles", pull(sandbox, paths), o, func(r *http.Response, b []byte, _ int) *Error {
		var err error
		entries, err = unpack(b)
		if err != nil {
			e := bad("pullFiles", r.StatusCode, "invalid tar archive")
			e.Retryable = true
			return e
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	return entries, nil
}

func (f Files) Read(ctx context.Context, sandbox, path string, o CallOptions) ([]byte, error) {
	entries, err := f.Download(ctx, sandbox, []string{path}, o)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if entry.Type == "file" {
			return entry.Data, nil
		}
	}
	return nil, failure("pullFiles", "not_found", 404, "no regular file")
}

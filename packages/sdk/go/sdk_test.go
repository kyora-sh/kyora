package kyora

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestRedaction(t *testing.T) {
	token := "sample-token"
	options := Options{Token: &token}
	client, err := New(options)
	if err != nil {
		t.Fatal(err)
	}
	e := client.t.responseError("getMe", &http.Response{StatusCode: 403}, []byte(`{"error":"sample-token","message":"Bearer sample-token"}`))
	prefix := strings.Repeat("x", 190)
	long := client.t.responseError("getMe", &http.Response{StatusCode: 403}, []byte(prefix+token))
	if long.Message != "getMe: "+prefix+"[redacted]" {
		t.Fatal("token crossing the message limit was not redacted before truncation")
	}
	for _, encoded := range []string{`sample\u002dtoken`, `sample\x2Dtoken`, "sample%252Dtoken", "c2FtcGxlLXRva2Vu", "73616d706c652d746f6b656e"} {
		if strings.Contains(client.t.redact("error: "+encoded), encoded) {
			t.Error("encoded token in diagnostics")
		}
	}
	for _, v := range []any{options, client, *client, e} {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(fmt.Sprintf("%v %+v %#v %s", v, v, v, b), token) {
			t.Fatalf("credential in %T diagnostics", v)
		}
	}
}

func TestTarMetadata(t *testing.T) {
	path := "src/" + strings.Repeat("x", 130) + "/hello"
	data := []byte{0, 255}
	b, err := pack([]File{{Path: path, Data: data, Mode: Ptr(int64(0750))}, {Path: "src/empty"}})
	if err != nil {
		t.Fatal(err)
	}
	r := tar.NewReader(bytes.NewReader(b))
	for i, mode := range []int64{0755, 0755, 0750, 0644} {
		h, err := r.Next()
		if err != nil {
			t.Fatal(err)
		}
		if h.Mode != mode || h.Uid != 1000 || h.Gid != 1000 {
			t.Fatalf("entry %d, unexpected metadata %+v", i, h)
		}
	}
	if _, err := r.Next(); err != io.EOF {
		t.Fatalf("unexpected end %v", err)
	}
	entries, err := unpack(b)
	if err != nil || len(entries) != 4 || entries[2].Name != path || !bytes.Equal(entries[2].Data, data) {
		t.Fatalf("tar round trip %v %v", entries, err)
	}
	if _, err := unpack(b[:len(b)-1024]); err == nil {
		t.Fatal("accepted a missing end marker")
	}
}

func TestGeneratedOptionalFields(t *testing.T) {
	var change UpdateSecretGrantRequest
	for _, in := range []string{`{}`, `{"enabled":false,"expiresAt":null}`, `{"expiresAt":0}`} {
		if err := json.Unmarshal([]byte(in), &change); err != nil {
			t.Fatal(err)
		}
		out, err := json.Marshal(change)
		if err != nil || string(out) != in {
			t.Fatalf("round trip %s got %s (%v)", in, out, err)
		}
		change = UpdateSecretGrantRequest{}
	}
}

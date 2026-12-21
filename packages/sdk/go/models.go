package kyora

import "encoding/json"

func Ptr[T any](v T) *T { return &v }

func value[T any](p *T, fallback T) T {
	if p == nil {
		return fallback
	}
	return *p
}

// nullable distinguishes omission from an explicit JSON null.
type Nullable[T any] struct {
	Set   bool
	Value *T
}

func (n Nullable[T]) IsZero() bool                 { return !n.Set }
func (n Nullable[T]) MarshalJSON() ([]byte, error) { return json.Marshal(n.Value) }

func (n *Nullable[T]) UnmarshalJSON(b []byte) error {
	n.Set = true
	return json.Unmarshal(b, &n.Value)
}

type operation struct {
	method, path, contentType, response string
	keyed                               bool
}

type classification struct {
	class     string
	statuses  []int
	retryable bool
	retryAt   []int
}

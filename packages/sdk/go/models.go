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
	set   bool
	value *T
}

func Some[T any](v T) Nullable[T]                  { return Nullable[T]{true, &v} }
func Null[T any]() Nullable[T]                     { return Nullable[T]{set: true} }
func (n Nullable[T]) Get() (*T, bool)              { return n.value, n.set }
func (n Nullable[T]) IsZero() bool                 { return !n.set }
func (n Nullable[T]) MarshalJSON() ([]byte, error) { return json.Marshal(n.value) }

func (n *Nullable[T]) UnmarshalJSON(b []byte) error {
	n.set = true
	return json.Unmarshal(b, &n.value)
}

// required JSON arrays stay arrays even for a nil slice.
type Array[T any] []T

func (a Array[T]) MarshalJSON() ([]byte, error) {
	if a == nil {
		return []byte("[]"), nil
	}
	return json.Marshal([]T(a))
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

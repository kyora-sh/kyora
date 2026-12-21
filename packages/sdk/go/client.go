package kyora

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultTimeout    = 30 * time.Second
	CreateTimeout     = 2 * time.Minute
	QueueGrace        = time.Minute
	PollTimeout       = time.Hour
	TransferTimeout   = 10 * time.Minute
	ExecStartTimeout  = 2 * time.Minute
	ExecAttachTimeout = 30 * time.Second
	ExecIdleTimeout   = time.Minute
	ReattachWindow    = 2 * time.Minute
)

type RetryOptions struct {
	Disabled                           bool
	MaxAttempts                        int
	BaseDelay, MaxDelay, MaxRetryAfter *time.Duration
}

func DefaultRetry() RetryOptions {
	return RetryOptions{
		MaxAttempts:   4,
		BaseDelay:     Ptr(250 * time.Millisecond),
		MaxDelay:      Ptr(5 * time.Second),
		MaxRetryAfter: Ptr(30 * time.Second),
	}
}

func (r RetryOptions) with(o RetryOptions) RetryOptions {
	r.Disabled = r.Disabled || o.Disabled
	if o.MaxAttempts > 0 {
		r.MaxAttempts = o.MaxAttempts
	}
	r.BaseDelay = Ptr(value(o.BaseDelay, *r.BaseDelay))
	r.MaxDelay = Ptr(value(o.MaxDelay, *r.MaxDelay))
	r.MaxRetryAfter = Ptr(value(o.MaxRetryAfter, *r.MaxRetryAfter))
	return r
}

type Options struct {
	BaseURL, Region, UserAgent string
	Token                      *string `json:"-"`
	Timeout                    *time.Duration
	Retry                      RetryOptions
	Transport                  http.RoundTripper
}

func (Options) String() string     { return "kyora.Options{...}" }
func (o Options) GoString() string { return o.String() }

type CallOptions struct {
	Timeout *time.Duration
	Headers map[string]string
	Retry   RetryOptions
}

type Client struct {
	t         *transport
	Sandboxes Sandboxes
	Snapshots Snapshots
	Exec      Exec
	Files     Files
	Ports     Ports
	Storage   Storage
	Domains   Domains
	Pages     Pages
	Networks  Networks
	Secrets   Secrets
	Tokens    Tokens
}

type transport struct {
	baseURL, token, userAgent, region string
	timeout                           time.Duration
	retry                             RetryOptions
	http                              http.Client
}

func (Client) String() string     { return "kyora.Client{...}" }
func (c Client) GoString() string { return c.String() }

func New(o Options) (*Client, error) {
	token := value(o.Token, os.Getenv("KYORA_TOKEN"))
	if o.Token != nil && token == "" {
		return nil, caller("empty token")
	}
	for _, ch := range token {
		if ch < 33 || ch > 126 {
			return nil, caller("token must contain only visible ASCII")
		}
	}
	if o.BaseURL == "" {
		o.BaseURL = strings.TrimSpace(os.Getenv("KYORA_VMS_URL"))
	}
	if o.BaseURL == "" {
		o.BaseURL = DefaultBaseURL
	}
	u, err := url.Parse(o.BaseURL)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "https" && u.Scheme != "http") {
		return nil, caller("invalid API base URL")
	}
	if o.UserAgent == "" {
		o.UserAgent = "kyora-sdk-go (api " + SpecVersion + ")"
	}
	t := &transport{
		baseURL:   strings.TrimRight(o.BaseURL, "/"),
		token:     token,
		region:    o.Region,
		userAgent: o.UserAgent,
		timeout:   value(o.Timeout, DefaultTimeout),
		retry:     DefaultRetry().with(o.Retry),
		http: http.Client{
			Transport:     o.Transport,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
	return &Client{
		t:         t,
		Sandboxes: Sandboxes{t},
		Snapshots: Snapshots{t},
		Exec:      Exec{t},
		Files:     Files{t},
		Ports:     Ports{t},
		Storage:   Storage{t, Buckets{t}, Objects{t}, StorageKeys{t}},
		Domains:   Domains{t},
		Pages:     Pages{t},
		Networks:  Networks{t},
		Secrets:   Secrets{t},
		Tokens:    Tokens{t},
	}, nil
}

var diagnosticEscape = regexp.MustCompile(`(?:%|\\x|\\u00)[[:xdigit:]]{2}|\\["'\\/]`)

func unescapeDiagnostic(s string) string {
	if len(s) == 2 {
		return s[1:]
	}
	b, _ := strconv.ParseUint(s[len(s)-2:], 16, 8)
	return string(byte(b))
}

func (t *transport) redact(s string) string {
	if t.token == "" {
		return s
	}
	token := []byte(t.token)
	variants := []string{t.token, base64.RawStdEncoding.EncodeToString(token), base64.RawURLEncoding.EncodeToString(token), hex.EncodeToString(token)}
	for _, v := range variants {
		s = strings.ReplaceAll(s, v, "[redacted]")
	}
	decoded := s
	for range 2 {
		if !strings.ContainsAny(decoded, "%\\") {
			break
		}
		decoded = diagnosticEscape.ReplaceAllStringFunc(decoded, unescapeDiagnostic)
		for _, v := range variants {
			if strings.Contains(decoded, v) {
				return "[redacted]"
			}
		}
	}
	return s
}

func (c *Client) Health(ctx context.Context, o CallOptions) (Health, error) {
	return send[Health](ctx, c.t, "getHealth", Input{}, o)
}

func (c *Client) Regions(ctx context.Context, o CallOptions) (RegionList, error) {
	return send[RegionList](ctx, c.t, "listRegions", Input{}, o)
}

func (c *Client) Me(ctx context.Context, o CallOptions) (Me, error) {
	return send[Me](ctx, c.t, "getMe", Input{}, o)
}

func (c *Client) Usage(ctx context.Context, month string, o CallOptions) (Usage, error) {
	q := Params{}
	if month != "" {
		q["month"] = month
	}
	return send[Usage](ctx, c.t, "getUsage", Input{Query: q}, o)
}

func (c *Client) SetDefaultRegion(ctx context.Context, region *string, o CallOptions) (*string, error) {
	answer, err := send[SetRegionResponse](ctx, c.t, "setDefaultRegion", Input{Body: SetRegionRequest{Region: region}}, o)
	return answer.Region, err
}

func (c *Client) Call(ctx context.Context, op string, in Input, o CallOptions) (any, error) {
	spec, ok := operations[op]
	if !ok {
		return nil, caller("unknown operation")
	}
	if spec.method == "HEAD" || spec.response != "json" && spec.response != "none" {
		return c.t.stream(ctx, op, in, o)
	}
	if spec.response == "none" {
		return nil, c.t.void(ctx, op, in, o)
	}
	return send[any](ctx, c.t, op, in, o)
}

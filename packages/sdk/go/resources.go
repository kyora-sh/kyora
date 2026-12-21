package kyora

import "context"

type Ports struct{ t *transport }
type Domains struct{ t *transport }
type Pages struct{ t *transport }
type Networks struct{ t *transport }
type Secrets struct{ t *transport }
type Tokens struct{ t *transport }
type StorageKeys struct{ t *transport }
type Buckets struct{ t *transport }

type ExposeOptions struct {
	CallOptions
	Name            *string
	Public, Trusted *bool
}

func (s Ports) Expose(ctx context.Context, sandbox string, port int, o ExposeOptions) (Port, error) {
	body := ExposePortRequest{Port: port, Name: o.Name, Public: o.Public, Trusted: o.Trusted}
	return send[Port](ctx, s.t, "exposePort", Input{Path: Params{"id": sandbox}, Body: body}, o.CallOptions)
}

type DomainTarget struct{ Label, Page *string }
type DomainOptions struct {
	CallOptions
	DCV *DCVMethod
}

func (s Domains) Create(ctx context.Context, hostname string, target DomainTarget, o DomainOptions) (Domain, error) {
	if (target.Label == nil) == (target.Page == nil) {
		return Domain{}, caller("expected exactly one domain target")
	}
	body := CreateDomainRequest{Hostname: hostname, Label: target.Label, Page: target.Page, DCV: o.DCV}
	return send[Domain](ctx, s.t, "createDomain", Input{Body: body}, o.CallOptions)
}

type ScopeOptions struct {
	CallOptions
	Org *string
}

func (s Tokens) List(ctx context.Context, o ScopeOptions) ([]Token, error) {
	op := "listTokens"
	if o.Org != nil {
		if *o.Org == "" {
			return nil, caller("empty organization")
		}
		op = "listOrgTokens"
	}
	a, err := send[TokenList](ctx, s.t, op, Input{Path: Params{"org": value(o.Org, "")}}, o.CallOptions)
	return a.Tokens, err
}

func (s Tokens) Create(ctx context.Context, request CreateTokenRequest, o ScopeOptions) (CreateTokenResponse, error) {
	op := "createToken"
	if o.Org != nil {
		if *o.Org == "" {
			return CreateTokenResponse{}, caller("empty organization")
		}
		op = "createOrgToken"
	}
	return send[CreateTokenResponse](ctx, s.t, op, Input{Path: Params{"org": value(o.Org, "")}, Body: request}, o.CallOptions)
}

func (s Tokens) Delete(ctx context.Context, id string, o ScopeOptions) error {
	op := "deleteToken"
	if o.Org != nil {
		if *o.Org == "" {
			return caller("empty organization")
		}
		op = "deleteOrgToken"
	}
	return s.t.void(ctx, op, Input{Path: Params{"org": value(o.Org, ""), "id": id}}, o.CallOptions)
}

func (s Domains) List(ctx context.Context, o CallOptions) ([]Domain, error) {
	a, err := send[DomainList](ctx, s.t, "listDomains", Input{}, o)
	return a.Domains, err
}

func (s Domains) Get(ctx context.Context, hostname string, o CallOptions) (Domain, error) {
	return send[Domain](ctx, s.t, "getDomain", Input{Path: Params{"hostname": hostname}}, o)
}

func (s Domains) Delete(ctx context.Context, hostname string, o CallOptions) (bool, error) {
	return s.t.deleted(ctx, "deleteDomain", Params{"hostname": hostname}, o)
}

func (s Pages) List(ctx context.Context, o CallOptions) ([]Page, error) {
	a, err := send[PageList](ctx, s.t, "listPages", Input{}, o)
	return a.Pages, err
}

func (s Pages) Get(ctx context.Context, name string, o CallOptions) (Page, error) {
	return send[Page](ctx, s.t, "getPage", Input{Path: Params{"name": name}}, o)
}

func (s Pages) Delete(ctx context.Context, name string, o CallOptions) (bool, error) {
	return s.t.deleted(ctx, "deletePage", Params{"name": name}, o)
}

func (s Networks) List(ctx context.Context, o CallOptions) ([]Network, error) {
	a, err := send[NetworkList](ctx, s.t, "listNetworks", Input{}, o)
	return a.Networks, err
}

func (s Networks) Get(ctx context.Context, id string, o CallOptions) (Network, error) {
	return send[Network](ctx, s.t, "getNetwork", Input{Path: Params{"id": id}}, o)
}

func (s Networks) Delete(ctx context.Context, id string, o CallOptions) error {
	return s.t.void(ctx, "deleteNetwork", Input{Path: Params{"id": id}}, o)
}

func (s Networks) Create(ctx context.Context, request CreateNetworkRequest, o CallOptions) (Network, error) {
	return send[Network](ctx, s.t, "createNetwork", Input{Body: request}, o)
}

func (s Secrets) List(ctx context.Context, o CallOptions) ([]Secret, error) {
	a, err := send[SecretList](ctx, s.t, "listSecrets", Input{}, o)
	return a.Secrets, err
}

func (s Secrets) Get(ctx context.Context, id string, o CallOptions) (Secret, error) {
	return send[Secret](ctx, s.t, "getSecret", Input{Path: Params{"id": id}}, o)
}

func (s Secrets) Delete(ctx context.Context, id string, o CallOptions) error {
	return s.t.void(ctx, "deleteSecret", Input{Path: Params{"id": id}}, o)
}

func (s Secrets) Create(ctx context.Context, request CreateSecretRequest, o CallOptions) (Secret, error) {
	return send[Secret](ctx, s.t, "createSecret", Input{Body: request}, o)
}

func (s Buckets) List(ctx context.Context, o CallOptions) ([]Bucket, error) {
	a, err := send[BucketList](ctx, s.t, "listBuckets", Input{}, o)
	return a.Buckets, err
}

func (s Buckets) Get(ctx context.Context, name string, o CallOptions) (Bucket, error) {
	return send[Bucket](ctx, s.t, "getBucket", Input{Path: Params{"name": name}}, o)
}

func (s StorageKeys) List(ctx context.Context, o CallOptions) ([]StorageKey, error) {
	a, err := send[StorageKeyList](ctx, s.t, "listStorageKeys", Input{}, o)
	return a.Keys, err
}

func (s Ports) List(ctx context.Context, sandbox string, o CallOptions) ([]Port, error) {
	a, err := send[PortList](ctx, s.t, "listSandboxPorts", Input{Path: Params{"id": sandbox}}, o)
	return a.Ports, err
}

func (s Ports) Held(ctx context.Context, o CallOptions) ([]PortWithSandbox, error) {
	a, err := send[HeldPortList](ctx, s.t, "listPorts", Input{}, o)
	return a.Ports, err
}

func (s Ports) Release(ctx context.Context, label string, o CallOptions) error {
	return s.t.void(ctx, "deletePort", Input{Path: Params{"label": label}}, o)
}

func (s Ports) Unexpose(ctx context.Context, sandbox string, label string, o CallOptions) error {
	return s.t.void(ctx, "unexposePort", Input{Path: Params{"id": sandbox, "label": label}}, o)
}

func (s Ports) Login(ctx context.Context, sandbox string, label string, o CallOptions) (LoginResponse, error) {
	return send[LoginResponse](ctx, s.t, "createPortLogin", Input{Path: Params{"id": sandbox, "label": label}}, o)
}

func (s Pages) Login(ctx context.Context, name string, o CallOptions) (LoginResponse, error) {
	return send[LoginResponse](ctx, s.t, "createPageLogin", Input{Path: Params{"name": name}}, o)
}

func (s Pages) Publish(ctx context.Context, request PublishPageRequest, o CallOptions) (Page, error) {
	return send[Page](ctx, s.t, "publishPage", Input{Body: request}, o)
}

func (s StorageKeys) Create(ctx context.Context, request CreateStorageKeyRequest, o CallOptions) (CreateStorageKeyResponse, error) {
	return send[CreateStorageKeyResponse](ctx, s.t, "createStorageKey", Input{Body: request}, o)
}

func (s StorageKeys) Revoke(ctx context.Context, id string, o CallOptions) (RevokeStorageKeyResponse, error) {
	return send[RevokeStorageKeyResponse](ctx, s.t, "deleteStorageKey", Input{Path: Params{"id": id}}, o)
}

func (s Buckets) CORS(ctx context.Context, name string, o CallOptions) (BucketCORS, error) {
	return send[BucketCORS](ctx, s.t, "getBucketCors", Input{Path: Params{"name": name}}, o)
}

func (s Buckets) ClearCORS(ctx context.Context, name string, o CallOptions) (BucketCORS, error) {
	return send[BucketCORS](ctx, s.t, "deleteBucketCors", Input{Path: Params{"name": name}}, o)
}

func (s Secrets) Rotate(ctx context.Context, id string, request RotateSecretRequest, o CallOptions) (Secret, error) {
	return send[Secret](ctx, s.t, "rotateSecret", Input{Path: Params{"id": id}, Body: request}, o)
}

func (s Secrets) CreateBinding(ctx context.Context, id string, request CreateSecretBindingRequest, o CallOptions) (SecretBinding, error) {
	return send[SecretBinding](ctx, s.t, "createSecretBinding", Input{Path: Params{"id": id}, Body: request}, o)
}

func (s Secrets) UpdateBinding(ctx context.Context, id string, binding string, change UpdateSecretGrantRequest, o CallOptions) (SecretBinding, error) {
	return send[SecretBinding](ctx, s.t, "updateSecretBinding", Input{Path: Params{"id": id, "binding": binding}, Body: change}, o)
}

func (s Secrets) DeleteBinding(ctx context.Context, id string, binding string, o CallOptions) error {
	return s.t.void(ctx, "deleteSecretBinding", Input{Path: Params{"id": id, "binding": binding}}, o)
}

func (s Secrets) CreateDelivery(ctx context.Context, id string, request CreateSecretDeliveryRequest, o CallOptions) (SecretDelivery, error) {
	return send[SecretDelivery](ctx, s.t, "createSecretDelivery", Input{Path: Params{"id": id}, Body: request}, o)
}

func (s Secrets) UpdateDelivery(ctx context.Context, id string, delivery string, change UpdateSecretGrantRequest, o CallOptions) (SecretDelivery, error) {
	return send[SecretDelivery](ctx, s.t, "updateSecretDelivery", Input{Path: Params{"id": id, "delivery": delivery}, Body: change}, o)
}

func (s Secrets) DeleteDelivery(ctx context.Context, id string, delivery string, o CallOptions) error {
	return s.t.void(ctx, "deleteSecretDelivery", Input{Path: Params{"id": id, "delivery": delivery}}, o)
}

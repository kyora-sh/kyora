package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.CreateTokenRequest;
import sh.kyora.sdk.model.CreateTokenResponse;
import sh.kyora.sdk.model.Token;
import sh.kyora.sdk.model.TokenList;

/** API tokens, yours or with an org in the options an organization's. */
public final class Tokens {
    private final Transport transport;

    Tokens(Transport transport) {
        this.transport = transport;
    }

    public List<Token> list() {
        return list(ScopeOptions.DEFAULT);
    }

    public List<Token> list(ScopeOptions options) {
        boolean org = options.org != null;
        return transport.json(org ? Operation.LIST_ORG_TOKENS : Operation.LIST_TOKENS, scope(options), Transport.Call.of(options), fields -> TokenList.fromMap(fields).tokens());
    }

    public CreateTokenResponse create(CreateTokenRequest request) {
        return create(request, ScopeOptions.DEFAULT);
    }

    /** A new token; its secret is in the answer only. */
    public CreateTokenResponse create(CreateTokenRequest request, ScopeOptions options) {
        boolean org = options.org != null;
        return transport.json(org ? Operation.CREATE_ORG_TOKEN : Operation.CREATE_TOKEN, scope(options).with(request), Transport.Call.of(options), CreateTokenResponse::fromMap);
    }

    public void delete(String id) {
        delete(id, ScopeOptions.DEFAULT);
    }

    /** Revokes a token. */
    public void delete(String id, ScopeOptions options) {
        boolean org = options.org != null;
        transport.json(org ? Operation.DELETE_ORG_TOKEN : Operation.DELETE_TOKEN, scope(options).and("id", id), Transport.Call.of(options));
    }

    private static Transport.Parts scope(ScopeOptions options) {
        return options.org == null ? Transport.Parts.none() : Transport.Parts.path("org", options.org);
    }
}

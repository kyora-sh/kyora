package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.CreateDomainRequest;
import sh.kyora.sdk.model.Domain;
import sh.kyora.sdk.model.DomainList;

/** Your own hostnames for public ports and pages. */
public final class Domains {
    private final Transport transport;

    Domains(Transport transport) {
        this.transport = transport;
    }

    public Domain create(String hostname, DomainTarget target) {
        return create(hostname, target, DomainOptions.DEFAULT);
    }

    /** Serves the target on a hostname of yours; the answer lists the DNS records to add. */
    public Domain create(String hostname, DomainTarget target, DomainOptions options) {
        CreateDomainRequest.Builder request = CreateDomainRequest.builder().hostname(hostname);
        if (target.label() != null) request.label(target.label());
        else request.page(target.page());
        if (options.dcv != null) request.dcv(options.dcv);
        return transport.json(Operation.CREATE_DOMAIN, Transport.Parts.body(request.build()), Transport.Call.of(options), Domain::fromMap);
    }

    public List<Domain> list() {
        return list(CallOptions.DEFAULT);
    }

    public List<Domain> list(CallOptions options) {
        return transport.json(Operation.LIST_DOMAINS, Transport.Parts.none(), Transport.Call.of(options), fields -> DomainList.fromMap(fields).domains());
    }

    public Domain get(String hostname) {
        return get(hostname, CallOptions.DEFAULT);
    }

    /** Its status, and the DNS records still missing. */
    public Domain get(String hostname, CallOptions options) {
        return transport.json(Operation.GET_DOMAIN, Transport.Parts.path("hostname", hostname), Transport.Call.of(options), Domain::fromMap);
    }

    public boolean delete(String hostname) {
        return delete(hostname, CallOptions.DEFAULT);
    }

    /** Removes a domain and its certificate; false when it was already gone. */
    public boolean delete(String hostname, CallOptions options) {
        return transport.deleted(Operation.DELETE_DOMAIN, Transport.Parts.path("hostname", hostname), Transport.Call.of(options));
    }
}

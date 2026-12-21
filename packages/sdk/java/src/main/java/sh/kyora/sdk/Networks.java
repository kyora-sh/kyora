package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.CreateNetworkRequest;
import sh.kyora.sdk.model.Network;
import sh.kyora.sdk.model.NetworkList;

/** The account's private networks. Accounts without them get privnet_not_enabled. */
public final class Networks {
    private final Transport transport;

    Networks(Transport transport) {
        this.transport = transport;
    }

    public List<Network> list() {
        return list(CallOptions.DEFAULT);
    }

    public List<Network> list(CallOptions options) {
        return transport.json(Operation.LIST_NETWORKS, Transport.Parts.none(), Transport.Call.of(options), fields -> NetworkList.fromMap(fields).networks());
    }

    public Network create(CreateNetworkRequest request) {
        return create(request, CallOptions.DEFAULT);
    }

    public Network create(CreateNetworkRequest request, CallOptions options) {
        return transport.json(Operation.CREATE_NETWORK, Transport.Parts.body(request), Transport.Call.of(options), Network::fromMap);
    }

    public Network get(String id) {
        return get(id, CallOptions.DEFAULT);
    }

    /** A network with its members. */
    public Network get(String id, CallOptions options) {
        return transport.json(Operation.GET_NETWORK, Transport.Parts.path("id", id), Transport.Call.of(options), Network::fromMap);
    }

    public void delete(String id) {
        delete(id, CallOptions.DEFAULT);
    }

    /** One with members is refused: delete them first. */
    public void delete(String id, CallOptions options) {
        transport.json(Operation.DELETE_NETWORK, Transport.Parts.path("id", id), Transport.Call.of(options));
    }
}

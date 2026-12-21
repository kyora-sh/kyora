package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.ExposePortRequest;
import sh.kyora.sdk.model.HeldPortList;
import sh.kyora.sdk.model.LoginResponse;
import sh.kyora.sdk.model.Port;
import sh.kyora.sdk.model.PortList;
import sh.kyora.sdk.model.PortWithSandbox;

/** URLs for ports of sandboxes. */
public final class Ports {
    private final Transport transport;

    Ports(Transport transport) {
        this.transport = transport;
    }

    public Port expose(String sandbox, int port) {
        return expose(sandbox, port, ExposeOptions.DEFAULT);
    }

    /** A URL for a port of the sandbox; isPublic needs no login. */
    public Port expose(String sandbox, int port, ExposeOptions options) {
        ExposePortRequest.Builder request = ExposePortRequest.builder().port(port);
        if (options.name != null) request.name(options.name);
        if (options.isPublic != null) request.isPublic(options.isPublic);
        if (options.trusted != null) request.trusted(options.trusted);
        return transport.json(Operation.EXPOSE_PORT, Transport.Parts.path("id", sandbox).with(request.build()), Transport.Call.of(options), Port::fromMap);
    }

    public List<Port> list(String sandbox) {
        return list(sandbox, CallOptions.DEFAULT);
    }

    public List<Port> list(String sandbox, CallOptions options) {
        return transport.json(Operation.LIST_SANDBOX_PORTS, Transport.Parts.path("id", sandbox), Transport.Call.of(options), fields -> PortList.fromMap(fields).ports());
    }

    public List<PortWithSandbox> held() {
        return held(CallOptions.DEFAULT);
    }

    /** Every name the account holds, with the sandbox it points at. */
    public List<PortWithSandbox> held(CallOptions options) {
        return transport.json(Operation.LIST_PORTS, Transport.Parts.none(), Transport.Call.of(options), fields -> HeldPortList.fromMap(fields).ports());
    }

    public void unexpose(String sandbox, String label) {
        unexpose(sandbox, label, CallOptions.DEFAULT);
    }

    public void unexpose(String sandbox, String label, CallOptions options) {
        transport.json(Operation.UNEXPOSE_PORT, Transport.Parts.path("id", sandbox).and("label", label), Transport.Call.of(options));
    }

    public void release(String label) {
        release(label, CallOptions.DEFAULT);
    }

    /** Gives a held name up. */
    public void release(String label, CallOptions options) {
        transport.json(Operation.DELETE_PORT, Transport.Parts.path("label", label), Transport.Call.of(options));
    }

    public LoginResponse login(String sandbox, String label) {
        return login(sandbox, label, CallOptions.DEFAULT);
    }

    /** A one-time login URL for a private port. */
    public LoginResponse login(String sandbox, String label, CallOptions options) {
        return transport.json(Operation.CREATE_PORT_LOGIN, Transport.Parts.path("id", sandbox).and("label", label), Transport.Call.of(options), LoginResponse::fromMap);
    }
}

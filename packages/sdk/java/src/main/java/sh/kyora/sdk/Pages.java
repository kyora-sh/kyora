package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.LoginResponse;
import sh.kyora.sdk.model.Page;
import sh.kyora.sdk.model.PageList;
import sh.kyora.sdk.model.PublishPageRequest;

/** Static sites served from bucket prefixes. */
public final class Pages {
    private final Transport transport;

    Pages(Transport transport) {
        this.transport = transport;
    }

    public Page publish(PublishPageRequest request) {
        return publish(request, CallOptions.DEFAULT);
    }

    /** Serves a bucket prefix; a name you hold is pointed at the new prefix at once. */
    public Page publish(PublishPageRequest request, CallOptions options) {
        return transport.json(Operation.PUBLISH_PAGE, Transport.Parts.body(request), Transport.Call.of(options), Page::fromMap);
    }

    public List<Page> list() {
        return list(CallOptions.DEFAULT);
    }

    public List<Page> list(CallOptions options) {
        return transport.json(Operation.LIST_PAGES, Transport.Parts.none(), Transport.Call.of(options), fields -> PageList.fromMap(fields).pages());
    }

    public Page get(String name) {
        return get(name, CallOptions.DEFAULT);
    }

    public Page get(String name, CallOptions options) {
        return transport.json(Operation.GET_PAGE, Transport.Parts.path("name", name), Transport.Call.of(options), Page::fromMap);
    }

    public boolean delete(String name) {
        return delete(name, CallOptions.DEFAULT);
    }

    /** Gives the name up; false when it was already gone. */
    public boolean delete(String name, CallOptions options) {
        return transport.deleted(Operation.DELETE_PAGE, Transport.Parts.path("name", name), Transport.Call.of(options));
    }

    public LoginResponse login(String name) {
        return login(name, CallOptions.DEFAULT);
    }

    /** A one-time login URL for a private page. */
    public LoginResponse login(String name, CallOptions options) {
        return transport.json(Operation.CREATE_PAGE_LOGIN, Transport.Parts.path("name", name), Transport.Call.of(options), LoginResponse::fromMap);
    }
}

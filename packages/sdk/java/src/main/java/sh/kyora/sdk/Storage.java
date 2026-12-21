package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.StorageAudit;

/** Object storage: buckets, their objects, S3 keys and the audit trail. */
public final class Storage {
    private final Transport transport;
    private final Buckets buckets;
    private final Objects objects;
    private final StorageKeys keys;

    Storage(Transport transport, String region) {
        this.transport = transport;
        buckets = new Buckets(transport, region);
        objects = new Objects(transport);
        keys = new StorageKeys(transport);
    }

    public Buckets buckets() {
        return buckets;
    }

    public Objects objects() {
        return objects;
    }

    public StorageKeys keys() {
        return keys;
    }

    public List<StorageAudit.EventsItem> audit() {
        return audit(null, CallOptions.DEFAULT);
    }

    /** The account's storage events, newest first, at most limit of them (null for kyora's default). */
    public List<StorageAudit.EventsItem> audit(Integer limit, CallOptions options) {
        return transport.json(Operation.GET_STORAGE_AUDIT, Transport.Parts.none().query("limit", limit), Transport.Call.of(options), fields -> StorageAudit.fromMap(fields).events());
    }
}

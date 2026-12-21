package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.CreateStorageKeyRequest;
import sh.kyora.sdk.model.CreateStorageKeyResponse;
import sh.kyora.sdk.model.RevokeStorageKeyResponse;
import sh.kyora.sdk.model.StorageKey;
import sh.kyora.sdk.model.StorageKeyList;

/** S3 keys for object storage. */
public final class StorageKeys {
    private final Transport transport;

    StorageKeys(Transport transport) {
        this.transport = transport;
    }

    public List<StorageKey> list() {
        return list(CallOptions.DEFAULT);
    }

    public List<StorageKey> list(CallOptions options) {
        return transport.json(Operation.LIST_STORAGE_KEYS, Transport.Parts.none(), Transport.Call.of(options), fields -> StorageKeyList.fromMap(fields).keys());
    }

    public CreateStorageKeyResponse create(CreateStorageKeyRequest request) {
        return create(request, CallOptions.DEFAULT);
    }

    /** A key for a bucket or a prefix of it; its secret is in the answer only. */
    public CreateStorageKeyResponse create(CreateStorageKeyRequest request, CallOptions options) {
        return transport.json(Operation.CREATE_STORAGE_KEY, Transport.Parts.body(request), Transport.Call.of(options), CreateStorageKeyResponse::fromMap);
    }

    public RevokeStorageKeyResponse revoke(String id) {
        return revoke(id, CallOptions.DEFAULT);
    }

    public RevokeStorageKeyResponse revoke(String id, CallOptions options) {
        return transport.json(Operation.DELETE_STORAGE_KEY, Transport.Parts.path("id", id), Transport.Call.of(options), RevokeStorageKeyResponse::fromMap);
    }
}

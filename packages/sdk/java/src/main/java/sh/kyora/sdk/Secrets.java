package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.CreateSecretBindingRequest;
import sh.kyora.sdk.model.CreateSecretDeliveryRequest;
import sh.kyora.sdk.model.CreateSecretRequest;
import sh.kyora.sdk.model.RotateSecretRequest;
import sh.kyora.sdk.model.Secret;
import sh.kyora.sdk.model.SecretBinding;
import sh.kyora.sdk.model.SecretDelivery;
import sh.kyora.sdk.model.SecretList;
import sh.kyora.sdk.model.UpdateSecretGrantRequest;

/** The account's secrets, by id or name; never their values. */
public final class Secrets {
    private final Transport transport;

    Secrets(Transport transport) {
        this.transport = transport;
    }

    public List<Secret> list() {
        return list(CallOptions.DEFAULT);
    }

    public List<Secret> list(CallOptions options) {
        return transport.json(Operation.LIST_SECRETS, Transport.Parts.none(), Transport.Call.of(options), fields -> SecretList.fromMap(fields).secrets());
    }

    public Secret get(String id) {
        return get(id, CallOptions.DEFAULT);
    }

    public Secret get(String id, CallOptions options) {
        return transport.json(Operation.GET_SECRET, Transport.Parts.path("id", id), Transport.Call.of(options), Secret::fromMap);
    }

    public Secret create(CreateSecretRequest request) {
        return create(request, CallOptions.DEFAULT);
    }

    public Secret create(CreateSecretRequest request, CallOptions options) {
        return transport.json(Operation.CREATE_SECRET, Transport.Parts.body(request), Transport.Call.of(options), Secret::fromMap);
    }

    public Secret rotate(String id, RotateSecretRequest request) {
        return rotate(id, request, CallOptions.DEFAULT);
    }

    /** A new value, and optionally new hosts. */
    public Secret rotate(String id, RotateSecretRequest request, CallOptions options) {
        return transport.json(Operation.ROTATE_SECRET, Transport.Parts.path("id", id).with(request), Transport.Call.of(options), Secret::fromMap);
    }

    public void delete(String id) {
        delete(id, CallOptions.DEFAULT);
    }

    /** Deletes a secret with its bindings and deliveries. */
    public void delete(String id, CallOptions options) {
        transport.json(Operation.DELETE_SECRET, Transport.Parts.path("id", id), Transport.Call.of(options));
    }

    public SecretBinding createBinding(String id, CreateSecretBindingRequest request) {
        return createBinding(id, request, CallOptions.DEFAULT);
    }

    /** Lets the egress broker add the secret to requests of sandboxes created with proxySecrets. */
    public SecretBinding createBinding(String id, CreateSecretBindingRequest request, CallOptions options) {
        return transport.json(Operation.CREATE_SECRET_BINDING, Transport.Parts.path("id", id).with(request), Transport.Call.of(options), SecretBinding::fromMap);
    }

    public SecretBinding updateBinding(String id, String binding, UpdateSecretGrantRequest change) {
        return updateBinding(id, binding, change, CallOptions.DEFAULT);
    }

    public SecretBinding updateBinding(String id, String binding, UpdateSecretGrantRequest change, CallOptions options) {
        return transport.json(Operation.UPDATE_SECRET_BINDING, Transport.Parts.path("id", id).and("binding", binding).with(change), Transport.Call.of(options), SecretBinding::fromMap);
    }

    public void deleteBinding(String id, String binding) {
        deleteBinding(id, binding, CallOptions.DEFAULT);
    }

    public void deleteBinding(String id, String binding, CallOptions options) {
        transport.json(Operation.DELETE_SECRET_BINDING, Transport.Parts.path("id", id).and("binding", binding), Transport.Call.of(options));
    }

    public SecretDelivery createDelivery(String id, CreateSecretDeliveryRequest request) {
        return createDelivery(id, request, CallOptions.DEFAULT);
    }

    /** Puts the value into sandboxes of its scope, as an env variable or a file. */
    public SecretDelivery createDelivery(String id, CreateSecretDeliveryRequest request, CallOptions options) {
        return transport.json(Operation.CREATE_SECRET_DELIVERY, Transport.Parts.path("id", id).with(request), Transport.Call.of(options), SecretDelivery::fromMap);
    }

    public SecretDelivery updateDelivery(String id, String delivery, UpdateSecretGrantRequest change) {
        return updateDelivery(id, delivery, change, CallOptions.DEFAULT);
    }

    public SecretDelivery updateDelivery(String id, String delivery, UpdateSecretGrantRequest change, CallOptions options) {
        return transport.json(Operation.UPDATE_SECRET_DELIVERY, Transport.Parts.path("id", id).and("delivery", delivery).with(change), Transport.Call.of(options), SecretDelivery::fromMap);
    }

    public void deleteDelivery(String id, String delivery) {
        deleteDelivery(id, delivery, CallOptions.DEFAULT);
    }

    public void deleteDelivery(String id, String delivery, CallOptions options) {
        transport.json(Operation.DELETE_SECRET_DELIVERY, Transport.Parts.path("id", id).and("delivery", delivery), Transport.Call.of(options));
    }
}

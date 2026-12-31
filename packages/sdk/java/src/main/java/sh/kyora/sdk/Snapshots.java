package sh.kyora.sdk;

import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;
import sh.kyora.sdk.model.CreateSandboxRequest;
import sh.kyora.sdk.model.CreateSnapshotRequest;
import sh.kyora.sdk.model.Sandbox;
import sh.kyora.sdk.model.Snapshot;
import sh.kyora.sdk.model.SnapshotList;

/** Snapshots of sandboxes, and new sandboxes from them. */
public final class Snapshots {
    private final Transport transport;
    private final Sandboxes sandboxes;

    Snapshots(Transport transport, Sandboxes sandboxes) {
        this.transport = transport;
        this.sandboxes = sandboxes;
    }

    public Snapshot create(String sandbox) {
        return create(sandbox, CreateSnapshotRequest.builder().build(), SnapshotOptions.DEFAULT);
    }

    public Snapshot create(String sandbox, CreateSnapshotRequest request) {
        return create(sandbox, request, SnapshotOptions.DEFAULT);
    }

    /**
     * Takes a snapshot of a sandbox and, unless told not to wait, polls until it is ready. The polls use
     * the client's retries, not the call's, and none of its headers.
     */
    public Snapshot create(String sandbox, CreateSnapshotRequest request, SnapshotOptions options) {
        Bound until = Bound.of(options, Defaults.POLL_TIMEOUT);
        Snapshot snapshot = transport.json(Operation.CREATE_SNAPSHOT, Transport.Parts.path("id", sandbox).with(request), Transport.Call.of(options).within(Defaults.CREATE_TIMEOUT, until), Snapshot::fromMap);
        if (!options.wait) return snapshot;
        String id = snapshot.id();
        Transport.Call polling = Transport.Call.until(until);
        return Poll.until(Operation.GET_SNAPSHOT, snapshot, call -> get(id, call), current -> {
            if (current.status().equals("failed")) {
                throw new KyoraException.Details("snapshot_failed", 0, transport.redact("snapshot " + id + " failed: " + current.error().orElse("no reason given"))).operation(Operation.GET_SNAPSHOT.id()).build();
            }
            if (current.status().equals("deleted")) {
                throw new KyoraException.Details("not_found", 404, transport.redact("snapshot " + id + " was deleted")).operation(Operation.GET_SNAPSHOT.id()).build();
            }
            return current.status().equals("ready");
        }, options.onProgress, options.interval, polling);
    }

    public Snapshot get(String id) {
        return get(id, CallOptions.DEFAULT);
    }

    public Snapshot get(String id, CallOptions options) {
        return get(id, Transport.Call.of(options));
    }

    private Snapshot get(String id, Transport.Call call) {
        return transport.json(Operation.GET_SNAPSHOT, Transport.Parts.path("id", id), call, Snapshot::fromMap);
    }

    public ListPage<Snapshot> list() {
        return list(ListOptions.DEFAULT);
    }

    /** One page. */
    public ListPage<Snapshot> list(ListOptions options) {
        return list(options, options.cursor);
    }

    private ListPage<Snapshot> list(ListOptions options, String cursor) {
        return transport.json(Operation.LIST_SNAPSHOTS, Sandboxes.listing(options, cursor), Transport.Call.of(options), fields -> {
            SnapshotList answer = SnapshotList.fromMap(fields);
            return ListPage.of(answer.snapshots(), answer.nextCursor());
        });
    }

    public Paged<Snapshot> iterate() {
        return iterate(ListOptions.DEFAULT);
    }

    /** Every matching snapshot, page by page, from the cursor on. */
    public Paged<Snapshot> iterate(ListOptions options) {
        return new Paged<>(Operation.LIST_SNAPSHOTS, options.cursor, Bound.at(options.deadline), cursor -> list(options, cursor));
    }

    public boolean delete(String id) {
        return delete(id, CallOptions.DEFAULT);
    }

    /** False when it was already gone. A retry that finds it gone counts as this call's. */
    public boolean delete(String id, CallOptions options) {
        return transport.deleted(Operation.DELETE_SNAPSHOT, Transport.Parts.path("id", id), Transport.Call.of(options));
    }

    public Sandbox restore(String snapshot) {
        return restore(snapshot, CreateSandboxRequest.builder().build(), RestoreOptions.DEFAULT);
    }

    public Sandbox restore(String snapshot, CreateSandboxRequest spec) {
        return restore(snapshot, spec, RestoreOptions.DEFAULT);
    }

    /**
     * A new sandbox from a snapshot, polled until it runs unless told not to wait. The polls use the
     * client's retries, not the call's, and none of its headers. A sandbox that fails or runs out of
     * time is destroyed. Under your own idempotency key the sandbox may be an earlier
     * restore's, so it is destroyed only when kyora says this call made it; otherwise the error
     * carries its {@link KyoraException#sandboxId()}.
     */
    public Sandbox restore(String snapshot, CreateSandboxRequest spec, RestoreOptions options) {
        Bound until = Bound.of(options, Defaults.POLL_TIMEOUT);
        String key = Transport.callerKey(Operation.CREATE_SANDBOX, options.idempotencyKey, options.headers);
        AtomicReference<Optional<Boolean>> replayed = new AtomicReference<>(Optional.empty());
        CreateOptions create = CreateOptions.builder().headers(options.headers).retry(options.retry).idempotencyKey(options.idempotencyKey).onQueued(options.onQueued).onReplayed(value -> {
            replayed.set(value);
            if (options.onReplayed != null) options.onReplayed.accept(value);
        }).build();
        Sandbox sandbox = sandboxes.create(spec.toBuilder().fromSnapshot(snapshot).build(), create, until);
        if (!options.wait) return sandbox;
        PollOptions.Builder poll = PollOptions.builder().onProgress(options.onProgress);
        if (options.interval != null) poll.interval(options.interval);
        try {
            return sandboxes.waitUntilRunning(sandbox, poll.build(), Transport.Call.until(until));
        } catch (RuntimeException | Error error) {
            if (key == null || replayed.get().equals(Optional.of(false))) Background.cleanUp(() -> sandboxes.delete(sandbox.id()));
            else if (error instanceof KyoraException failure) failure.leave(sandbox.id());
            throw error;
        }
    }
}

package sh.kyora.sdk;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import sh.kyora.sdk.model.CreateSandboxRequest;
import sh.kyora.sdk.model.NetworkUpdateRequest;
import sh.kyora.sdk.model.NetworkUpdateResponse;
import sh.kyora.sdk.model.QueueTicket;
import sh.kyora.sdk.model.ResolveResponse;
import sh.kyora.sdk.model.Sandbox;
import sh.kyora.sdk.model.SandboxList;
import sh.kyora.sdk.model.SandboxStats;
import sh.kyora.sdk.model.SandboxStatus;
import sh.kyora.sdk.model.UpdateSandboxRequest;

/** Sandboxes, by id, name or a unique prefix of the id. */
public final class Sandboxes {
    private static final long QUEUE_POLL_SECONDS = 25;
    /** lost polls in a row before the wait in line gives up */
    private static final int QUEUE_RETRIES = 8;

    private final Transport transport;
    private final String region;

    Sandboxes(Transport transport, String region) {
        this.transport = transport;
        this.region = region;
    }

    /** A sandbox with kyora's defaults. */
    public Sandbox create() {
        return create(CreateSandboxRequest.builder().build(), CreateOptions.DEFAULT);
    }

    public Sandbox create(CreateSandboxRequest spec) {
        return create(spec, CreateOptions.DEFAULT);
    }

    /**
     * Creates a sandbox under an Idempotency-Key, so a retry never creates a second one. With
     * waitSeconds in the request, a create kyora has no room for waits in line until it is placed;
     * on failure it cancels only tickets known to belong to this call.
     */
    public Sandbox create(CreateSandboxRequest spec, CreateOptions options) {
        return create(spec, options, Bound.NONE);
    }

    Sandbox create(CreateSandboxRequest spec, CreateOptions options, Bound outer) {
        CreateSandboxRequest body = region != null && !spec.has("region") ? spec.toBuilder().region(region).build() : spec;
        long wait = spec.waitSeconds().orElse(0L);
        Bound until = Bound.of(options, wait > 0 ? Duration.ofSeconds(wait).plus(Defaults.QUEUE_GRACE) : Defaults.CREATE_TIMEOUT).and(outer);
        String key = Transport.callerKey(Operation.CREATE_SANDBOX, options.idempotencyKey, options.headers);
        Transport.Parts parts = Transport.Parts.body(body);
        parts.idempotencyKey = key;
        Created created = transport.request(Operation.CREATE_SANDBOX, parts, Transport.Call.of(options).within(Bound.FOREVER, until), (answer, attempt) ->
                new Created(Placement.read(Operation.CREATE_SANDBOX, answer), Transport.replayed(answer)));
        boolean owned = key == null || created.replayed().equals(Optional.of(false));
        if (created.placement().ticket().isPresent()) return waitInLine(created.placement().ticket().get(), until, options, created.replayed(), owned);
        Sandbox sandbox = created.placement().sandbox().orElseThrow();
        try {
            if (options.onReplayed != null) options.onReplayed.accept(created.replayed());
        } catch (RuntimeException | Error error) {
            if (owned) Background.cleanUp(() -> delete(sandbox.id()));
            else if (error instanceof KyoraException failure) failure.leave(sandbox.id());
            throw error;
        }
        return sandbox;
    }

    private record Created(Placement placement, Optional<Boolean> replayed) {}

    private Sandbox waitInLine(QueueTicket ticket, Bound until, CreateOptions options, Optional<Boolean> replayed, boolean owned) {
        try {
            if (options.onReplayed != null) options.onReplayed.accept(replayed);
            long longest = transport.policy(options.retry).maxRetryAfter().toMillis();
            QueueTicket current = ticket;
            int failures = 0;
            while (true) {
                if (failures == 0 && options.onQueued != null) options.onQueued.accept(current);
                if (!until.allows(1_000)) throw KyoraException.timeout(Operation.CREATE_SANDBOX.id());
                long wait = Math.max(1, Math.min(QUEUE_POLL_SECONDS, until.left() / 1_000_000_000 - 1));
                Placement placement;
                try {
                    // an error the ticket answers is the create's own outcome, so the poll itself is never repeated
                    Transport.Call call = new Transport.Call(Duration.ofSeconds(wait + 30), until, Map.of(), RetryOptions.NONE);
                    placement = ticket(ticket.ticket(), wait, call);
                } catch (KyoraException error) {
                    if (!lostOnTheWay(error) || ++failures > QUEUE_RETRIES) throw error;
                    Long after = error.retryAfterMs();
                    if (after != null && (after > longest || !until.allows(after))) throw error;
                    Transport.pause(after != null ? after : Math.min(Math.min(5_000, 250L << failures), until.left() / 1_000_000));
                    continue;
                }
                failures = 0;
                if (placement.sandbox().isPresent()) return placement.sandbox().get();
                current = placement.ticket().orElseThrow();
            }
        } catch (InterruptedException interrupted) {
            leaveLine(ticket, owned);
            throw Transport.cancelled(Operation.CREATE_SANDBOX.id());
        } catch (RuntimeException | Error error) {
            leaveLine(ticket, owned);
            throw error;
        }
    }

    /** gives the ticket up, so kyora never places a sandbox nobody waits for */
    private void leaveLine(QueueTicket ticket, boolean owned) {
        if (owned) Background.cleanUp(() -> cancelTicket(ticket.ticket()));
    }

    /** a poll that failed on the way, not with the create's outcome */
    private static boolean lostOnTheWay(KyoraException error) {
        if (error.finalRefusal() || error.retryCode == KyoraException.RetryCode.TIMEOUT) return false;
        if (error.status() >= 400 && error.status() < 500 && !error.retryable()) return false;
        return error.status() == 0 || error.status() == 502 || error.status() == 504 || error.retryCode == KyoraException.RetryCode.RESET || error.retryCode == KyoraException.RetryCode.HTTP;
    }

    public Placement ticket(String ticket) {
        return ticket(ticket, null, CallOptions.DEFAULT);
    }

    /** A queued create's ticket; with a wait, kyora answers once it moves or that many seconds passed (at most 30). */
    public Placement ticket(String ticket, Integer waitSeconds, CallOptions options) {
        return ticket(ticket, waitSeconds, Transport.Call.of(options));
    }

    private Placement ticket(String ticket, Number waitSeconds, Transport.Call call) {
        return transport.request(Operation.GET_QUEUE_TICKET, Transport.Parts.path("ticket", ticket).query("wait", waitSeconds), call, (answer, attempt) -> Placement.read(Operation.GET_QUEUE_TICKET, answer));
    }

    public void cancelTicket(String ticket) {
        cancelTicket(ticket, CallOptions.DEFAULT);
    }

    public void cancelTicket(String ticket, CallOptions options) {
        transport.json(Operation.CANCEL_QUEUE_TICKET, Transport.Parts.path("ticket", ticket), Transport.Call.of(options));
    }

    public Sandbox get(String id) {
        return get(id, CallOptions.DEFAULT);
    }

    public Sandbox get(String id, CallOptions options) {
        return get(id, Transport.Call.of(options));
    }

    private Sandbox get(String id, Transport.Call call) {
        return transport.json(Operation.GET_SANDBOX, Transport.Parts.path("id", id), call, Sandbox::fromMap);
    }

    public ListPage<Sandbox> list() {
        return list(ListOptions.DEFAULT);
    }

    /** One page, newest first. */
    public ListPage<Sandbox> list(ListOptions options) {
        return list(options, options.cursor);
    }

    private ListPage<Sandbox> list(ListOptions options, String cursor) {
        return transport.json(Operation.LIST_SANDBOXES, listing(options, cursor), Transport.Call.of(options), fields -> {
            SandboxList answer = SandboxList.fromMap(fields);
            if (options.labels == null) return ListPage.of(answer.sandboxes(), answer.nextCursor());
            // a server that ignored the filter never widens a listing
            return ListPage.of(answer.sandboxes().stream().filter(sandbox -> sandbox.labels().entrySet().containsAll(options.labels.entrySet())).toList(), answer.nextCursor());
        });
    }

    static Transport.Parts listing(ListOptions options, String cursor) {
        List<String> labels = options.labels == null ? null : options.labels.entrySet().stream().map(label -> label.getKey() + "=" + label.getValue()).toList();
        return Transport.Parts.none().query("label", labels).query("limit", options.limit).query("cursor", cursor);
    }

    public Paged<Sandbox> iterate() {
        return iterate(ListOptions.DEFAULT);
    }

    /** Every matching sandbox, page by page, from the cursor on. */
    public Paged<Sandbox> iterate(ListOptions options) {
        return new Paged<>(Operation.LIST_SANDBOXES, options.cursor, Bound.at(options.deadline), cursor -> list(options, cursor));
    }

    public SandboxStats stats() {
        return stats(CallOptions.DEFAULT);
    }

    /** Live resource samples of every running sandbox. */
    public SandboxStats stats(CallOptions options) {
        return transport.json(Operation.LIST_SANDBOXES, Transport.Parts.none().query("stats", "1"), Transport.Call.of(options), SandboxStats::fromMap);
    }

    public Sandbox update(String id, UpdateSandboxRequest change) {
        return update(id, change, CallOptions.DEFAULT);
    }

    /** Renames, changes the TTL, grows the disk or resizes. */
    public Sandbox update(String id, UpdateSandboxRequest change, CallOptions options) {
        return transport.json(Operation.UPDATE_SANDBOX, Transport.Parts.path("id", id).with(change), Transport.Call.of(options), Sandbox::fromMap);
    }

    public ResolveResponse resolve(String id) {
        return resolve(id, CallOptions.DEFAULT);
    }

    /** The id a name or prefix stands for. */
    public ResolveResponse resolve(String id, CallOptions options) {
        return transport.json(Operation.RESOLVE_SANDBOX, Transport.Parts.path("id", id), Transport.Call.of(options), ResolveResponse::fromMap);
    }

    public NetworkUpdateResponse setNetwork(String id, NetworkUpdateRequest change) {
        return setNetwork(id, change, CallOptions.DEFAULT);
    }

    public NetworkUpdateResponse setNetwork(String id, NetworkUpdateRequest change, CallOptions options) {
        return transport.json(Operation.SET_SANDBOX_NETWORK, Transport.Parts.path("id", id).with(change), Transport.Call.of(options), NetworkUpdateResponse::fromMap);
    }

    public boolean delete(String id) {
        return delete(id, CallOptions.DEFAULT);
    }

    /** Destroys a sandbox; false when it was already gone. A retry that finds it gone counts as this call's. */
    public boolean delete(String id, CallOptions options) {
        return transport.deleted(Operation.DELETE_SANDBOX, Transport.Parts.path("id", id), Transport.Call.of(options));
    }

    public Sandbox waitUntilRunning(String id) {
        return waitUntilRunning(id, PollOptions.DEFAULT);
    }

    /** Polls until the sandbox runs, for up to an hour by default; one that failed, was lost or destroyed is an error. */
    public Sandbox waitUntilRunning(String id, PollOptions options) {
        Bound until = Bound.of(options, Defaults.POLL_TIMEOUT);
        return waitUntilRunning(get(id, Transport.Call.until(until)), options, Transport.Call.until(until));
    }

    /** The same, starting from a state you already have. */
    public Sandbox waitUntilRunning(Sandbox sandbox, PollOptions options) {
        return waitUntilRunning(sandbox, options, Transport.Call.until(Bound.of(options, Defaults.POLL_TIMEOUT)));
    }

    Sandbox waitUntilRunning(Sandbox sandbox, PollOptions options, Transport.Call polling) {
        String id = sandbox.id();
        return Poll.until(Operation.GET_SANDBOX, sandbox, call -> get(id, call), current -> {
            SandboxStatus status = current.status();
            if (status.equals(SandboxStatus.FAILED) || status.equals(SandboxStatus.LOST) || status.equals(SandboxStatus.DESTROYED)) {
                throw new KyoraException.Details("sandbox_ended", 0, transport.redact("sandbox " + id + " is " + status)).operation(Operation.GET_SANDBOX.id()).errorClass(ErrorClass.CONFLICT).retryable(false).build();
            }
            return status.equals(SandboxStatus.RUNNING);
        }, options.onProgress, options.interval, polling);
    }
}

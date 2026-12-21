package sh.kyora.sdk;

import java.util.function.Consumer;
import sh.kyora.sdk.model.ExecCancelResponse;
import sh.kyora.sdk.model.ExecRequest;

/** Commands in sandboxes. Each runs under a key, the request's or a fresh one, so it never starts twice. */
public final class Exec {
    private final Transport transport;

    Exec(Transport transport) {
        this.transport = transport;
    }

    public ExecResult run(String sandbox, ExecRequest request) {
        return run(sandbox, request, ExecOptions.DEFAULT);
    }

    /**
     * Runs a command to its end and collects its output. When the stream breaks the command keeps
     * running and this reattaches. At its deadline it stops waiting with an
     * {@link ExecDetachedException}, and the command keeps running.
     */
    public ExecResult run(String sandbox, ExecRequest request, ExecOptions options) {
        return collect(stream(sandbox, request, options), options);
    }

    public ExecStream stream(String sandbox, ExecRequest request) {
        return stream(sandbox, request, ExecOptions.DEFAULT);
    }

    /** Runs a command and hands out its output as it arrives; onOutput is not called. */
    public ExecStream stream(String sandbox, ExecRequest request, ExecOptions options) {
        String key = request.key().orElseGet(Transport::randomKey);
        if (key.isEmpty()) throw new IllegalArgumentException("execCommand: the key must not be empty");
        ExecRequest keyed = request.toBuilder().resumable(true).key(key).build();
        return new ExecStream(transport, sandbox, keyed, options, new ExecCollector(max(options), null, key, ByteOffsets.START)).open();
    }

    public ExecResult attach(String sandbox, String execId) {
        return attach(sandbox, execId, ByteOffsets.START, ExecOptions.DEFAULT);
    }

    /** The rest of a running or finished command's output, from these offsets on, to its exit. */
    public ExecResult attach(String sandbox, String execId, ByteOffsets from, ExecOptions options) {
        return collect(attachStream(sandbox, execId, from, options), options);
    }

    /** The same, handed out as it arrives. */
    public ExecStream attachStream(String sandbox, String execId, ByteOffsets from, ExecOptions options) {
        if (execId == null || execId.isEmpty()) throw KyoraException.invalidRequest(Operation.ATTACH_EXEC, "execId is required");
        return new ExecStream(transport, sandbox, null, options, new ExecCollector(max(options), execId, null, from)).open();
    }

    public ExecCancelResponse cancel(String sandbox, String execId) {
        return cancel(sandbox, execId, CallOptions.DEFAULT);
    }

    /** Stops a command. */
    public ExecCancelResponse cancel(String sandbox, String execId, CallOptions options) {
        return cancel(transport, sandbox, execId, options);
    }

    static ExecCancelResponse cancel(Transport transport, String sandbox, String execId, CallOptions options) {
        return transport.json(Operation.CANCEL_EXEC, Transport.Parts.path("id", sandbox).and("execId", execId), Transport.Call.of(options), fields -> {
            ExecCancelResponse answer = ExecCancelResponse.fromMap(fields);
            answer.cancelled();
            if (answer.has("running") && answer.running().isEmpty()) throw new KyoraException("bad_response", 0, "running must be a boolean");
            return answer;
        });
    }

    private static int max(ExecOptions options) {
        return options.maxOutputBytes != null ? options.maxOutputBytes : Defaults.MAX_OUTPUT_BYTES;
    }

    private static ExecResult collect(ExecStream stream, ExecOptions options) {
        Consumer<ExecOutput> onOutput = options.onOutput != null ? options.onOutput : output -> {};
        try {
            while (stream.hasNext()) onOutput.accept(stream.next());
            return stream.result();
        } finally {
            stream.detach();
        }
    }
}

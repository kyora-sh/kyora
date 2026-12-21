package sh.kyora.sdk;

import java.time.Duration;
import java.util.Iterator;
import java.util.NoSuchElementException;
import java.util.concurrent.CancellationException;
import java.util.concurrent.TimeoutException;
import sh.kyora.sdk.model.ExecRequest;

/**
 * A running command's output, piece by piece, then its {@link #result()}. A stream that breaks is
 * reattached from the bytes already read, so the output is continuous. Closing it before the end
 * stops the command, unless cancelOnAbort is false; {@link #detach()} leaves the command running.
 * One thread reads it; any thread may close it.
 */
public final class ExecStream implements Iterator<ExecOutput>, AutoCloseable {
    private static final long BASE_DELAY_MS = 250;
    private static final long MAX_DELAY_MS = 10_000;

    private final Transport transport;
    private final String sandbox;
    private final ExecRequest request;
    private final ExecOptions options;
    private final ExecCollector collector;
    private final Bound until;
    private final Duration window;

    private volatile ExecReader live;
    private volatile boolean closed;
    private boolean asked;
    private boolean done;
    private ExecOutput ahead;
    private ExecResult result;

    /** the reattach window a break opened, the next wait in it, and what the last failure said */
    private Bound episode;
    private long delay;
    private String last;
    private KyoraException later;

    ExecStream(Transport transport, String sandbox, ExecRequest request, ExecOptions options, ExecCollector collector) {
        this.transport = transport;
        this.sandbox = sandbox;
        this.request = request;
        this.options = options;
        this.collector = collector;
        until = Bound.of(options, null);
        window = options.reattachWindow != null ? options.reattachWindow : Defaults.REATTACH_WINDOW;
    }

    ExecStream open() {
        guard(() -> {
            connect();
            return null;
        });
        return this;
    }

    @Override
    public boolean hasNext() {
        if (ahead == null && !done) ahead = guard(this::advance);
        return ahead != null;
    }

    /** the next piece of output, as soon as it arrives */
    @Override
    public ExecOutput next() {
        if (!hasNext()) throw new NoSuchElementException();
        ExecOutput output = ahead;
        ahead = null;
        return output;
    }

    /** reads the output left and answers how the command ended, with what was kept of all its output */
    public ExecResult result() {
        while (hasNext()) next();
        if (result == null) throw new IllegalStateException("the command's stream ended early");
        return result;
    }

    /** stops reading and leaves the command running */
    public void detach() {
        closed = true;
        ExecReader reader = live;
        if (reader != null) reader.close();
    }

    @Override
    public void close() {
        boolean running = result == null && !done && !closed;
        detach();
        if (running) cancelCommand();
    }

    private void cancelCommand() {
        if (options.cancelOnAbort && collector.execId != null) Background.cleanUp(() -> Exec.cancel(transport, sandbox, collector.execId, CallOptions.DEFAULT));
    }

    private interface Step<T> {
        T run() throws InterruptedException, TimeoutException;
    }

    /** runs a step and turns what stops it into what the caller sees */
    private <T> T guard(Step<T> step) {
        boolean finished = false;
        try {
            T value = step.run();
            finished = true;
            return value;
        } catch (InterruptedException interrupted) {
            CancellationException cancelled = Transport.cancelled("exec");
            cancelCommand();
            throw cancelled;
        } catch (CancellationException cancelled) {
            if (!closed) cancelCommand();
            throw cancelled;
        } catch (TimeoutException expired) {
            throw detached("timeout", "the deadline passed", null);
        } catch (KyoraException error) {
            if (closed) throw new CancellationException("exec: the stream was closed");
            if (!until.expired() || error instanceof ExecDetachedException) throw error;
            // a refusal that came before the deadline stays what it is: the command never started
            if (!error.is("timeout") && collector.execId == null && error.status() != 0) throw error;
            throw detached("timeout", "the deadline passed", error);
        } finally {
            if (!finished) {
                done = true;
                if (live != null) live.close();
            }
        }
    }

    private ExecOutput advance() throws InterruptedException, TimeoutException {
        while (true) {
            if (closed) throw new CancellationException("exec: the stream was closed");
            if (live == null) connect();
            Object event = live.next();
            if (event instanceof ExecOutput output) return output;
            boolean progressed = live.progressed;
            live.close();
            live = null;
            if (event instanceof ExecReader.Exit exit) {
                done = true;
                result = collector.result(exit.frame());
                return null;
            }
            if (event instanceof ExecReader.Failed failed) {
                throw new KyoraException.Details("exec_error", 0, "exec in " + sandbox + ": " + failed.message()).operation(Operation.EXEC_COMMAND.id()).build();
            }
            if (closed) continue;
            broken(((ExecReader.Broken) event).reason(), progressed);
        }
    }

    /** opens the first stream, or after a break the next one */
    private void connect() throws InterruptedException, TimeoutException {
        if (!asked) {
            asked = true;
            try {
                live = reader(collector.execId != null ? attach(null, Defaults.EXEC_ATTACH_TIMEOUT) : start(null, startTimeout()));
                return;
            } catch (KyoraException error) {
                // no answer, or one that may have come after the command started: its key finds it, if it did
                if (request == null || until.expired() || !ambiguous(error)) throw error;
                broken(transport.describe(error), false);
                if (error.retryAfterMs() != null) later = error;
            }
        }
        reattach();
    }

    private void broken(String reason, boolean progressed) {
        if (!canRejoin()) throw detached("stream_lost", "the stream broke (" + reason + ") and kyora never named the command, so it can't be reattached", null);
        if (episode == null || progressed) {
            episode = Bound.after(window);
            delay = BASE_DELAY_MS;
        }
        last = reason;
    }

    /** by its id; or, while nothing of it was seen, by its key */
    private boolean canRejoin() {
        return collector.execId != null || (request != null && collector.untouched());
    }

    private void reattach() throws InterruptedException, TimeoutException {
        while (true) {
            if (closed) throw new CancellationException("exec: the stream was closed");
            if (until.expired()) throw new TimeoutException();
            if (later != null && !episode.and(until).allows(later.retryAfterMs())) throw stillRunning(later);
            if (episode.expired()) throw detached("stream_lost", "lost the stream (" + last + ") and could not reattach within " + window.toMillis() + " ms", null);
            long wait = later != null ? later.retryAfterMs() : delay;
            Transport.pause(Math.min(wait, episode.and(until).left() / 1_000_000 + 1));
            later = null;
            delay = Math.min(MAX_DELAY_MS, delay * 2);
            if (episode.expired() || until.expired()) continue;
            Duration left = Duration.ofNanos(episode.left());
            try {
                live = reader(collector.execId != null ? attach(RetryOptions.NONE, min(Defaults.EXEC_ATTACH_TIMEOUT, left)) : start(RetryOptions.NONE, min(Defaults.EXEC_START_TIMEOUT, left)));
                return;
            } catch (KyoraException error) {
                if (until.expired() || !(error.retryable() || error.is(ErrorCodes.EXEC_KEY_UNKNOWN)) || error.finalRefusal()) throw error;
                last = transport.describe(error);
                if (error.retryAfterMs() != null) later = error;
            }
        }
    }

    private static Duration min(Duration left, Duration right) {
        return left.compareTo(right) < 0 ? left : right;
    }

    private Duration startTimeout() {
        long stdin = request.stdin().map(text -> (long) text.getBytes(java.nio.charset.StandardCharsets.UTF_8).length).orElse(0L);
        return Defaults.EXEC_START_TIMEOUT.plusMillis((stdin + 15) / 16);
    }

    private ExecReader reader(Transport.Answer answer) {
        return new ExecReader(transport, answer, collector, (options.idle != null ? options.idle : Defaults.EXEC_IDLE).toNanos());
    }

    private Transport.Answer start(RetryOptions retry, Duration headersTimeout) {
        Transport.Parts parts = Transport.Parts.path("id", sandbox).with(request).headersTimeout(headersTimeout);
        parts.keyed = true;
        return transport.send(Operation.EXEC_COMMAND, parts, Transport.Call.until(until).retry(retry));
    }

    private Transport.Answer attach(RetryOptions retry, Duration headersTimeout) {
        ByteOffsets from = collector.offsets();
        Transport.Parts parts = Transport.Parts.path("id", sandbox).and("execId", collector.execId).query("from", from.stdout() + "," + from.stderr()).headersTimeout(headersTimeout);
        return transport.send(Operation.ATTACH_EXEC, parts, Transport.Call.until(until).retry(retry));
    }

    /** a failure that leaves open whether kyora started the command */
    private static boolean ambiguous(KyoraException error) {
        if (error.finalRefusal()) return false;
        return switch (error.status()) {
            case 0 -> !error.is("invalid_request");
            case 500, 502, 504 -> true;
            default -> error.is(ErrorCodes.DO_RESET);
        };
    }

    private ExecDetachedException detached(String code, String message, KyoraException cause) {
        KyoraException.Details details = new KyoraException.Details(code, 0, "exec in " + sandbox + ": " + message + "; the command may still be running")
                .operation(Operation.EXEC_COMMAND.id()).cause(cause);
        return new ExecDetachedException(details, collector.execId, collector.key, collector.offsets());
    }

    /** kyora asked to wait past the window or the deadline: its error, with what to reattach to */
    private ExecDetachedException stillRunning(KyoraException error) {
        KyoraException.Details details = new KyoraException.Details(error.code(), error.status(), error.getMessage() + "; the command may still be running")
                .operation(error.operation().orElse(Operation.EXEC_COMMAND.id())).errorClass(error.errorClass()).retryable(error.retryable())
                .retryAfterMs(error.retryAfterMs()).body(error.body()).cause(error);
        return new ExecDetachedException(details, collector.execId, collector.key, collector.offsets());
    }
}

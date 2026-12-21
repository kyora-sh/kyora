package sh.kyora.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** What an upload sends, read in parts: bytes as they are, a stream part by part and never whole. */
final class Upload {
    /** up to this size it goes up in one PUT, a larger one in parts */
    static final int SINGLE_BYTES = 64 * 1024 * 1024;
    /** a part is held in memory whole, so the SDK bounds what kyora may ask for */
    private static final int MIN_PART_BYTES = 64 * 1024;
    private static final int MAX_PART_BYTES = 256 * 1024 * 1024;

    private final String operation;
    private final Bound until;
    private final InputStream stream;
    private byte[] held;
    private int offset;

    private Upload(String operation, Bound until, byte[] held, InputStream stream) {
        this.operation = operation;
        this.until = until;
        this.held = held;
        this.stream = stream;
    }

    static Upload of(String operation, Bound until, byte[] data) {
        return new Upload(operation, until, data, null);
    }

    static Upload of(String operation, Bound until, InputStream stream) {
        return new Upload(operation, until, new byte[0], stream);
    }

    /** all of it when it fits one PUT, else null with nothing consumed */
    Transport.Slice whole() {
        if (stream != null) held = read(SINGLE_BYTES + 1);
        return held.length <= SINGLE_BYTES ? new Transport.Slice(held, 0, held.length) : null;
    }

    /** the next part of this size, shorter at the end and then empty */
    Transport.Slice next(int size) {
        int left = held.length - offset;
        if (left >= size || stream == null) {
            Transport.Slice part = new Transport.Slice(held, offset, Math.min(size, left));
            offset += part.length();
            return part;
        }
        byte[] rest = read(size - left);
        byte[] part = new byte[left + rest.length];
        System.arraycopy(held, offset, part, 0, left);
        System.arraycopy(rest, 0, part, left, rest.length);
        held = new byte[0];
        offset = 0;
        return new Transport.Slice(part, 0, part.length);
    }

    /** reads on another thread, so a stream that stalls still ends at the deadline or an interrupt */
    private byte[] read(int size) {
        Future<byte[]> pending = Background.THREADS.submit(() -> stream.readNBytes(size));
        try {
            return pending.get(until.left(), TimeUnit.NANOSECONDS);
        } catch (TimeoutException expired) {
            pending.cancel(true);
            throw KyoraException.timeout(operation);
        } catch (InterruptedException interrupted) {
            pending.cancel(true);
            throw Transport.cancelled(operation);
        } catch (ExecutionException error) {
            if (error.getCause() instanceof IOException broken) throw new UncheckedIOException(broken);
            if (error.getCause() instanceof RuntimeException thrown) throw thrown;
            throw new IllegalStateException(error.getCause());
        }
    }

    static int partSize(Operation operation, long size) {
        if (size < MIN_PART_BYTES || size > MAX_PART_BYTES) throw KyoraException.of(operation, "bad_response", 200, "kyora asked for " + size + "-byte parts");
        return (int) size;
    }

    /** aborts a failed upload, best effort: an interrupted caller hears back at once, any other by its deadline */
    void abort(Runnable request) {
        Future<?> pending = Background.THREADS.submit(request);
        if (Thread.currentThread().isInterrupted()) return;
        try {
            pending.get(until.left(), TimeUnit.NANOSECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (ExecutionException | TimeoutException ignored) {
            // the failure that led here is the one to report
        }
    }
}

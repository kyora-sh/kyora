package sh.kyora.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.util.Objects;
import java.util.concurrent.CancellationException;
import java.util.concurrent.TimeoutException;

/** A response body as an InputStream that fails with the SDK's own errors. */
final class BodyStream extends InputStream {
    private final Transport transport;
    private final Operation operation;
    private final Transport.Answer answer;
    private byte[] chunk = new byte[0];
    private int position;
    private volatile RuntimeException failure;

    BodyStream(Transport transport, Operation operation, Transport.Answer answer) {
        this.transport = transport;
        this.operation = operation;
        this.answer = answer;
    }

    private boolean fill() {
        while (chunk != null) {
            if (failure != null) throw failure;
            if (Thread.currentThread().isInterrupted()) throw stop(true);
            if (answer.body().earlyBreak() != null) throw stop(false);
            try {
                answer.until().check();
                if (position < chunk.length) return true;
                chunk = answer.body().next(answer.until());
                position = 0;
            } catch (TimeoutException | IOException ended) {
                throw stop(false);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw stop(true);
            }
        }
        return false;
    }

    @Override
    public int read() {
        return fill() ? chunk[position++] & 0xff : -1;
    }

    @Override
    public int read(byte[] target, int offset, int length) {
        Objects.checkFromIndexSize(offset, length, target.length);
        if (length == 0) return 0;
        if (!fill()) return -1;
        int count = Math.min(length, chunk.length - position);
        System.arraycopy(chunk, position, target, offset, count);
        position += count;
        return count;
    }

    @Override
    public int available() {
        return chunk == null || failure != null ? 0 : chunk.length - position;
    }

    @Override
    public void close() {
        if (chunk == null) answer.body().close();
        else stop(false);
    }

    private synchronized RuntimeException stop(boolean interrupted) {
        if (failure != null) return failure;
        Throwable broken = answer.body().earlyBreak();
        if (interrupted) failure = Transport.cancelled(operation.id());
        else if (broken != null) failure = transport.network(operation, "the answer broke off", broken);
        else if (answer.until().expired()) failure = KyoraException.timeout(operation.id());
        else failure = new CancellationException(operation.id() + ": the download was cancelled");
        answer.body().close();
        return failure;
    }
}

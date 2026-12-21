package sh.kyora.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.util.Objects;
import java.util.concurrent.TimeoutException;

/** A response body as an InputStream that fails with the SDK's own errors. */
final class BodyStream extends InputStream {
    private final Transport transport;
    private final Operation operation;
    private final Transport.Answer answer;
    private byte[] chunk = new byte[0];
    private int position;

    BodyStream(Transport transport, Operation operation, Transport.Answer answer) {
        this.transport = transport;
        this.operation = operation;
        this.answer = answer;
    }

    private boolean fill() {
        while (chunk != null) {
            try {
                answer.until().check();
                if (position < chunk.length) return true;
                chunk = answer.body().next(answer.until());
                position = 0;
            } catch (TimeoutException expired) {
                close();
                throw KyoraException.timeout(operation.id());
            } catch (InterruptedException interrupted) {
                close();
                throw Transport.cancelled(operation.id());
            } catch (IOException broken) {
                close();
                throw transport.network(operation, "the answer broke off", broken);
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
        return chunk == null ? 0 : chunk.length - position;
    }

    @Override
    public void close() {
        if (chunk != null) position = chunk.length;
        answer.body().close();
    }
}

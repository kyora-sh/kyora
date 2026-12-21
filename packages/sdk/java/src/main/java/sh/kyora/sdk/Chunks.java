package sh.kyora.sdk;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** A response body read chunk by chunk, each wait bounded and interruptible. Closing it early closes the connection. */
final class Chunks implements HttpResponse.BodySubscriber<Chunks>, AutoCloseable {
    private static final Object END = new Object();

    private final LinkedBlockingQueue<Object> queue = new LinkedBlockingQueue<>();
    private final Bound until;
    private volatile Throwable earlyBreak;
    private Flow.Subscription subscription;
    private boolean closed;
    private Object last;

    Chunks(Bound until) {
        this.until = until;
    }

    /** a disconnect observed before the deadline, even while a download reader was paused */
    Throwable earlyBreak() {
        return earlyBreak;
    }

    @Override
    public CompletionStage<Chunks> getBody() {
        return CompletableFuture.completedFuture(this);
    }

    @Override
    public synchronized void onSubscribe(Flow.Subscription subscription) {
        this.subscription = subscription;
        if (closed) subscription.cancel();
        else subscription.request(1);
    }

    @Override
    public void onNext(List<ByteBuffer> buffers) {
        int size = buffers.stream().mapToInt(ByteBuffer::remaining).sum();
        byte[] chunk = new byte[size];
        int offset = 0;
        for (ByteBuffer buffer : buffers) {
            int length = buffer.remaining();
            buffer.get(chunk, offset, length);
            offset += length;
        }
        queue.add(chunk);
    }

    @Override
    public void onError(Throwable error) {
        if (!until.expired()) earlyBreak = error;
        queue.add(error);
    }

    @Override
    public void onComplete() {
        queue.add(END);
    }

    byte[] next(Bound until) throws IOException, InterruptedException, TimeoutException {
        return next(until, Long.MAX_VALUE);
    }

    /** the next bytes, or null at the end; what already arrived is late once the bound has passed, but never idle */
    byte[] next(Bound until, long idleNanos) throws IOException, InterruptedException, TimeoutException {
        until.check();
        if (last == null) {
            Object item = queue.poll(Math.min(until.left(), idleNanos), TimeUnit.NANOSECONDS);
            if (item == null) throw new TimeoutException();
            if (item instanceof byte[] chunk) {
                synchronized (this) {
                    if (!closed) subscription.request(1);
                }
                return chunk;
            }
            last = item;
        }
        if (last == END) return null;
        throw last instanceof IOException error ? error : new IOException(((Throwable) last).getMessage());
    }

    /** the whole body, or when it is longer than this its beginning, which is longer too */
    byte[] all(Bound until, int max) throws IOException, InterruptedException, TimeoutException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] chunk = next(until); chunk != null; chunk = next(until)) {
            out.writeBytes(chunk);
            if (out.size() > max) break;
        }
        return out.toByteArray();
    }

    @Override
    public synchronized void close() {
        if (closed) return;
        closed = true;
        if (subscription != null) subscription.cancel();
        queue.clear();
        queue.add(new IOException("closed"));
    }
}

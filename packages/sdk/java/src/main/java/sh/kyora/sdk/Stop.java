package sh.kyora.sdk;

import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

/** Lets another thread end a call: the pause or the request it is in, and whatever it would send next. */
final class Stop {
    private boolean stopped;
    private CompletableFuture<?> pending;
    private Chunks body;

    synchronized boolean stopped() {
        return stopped;
    }

    void stop() {
        CompletableFuture<?> open;
        Chunks reading;
        synchronized (this) {
            stopped = true;
            notifyAll();
            open = pending;
            reading = body;
        }
        if (open != null) open.cancel(true);
        if (reading != null) reading.close();
    }

    /** sends a request, which stop() then cancels; after stop() nothing is sent any more */
    synchronized <T> CompletableFuture<T> send(Chunks body, Supplier<CompletableFuture<T>> request) {
        check();
        CompletableFuture<T> sent = request.get();
        pending = sent;
        this.body = body;
        return sent;
    }

    synchronized void pause(long ms) throws InterruptedException {
        if (Thread.interrupted()) throw new InterruptedException();
        Bound end = Bound.after(ms);
        while (!stopped && !end.expired()) TimeUnit.NANOSECONDS.timedWait(this, end.left());
        check();
    }

    private void check() {
        if (stopped) throw new CancellationException("the call was stopped");
    }
}

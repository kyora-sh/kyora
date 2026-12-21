package sh.kyora.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.function.Supplier;

/** Work off the calling thread, and clean-up that has to run although the caller gave up. */
final class Background {
    static final ExecutorService THREADS = Executors.newCachedThreadPool(task -> {
        Thread thread = new Thread(task, "kyora-sdk");
        thread.setDaemon(true);
        return thread;
    });

    private Background() {}

    /** runs a best effort clean-up to its end, even on an interrupted thread, which stays interrupted */
    static void cleanUp(Runnable task) {
        boolean interrupted = Thread.interrupted();
        try {
            task.run();
        } catch (KyoraException | CancellationException ignored) {
            // the failure that led here is the one to report
        } finally {
            if (interrupted) Thread.currentThread().interrupt();
        }
    }

    /** closes a stream some thread may still be reading, which can block as long as that read */
    static void close(InputStream stream) {
        THREADS.execute(() -> {
            try {
                stream.close();
            } catch (IOException ignored) {
                // the failure that led here is the one to report
            }
        });
    }

    /** a future of a blocking call; cancelling it interrupts the call */
    static <T> CompletableFuture<T> future(Supplier<T> call) {
        Interrupting<T> future = new Interrupting<>();
        future.task = THREADS.submit(() -> {
            try {
                future.complete(call.get());
            } catch (Throwable error) {
                future.completeExceptionally(error);
            }
        });
        if (future.isCancelled()) future.task.cancel(true);
        return future;
    }

    private static final class Interrupting<T> extends CompletableFuture<T> {
        private volatile Future<?> task;

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            boolean cancelled = super.cancel(mayInterruptIfRunning);
            if (cancelled && task != null) task.cancel(true);
            return cancelled;
        }

        @Override
        public <U> CompletableFuture<U> newIncompleteFuture() {
            return new CompletableFuture<>();
        }
    }
}

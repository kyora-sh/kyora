package sh.kyora.sdk;

import java.time.Duration;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Predicate;

/** Asks for a state again until it is the one waited for. */
final class Poll {
    private static final long MAX_DELAY_MS = 5_000;

    private Poll() {}

    static <T> T until(Operation operation, T first, Function<Transport.Call, T> next, Predicate<T> done, Consumer<T> onProgress, Duration interval, Bound until) {
        long delay = interval != null ? interval.toMillis() : 1_000;
        T current = first;
        while (true) {
            if (onProgress != null) onProgress.accept(current);
            if (done.test(current)) return current;
            if (!until.allows(delay)) throw KyoraException.timeout(operation.id());
            try {
                Transport.pause(delay);
            } catch (InterruptedException interrupted) {
                throw Transport.cancelled(operation.id());
            }
            delay = Math.min(MAX_DELAY_MS, delay * 2);
            current = next.apply(Transport.Call.until(until));
        }
    }
}

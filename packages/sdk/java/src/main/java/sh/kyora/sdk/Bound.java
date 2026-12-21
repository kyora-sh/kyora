package sh.kyora.sdk;

import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.TimeoutException;

/** The moment a call has to end by, on the monotonic clock. */
record Bound(long end, boolean limited) {
    static final Bound NONE = new Bound(0, false);
    /** a timeout that bounds nothing */
    static final Duration FOREVER = Duration.ofDays(36_500);

    static Bound after(Duration duration) {
        if (duration == null || duration.compareTo(FOREVER) >= 0) return NONE;
        if (duration.isNegative()) return new Bound(System.nanoTime(), true);
        return new Bound(System.nanoTime() + duration.toNanos(), true);
    }

    static Bound after(long ms) {
        return after(Duration.ofMillis(ms));
    }

    static Bound at(Instant instant) {
        return instant == null ? NONE : after(Duration.between(Instant.now(), instant));
    }

    static Bound of(WaitOptions options, Duration fallback) {
        return after(options.timeout != null ? options.timeout : fallback).and(at(options.deadline));
    }

    Bound and(Bound other) {
        if (!limited) return other;
        if (!other.limited) return this;
        return end - other.end <= 0 ? this : other;
    }

    /** nanoseconds left, Long.MAX_VALUE without a limit */
    long left() {
        return limited ? Math.max(0, end - System.nanoTime()) : Long.MAX_VALUE;
    }

    /** whether a wait of this long ends before the bound */
    boolean allows(long ms) {
        return left() / 1_000_000 > ms;
    }

    boolean expired() {
        return left() == 0;
    }

    /** ends a read that has more to hand out although its thread was interrupted or its time is up */
    void check() throws InterruptedException, TimeoutException {
        if (Thread.interrupted()) throw new InterruptedException();
        if (expired()) throw new TimeoutException();
    }
}

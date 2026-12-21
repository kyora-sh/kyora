package sh.kyora.sdk;

import java.time.Duration;

/** How a call repeats a request that failed in a way that can succeed later. What is left out comes from the client, then the defaults. */
public final class RetryOptions {
    /** 4 tries, from 250 ms to 5 s apart, waiting out a Retry-After of up to 30 s */
    public static final RetryOptions DEFAULT = builder().maxAttempts(4).baseDelay(Duration.ofMillis(250)).maxDelay(Duration.ofSeconds(5)).maxRetryAfter(Duration.ofSeconds(30)).build();
    /** one try only. Queue polls and exec recovery still respect the client's Retry-After limit. */
    public static final RetryOptions NONE = new RetryOptions(1, DEFAULT.baseDelay, DEFAULT.maxDelay, DEFAULT.maxRetryAfter);

    private final Integer maxAttempts;
    private final Duration baseDelay;
    private final Duration maxDelay;
    private final Duration maxRetryAfter;

    private RetryOptions(Integer maxAttempts, Duration baseDelay, Duration maxDelay, Duration maxRetryAfter) {
        this.maxAttempts = maxAttempts;
        this.baseDelay = baseDelay;
        this.maxDelay = maxDelay;
        this.maxRetryAfter = maxRetryAfter;
    }

    public static Builder builder() {
        return new Builder();
    }

    /** disabling transport retries leaves the limit on recovery waits in force */
    RetryOptions over(RetryOptions base) {
        if (this == NONE) return new RetryOptions(1, base.baseDelay, base.maxDelay, base.maxRetryAfter);
        return new RetryOptions(
                base == NONE || maxAttempts == null ? base.maxAttempts : maxAttempts,
                baseDelay != null ? baseDelay : base.baseDelay,
                maxDelay != null ? maxDelay : base.maxDelay,
                maxRetryAfter != null ? maxRetryAfter : base.maxRetryAfter);
    }

    public Integer maxAttempts() {
        return maxAttempts;
    }

    public Duration baseDelay() {
        return baseDelay;
    }

    public Duration maxDelay() {
        return maxDelay;
    }

    public Duration maxRetryAfter() {
        return maxRetryAfter;
    }

    long backoffMs(int attempt) {
        return (long) Math.min(maxDelay.toMillis(), baseDelay.toMillis() * Math.pow(2, attempt - 1));
    }

    public static final class Builder {
        private Integer maxAttempts;
        private Duration baseDelay;
        private Duration maxDelay;
        private Duration maxRetryAfter;

        private Builder() {}

        /** tries in all, the first included */
        public Builder maxAttempts(int value) {
            if (value < 1) throw new IllegalArgumentException("maxAttempts must be at least 1");
            maxAttempts = value;
            return this;
        }

        /** the first wait when kyora sends no Retry-After; doubled per try */
        public Builder baseDelay(Duration value) {
            baseDelay = Checks.notNegative("baseDelay", value);
            return this;
        }

        /** the longest wait when kyora sends no Retry-After */
        public Builder maxDelay(Duration value) {
            maxDelay = Checks.notNegative("maxDelay", value);
            return this;
        }

        /** a Retry-After longer than this is thrown instead of waited out */
        public Builder maxRetryAfter(Duration value) {
            maxRetryAfter = Checks.notNegative("maxRetryAfter", value);
            return this;
        }

        public RetryOptions build() {
            return new RetryOptions(maxAttempts, baseDelay, maxDelay, maxRetryAfter);
        }
    }
}

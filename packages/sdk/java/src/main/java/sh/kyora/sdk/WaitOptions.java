package sh.kyora.sdk;

import java.time.Duration;
import java.time.Instant;

/**
 * Bounds on how long a call may take, waits and retries included. A Retry-After that would end past
 * them is thrown as the error it came with. Interrupting the calling thread stops a call, which first
 * cleans up what it left half done, such as an open upload.
 */
public abstract class WaitOptions {
    final Duration timeout;
    final Instant deadline;

    WaitOptions(Builder<?> builder) {
        timeout = builder.timeout;
        deadline = builder.deadline;
    }

    /** What the builders of all options have. */
    public abstract static class Builder<B extends Builder<B>> {
        private Duration timeout;
        private Instant deadline;

        Builder() {}

        @SuppressWarnings("unchecked")
        final B self() {
            return (B) this;
        }

        /** the longest the call may take, from its start */
        public B timeout(Duration value) {
            timeout = value;
            return self();
        }

        /** when the call has to end; with a timeout too, the earlier one counts */
        public B deadline(Instant value) {
            deadline = value;
            return self();
        }
    }
}

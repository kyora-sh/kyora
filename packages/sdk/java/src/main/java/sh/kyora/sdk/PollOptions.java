package sh.kyora.sdk;

import java.time.Duration;
import java.util.function.Consumer;
import sh.kyora.sdk.model.Sandbox;

/** Options of waiting for a sandbox to run. */
public final class PollOptions extends WaitOptions {
    static final PollOptions DEFAULT = builder().build();

    final Consumer<Sandbox> onProgress;
    final Duration interval;

    private PollOptions(Builder builder) {
        super(builder);
        onProgress = builder.onProgress;
        interval = builder.interval;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends WaitOptions.Builder<Builder> {
        private Consumer<Sandbox> onProgress;
        private Duration interval;

        private Builder() {}

        /** each state while it is waited on */
        public Builder onProgress(Consumer<Sandbox> value) {
            onProgress = value;
            return this;
        }

        /** the first wait between polls, doubled up to 5 s (default 1 s) */
        public Builder interval(Duration value) {
            interval = Checks.notNegative("interval", value);
            return this;
        }

        public PollOptions build() {
            return new PollOptions(this);
        }
    }
}

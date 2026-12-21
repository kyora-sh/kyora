package sh.kyora.sdk;

import java.time.Duration;
import java.util.function.Consumer;

/** Options of running or attaching to a command. At the deadline the call stops waiting and the command keeps running. */
public final class ExecOptions extends WaitOptions {
    static final ExecOptions DEFAULT = builder().build();

    final Consumer<ExecOutput> onOutput;
    final Integer maxOutputBytes;
    final Duration reattachWindow;
    final Duration idle;
    final boolean cancelOnAbort;

    private ExecOptions(Builder builder) {
        super(builder);
        onOutput = builder.onOutput;
        maxOutputBytes = builder.maxOutputBytes;
        reattachWindow = builder.reattachWindow;
        idle = builder.idle;
        cancelOnAbort = builder.cancelOnAbort;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends WaitOptions.Builder<Builder> {
        private Consumer<ExecOutput> onOutput;
        private Integer maxOutputBytes;
        private Duration reattachWindow;
        private Duration idle;
        private boolean cancelOnAbort = true;

        private Builder() {}

        /** each piece of output as it arrives; what it throws ends the call, and the command keeps running */
        public Builder onOutput(Consumer<ExecOutput> value) {
            onOutput = value;
            return this;
        }

        /** the bytes of each stream kept in the result; output past it still streams (default 16 MiB) */
        public Builder maxOutputBytes(int value) {
            if (value < 0) throw new IllegalArgumentException("maxOutputBytes must not be negative");
            maxOutputBytes = value;
            return this;
        }

        /** how long a broken stream is reattached to before the call gives up (default 2 min) */
        public Builder reattachWindow(Duration value) {
            reattachWindow = Checks.notNegative("reattachWindow", value);
            return this;
        }

        /** a stream silent this long, keepalives included, counts as broken (default 60 s) */
        public Builder idle(Duration value) {
            idle = Checks.notNegative("idle", value);
            return this;
        }

        /** whether interrupting the call or closing its stream also cancels the command (default true) */
        public Builder cancelOnAbort(boolean value) {
            cancelOnAbort = value;
            return this;
        }

        public ExecOptions build() {
            return new ExecOptions(this);
        }
    }
}

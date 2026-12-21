package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalLong;

/** How a command ended, and its output. */
public final class ExecResult {
    private final OptionalLong exitCode;
    private final Optional<ExecSignal> signal;
    private final boolean timedOut;
    private final double durationMs;
    private final ExecCollector.Side stdout;
    private final ExecCollector.Side stderr;
    private final Optional<String> execId;
    private final Optional<String> key;

    ExecResult(Map<String, Object> exit, ExecCollector.Side stdout, ExecCollector.Side stderr, String execId, String key) {
        exitCode = exit.get("code") instanceof Number code ? OptionalLong.of(code.longValue()) : OptionalLong.empty();
        signal = Optional.ofNullable(ExecSignal.of(exit.get("signal")));
        timedOut = Boolean.TRUE.equals(exit.get("timedOut"));
        durationMs = exit.get("durationMs") instanceof Number duration ? duration.doubleValue() : 0;
        this.stdout = stdout;
        this.stderr = stderr;
        this.execId = Optional.ofNullable(execId);
        this.key = Optional.ofNullable(key);
    }

    /** whether it exited with 0 */
    public boolean succeeded() {
        return exitCode.isPresent() && exitCode.getAsLong() == 0;
    }

    /** the exit code; empty when a signal ended the command */
    public OptionalLong exitCode() {
        return exitCode;
    }

    /** the signal that ended it; empty when it exited */
    public Optional<ExecSignal> signal() {
        return signal;
    }

    /** the request's timeoutSeconds stopped it */
    public boolean timedOut() {
        return timedOut;
    }

    /** how long it ran */
    public double durationMs() {
        return durationMs;
    }

    /** a copy of its output, up to maxOutputBytes */
    public byte[] stdout() {
        return stdout.kept.toByteArray();
    }

    /** a copy of its error output, up to maxOutputBytes */
    public byte[] stderr() {
        return stderr.kept.toByteArray();
    }

    public String stdoutText() {
        return stdout.kept.toString(StandardCharsets.UTF_8);
    }

    public String stderrText() {
        return stderr.kept.toString(StandardCharsets.UTF_8);
    }

    /** stdout is missing output: past maxOutputBytes, or dropped while nothing was attached */
    public boolean stdoutTruncated() {
        return stdout.truncated;
    }

    /** the same for stderr */
    public boolean stderrTruncated() {
        return stderr.truncated;
    }

    /** the command's id, for attach and cancel */
    public Optional<String> execId() {
        return execId;
    }

    /** the exec key it ran under */
    public Optional<String> key() {
        return key;
    }

    /** how it ended, without its output */
    @Override
    public String toString() {
        return "ExecResult{exitCode=" + (exitCode.isPresent() ? exitCode.getAsLong() : "none") + ", signal=" + signal.map(ExecSignal::toString).orElse("none") + ", timedOut=" + timedOut + "}";
    }
}

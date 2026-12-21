package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;
import java.util.Optional;
import java.util.OptionalLong;

/**
 * How a command ended, and its output.
 *
 * @param exitCode the exit code; empty when a signal ended the command
 * @param signal the signal that ended it, a Linux name or number
 * @param timedOut the request's timeoutSeconds stopped it
 * @param durationMs how long it ran
 * @param stdout its output, up to maxOutputBytes
 * @param stderr its error output, up to maxOutputBytes
 * @param stdoutTruncated stdout is missing output: past maxOutputBytes, or dropped while nothing was attached
 * @param stderrTruncated the same for stderr
 * @param execId the command's id, for attach and cancel
 * @param key the exec key it ran under
 */
public record ExecResult(
        OptionalLong exitCode,
        Optional<String> signal,
        boolean timedOut,
        double durationMs,
        byte[] stdout,
        byte[] stderr,
        boolean stdoutTruncated,
        boolean stderrTruncated,
        Optional<String> execId,
        Optional<String> key) {

    /** whether it exited with 0 */
    public boolean succeeded() {
        return exitCode.isPresent() && exitCode.getAsLong() == 0;
    }

    public String stdoutText() {
        return new String(stdout, StandardCharsets.UTF_8);
    }

    public String stderrText() {
        return new String(stderr, StandardCharsets.UTF_8);
    }
}

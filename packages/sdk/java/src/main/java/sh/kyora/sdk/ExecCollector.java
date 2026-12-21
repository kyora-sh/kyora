package sh.kyora.sdk;

import java.io.ByteArrayOutputStream;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalLong;

/** A command's output so far, and where a reattach carries on. */
final class ExecCollector {
    private static final class Side {
        final ByteArrayOutputStream kept = new ByteArrayOutputStream();
        long offset;
        boolean truncated;

        void add(byte[] data, int max) {
            offset += data.length;
            int keep = Math.min(data.length, max - kept.size());
            if (keep < data.length) truncated = true;
            kept.write(data, 0, keep);
        }

        void skipTo(long to) {
            if (to <= offset) return;
            offset = to;
            truncated = true;
        }
    }

    private final int max;
    private final Side stdout = new Side();
    private final Side stderr = new Side();
    String execId;
    String key;
    /** a started or attached frame came: the command runs, whether or not kyora named it */
    boolean started;

    ExecCollector(int max, String execId, String key, ByteOffsets from) {
        this.max = max;
        this.execId = execId;
        this.key = key;
        stdout.offset = from.stdout();
        stderr.offset = from.stderr();
    }

    private Side side(ExecOutput.Stream stream) {
        return stream == ExecOutput.Stream.STDOUT ? stdout : stderr;
    }

    void add(ExecOutput output) {
        side(output.stream()).add(output.data(), max);
    }

    /** output up to `to` left the sandbox's buffer before it was read */
    void gap(ExecOutput.Stream stream, long to) {
        side(stream).skipTo(to);
    }

    ByteOffsets offsets() {
        return new ByteOffsets(stdout.offset, stderr.offset);
    }

    /** nothing of the command was seen yet, so sending it again under its key can only find it */
    boolean untouched() {
        return !started && stdout.offset == 0 && stderr.offset == 0;
    }

    ExecResult result(Map<String, Object> exit) {
        if (exit.get("bytes") instanceof Map<?, ?> totals) {
            if (totals.get("stdout") instanceof Number total) stdout.skipTo(total.longValue());
            if (totals.get("stderr") instanceof Number total) stderr.skipTo(total.longValue());
        }
        return new ExecResult(
                exit.get("code") instanceof Number code ? OptionalLong.of(code.longValue()) : OptionalLong.empty(),
                Optional.ofNullable(exit.get("signal")).map(String::valueOf),
                Boolean.TRUE.equals(exit.get("timedOut")),
                exit.get("durationMs") instanceof Number duration ? duration.doubleValue() : 0,
                stdout.kept.toByteArray(),
                stderr.kept.toByteArray(),
                stdout.truncated,
                stderr.truncated,
                Optional.ofNullable(execId),
                Optional.ofNullable(key));
    }
}

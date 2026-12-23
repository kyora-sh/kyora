package sh.kyora.sdk;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.TimeoutException;

/**
 * Reads the frames of one exec stream to its end or its break. A stream counts as broken when it
 * ends without an exit, says `detached`, or goes silent once the server has shown it sends
 * keepalives; when for as long nothing but the cloud's own keepalives came; and after a reattach when
 * the machine says nothing within the reattach window. The time a caller holds an output is not silence.
 */
final class ExecReader implements AutoCloseable {
    /** an answer with this header carries a line at least that often */
    private static final String KEEPALIVE = "x-kyora-keepalive-ms";
    /** far above any frame, and a line without an end stops there */
    private static final int MAX_LINE_BYTES = 32 * 1024 * 1024;

    /** how a stream ended */
    sealed interface Ending permits Exit, Failed, Broken {}

    record Exit(Map<String, Object> frame) implements Ending {}

    record Failed(String message) implements Ending {}

    record Broken(String reason) implements Ending {}

    private final Transport transport;
    private final Transport.Answer answer;
    private final ExecCollector collector;
    private final long idleNanos;
    /** what is left of the reattach window, until the machine is heard */
    private Bound window;
    private final ByteArrayOutputStream line = new ByteArrayOutputStream();
    private byte[] chunk = new byte[0];
    private int position;
    private boolean armed;
    private boolean cloudMarks;
    private long heard = System.nanoTime();
    private long machine = heard;
    private long handed = heard;
    /** the machine said something new, which gives a later break a fresh reattach window */
    boolean progressed;

    ExecReader(Transport transport, Transport.Answer answer, ExecCollector collector, long idleNanos, Bound window) {
        this.transport = transport;
        this.answer = answer;
        this.collector = collector;
        this.idleNanos = idleNanos;
        this.window = window;
        armed = answer.header(KEEPALIVE) != null || collector.execId != null;
    }

    /** the next ExecOutput, or the Ending; a TimeoutException only at the call's own deadline */
    Object next() throws InterruptedException, TimeoutException {
        long held = System.nanoTime() - handed;
        heard += held;
        machine += held;
        while (true) {
            answer.until().check();
            try {
                if (window.expired()) throw new TimeoutException();
                byte[] text = takeLine();
                if (text != null) {
                    Object event = handle(text);
                    if (event == null) continue;
                    handed = System.nanoTime();
                    return event;
                }
                if (chunk == null) return new Broken("the stream ended without an exit status");
                chunk = answer.body().next(answer.until(), idleLeft());
                position = 0;
                heard = System.nanoTime();
            } catch (TimeoutException silent) {
                if (answer.until().expired()) throw silent;
                return new Broken(window.expired() ? "nothing from the sandbox since the reattach" : "nothing from the sandbox for " + idleNanos / 1_000_000 + " ms");
            } catch (IOException broken) {
                return new Broken(transport.describe(broken));
            }
        }
    }

    /** nanoseconds until the silence counts as a break */
    long idleLeft() {
        long now = System.nanoTime();
        long left = window.left();
        if (armed) left = Math.min(left, heard + idleNanos - now);
        if (cloudMarks) left = Math.min(left, machine + idleNanos - now);
        return Math.max(0, left);
    }

    /** the next whole line, or at the end what is left; null when more has to be read */
    private byte[] takeLine() throws IOException {
        if (chunk == null) {
            if (line.size() == 0) return null;
        } else {
            int end = position;
            while (end < chunk.length && chunk[end] != '\n') end++;
            if (line.size() > MAX_LINE_BYTES - (end - position)) throw new IOException("a line longer than " + MAX_LINE_BYTES + " bytes");
            line.write(chunk, position, end - position);
            position = Math.min(chunk.length, end + 1);
            if (end == chunk.length) return null;
        }
        byte[] out = line.toByteArray();
        line.reset();
        return out;
    }

    private Object handle(byte[] text) {
        Map<?, ?> frame;
        try {
            if (!(Json.parse(text) instanceof Map<?, ?> map)) return null;
            frame = map;
        } catch (IOException notJson) {
            return null;
        }
        String type = frame.get("type") instanceof String value ? value : "";
        switch (type) {
            case "stdout", "stderr" -> {
                heardMachine();
                return output(type, frame);
            }
            case "started" -> {
                armed = true;
                collector.started = true;
                if (Boolean.TRUE.equals(frame.get("resumable")) && frame.get("id") instanceof String id) collector.execId = id;
                if (frame.get("key") instanceof String key) collector.key = key;
            }
            case "attached" -> {
                armed = true;
                collector.started = true;
                if (frame.get("id") instanceof String id) collector.execId = id;
            }
            case "gap" -> {
                if (frame.get("to") instanceof Number to) {
                    if ("stdout".equals(frame.get("stream"))) collector.gap(ExecOutput.Stream.STDOUT, to.longValue());
                    if ("stderr".equals(frame.get("stream"))) collector.gap(ExecOutput.Stream.STDERR, to.longValue());
                }
                progressed = true;
            }
            case "ping" -> {
                armed = true;
                if ("cloud".equals(frame.get("from"))) {
                    cloudMarks = true;
                    return null;
                }
                if (collector.execId != null) progressed = true;
            }
            case "exit" -> {
                @SuppressWarnings("unchecked")
                Map<String, Object> exit = (Map<String, Object>) frame;
                return new Exit(exit);
            }
            case "error" -> {
                return new Failed(frame.get("message") instanceof String message ? transport.redact(message) : "unknown");
            }
            case "detached" -> {
                return new Broken(frame.get("reason") instanceof String reason ? transport.redact(reason) : "the server let go of the stream");
            }
            default -> {
                return null;
            }
        }
        heardMachine();
        return null;
    }

    private void heardMachine() {
        machine = System.nanoTime();
        window = Bound.NONE;
    }

    private Object output(String type, Map<?, ?> frame) {
        byte[] data;
        if (frame.get("b64") instanceof String text) {
            try {
                data = Base64.getDecoder().decode(text);
            } catch (IllegalArgumentException undecodable) {
                return new Broken("output that is not base64");
            }
        } else {
            data = frame.get("data") instanceof String text ? text.getBytes(StandardCharsets.UTF_8) : new byte[0];
        }
        if (data.length > 0) progressed = true;
        ExecOutput output = new ExecOutput(type.equals("stdout") ? ExecOutput.Stream.STDOUT : ExecOutput.Stream.STDERR, data);
        collector.add(output);
        return output;
    }

    @Override
    public void close() {
        answer.body().close();
    }
}

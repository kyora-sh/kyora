package sh.kyora.sdk;

import java.time.Duration;
import java.util.Collections;
import java.util.Map;
import java.util.Optional;

/**
 * Every failure of a call. Branch on {@link #code()}, or on {@link #errorClass()} for a family of
 * codes, never on the message. Besides the codes of the API ({@link ErrorCodes}) the SDK raises
 * {@code timeout}, {@code network_error}, {@code bad_response}, {@code stream_lost} and
 * {@code exec_error}. A call whose thread is interrupted ends with a
 * {@link java.util.concurrent.CancellationException} instead.
 */
public class KyoraException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    private final String code;
    final RetryCode retryCode;
    private final int status;
    private final ErrorClass errorClass;
    private final boolean retryable;
    private final Long retryAfterMs;
    private final boolean finalRefusal;
    private final boolean damaged;
    private final String operation;
    private final transient Map<String, Object> body;
    private String sandboxId;

    public KyoraException(String code, int status, String message) {
        this(new Details(code, status, message));
    }

    KyoraException(Details details) {
        super(details.message, details.cause);
        code = details.code;
        retryCode = details.retryCode;
        status = details.status;
        errorClass = details.errorClass != null ? details.errorClass : classify(code, status);
        retryable = details.retryable != null ? details.retryable : retryable(code, status);
        retryAfterMs = details.retryAfterMs;
        finalRefusal = details.finalRefusal;
        damaged = details.damaged;
        operation = details.operation;
        body = details.body;
    }

    /** the API's error code, or one of the SDK's own */
    public String code() {
        return code;
    }

    /** the HTTP status, 0 when nothing answered */
    public int status() {
        return status;
    }

    public ErrorClass errorClass() {
        return errorClass;
    }

    /** whether the same request can succeed later */
    public boolean retryable() {
        return retryable;
    }

    /** the least wait kyora asked for */
    public Optional<Duration> retryAfter() {
        return Optional.ofNullable(retryAfterMs).map(Duration::ofMillis);
    }

    /** the operationId of the call that failed */
    public Optional<String> operation() {
        return Optional.ofNullable(operation);
    }

    /** the error body as kyora sent it; empty without one */
    public Map<String, Object> body() {
        return body == null ? Map.of() : Collections.unmodifiableMap(body);
    }

    /** the sandbox a restore under your own idempotency key made or answered, left running when its wait failed */
    public Optional<String> sandboxId() {
        return Optional.ofNullable(sandboxId);
    }

    void leave(String sandboxId) {
        this.sandboxId = sandboxId;
    }

    Long retryAfterMs() {
        return retryAfterMs;
    }

    /** match before redaction, without keeping the original text */
    enum RetryCode {
        TIMEOUT, INVALID_REQUEST, RESET, UNKNOWN_KEY, HTTP, OTHER;

        static RetryCode of(String code, int status) {
            return switch (code) {
                case "timeout" -> status == 0 ? TIMEOUT : OTHER;
                case "invalid_request" -> INVALID_REQUEST;
                case ErrorCodes.DO_RESET -> RESET;
                case ErrorCodes.EXEC_KEY_UNKNOWN -> UNKNOWN_KEY;
                default -> code.startsWith("http_") ? HTTP : OTHER;
            };
        }
    }

    /** kyora refused, which rules out that only the answer was lost, and nothing it said invites another try */
    boolean finalRefusal() {
        return finalRefusal;
    }

    /** the error answer broke off or stalled, so what it would have said is unknown */
    boolean damaged() {
        return damaged;
    }

    static ErrorClass classify(String code, int status) {
        switch (code) {
            case "timeout", "network_error", "stream_lost":
                return ErrorClass.TRANSIENT;
            case "bad_response", "exec_error":
                return ErrorClass.UNAVAILABLE;
            default:
                ErrorCodes.Entry entry = ErrorCodes.find(code);
                return entry == null ? ErrorClass.ofStatus(status) : entry.errorClass();
        }
    }

    static boolean retryable(String code, int status) {
        switch (code) {
            case "timeout", "network_error", "stream_lost":
                return true;
            case "bad_response", "exec_error":
                return false;
            default:
                ErrorCodes.Entry entry = ErrorCodes.find(code);
                return entry == null ? ErrorClass.ofStatus(status) == ErrorClass.TRANSIENT : entry.retryable(status);
        }
    }

    static final class Details {
        String code;
        final RetryCode retryCode;
        final int status;
        final String message;
        ErrorClass errorClass;
        Boolean retryable;
        Long retryAfterMs;
        boolean finalRefusal;
        boolean damaged;
        String operation;
        Map<String, Object> body;
        Throwable cause;

        Details(String code, int status, String message) {
            this.code = code;
            retryCode = RetryCode.of(code, status);
            this.status = status;
            this.message = message;
        }

        Details displayCode(String value) {
            code = value;
            return this;
        }

        Details operation(String value) {
            operation = value;
            return this;
        }

        Details errorClass(ErrorClass value) {
            errorClass = value;
            return this;
        }

        Details retryable(Boolean value) {
            retryable = value;
            return this;
        }

        Details retryAfterMs(Long value) {
            retryAfterMs = value;
            return this;
        }

        Details finalRefusal(boolean value) {
            finalRefusal = value;
            return this;
        }

        Details damaged(boolean value) {
            damaged = value;
            return this;
        }

        Details body(Map<String, Object> value) {
            body = value;
            return this;
        }

        Details cause(Throwable value) {
            cause = value;
            return this;
        }

        KyoraException build() {
            return new KyoraException(this);
        }
    }

    static KyoraException of(Operation operation, String code, int status, String message) {
        return new Details(code, status, operation.id() + ": " + message).operation(operation.id()).build();
    }

    static KyoraException timeout(String operation) {
        return new Details("timeout", 0, operation + ": the deadline passed").operation(operation).build();
    }

    static KyoraException invalidRequest(Operation operation, String message) {
        return new Details("invalid_request", 0, operation.id() + ": " + message).operation(operation.id()).errorClass(ErrorClass.INVALID).retryable(false).build();
    }
}

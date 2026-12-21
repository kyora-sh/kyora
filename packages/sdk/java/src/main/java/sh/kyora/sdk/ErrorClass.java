package sh.kyora.sdk;

import java.util.Locale;

/** A family of error codes. */
public enum ErrorClass {
    /** the same request can succeed later */
    TRANSIENT,
    /** a quota, a token's constraints or a full queue: park the work */
    LIMIT,
    CONFLICT,
    NOT_FOUND,
    AUTH,
    INVALID,
    UNAVAILABLE;

    /** the name the API uses */
    public String value() {
        return name().toLowerCase(Locale.ROOT);
    }

    static ErrorClass ofStatus(int status) {
        return switch (status) {
            case 401, 403 -> AUTH;
            case 402, 413 -> LIMIT;
            case 404, 410 -> NOT_FOUND;
            case 409 -> CONFLICT;
            case 0, 429, 502, 503, 504 -> TRANSIENT;
            default -> status >= 500 ? UNAVAILABLE : INVALID;
        };
    }
}

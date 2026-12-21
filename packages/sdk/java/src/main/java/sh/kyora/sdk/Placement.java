package sh.kyora.sdk;

import java.util.Map;
import java.util.Optional;
import sh.kyora.sdk.model.QueueTicket;
import sh.kyora.sdk.model.Sandbox;

/** Where a queued create stands: still a ticket, or the sandbox it became. Exactly one is there. */
public record Placement(Optional<QueueTicket> ticket, Optional<Sandbox> sandbox) {
    /** what a create or a ticket answers */
    static Placement of(Map<String, ?> fields) {
        if ("queued".equals(fields.get("status")) && fields.get("ticket") instanceof String) return new Placement(Optional.of(QueueTicket.fromMap(fields)), Optional.empty());
        if (fields.get("id") instanceof String id && !id.isEmpty()) return new Placement(Optional.empty(), Optional.of(Sandbox.fromMap(fields)));
        throw new KyoraException("bad_response", 0, "expected a sandbox or a queue ticket");
    }
}

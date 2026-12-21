package sh.kyora.sdk;

import java.io.IOException;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.TimeoutException;
import sh.kyora.sdk.model.QueueTicket;
import sh.kyora.sdk.model.Sandbox;

/** Where a queued create stands: still a ticket, or the sandbox it became. Exactly one is there. */
public final class Placement {
    private final QueueTicket ticket;
    private final Sandbox sandbox;

    private Placement(QueueTicket ticket, Sandbox sandbox) {
        this.ticket = ticket;
        this.sandbox = sandbox;
    }

    public Optional<QueueTicket> ticket() {
        return Optional.ofNullable(ticket);
    }

    public Optional<Sandbox> sandbox() {
        return Optional.ofNullable(sandbox);
    }

    /** what a create or a ticket answers */
    static Placement read(Operation operation, Transport.Answer answer) throws IOException, InterruptedException, TimeoutException {
        return Transport.model(operation, answer, fields -> of(operation, answer.status(), fields));
    }

    private static Placement of(Operation operation, int status, Map<String, ?> fields) {
        if (status == 202 && "queued".equals(fields.get("status"))) {
            if (!filled(fields.get("ticket"))) throw new KyoraException("bad_response", 0, "expected a queue ticket");
            QueueTicket ticket = QueueTicket.fromMap(fields);
            KyoraModel.answered(ticket, operation, status);
            return new Placement(ticket, null);
        }
        if (!filled(fields.get("id"))) throw new KyoraException("bad_response", 0, "expected a sandbox or a queue ticket");
        Sandbox sandbox = Sandbox.fromMap(fields);
        KyoraModel.answered(sandbox, operation, status);
        return new Placement(null, sandbox);
    }

    private static boolean filled(Object value) {
        return value instanceof String text && !text.isBlank();
    }
}

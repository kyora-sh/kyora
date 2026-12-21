package sh.kyora.sdk;

import sh.kyora.sdk.model.CreateDomainRequest;

/** Options of adding a domain. */
public final class DomainOptions extends RequestOptions {
    static final DomainOptions DEFAULT = builder().build();

    final CreateDomainRequest.Dcv dcv;

    private DomainOptions(Builder builder) {
        super(builder);
        dcv = builder.dcv;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private CreateDomainRequest.Dcv dcv;

        private Builder() {}

        /** how the certificate is validated: over HTTP once the CNAME is in place, or by a TXT record */
        public Builder dcv(CreateDomainRequest.Dcv value) {
            dcv = value;
            return this;
        }

        public DomainOptions build() {
            return new DomainOptions(this);
        }
    }
}

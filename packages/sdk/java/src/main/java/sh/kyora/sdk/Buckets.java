package sh.kyora.sdk;

import java.util.List;
import sh.kyora.sdk.model.Bucket;
import sh.kyora.sdk.model.BucketCors;
import sh.kyora.sdk.model.BucketList;
import sh.kyora.sdk.model.CreateBucketRequest;
import sh.kyora.sdk.model.DeleteBucketResponse;
import sh.kyora.sdk.model.SetBucketCorsRequest;

/** Object storage buckets. */
public final class Buckets {
    private final Transport transport;
    private final String region;

    Buckets(Transport transport, String region) {
        this.transport = transport;
        this.region = region;
    }

    public List<Bucket> list() {
        return list(CallOptions.DEFAULT);
    }

    public List<Bucket> list(CallOptions options) {
        return transport.json(Operation.LIST_BUCKETS, Transport.Parts.none(), Transport.Call.of(options), fields -> BucketList.fromMap(fields).buckets());
    }

    public Bucket create(String name) {
        return create(name, null, CallOptions.DEFAULT);
    }

    /** A bucket in this region; null for the client's, else where kyora picks. */
    public Bucket create(String name, String region, CallOptions options) {
        CreateBucketRequest.Builder request = CreateBucketRequest.builder().name(name);
        String place = region != null ? region : this.region;
        if (place != null) request.region(place);
        return transport.json(Operation.CREATE_BUCKET, Transport.Parts.body(request.build()), Transport.Call.of(options), Bucket::fromMap);
    }

    public Bucket get(String name) {
        return get(name, CallOptions.DEFAULT);
    }

    public Bucket get(String name, CallOptions options) {
        return transport.json(Operation.GET_BUCKET, Transport.Parts.path("name", name), Transport.Call.of(options), Bucket::fromMap);
    }

    public DeleteBucketResponse delete(String name) {
        return delete(name, false, CallOptions.DEFAULT);
    }

    /**
     * Deletes a bucket. Without force one that holds objects is a bucket_not_empty error; with it its
     * objects go first, call after call until it is gone. objectsDeleted sums what the answers report,
     * a lower bound when an answer was lost.
     */
    public DeleteBucketResponse delete(String name, boolean force, CallOptions options) {
        Transport.Call call = Transport.Call.of(options).within(Bound.FOREVER, Bound.of(options, transport.timeout()));
        long deleted = 0;
        while (true) {
            Transport.Parts parts = Transport.Parts.path("name", name).query("force", force ? "true" : null);
            DeleteBucketResponse answer = transport.request(Operation.DELETE_BUCKET, parts, call, (response, attempt) ->
                    Transport.model(Operation.DELETE_BUCKET, response, fields -> progress(DeleteBucketResponse.fromMap(fields), response.status(), force)));
            deleted += answer.objectsDeleted();
            if (answer.done()) return answer.toBuilder().objectsDeleted(deleted).build();
        }
    }

    private static DeleteBucketResponse progress(DeleteBucketResponse answer, int status, boolean force) {
        boolean done = status == 200;
        if ((!done && (status != 202 || !force)) || answer.done() != done || answer.deleted() != done || answer.objectsDeleted() < 0) {
            throw new KyoraException("bad_response", 0, "invalid deletion progress");
        }
        // the sum of all answers is rebuilt from the last one, which needs its name
        answer.name();
        return answer;
    }

    public BucketCors cors(String name) {
        return cors(name, CallOptions.DEFAULT);
    }

    public BucketCors cors(String name, CallOptions options) {
        return transport.json(Operation.GET_BUCKET_CORS, Transport.Parts.path("name", name), Transport.Call.of(options), BucketCors::fromMap);
    }

    public BucketCors setCors(String name, List<String> origins) {
        return setCors(name, origins, CallOptions.DEFAULT);
    }

    /** The origins browsers may reach the bucket's objects from. */
    public BucketCors setCors(String name, List<String> origins, CallOptions options) {
        return transport.json(Operation.SET_BUCKET_CORS, Transport.Parts.path("name", name).with(SetBucketCorsRequest.builder().origins(origins).build()), Transport.Call.of(options), BucketCors::fromMap);
    }

    public BucketCors clearCors(String name) {
        return clearCors(name, CallOptions.DEFAULT);
    }

    public BucketCors clearCors(String name, CallOptions options) {
        return transport.json(Operation.DELETE_BUCKET_CORS, Transport.Parts.path("name", name), Transport.Call.of(options), BucketCors::fromMap);
    }
}

-- sow: zeoerp-SOW-02
-- An immutable proposal is not verification, a receipt, or completed publication.
SET LOCAL search_path = pg_catalog, public;
CREATE TABLE public.zeoerp_publication_requests (
    company_id text NOT NULL,
    publication_id text NOT NULL,
    revision integer NOT NULL CHECK (revision=1),
    snapshot_id text NOT NULL,
    snapshot_revision integer NOT NULL CHECK (snapshot_revision=1),
    source_record_sha256 text NOT NULL CHECK (source_record_sha256 ~ '^[0-9a-f]{64}$'),
    package_sha256 text NOT NULL CHECK (package_sha256 ~ '^[0-9a-f]{64}$'),
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    inventory_sha256 text NOT NULL CHECK (inventory_sha256 ~ '^[0-9a-f]{64}$'),
    expectations_sha256 text NOT NULL CHECK (expectations_sha256 ~ '^[0-9a-f]{64}$'),
    artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
    output_bytes bigint NOT NULL CHECK (output_bytes BETWEEN 1 AND 268435456),
    request_bytes bytea NOT NULL,
    request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    stage text NOT NULL CHECK (stage='requested'),
    principal_ref text NOT NULL,
    authority_ref text NOT NULL,
    operation_id text NOT NULL,
    PRIMARY KEY (company_id,publication_id,revision),
    UNIQUE (company_id,snapshot_id,snapshot_revision),
    FOREIGN KEY (company_id,snapshot_id,snapshot_revision) REFERENCES zeoerp_export_snapshots,
    FOREIGN KEY (company_id,operation_id) REFERENCES zeoerp_business_operations,
    CHECK (encode(sha256(request_bytes),'hex')=request_sha256),
    CHECK (convert_from(request_bytes,'UTF8')::jsonb = jsonb_build_object(
        'company_id',company_id,'publication_id',publication_id,'publication_revision',revision,
        'snapshot_id',snapshot_id,'snapshot_revision',snapshot_revision,
        'source_record_sha256',source_record_sha256,'package_sha256',package_sha256,
        'manifest_sha256',manifest_sha256,'inventory_sha256',inventory_sha256,
        'expectations_sha256',expectations_sha256,'artifact_sha256',artifact_sha256,
        'output_bytes',output_bytes::text,'stage','requested','complete',false,
        'verification','pending_independent_publisher','principal_ref',principal_ref,'authority_ref',authority_ref))
);
CREATE TRIGGER publication_requests_immutable BEFORE UPDATE OR DELETE ON zeoerp_publication_requests
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER publication_requests_no_truncate BEFORE TRUNCATE ON zeoerp_publication_requests
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();

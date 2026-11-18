-- sow: zeoerp-SOW-02
-- Canonical frozen record bytes retain an immutable logical MVCC inventory.
SET LOCAL search_path = pg_catalog, public;
CREATE TABLE public.zeoerp_export_snapshots (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    snapshot_id text NOT NULL,
    revision integer NOT NULL CHECK (revision=1),
    operation_id text NOT NULL,
    record_bytes bytea NOT NULL,
    record_sha256 text NOT NULL CHECK (record_sha256 ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (company_id,snapshot_id,revision),
    UNIQUE (company_id,operation_id),
    FOREIGN KEY (company_id,operation_id) REFERENCES zeoerp_business_operations,
    CHECK (encode(sha256(record_bytes),'hex')=record_sha256)
);
CREATE TRIGGER export_snapshots_immutable BEFORE UPDATE OR DELETE ON zeoerp_export_snapshots
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER export_snapshots_no_truncate BEFORE TRUNCATE ON zeoerp_export_snapshots
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TABLE public.zeoerp_export_originals (
    company_id text NOT NULL,
    snapshot_id text NOT NULL,
    snapshot_revision integer NOT NULL,
    document_id text NOT NULL,
    document_version integer NOT NULL,
    PRIMARY KEY (company_id,snapshot_id,snapshot_revision,document_id,document_version),
    FOREIGN KEY (company_id,snapshot_id,snapshot_revision) REFERENCES zeoerp_export_snapshots,
    FOREIGN KEY (company_id,document_id,document_version) REFERENCES zeoerp_original_versions
);
CREATE TRIGGER export_originals_immutable BEFORE UPDATE OR DELETE ON zeoerp_export_originals
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER export_originals_no_truncate BEFORE TRUNCATE ON zeoerp_export_originals
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TABLE public.zeoerp_export_reviews (
    company_id text NOT NULL,
    snapshot_id text NOT NULL,
    snapshot_revision integer NOT NULL,
    item_id text NOT NULL,
    review_revision integer NOT NULL,
    PRIMARY KEY (company_id,snapshot_id,snapshot_revision,item_id,review_revision),
    FOREIGN KEY (company_id,snapshot_id,snapshot_revision) REFERENCES zeoerp_export_snapshots,
    FOREIGN KEY (company_id,item_id,review_revision) REFERENCES zeoerp_review_versions
);
CREATE TRIGGER export_reviews_immutable BEFORE UPDATE OR DELETE ON zeoerp_export_reviews
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER export_reviews_no_truncate BEFORE TRUNCATE ON zeoerp_export_reviews
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();

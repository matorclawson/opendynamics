-- sow: zeoerp-SOW-02
-- First forward-only receipt evidence schema. Applied only by the admitted
-- synthetic controller, inside one ON_ERROR_STOP transaction on PostgreSQL17.
-- No authorization, publisher, backup or production isolation is implied.
SET LOCAL search_path = pg_catalog, public;
SET LOCAL client_encoding = 'UTF8';
DO $$ BEGIN
    IF current_setting('server_encoding') <> 'UTF8' THEN
        RAISE EXCEPTION 'UTF8 company database is required';
    END IF;
    IF current_setting('server_version_num')::integer NOT BETWEEN 170000 AND 179999 THEN
        RAISE EXCEPTION 'PostgreSQL 17 is required';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n
               ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_'
               AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','S','f')) THEN
        RAISE EXCEPTION 'new empty synthetic company database required';
    END IF;
END $$;

CREATE TABLE public.zeoerp_schema_history (
    version integer PRIMARY KEY CHECK (version > 0),
    source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.zeoerp_company (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    company_id text NOT NULL UNIQUE CHECK (length(company_id) BETWEEN 1 AND 256)
);
CREATE FUNCTION public.zeoerp_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE='Z1001', MESSAGE='append-only evidence cannot be changed or truncated';
END $$;
CREATE TRIGGER company_immutable BEFORE UPDATE OR DELETE ON zeoerp_company
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER schema_history_immutable BEFORE UPDATE OR DELETE ON zeoerp_schema_history
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE TABLE public.zeoerp_original_versions (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    document_id text NOT NULL CHECK (length(document_id) BETWEEN 1 AND 256),
    version integer NOT NULL CHECK (version > 0),
    blob_id text NOT NULL CHECK (length(blob_id) BETWEEN 1 AND 256),
    blob_version text NOT NULL CHECK (length(blob_version) BETWEEN 1 AND 256),
    stored_sha256 text NOT NULL CHECK (stored_sha256 ~ '^[0-9a-f]{64}$'),
    byte_count bigint NOT NULL CHECK (byte_count > 0),
    provenance_ref text NOT NULL CHECK (length(provenance_ref) > 0),
    PRIMARY KEY (company_id, document_id, version)
);
-- Deliberately NO unique constraint on hash: bytes are not economic identity.
CREATE TRIGGER original_versions_immutable BEFORE UPDATE OR DELETE ON zeoerp_original_versions
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE TABLE public.zeoerp_business_operations (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    operation_id text NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 256),
    principal_ref text NOT NULL CHECK (length(principal_ref) > 0),
    action text NOT NULL CHECK (length(action) > 0),
    idempotency_key text NOT NULL CHECK (length(idempotency_key) > 0),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (company_id, operation_id),
    UNIQUE (company_id, principal_ref, action, idempotency_key)
);
CREATE TRIGGER business_operations_immutable BEFORE UPDATE OR DELETE ON zeoerp_business_operations
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

-- The future admitted verifier reads THIS ledger; no competing nonce cache.
-- These rows are attribution/claims, not an issuer or signature verifier.
CREATE TABLE public.zeoerp_effect_claims (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    admitted_issuer text NOT NULL CHECK (length(admitted_issuer) > 0),
    nonce text NOT NULL CHECK (length(nonce) > 0),
    operation_id text NOT NULL,
    authority_ref text NOT NULL CHECK (length(authority_ref) > 0),
    operation_digest text NOT NULL CHECK (operation_digest ~ '^[0-9a-f]{64}$'),
    claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, admitted_issuer, nonce),
    FOREIGN KEY (company_id, operation_id) REFERENCES zeoerp_business_operations
        DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE public.zeoerp_effect_outcomes (
    company_id text NOT NULL,
    admitted_issuer text NOT NULL,
    nonce text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('committed', 'failed', 'ambiguous', 'refused')),
    reason_ref text NOT NULL CHECK (length(reason_ref) > 0),
    result_bytes bytea,
    result_sha256 text CHECK (result_sha256 ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (company_id, admitted_issuer, nonce),
    FOREIGN KEY (company_id, admitted_issuer, nonce) REFERENCES zeoerp_effect_claims,
    CHECK ((result_bytes IS NULL) = (result_sha256 IS NULL))
);
CREATE TRIGGER effect_claims_immutable BEFORE UPDATE OR DELETE ON zeoerp_effect_claims
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER effect_outcomes_immutable BEFORE UPDATE OR DELETE ON zeoerp_effect_outcomes
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE TABLE public.zeoerp_submission_attempts (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    attempt_id text NOT NULL,
    operation_id text,
    principal_ref text NOT NULL,
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    disposition text NOT NULL CHECK (disposition IN ('submitted', 'retry', 'refused')),
    reason_ref text NOT NULL CHECK (length(reason_ref) > 0),
    PRIMARY KEY (company_id, attempt_id),
    FOREIGN KEY (company_id, operation_id) REFERENCES zeoerp_business_operations
);
CREATE TRIGGER submission_attempts_immutable BEFORE UPDATE OR DELETE ON zeoerp_submission_attempts
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE TABLE public.zeoerp_field_proposals (
    company_id text NOT NULL,
    proposal_id text NOT NULL,
    document_id text NOT NULL,
    document_version integer NOT NULL,
    proposed_fields jsonb NOT NULL CHECK (jsonb_typeof(proposed_fields) = 'object'),
    provenance_ref text NOT NULL CHECK (length(provenance_ref) > 0),
    PRIMARY KEY (company_id, proposal_id),
    FOREIGN KEY (company_id, document_id, document_version) REFERENCES zeoerp_original_versions
);
CREATE TRIGGER field_proposals_immutable BEFORE UPDATE OR DELETE ON zeoerp_field_proposals
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE TABLE public.zeoerp_review_versions (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    item_id text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    previous_revision integer,
    decision_id text NOT NULL,
    principal_ref text NOT NULL CHECK (length(principal_ref) > 0),
    authority_ref text NOT NULL CHECK (length(authority_ref) > 0),
    reason text NOT NULL CHECK (length(btrim(reason)) > 0),
    document_kind text NOT NULL CHECK (document_kind IN
        ('receipt', 'invoice', 'credit_note', 'refund', 'statement', 'unsupported')),
    issue_date date,
    gross_minor numeric CHECK (gross_minor = trunc(gross_minor) AND abs(gross_minor) < 1e38),
    net_minor numeric CHECK (net_minor = trunc(net_minor) AND abs(net_minor) < 1e38),
    tax_minor numeric CHECK (tax_minor = trunc(tax_minor) AND abs(tax_minor) < 1e38),
    currency text CHECK (currency ~ '^[A-Z]{3}$'),
    currency_scale integer CHECK (currency_scale BETWEEN 0 AND 6),
    money_policy_version text CHECK (length(money_policy_version) > 0),
    credit_item_id text,
    credit_item_revision integer,
    creation_xid bigint NOT NULL DEFAULT txid_current(),
    PRIMARY KEY (company_id, item_id, revision),
    UNIQUE (company_id, decision_id),
    CHECK ((revision = 1 AND previous_revision IS NULL) OR
           (revision > 1 AND previous_revision IS NOT NULL AND previous_revision = revision - 1)),
    FOREIGN KEY (company_id, item_id, previous_revision) REFERENCES zeoerp_review_versions
        DEFERRABLE INITIALLY DEFERRED,
    CHECK ((credit_item_id IS NULL) = (credit_item_revision IS NULL)),
    CHECK (credit_item_id IS NULL OR
           (document_kind = 'credit_note' AND credit_item_id <> item_id)),
    FOREIGN KEY (company_id, credit_item_id, credit_item_revision) REFERENCES zeoerp_review_versions
        DEFERRABLE INITIALLY DEFERRED,
    CHECK ((gross_minor IS NULL AND net_minor IS NULL AND tax_minor IS NULL) OR
           (currency IS NOT NULL AND currency_scale IS NOT NULL AND money_policy_version IS NOT NULL)),
    CHECK (net_minor IS NULL OR tax_minor IS NULL OR gross_minor IS NULL OR
           net_minor + tax_minor = gross_minor),
    CHECK (gross_minor IS NULL OR document_kind NOT IN ('receipt', 'invoice') OR gross_minor >= 0),
    CHECK (gross_minor IS NULL OR document_kind <> 'credit_note' OR gross_minor <= 0)
);
CREATE TRIGGER review_versions_immutable BEFORE UPDATE OR DELETE ON zeoerp_review_versions
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE TABLE public.zeoerp_item_heads (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    item_id text NOT NULL,
    current_review_revision integer NOT NULL CHECK (current_review_revision > 0),
    PRIMARY KEY (company_id, item_id),
    FOREIGN KEY (company_id, item_id, current_review_revision) REFERENCES zeoerp_review_versions
        DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE zeoerp_review_versions ADD FOREIGN KEY (company_id, item_id)
    REFERENCES zeoerp_item_heads DEFERRABLE INITIALLY DEFERRED;
CREATE FUNCTION public.zeoerp_advance_head() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'item history cannot be deleted';
    ELSIF TG_OP = 'INSERT' THEN
        IF NEW.current_review_revision <> 1 THEN
            RAISE EXCEPTION 'new item starts at review revision one';
        END IF;
    ELSIF (NEW.company_id, NEW.item_id) IS DISTINCT FROM (OLD.company_id, OLD.item_id)
       OR NEW.current_review_revision <> OLD.current_review_revision + 1 THEN
        RAISE EXCEPTION 'review head must advance by one without changing identity';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER item_heads_advance BEFORE INSERT OR UPDATE OR DELETE ON zeoerp_item_heads
    FOR EACH ROW EXECUTE FUNCTION zeoerp_advance_head();

CREATE TABLE public.zeoerp_evidence_links (
    company_id text NOT NULL,
    item_id text NOT NULL,
    review_revision integer NOT NULL,
    document_id text NOT NULL,
    document_version integer NOT NULL,
    role text NOT NULL CHECK (role IN ('primary', 'supporting')),
    PRIMARY KEY (company_id, item_id, review_revision, document_id, document_version),
    FOREIGN KEY (company_id, item_id, review_revision) REFERENCES zeoerp_review_versions
        DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (company_id, document_id, document_version) REFERENCES zeoerp_original_versions
);
CREATE UNIQUE INDEX zeoerp_one_primary_per_review
    ON zeoerp_evidence_links(company_id, item_id, review_revision) WHERE role = 'primary';
CREATE TRIGGER evidence_links_immutable BEFORE UPDATE OR DELETE ON zeoerp_evidence_links
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE FUNCTION public.zeoerp_check_review_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE n integer; created bigint; c text; i text; r integer;
BEGIN
    c := NEW.company_id; i := NEW.item_id;
    IF TG_TABLE_NAME = 'zeoerp_review_versions' THEN r := NEW.revision;
    ELSE r := NEW.review_revision; END IF;
    SELECT creation_xid INTO STRICT created FROM zeoerp_review_versions
        WHERE company_id=c AND item_id=i AND revision=r;
    IF created <> txid_current() THEN
        RAISE EXCEPTION 'evidence cannot be appended to a committed review version';
    END IF;
    SELECT count(*) INTO n FROM zeoerp_evidence_links
        WHERE company_id=c AND item_id=i AND review_revision=r AND role='primary';
    IF n <> 1 THEN RAISE EXCEPTION 'review requires exactly one primary original'; END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER review_evidence_complete AFTER INSERT ON zeoerp_review_versions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zeoerp_check_review_evidence();
CREATE CONSTRAINT TRIGGER evidence_same_transaction AFTER INSERT ON zeoerp_evidence_links
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zeoerp_check_review_evidence();

CREATE TABLE public.zeoerp_catalogue_decisions (
    company_id text NOT NULL,
    decision_id text NOT NULL,
    item_id text NOT NULL,
    review_revision integer NOT NULL,
    principal_ref text NOT NULL CHECK (length(principal_ref) > 0),
    authority_ref text NOT NULL CHECK (length(authority_ref) > 0),
    state text NOT NULL CHECK (state IN ('verified', 'unresolved', 'excluded')),
    duplicate_state text NOT NULL CHECK (duplicate_state IN
        ('not_assessed', 'suspected', 'distinct_item', 'same_item_supporting')),
    reason text NOT NULL CHECK (length(btrim(reason)) > 0),
    PRIMARY KEY (company_id, decision_id),
    FOREIGN KEY (company_id, item_id, review_revision) REFERENCES zeoerp_review_versions
);
CREATE TRIGGER catalogue_decisions_immutable BEFORE UPDATE OR DELETE ON zeoerp_catalogue_decisions
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE TABLE public.zeoerp_audit_attempts (
    company_id text NOT NULL REFERENCES zeoerp_company(company_id),
    attempt_id text NOT NULL,
    principal_ref text NOT NULL,
    action text NOT NULL,
    target_ref text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('committed', 'refused', 'failed', 'ambiguous')),
    reason_ref text NOT NULL CHECK (length(reason_ref) > 0),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, attempt_id)
);
CREATE TRIGGER audit_attempts_immutable BEFORE UPDATE OR DELETE ON zeoerp_audit_attempts
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();


-- Resolutions never rewrite the original outcome or make a used nonce reusable.
CREATE TABLE public.zeoerp_effect_resolutions (
    company_id text NOT NULL,
    admitted_issuer text NOT NULL,
    nonce text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    previous_revision integer,
    disposition text NOT NULL CHECK (disposition IN
        ('resolved_committed', 'resolved_failed', 'still_ambiguous')),
    principal_ref text NOT NULL CHECK (length(principal_ref) > 0),
    authority_ref text NOT NULL CHECK (length(authority_ref) > 0),
    reason_ref text NOT NULL CHECK (length(reason_ref) > 0),
    PRIMARY KEY (company_id, admitted_issuer, nonce, revision),
    FOREIGN KEY (company_id, admitted_issuer, nonce) REFERENCES zeoerp_effect_outcomes,
    CHECK ((revision = 1 AND previous_revision IS NULL) OR
           (revision > 1 AND previous_revision IS NOT NULL AND previous_revision = revision - 1)),
    FOREIGN KEY (company_id, admitted_issuer, nonce, previous_revision)
        REFERENCES zeoerp_effect_resolutions DEFERRABLE INITIALLY DEFERRED
);
CREATE TRIGGER effect_resolutions_immutable BEFORE UPDATE OR DELETE ON zeoerp_effect_resolutions
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();

CREATE FUNCTION public.zeoerp_check_current_review() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE head integer; latest integer;
BEGIN
    SELECT current_review_revision INTO STRICT head FROM zeoerp_item_heads
        WHERE company_id=NEW.company_id AND item_id=NEW.item_id;
    SELECT max(revision) INTO latest FROM zeoerp_review_versions
        WHERE company_id=NEW.company_id AND item_id=NEW.item_id;
    IF head IS DISTINCT FROM latest THEN
        RAISE EXCEPTION USING ERRCODE='Z1002', MESSAGE='review head must equal latest review at commit';
    END IF;
    RETURN NULL;
END $$;
-- Check final transaction state: several ordered corrections in one transaction
-- may legitimately leave the head at their maximum, never at an older revision.
CREATE CONSTRAINT TRIGGER review_head_current AFTER INSERT ON zeoerp_review_versions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zeoerp_check_current_review();
CREATE CONSTRAINT TRIGGER item_head_current AFTER INSERT OR UPDATE ON zeoerp_item_heads
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zeoerp_check_current_review();

-- M1: statement-level TRUNCATE is a distinct operation from row DELETE.
CREATE TRIGGER zeoerp_schema_history_no_truncate BEFORE TRUNCATE ON zeoerp_schema_history
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_company_no_truncate BEFORE TRUNCATE ON zeoerp_company
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_original_versions_no_truncate BEFORE TRUNCATE ON zeoerp_original_versions
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_business_operations_no_truncate BEFORE TRUNCATE ON zeoerp_business_operations
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_effect_claims_no_truncate BEFORE TRUNCATE ON zeoerp_effect_claims
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_effect_outcomes_no_truncate BEFORE TRUNCATE ON zeoerp_effect_outcomes
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_submission_attempts_no_truncate BEFORE TRUNCATE ON zeoerp_submission_attempts
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_field_proposals_no_truncate BEFORE TRUNCATE ON zeoerp_field_proposals
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_review_versions_no_truncate BEFORE TRUNCATE ON zeoerp_review_versions
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_item_heads_no_truncate BEFORE TRUNCATE ON zeoerp_item_heads
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_evidence_links_no_truncate BEFORE TRUNCATE ON zeoerp_evidence_links
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_catalogue_decisions_no_truncate BEFORE TRUNCATE ON zeoerp_catalogue_decisions
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_audit_attempts_no_truncate BEFORE TRUNCATE ON zeoerp_audit_attempts
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER zeoerp_effect_resolutions_no_truncate BEFORE TRUNCATE ON zeoerp_effect_resolutions
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();

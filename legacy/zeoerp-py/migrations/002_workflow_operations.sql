-- sow: zeoerp-SOW-02
-- Forward-only workflow state, after the pinned initial schema.
SET LOCAL search_path = pg_catalog, public;
SET LOCAL client_encoding = 'UTF8';

CREATE TABLE public.zeoerp_business_results (
    company_id text NOT NULL,
    operation_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('committed','refused','failed','ambiguous')),
    result_bytes bytea,
    result_sha256 text CHECK (result_sha256 ~ '^[0-9a-f]{64}$'),
    reason_ref text NOT NULL,
    PRIMARY KEY (company_id,operation_id),
    FOREIGN KEY (company_id,operation_id) REFERENCES zeoerp_business_operations,
    CHECK ((result_bytes IS NULL) = (result_sha256 IS NULL)),
    CHECK (status <> 'committed' OR result_bytes IS NOT NULL)
);
CREATE TRIGGER business_results_immutable BEFORE UPDATE OR DELETE ON zeoerp_business_results
    FOR EACH ROW EXECUTE FUNCTION zeoerp_immutable();
CREATE TRIGGER business_results_no_truncate BEFORE TRUNCATE ON zeoerp_business_results
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();

ALTER TABLE zeoerp_effect_claims ADD COLUMN expires_at timestamptz;
ALTER TABLE zeoerp_effect_claims ADD COLUMN runtime_attempt_ref text;
ALTER TABLE zeoerp_effect_claims ADD COLUMN runtime_binding_ref text;
CREATE FUNCTION public.zeoerp_effect_expiry() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE result_state text;
BEGIN
    SELECT outcome INTO STRICT result_state FROM zeoerp_effect_outcomes
        WHERE company_id=NEW.company_id AND admitted_issuer=NEW.admitted_issuer AND nonce=NEW.nonce;
    IF NEW.expires_at IS NULL OR NEW.runtime_attempt_ref IS NULL OR NEW.runtime_binding_ref IS NULL
       OR (result_state='committed' AND NEW.expires_at <= clock_timestamp()) THEN
        RAISE EXCEPTION USING ERRCODE='Z2001', MESSAGE='effect authority expired before commit';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER effect_authority_current AFTER INSERT ON zeoerp_effect_claims
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zeoerp_effect_expiry();


-- sow: zeoerp-SOW-02
-- Independent catalogue decisions remain bound to one exact review revision.
SET LOCAL search_path = pg_catalog, public;
ALTER TABLE zeoerp_catalogue_decisions ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision>0);
ALTER TABLE zeoerp_catalogue_decisions ADD CONSTRAINT catalogue_version_unique
    UNIQUE (company_id,item_id,review_revision,revision);
ALTER TABLE zeoerp_catalogue_decisions ADD CONSTRAINT catalogue_head_target_unique
    UNIQUE (company_id,item_id,review_revision,revision,decision_id);
CREATE TABLE public.zeoerp_catalogue_heads (
    company_id text NOT NULL,
    item_id text NOT NULL,
    review_revision integer NOT NULL,
    current_revision integer NOT NULL CHECK (current_revision>0),
    decision_id text NOT NULL,
    PRIMARY KEY (company_id,item_id,review_revision),
    FOREIGN KEY (company_id,item_id,review_revision,current_revision,decision_id)
        REFERENCES zeoerp_catalogue_decisions(company_id,item_id,review_revision,revision,decision_id)
        DEFERRABLE INITIALLY DEFERRED
);
CREATE FUNCTION public.zeoerp_advance_catalogue() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'catalogue history cannot be deleted';
    ELSIF TG_OP='INSERT' THEN
        IF NEW.current_revision<>1 THEN RAISE EXCEPTION 'catalogue starts at revision one'; END IF;
    ELSIF (NEW.company_id,NEW.item_id,NEW.review_revision) IS DISTINCT FROM
          (OLD.company_id,OLD.item_id,OLD.review_revision) OR NEW.current_revision<>OLD.current_revision+1 THEN
        RAISE EXCEPTION 'catalogue head must advance once without changing review identity';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER catalogue_heads_advance BEFORE INSERT OR UPDATE OR DELETE ON zeoerp_catalogue_heads
    FOR EACH ROW EXECUTE FUNCTION zeoerp_advance_catalogue();
CREATE TRIGGER catalogue_heads_no_truncate BEFORE TRUNCATE ON zeoerp_catalogue_heads
    FOR EACH STATEMENT EXECUTE FUNCTION zeoerp_immutable();
CREATE FUNCTION public.zeoerp_current_catalogue() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE head integer; latest integer;
BEGIN
    SELECT current_revision INTO STRICT head FROM zeoerp_catalogue_heads
        WHERE company_id=NEW.company_id AND item_id=NEW.item_id AND review_revision=NEW.review_revision;
    SELECT max(revision) INTO latest FROM zeoerp_catalogue_decisions
        WHERE company_id=NEW.company_id AND item_id=NEW.item_id AND review_revision=NEW.review_revision;
    IF head IS DISTINCT FROM latest THEN
        RAISE EXCEPTION USING ERRCODE='Z3001', MESSAGE='catalogue head must equal latest decision';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER catalogue_current_decision AFTER INSERT ON zeoerp_catalogue_decisions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zeoerp_current_catalogue();
CREATE CONSTRAINT TRIGGER catalogue_current_head AFTER INSERT OR UPDATE ON zeoerp_catalogue_heads
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zeoerp_current_catalogue();

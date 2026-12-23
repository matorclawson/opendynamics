-- Partial candidate for the predecessor expense reference; not a production migration.
-- Existing reviews must be audited before application; this trigger only guards new rows.
CREATE TRIGGER expense_review_unique_json_keys BEFORE INSERT ON expense_review
WHEN EXISTS (
    SELECT 1 FROM json_tree(NEW.payload)
    WHERE typeof(key) = 'text'
    GROUP BY parent, key
    HAVING count(*) > 1
)
BEGIN SELECT RAISE(ABORT, 'review JSON contains duplicate object keys'); END;

-- The billing plan a turn ran on ("meta-free" etc.). Stored so a turn saved before its model had a
-- price can be re-priced later without losing whether it was free (shadow) or billed.
ALTER TABLE turns ADD COLUMN plan TEXT;

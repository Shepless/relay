export default `
ALTER TABLE settings ADD COLUMN standards_rev INTEGER NOT NULL DEFAULT 0 CHECK (standards_rev >= 0);

CREATE TABLE engineering_standards (
  position INTEGER PRIMARY KEY CHECK (position >= 0),
  do_text TEXT NOT NULL CHECK (
    length(trim(do_text, char(9, 10, 11, 12, 13, 32))) > 0 AND octet_length(do_text) <= 1024
    AND instr(do_text, char(10)) = 0 AND instr(do_text, char(13)) = 0
  ),
  dont_text TEXT NOT NULL CHECK (
    length(trim(dont_text, char(9, 10, 11, 12, 13, 32))) > 0 AND octet_length(dont_text) <= 1024
    AND instr(dont_text, char(10)) = 0 AND instr(dont_text, char(13)) = 0
  )
) STRICT;

INSERT INTO engineering_standards (position, do_text, dont_text) VALUES
  (0, 'Keep one source for each fact.', 'Store the same fact twice.'),
  (1, 'Use public interfaces.', 'Reach into module internals.'),
  (2, 'Reuse existing helpers.', 'Copy logic between features.'),
  (3, 'Remove unused files and exports.', 'Leave dead code behind.'),
  (4, 'Page results at the source.', 'Load all rows to count them.');
`;

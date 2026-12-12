// project.db 026: a slice in flight spends repairs from two independent budgets, `check_repairs` (a failed check or
// build) and `review_repairs` (a reviewer's findings), and remembers the `repair_lane` of the repair last scheduled so a
// failing repair draws on its own lane. Existing rows start at 0 / NULL (nothing spent). No new index: read by slice id.
// Forward-only: never edited.
export default `
ALTER TABLE pipeline_runtime ADD COLUMN check_repairs INTEGER NOT NULL DEFAULT 0 CHECK (check_repairs >= 0);
ALTER TABLE pipeline_runtime ADD COLUMN review_repairs INTEGER NOT NULL DEFAULT 0 CHECK (review_repairs >= 0);
ALTER TABLE pipeline_runtime ADD COLUMN repair_lane TEXT CHECK (repair_lane IN ('check', 'review'));
`;

// project.db 043: the newest slice the next train would carry, found by index alone however many newer ones cannot ship.
//   - `slices.on_own_branch` is 1 while a slice sits on its own milestone's branch, waiting for that branch to land. An
//     index cannot look at another table, so SQL triggers keep it for every writer of the three columns it follows; a
//     later rebuild of `slices` or `milestones` must create them again.
//   - `slices_unpinned_landed` seeks the newest slice landed on a given branch, or on none recorded;
//     `slices_unpinned_apart` the newest not on its own milestone's branch, for a project that names no target branch.
// Forward-only: never edited.
const OWN_BRANCH = `EXISTS (SELECT 1 FROM milestones AS m WHERE m.id = slices.milestone_id AND m.branch_name = slices.landed_branch)`;
const UNPINNED = "state = 'completed' AND release_id IS NULL AND (pr_state IS NULL OR pr_state = 'merged')";

export default `
ALTER TABLE slices ADD COLUMN on_own_branch INTEGER NOT NULL DEFAULT 0 CHECK (on_own_branch IN (0, 1));
UPDATE slices SET on_own_branch = 1 WHERE landed_branch IS NOT NULL AND ${OWN_BRANCH};
CREATE TRIGGER slices_added_own_branch AFTER INSERT ON slices WHEN NEW.landed_branch IS NOT NULL BEGIN
  UPDATE slices SET on_own_branch = ${OWN_BRANCH} WHERE id = NEW.id;
END;
CREATE TRIGGER slices_own_branch AFTER UPDATE OF landed_branch, milestone_id ON slices
  WHEN NEW.landed_branch IS NOT OLD.landed_branch OR NEW.milestone_id IS NOT OLD.milestone_id BEGIN
  UPDATE slices SET on_own_branch = ${OWN_BRANCH} WHERE id = NEW.id;
END;
CREATE TRIGGER milestones_own_branch AFTER UPDATE OF branch_name ON milestones WHEN NEW.branch_name IS NOT OLD.branch_name BEGIN
  UPDATE slices SET on_own_branch = ${OWN_BRANCH} WHERE milestone_id = NEW.id AND landed_branch IS NOT NULL;
END;

CREATE INDEX slices_unpinned_landed ON slices (landed_branch, completed_at DESC, id DESC) WHERE ${UNPINNED};
CREATE INDEX slices_unpinned_apart ON slices (on_own_branch, completed_at DESC, id DESC) WHERE ${UNPINNED};
`;

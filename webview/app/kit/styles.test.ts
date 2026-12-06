import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = path.resolve(__dirname, '..', '..', '..', '..', '..');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { styleFiles } = require(path.join(root, 'scripts', 'app-styles.cjs')) as { styleFiles(root: string): { theme: string; screens: string[]; kit: string[] } };

suite('styleFiles: the stylesheets that make up app.css', () => {
  test('for the project as it is: theme.css, [app.css, styles/01-… to 22-…, efficiency/efficiency.css, efficiency/reports.css, efficiency/sliceUsage.css, efficiency/trends.css, roadmap/decisions.css, roadmap/investigation.css, roadmap/milestoneItems.css, roadmap/milestoneList.css, roadmap/roadmapPage.css], [kit/kit.css, kit/styles/01-… to 22-…, kit/kind.css, kit/listDetail.css]', () => {
    const app = path.join(root, 'webview', 'app');
    const screenParts = ['01-questions-composer-board.css', '02-cockpit-work-changes.css', '03-agent-editor-chat-flow.css', '04-knowledge-plan.css', '05-graphs.css', '06-chat-sent-and-back.css', '07-events-map-attachments.css', '08-viewer-status.css', '09-chat-board-command-bar.css', '10-team-map-git-roadmap.css', '11-full-layout-rail-list.css', '12-selected-context-panes.css', '13-slice-item-chat-look.css', '14-git-evidence-review.css', '15-steps-checks-plan.css', '16-product-logs.css', '17-add-project-terminal.css', '18-uploads-shell-rail.css', '19-header-canvas-dock.css', '20-sheets-milestone-agents.css', '21-global-settings.css', '22-project-settings.css'];
    const parts = ['01-panel-box-row.css', '02-chip-tabs-field-table.css', '03-button-file.css', '04-pane-bar-menu.css', '05-card-dialog-settings.css', '06-changes-board.css', '07-slideover-project.css', '08-lead-conversation.css', '09-home.css', '10-project-switcher.css', '11-chat.css', '12-chat-answer.css', '13-chat-questions.css', '14-composer.css', '15-lists-files.css', '16-file-viewer.css', '17-chat-options.css', '18-activity.css', '19-question-drawer.css', '20-reply-add-project.css', '21-now-timeline.css', '22-shared-phone.css'];
    assert.deepEqual(styleFiles(root), { theme: path.join(app, 'theme.css'), screens: [path.join(app, 'app.css'), ...screenParts.map((name) => path.join(app, 'styles', name)), path.join(app, 'efficiency', 'efficiency.css'), path.join(app, 'efficiency', 'reports.css'), path.join(app, 'efficiency', 'sliceUsage.css'), path.join(app, 'efficiency', 'trends.css'), path.join(app, 'roadmap', 'decisions.css'), path.join(app, 'roadmap', 'investigation.css'), path.join(app, 'roadmap', 'milestoneItems.css'), path.join(app, 'roadmap', 'milestoneList.css'), path.join(app, 'roadmap', 'roadmapPage.css')], kit: [path.join(app, 'kit', 'kit.css'), ...parts.map((name) => path.join(app, 'kit', 'styles', name)), path.join(app, 'kit', 'kind.css'), path.join(app, 'kit', 'listDetail.css')] });
  });

  test('a .css added under kit/ follows kit.css and any other follows app.css, each group in name order', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styles-'));
    try {
      const app = path.join(dir, 'webview', 'app');
      for (const file of ['theme.css', 'app.css', 'kit/kit.css', 'kit/b.css', 'kit/a.css', 'zeta/z.css', 'alpha/a.css', 'kit/note.txt']) {
        fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
        fs.writeFileSync(path.join(app, file), '');
      }
      const found = styleFiles(dir);
      const rel = (list: string[]) => list.map((file) => path.relative(app, file).split(path.sep).join('/'));
      assert.deepEqual(rel(found.screens), ['app.css', 'alpha/a.css', 'zeta/z.css']);
      assert.deepEqual(rel(found.kit), ['kit/kit.css', 'kit/a.css', 'kit/b.css']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the kit\'s parts under kit/styles/ follow kit.css in name order, before any other .css under kit/', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styles-'));
    try {
      const app = path.join(dir, 'webview', 'app');
      for (const file of ['theme.css', 'app.css', 'kit/kit.css', 'kit/a.css', 'kit/z.css', 'kit/styles/02-b.css', 'kit/styles/01-z.css', 'kit/styles/10-a.css', 'kit/styles/note.txt']) {
        fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
        fs.writeFileSync(path.join(app, file), '');
      }
      const rel = (list: string[]) => list.map((file) => path.relative(app, file).split(path.sep).join('/'));
      assert.deepEqual(rel(styleFiles(dir).kit), ['kit/kit.css', 'kit/styles/01-z.css', 'kit/styles/02-b.css', 'kit/styles/10-a.css', 'kit/a.css', 'kit/z.css']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

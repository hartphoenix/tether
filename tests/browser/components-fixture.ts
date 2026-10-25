import '../../src/web/annotations-ui.css';
import '../../src/web/selection-ui.css';
import '../../src/web/chrome.css';
import '../../src/web/style.css';
import '../../src/web/themes.css';
import '../../src/web/theme-maker.css';
import '../../src/web/thread-layout.css';
import { applyDesign } from '../../src/web/themes';
import { openAgentMenu } from '../../src/web/agent-menu';
import { renderRelaunchNotice } from '../../src/web/relaunch-notice';
import { componentMotion, smoothScroll } from '../../src/web/motion';
import type { ThemeDesign } from '../../src/shared/themes';

Object.assign(window, {
  fixture: {
    theme(design: ThemeDesign) { applyDesign(document.querySelector<HTMLElement>('#editor')!, design.base, design); },
    menu() { openAgentMenu({ x: 80, y: 480, rename() {}, async takeover() {}, async add() {}, notice() {} }); },
    dialog() { renderRelaunchNotice(document.querySelector('#notice')!, 'Placement unavailable. In cmux, run: `tether host connect cmux`'); },
    motion() { return componentMotion(document.body, 'drawer'); },
    scroll() { const node = document.querySelector<HTMLElement>('#scroll')!; return smoothScroll(node, 700); },
  },
});

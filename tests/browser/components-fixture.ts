import '../../src/web/annotations-ui.css';
import '../../src/web/selection-ui.css';
import '../../src/web/chrome.css';
import '../../src/web/style.css';
import '../../src/web/themes.css';
import '../../src/web/theme-maker.css';
import '../../src/web/thread-layout.css';
import { applyDesign } from '../../src/web/themes';
import { createAnnotationUi } from '../../src/web/annotations-ui';
import { openAgentMenu } from '../../src/web/agent-menu';
import { renderRelaunchNotice } from '../../src/web/relaunch-notice';
import { componentMotion, smoothScroll } from '../../src/web/motion';
import type { ThemeDesign } from '../../src/shared/themes';

Object.assign(window, {
  fixture: {
    pendingControls(topbarMarkup: string) {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:-10000px;top:0;width:300px;height:600px';
      host.innerHTML = topbarMarkup;
      document.body.append(host);
      const count = host.querySelector<HTMLElement>('#pending-count')!;
      const annotations = createAnnotationUi({ root: host, onPendingCountChange(value) {
        count.textContent = String(value); count.hidden = value === 0;
      } });
      annotations.setRailOpen(true);
      const snapshot = () => [count, host.querySelector<HTMLElement>('.wm-pending-badge')!].map(node => {
        const rect = node.getBoundingClientRect();
        return { hidden: node.hidden, display: getComputedStyle(node).display, boxes: node.getClientRects().length, width: rect.width, height: rect.height };
      });
      const empty = snapshot();
      annotations.setState({ threads: [{ id: 'pending', actor: 'assistant', body: 'Please review', anchor: { exact: 'Passage', prefix: '', suffix: '', projectionStart: 0, projectionEnd: 7, bodyRevision: 'sha256:' + '0'.repeat(64) }, createdAt: '2026-10-25T00:00:00Z' }] });
      const pending = snapshot();
      annotations.setState({ threads: [] });
      const cleared = snapshot();
      annotations.destroy(); host.remove();
      return { empty, pending, cleared };
    },
    theme(design: ThemeDesign) { applyDesign(document.querySelector<HTMLElement>('#editor')!, design.base, design); },
    menu() { openAgentMenu({ x: 80, y: 480, rename() {}, async takeover() {}, async add() {}, notice() {} }); },
    dialog() { renderRelaunchNotice(document.querySelector('#notice')!, 'Placement unavailable. In cmux, run: `tether host connect cmux`'); },
    motion() { return componentMotion(document.body, 'drawer'); },
    scroll() { const node = document.querySelector<HTMLElement>('#scroll')!; return smoothScroll(node, 700); },
  },
});

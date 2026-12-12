import { createOrcaBridge } from './bridge.js';
import { mountPanelToDom } from './panel.js';

const root = document.getElementById('team-chat-root');
if (root) {
  const bridge = createOrcaBridge(globalThis.orca);
  const mounted = mountPanelToDom({ root, bridge, doc: document });
  globalThis.addEventListener?.('pagehide', () => {
    mounted.destroy();
  });
}

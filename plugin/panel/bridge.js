/**
 * Adapter isolating Orca HTML frame globals (`window.orca`) behind a tiny bridge seam.
 */

function toUnsubscribe(disposable) {
  if (typeof disposable === 'function') return disposable;
  if (disposable && typeof disposable.dispose === 'function') {
    return () => disposable.dispose();
  }
  return () => {};
}

export function createOrcaBridge(orcaApi) {
  return {
    async request(name, input = {}, options = undefined) {
      if (!orcaApi || !orcaApi.plugin || typeof orcaApi.plugin.request !== 'function') {
        throw new Error('Orca plugin bridge (window.orca.plugin.request) is unavailable.');
      }
      if (options !== undefined) {
        return await orcaApi.plugin.request(name, input, options);
      }
      return await orcaApi.plugin.request(name, input);
    },

    onState(listener) {
      if (!orcaApi || !orcaApi.plugin || typeof orcaApi.plugin.on !== 'function') {
        return () => {};
      }
      return toUnsubscribe(orcaApi.plugin.on('chat.state', listener));
    },

    onTheme(listener) {
      if (!orcaApi || typeof orcaApi.on !== 'function') {
        return () => {};
      }
      return toUnsubscribe(orcaApi.on('theme', listener));
    },
  };
}

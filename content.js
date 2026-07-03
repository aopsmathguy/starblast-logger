(() => {
  const SOURCE = 'starblast-combat-logger';

  // inject.js runs in the page's MAIN world (see manifest) so it can read the
  // game's module-private objects. This content.js stays in the isolated
  // world and only bridges window.postMessage events from inject.js to the
  // background service worker.

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE) return;

    if (data.type === 'sample') {
      chrome.runtime.sendMessage({ type: 'sample', payload: data.payload }).catch?.(() => {});
    } else if (data.type === 'status') {
      console.log('[Starblast Combat Logger][status]', data.payload);
      chrome.runtime.sendMessage({ type: 'status', payload: data.payload }).catch?.(() => {});
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'clear-page-log') {
      window.postMessage({ source: SOURCE, type: 'clear-page-log' }, '*');
    }
  });
})();

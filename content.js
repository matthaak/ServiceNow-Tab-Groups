/**
 * ServiceNow session detection: notifies background when g_user_date_format exists (session established).
 * Runs in isolated world; injects a script into the page to read the global.
 * Runs in all frames so we catch session in iframes (ServiceNow UI often uses iframes).
 */
(function () {
  function injectChecker() {
    const script = document.createElement('script');
    script.textContent = [
      '(function() {',
      '  var sent = false;',
      '  function hasSession() {',
      '    try { return typeof window.g_user_date_format !== "undefined"; } catch (e) { return false; }',
      '  }',
      '  function hasSessionTop() {',
      '    try { return window !== window.top && typeof window.top.g_user_date_format !== "undefined"; } catch (e) { return false; }',
      '  }',
      '  function check() {',
      '    if (sent) return;',
      '    if (hasSession() || hasSessionTop()) {',
      '      sent = true;',
      '      window.postMessage({ type: "SNOW_SESSION_READY" }, "*");',
      '    }',
      '  }',
      '  if (!check()) setInterval(check, 400);',
      '})();'
    ].join('\n');
    (document.head || document.documentElement).appendChild(script);
    script.remove();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectChecker);
  } else {
    injectChecker();
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window || !event.data || event.data.type !== 'SNOW_SESSION_READY') return;
    chrome.runtime.sendMessage({ type: 'sessionEstablished', url: window.location.href });
  });

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg.type !== 'injectCtrlOptionA') return;
    if (window !== window.top) return;
    var script = document.createElement('script');
    script.textContent = [
      '(function(){',
      '  var el = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;',
      '  if (!el) return;',
      '  var opts = { key: "a", code: "KeyA", keyCode: 65, ctrlKey: true, altKey: true, bubbles: true };',
      '  el.dispatchEvent(new KeyboardEvent("keydown", opts));',
      '  el.dispatchEvent(new KeyboardEvent("keypress", opts));',
      '  el.dispatchEvent(new KeyboardEvent("keyup", opts));',
      '})();'
    ].join('');
    (document.body || document.documentElement).appendChild(script);
    script.remove();
  });
})();

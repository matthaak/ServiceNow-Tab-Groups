(function openAllMenuAndFocusFilter() {
    function findInTree(root, pred) {
      if (!root) return null;
      if (pred(root)) return root;
      if (root.shadowRoot) {
        var r = findInTree(root.shadowRoot, pred);
        if (r) return r;
      }
      for (var i = 0; i < (root.children || []).length; i++) {
        var r2 = findInTree(root.children[i], pred);
        if (r2) return r2;
      }
      return null;
    }
  
    function isAllMenuItem(el) {
      return el.getAttribute && el.getAttribute("role") === "menuitem" &&
        el.textContent && el.textContent.trim() === "All";
    }
  
    function waitFor(ms, step, find) {
      ms = ms || 3000;
      step = step || 50;
      var deadline = Date.now() + ms;
      return new Promise(function (resolve) {
        function tick() {
          var el = find();
          if (el) { resolve(el); return; }
          if (Date.now() >= deadline) { resolve(null); return; }
          setTimeout(tick, step);
        }
        tick();
      });
    }
  
    function waitForFilter(ms, step) {
      return waitFor(ms || 1500, step || 50, function () {
        return findInTree(document.body, function (el) {
          return el.tagName === "INPUT" && (el.placeholder === "Filter" || ((el.getAttribute("aria-label") || "").indexOf("filter") !== -1));
        });
      });
    }
  
    var root = document.body || document.documentElement;
    waitFor(5000, 80, function () {
      return root ? findInTree(root, isAllMenuItem) : null;
    }).then(function (allMenuItem) {
      if (!allMenuItem) {
        console.warn("[openAllMenu] All menu item not found within 5s (running in frame with origin " + (window.location.origin || "?") + ").");
        return;
      }
      allMenuItem.click();
  
      waitForFilter(1500, 50).then(function (filter) {
        if (!filter) {
          console.warn("[openAllMenu] Filter input did not appear in time.");
          return;
        }
        filter.focus({ preventScroll: false });
        filter.click();
      });
    });
  })();
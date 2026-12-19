(function () {
  try {
    var stored = localStorage.getItem("mailvault-theme");
    var choice = stored === "graphite" || stored === "paper" || stored === "system" ? stored : "system";
    var prefersLight = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
    var applied = choice === "system" ? (prefersLight ? "paper" : "graphite") : choice;
    document.documentElement.dataset.theme = applied;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", applied === "paper" ? "#f6f7f5" : "#090b0f");
  } catch (e) {
    // Private browsing or blocked storage; CSS @media handles system preference.
  }
})();

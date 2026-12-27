(function () {
  // Light pop is the primary theme: only an explicit choice (or "system" on a dark device)
  // switches to the night palette.
  try {
    var stored = localStorage.getItem("mailvault-theme");
    var choice = stored === "graphite" || stored === "paper" || stored === "system" ? stored : "paper";
    var prefersLight = !window.matchMedia || !window.matchMedia("(prefers-color-scheme: dark)").matches;
    var applied = choice === "system" ? (prefersLight ? "paper" : "graphite") : choice;
    document.documentElement.dataset.theme = applied;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", applied === "paper" ? "#fff8ec" : "#17150f");
  } catch (e) {
    // Private browsing or blocked storage: tokens.css defaults to light pop.
  }
})();

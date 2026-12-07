(function () {
  try {
    var raw = localStorage.getItem("ccd.prefs");
    if (!raw) return;
    var prefs = JSON.parse(raw);
    var theme = prefs && prefs.theme;
    if (theme === "washi" || theme === "coolvibe" || theme === "editorial" || theme === "dark") {
      document.documentElement.dataset.theme = theme;
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) {
        var colors = { washi: "#faf6f0", coolvibe: "#eef7f9", editorial: "#f6f1e8", dark: "#0f141d" };
        meta.setAttribute("content", colors[theme]);
      }
    }
  } catch (e) {}
})();

// Applies the saved theme before first paint. External file: the CSP allows no inline script.
(function () {
  var pref = "system";
  try {
    pref = localStorage.getItem("viewport.console.theme") || "system";
  } catch (e) {}
  var dark = pref === "dark" || (pref === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();

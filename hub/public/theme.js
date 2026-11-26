// Runs before first paint. The design system's tokens switch on
// [data-theme]; this follows the device setting unless the viewer picked
// light or dark on this browser (Theme in the bar).
(() => {
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => {
    let chosen = null;
    try { chosen = localStorage.getItem("theme"); } catch { /* storage blocked */ }
    document.documentElement.dataset.theme = chosen === "light" || chosen === "dark" ? chosen : dark.matches ? "dark" : "light";
  };
  apply();
  dark.addEventListener("change", apply);
  window.applyTheme = apply;
})();

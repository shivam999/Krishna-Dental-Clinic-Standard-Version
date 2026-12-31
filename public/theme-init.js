/* Applies Light Clinical Teal as the first-visit default and restores any saved
   visitor theme preference before first paint to prevent a theme flash.
   Kept as an external file because the production CSP only allows scripts from 'self'. */
(function () {
  var theme = 'light';
  try {
    var saved = window.localStorage.getItem('krishna_dental_theme');
    if (saved === 'light' || saved === 'dark') {
      theme = saved;
    }
  } catch (e) {}
  var root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#075E63' : '#030303');
})();

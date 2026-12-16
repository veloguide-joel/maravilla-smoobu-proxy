// GA1: Google Analytics 4 on the live booking pages only (property micasadirect.com, G-LVSJYYGWCX). Nothing loads on TEST hosts.
// page_location is sent without the "#..." part, so a booking reference in the manage link never reaches Google.
(function () {
  if (location.hostname !== "book.micasadirect.com") return;
  var s = document.createElement("script");
  s.async = true;
  s.src = "https://www.googletagmanager.com/gtag/js?id=G-LVSJYYGWCX";
  document.head.appendChild(s);
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };
  window.gtag("js", new Date());
  window.gtag("config", "G-LVSJYYGWCX", { page_location: location.origin + location.pathname + location.search });
})();

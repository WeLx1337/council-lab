(() => {
  let savedLanguage = "";
  try {
    savedLanguage = localStorage.getItem("cl_lang") || localStorage.getItem("hc_lang") || "";
  } catch {
    // Browser language remains available when storage is disabled.
  }

  const preferences = Array.isArray(navigator.languages) && navigator.languages.length
    ? navigator.languages
    : [navigator.language || ""];
  const detectedLanguage = preferences
    .map((language) => String(language).toLowerCase().split("-")[0])
    .find((language) => language === "en" || language === "ar");
  const language = savedLanguage === "en" || savedLanguage === "ar"
    ? savedLanguage
    : detectedLanguage || "en";

  document.documentElement.lang = language;
  document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
})();

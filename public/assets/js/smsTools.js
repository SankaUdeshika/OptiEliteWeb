// Shared SMS helpers – used by the browser (window.SMSTools) AND the server (require)
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SMSTools = factory();
})(typeof self !== "undefined" ? self : this, function () {
  // GSM 7-bit basic character set (same list as the Java SMSCalculator)
  const GSM_BASIC =
    "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
    "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
  // GSM extension table: these are still 7-bit, but each one uses 2 characters
  const GSM_EXT = "^{}\\[~]|€";

  function calculate(message) {
    const text = String(message === undefined || message === null ? "" : message);

    let weighted = 0;
    let gsm = true;
    for (const ch of text) {
      if (GSM_BASIC.includes(ch)) weighted += 1;
      else if (GSM_EXT.includes(ch)) weighted += 2;
      else { gsm = false; break; }
    }

    const length = gsm ? weighted : text.length; // UCS-2 counts UTF-16 units
    const singleLimit = gsm ? 160 : 70;
    const multiLimit = gsm ? 153 : 67;

    let units, perUnit, capacity;
    if (length <= singleLimit) {
      units = 1; perUnit = singleLimit; capacity = singleLimit;
    } else {
      units = Math.ceil(length / multiLimit); perUnit = multiLimit; capacity = units * multiLimit;
    }
    return {
      units,
      characters: length,
      remaining: capacity - length,
      capacity,
      charactersPerUnit: perUnit,
      encoding: gsm ? "GSM_7BIT" : "UNICODE",
    };
  }

  // Sri Lankan mobile → "94771234567" (accepts 0771234567, 771234567, +94771234567, 94771234567)
  function normalizeMobile(raw) {
    if (raw === undefined || raw === null) return null;
    const cleaned = String(raw).trim().replace(/[\s\-()]/g, "");
    const m = cleaned.match(/^(?:\+94|94|0)?(7\d{8})$/);
    return m ? "94" + m[1] : null;
  }

  return { calculate, normalizeMobile };
});
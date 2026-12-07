// Embervale: translate player notes between Thai and English with Google Cloud Translation (game feedback board, v2.3.112).
// A note in Thai gets an English translation and a note in English a Thai one, made once and stored with the note.
// Needs GOOGLE_TRANSLATE_API_KEY (a Google Cloud API key with the Cloud Translation API enabled); without it, or if a
// call fails, notes simply show without a translation.
const axios = require("axios");

const URL = "https://translation.googleapis.com/language/translate/v2";
const THAI = /[฀-๿]/;
const LATIN = /[A-Za-z]{2,}/;

// which language the text should be translated into, or null when there is nothing to translate
function targetOf(text) {
  const t = String(text || "");
  if (THAI.test(t)) return "en";
  if (LATIN.test(t)) return "th";
  return null;
}

async function translateText(text, to) {
  const key = process.env.GOOGLE_TRANSLATE_API_KEY;
  if (!key || !to) return null;
  try {
    const { data } = await axios.post(URL, { q: text, target: to, source: to === "en" ? "th" : "en", format: "text" },
      { params: { key }, timeout: 10_000 });
    const out = data && data.data && data.data.translations && data.data.translations[0] && data.data.translations[0].translatedText;
    return out ? String(out).trim().slice(0, 1200) : null;
  } catch (e) {
    console.warn("[embervale translate]", e.response ? e.response.status : "", e.response && e.response.data && e.response.data.error ? e.response.data.error.message : e.message);
    return null;
  }
}

module.exports = { targetOf, translateText };

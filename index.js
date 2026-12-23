const axios = require("axios");
const express = require("express");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const cache = new Map();

// אישור גישה ל-Stremio מכל מכשיר (CORS)
app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    next();
});

const manifest = {
    id: "community.hebrew.ai.subs",
    version: "1.0.0",
    name: "Hebrew AI Subtitles",
    description: "תרגום כתוביות איכותי לעברית בזמן אמת",
    resources: ["subtitles"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "kitsu"]
};

// דף הבית וקובץ ההגדרות של התוסף
app.get("/", (req, res) => {
    res.send("Hebrew AI Subtitles Addon is Running!");
});

app.get("/manifest.json", (req, res) => {
    res.json(manifest);
});

// חיפוש כתוביות באנגלית והפניה לתרגום
app.get("/subtitles/:type/:id/:extra?.json", async (req, res) => {
    try {
        const { type, id, extra } = req.params;
        const cleanId = id.replace(".json", "");
        const host = "opensubtitles-v3" + ".strem.io";
        const baseSubUrl = `https://${host}/subtitles`;

        let queryUrl = `${baseSubUrl}/${type}/${cleanId}.json`;
        if (extra && extra.includes("videoHash=")) {
            queryUrl = `${baseSubUrl}/${type}/${cleanId}/${extra}.json`;
        }

        const response = await axios.get(queryUrl);
        let subs = response.data.subtitles || [];

        if (subs.length === 0 && extra) {
            const fallbackRes = await axios.get(`${baseSubUrl}/${type}/${cleanId}.json`);
            subs = fallbackRes.data.subtitles || [];
        }

        const enSub = subs.find(s => s.lang === "eng" || s.lang === "en");
        if (!enSub) return res.json({ subtitles: [] });

        const protocol = req.headers["x-forwarded-proto"] || req.protocol;
        const baseUrl = process.env.RENDER_EXTERNAL_URL || `${protocol}://${req.get("host")}`;
        const translatedUrl = `${baseUrl}/translate?url=${encodeURIComponent(enSub.url)}`;

        res.json({
            subtitles: [{
                id: "he-ai-sub",
                url: translatedUrl,
                lang: "heb"
            }]
        });
    } catch (e) {
        res.json({ subtitles: [] });
    }
});

// תרגום הכתוביות בזמן אמת לעברית
app.get("/translate", async (req, res) => {
    try {
        const subUrl = req.query.url;
        if (!subUrl) return res.status(400).send("Missing URL");

        if (cache.has(subUrl)) {
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            return res.send(cache.get(subUrl));
        }

        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey) return res.status(500).send("Missing GEMINI_API_KEY in Render");

        const ai = new GoogleGenAI({ apiKey });
        const { data: srtContent } = await axios.get(subUrl);

        const prompt = `אתה מתרגם כתוביות מקצועי לסדרות ואנימה. תרגם את קובץ ה-SRT הבא מאנגלית לעברית טבעית, זורמת ומדויקת.
חוקים מחייבים:
1. שמור על מספרי השורות וחותמות הזמן (00:00:00,000 --> 00:00:00,000) בדיוק מוחלט ללא שום שינוי.
2. התאם את התרגום להקשר, סלנג ודיבור טבעי בעברית.
3. החזר אך ורק את תוכן קובץ ה-SRT המתורגם, ללא הקדמות, הסברים או סימני קוד.

הקובץ לתרגום:
${srtContent}`;

        const response = await ai.models.generateContent({
            model: "gemini-3.8-flash",
            contents: prompt,
        });

        let translatedSrt = response.text.trim();
        translatedSrt = translatedSrt.replace(/^```srt\n?/i, "").replace(/^```\n?/i, "").replace(/\n?```$/i, "");

        cache.set(subUrl, translatedSrt);

        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.send(translatedSrt);
    } catch (error) {
        console.error("Translation error:", error);
        res.status(500).send("Error translating subtitles");
    }
});

const port = process.env.PORT || 7000;
app.listen(port, () => {
    console.log(`Addon running successfully on port ${port}`);
});

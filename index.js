const { addonBuilder, getRouter } = require("stremio-addon-sdk");
const axios = require("axios");
const express = require("express");
const { GoogleGenAI } = require("@google/genai");

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const cache = new Map();

const manifest = {
    id: "community.hebrew.ai.subs",
    version: "1.0.0",
    name: "Hebrew AI Subtitles",
    description: "תרגום כתוביות איכותי לעברית בזמן אמת",
    resources: ["subtitles"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "kitsu"]
};

const builder = new addonBuilder(manifest);

builder.defineSubtitlesHandler(async ({ type, id, extra }) => {
    try {
        const host = "opensubtitles-v3" + ".strem.io";
        const baseSubUrl = `https://${host}/subtitles`;
        let queryUrl = `${baseSubUrl}/${type}/${id}.json`;
        
        if (extra && extra.videoHash) {
            queryUrl = `${baseSubUrl}/${type}/${id}/videoHash=${extra.videoHash}.json`;
        }

        const response = await axios.get(queryUrl);
        let subs = response.data.subtitles || [];
        
        if (subs.length === 0 && extra && extra.videoHash) {
            const fallbackRes = await axios.get(`${baseSubUrl}/${type}/${id}.json`);
            subs = fallbackRes.data.subtitles || [];
        }

        const enSub = subs.find(s => s.lang === "eng" || s.lang === "en");
        if (!enSub) return { subtitles: [] };

        const baseUrl = process.env.RENDER_EXTERNAL_URL || "http://localhost:7000";
        const translatedUrl = `${baseUrl}/translate?url=${encodeURIComponent(enSub.url)}`;

        return {
            subtitles: [{
                id: "he-ai-sub",
                url: translatedUrl,
                lang: "heb"
            }]
        };
    } catch (e) {
        return { subtitles: [] };
    }
});

const app = express();

app.get("/translate", async (req, res) => {
    try {
        const subUrl = req.query.url;
        if (!subUrl) return res.status(400).send("Missing URL");

        if (cache.has(subUrl)) {
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            return res.send(cache.get(subUrl));
        }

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

app.use(getRouter(builder.getInterface()));

const port = process.env.PORT || 7000;
app.listen(port, () => {
    console.log(`Addon running on port ${port}`);
});

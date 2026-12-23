const axios = require("axios");
const express = require("express");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const cache = new Map();

app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    next();
});

const manifest = {
    id: "community.hebrew.ai.subs",
    version: "1.0.1",
    name: "Hebrew AI Subtitles",
    description: "תרגום כתוביות איכותי לעברית בזמן אמת",
    resources: ["subtitles"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "kitsu"]
};

app.get("/", (req, res) => {
    res.send("Hebrew AI Subtitles Addon is Running!");
});

app.get("/manifest.json", (req, res) => {
    res.json(manifest);
});

app.get("/subtitles/:type/:id/:extra.json", handleSubtitles);
app.get("/subtitles/:type/:id.json", handleSubtitles);

async function handleSubtitles(req, res) {
    try {
        const { type, id, extra } = req.params;
        const host = "opensubtitles-v3" + ".strem.io";
        const baseSubUrl = `https://${host}/subtitles`;

        let urlsToTry = [];
        if (extra && extra.includes("videoHash=")) {
            urlsToTry.push(`${baseSubUrl}/${type}/${id}/${extra}.json`);
        }
        urlsToTry.push(`${baseSubUrl}/${type}/${id}.json`);

        // גיבוי לאנימה: אם זו עונה 2 של בלאק קלובר, מנסה גם מספור רציף (עונה 1 פרק 170+X)
        if (id.startsWith("tt7441658:2:")) {
            const ep = parseInt(id.split(":")[2]);
            if (!isNaN(ep)) {
                urlsToTry.push(`${baseSubUrl}/${type}/tt7441658:1:${170 + ep}.json`);
            }
        }

        let enSub = null;
        for (const url of urlsToTry) {
            try {
                const response = await axios.get(url);
                const subs = response.data.subtitles || [];
                enSub = subs.find(s => s.lang === "eng" || s.lang === "en");
                if (enSub) break;
            } catch (err) {}
        }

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
}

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
            model: "gemini-3.5-flash-lite",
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

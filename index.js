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
    version: "2.1.0",
    name: "Hebrew AI Subtitles",
    description: "מאתר כתוביות מקוריות עם זמנים מדויקים ומתרגם לעברית ב-AI",
    resources: ["subtitles"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "kitsu"]
};

app.get("/", (req, res) => {
    res.send("Hebrew AI Subtitles v2.1 is Running!");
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
        if (extra) {
            urlsToTry.push(`${baseSubUrl}/${type}/${id}/${extra}.json`);
        }
        urlsToTry.push(`${baseSubUrl}/${type}/${id}.json`);

        // תמיכה במספור פרקים רציף באנימה (עונה 2 של בלאק קלובר = 170+פרק)
        if (id.startsWith("tt7441658:2:")) {
            const ep = parseInt(id.split(":")[2]);
            if (!isNaN(ep)) {
                urlsToTry.push(`${baseSubUrl}/${type}/tt7441658:1:${170 + ep}.json`);
            }
        }

        let allEnSubs = [];
        const seenUrls = new Set();

        // אוסף כתוביות מקוריות מכל המקורות האפשריים
        for (const url of urlsToTry) {
            try {
                const response = await axios.get(url, { timeout: 5000 });
                const subs = response.data.subtitles || [];
                for (const s of subs) {
                    if ((s.lang === "eng" || s.lang === "en") && !seenUrls.has(s.url)) {
                        seenUrls.add(s.url);
                        allEnSubs.push(s);
                    }
                }
            } catch (err) {}
        }

        if (allEnSubs.length === 0) return res.json({ subtitles: [] });

        const protocol = req.headers["x-forwarded-proto"] || req.protocol;
        const baseUrl = process.env.RENDER_EXTERNAL_URL || `${protocol}://${req.get("host")}`;

        // מחזיר עד 8 גרסאות כתוביות לבחירה בנגן
        const results = allEnSubs.slice(0, 8).map((sub, index) => ({
            id: `he-ai-${index + 1}`,
            url: `${baseUrl}/translate?url=${encodeURIComponent(sub.url)}`,
            lang: "heb"
        }));

        res.json({ subtitles: results });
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
        if (!apiKey) return res.status(500).send("Missing GEMINI_API_KEY");

        const { data: srtContent } = await axios.get(subUrl);
        
        // פירוק קובץ ה-SRT: שמירת חותמות הזמן בצד ושליחת הטקסט בלבד לתרגום מהיר
        const blocks = srtContent.trim().split(/\r?\n\r?\n/);
        const parsedBlocks = [];
        const linesToTranslate = [];

        blocks.forEach((block) => {
            const lines = block.split(/\r?\n/);
            if (lines.length >= 3) {
                const index = lines[0];
                const time = lines[1];
                const text = lines.slice(2).join(" | ");
                parsedBlocks.push({ index, time, textIdx: linesToTranslate.length });
                linesToTranslate.push(`${linesToTranslate.length}: ${text}`);
            }
        });

        const ai = new GoogleGenAI({ apiKey });
        const prompt = `תרגם את שורות הכתוביות הבאות מאנגלית לעברית טבעית וזורמת לסדרות ואנימה.
חוקים:
1. שמור על המספר הסידורי בתחילת כל שורה (למשל "0: ") ועל הסימן "|" אם יש שתי שורות.
2. החזר אך ורק את השורות המתורגמות באותו מבנה, ללא הקדמות או הסברים.

${linesToTranslate.join("\n")}`;

        const response = await ai.models.generateContent({
            model: "gemini-3.5-flash-lite",
            contents: prompt,
        });

        const translatedLines = response.text.trim().split(/\r?\n/);
        const translatedMap = new Map();

        translatedLines.forEach(line => {
            const match = line.match(/^(\d+):\s*(.+)$/);
            if (match) {
                translatedMap.set(parseInt(match[1]), match[2].replace(/\s*\|\s*/g, "\n"));
            }
        });

        // חיבור מחדש של העברית עם חותמות הזמן המקוריות
        const finalSrt = parsedBlocks.map(b => {
            const heText = translatedMap.get(b.textIdx) || "";
            return `${b.index}\n${b.time}\n${heText}`;
        }).join("\n\n");

        cache.set(subUrl, finalSrt);

        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.send(finalSrt);
    } catch (error) {
        console.error("Translation error:", error);
        res.status(500).send("Error translating subtitles");
    }
});

const port = process.env.PORT || 7000;
app.listen(port, () => {
    console.log(`Addon v2.1 running on port ${port}`);
});

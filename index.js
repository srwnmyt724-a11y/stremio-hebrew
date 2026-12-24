const axios = require("axios");
const express = require("express");
const crypto = require("crypto");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const cache = new Map();
const inFlight = new Map(); // תרגומים שרצים כרגע
app.disable("x-powered-by");

// אבטחה: רק מהדומיינים האלה מותר להוריד כתוביות
const ALLOWED = /(^|\.)(strem\.io|opensubtitles\.(org|com))$/;
function isAllowed(value) {
    try {
        const u = new URL(value);
        return u.protocol === "https:" && ALLOWED.test(u.hostname);
    } catch {
        return false;
    }
}

// אבטחה: הגבלת מספר התרגומים החדשים בשעה, כדי שלא ינצלו את המכסה
const MAX_PER_HOUR = 100;
let windowStart = Date.now();
let used = 0;
function underLimit() {
    if (Date.now() - windowStart > 60 * 60 * 1000) {
        windowStart = Date.now();
        used = 0;
    }
    return ++used <= MAX_PER_HOUR;
}

app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    next();
});

const logoHost = "raw.githubusercontent" + ".com";
const manifest = {
    id: "community.hebrew.ai.subs",
    version: "2.3.0",
    name: "Hebrew AI Subtitles",
    logo: `https://${logoHost}/srwnmyt724-a11y/stremio-hebrew/main/logo.png`,
    description: "מאתר כתוביות מקוריות עם זמנים מדויקים ומתרגם לעברית ב-AI",
    resources: ["subtitles"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "kitsu"]
};

app.get("/", (req, res) => {
    res.send("Hebrew AI Subtitles v2.3 is Running!");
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

// מסד נתונים (Upstash Redis). בלי שני המשתנים ב-Render התוסף עובד רק עם זיכרון
const DB_URL = process.env.UPSTASH_REDIS_REST_URL;
const DB_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

async function db(command) {
    if (!DB_URL || !DB_TOKEN) return null;
    try {
        const { data } = await axios.post(DB_URL, command, {
            headers: { Authorization: `Bearer ${DB_TOKEN}` },
            timeout: 5000
        });
        return data.result;
    } catch (err) {
        console.error("Database error:", err.message);
        return null;
    }
}

function remember(subUrl, srt) {
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    cache.set(subUrl, srt);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timeout")), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// מתרגם קבוצת שורות, ומנסה שוב רק את מה שחסר
async function translateChunk(ai, chunk, translated) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const missing = chunk.filter(l => !translated.has(l.i));
        if (missing.length === 0) return;
        if (attempt > 0) await sleep(2000 * attempt);
        try {
            const prompt = `תרגם את שורות הכתוביות הבאות מאנגלית לעברית טבעית וזורמת לסדרות ואנימה.\nחוקים:\n1. שמור על המספר הסידורי בתחילת כל שורה (למשל "0: ") ועל הסימן "|" אם יש שתי שורות.\n2. החזר אך ורק את השורות המתורגמות באותו מבנה, ללא הקדמות או הסברים.\n\n${missing.map(l => `${l.i}: ${l.text}`).join("\n")}`;
            const response = await withTimeout(ai.models.generateContent({
                model: "gemini-3.5-flash-lite",
                contents: prompt,
            }), 45000);
            for (const line of response.text.trim().split(/\r?\n/)) {
                const match = line.match(/^(\d+):\s*(.+)$/);
                if (match) translated.set(Number(match[1]), match[2]);
            }
        } catch (err) {
            console.error("Gemini error:", err.message);
        }
    }
}

async function translateFile(subUrl, apiKey) {
    const key = "he:" + crypto.createHash("sha1").update(subUrl).digest("hex");
    const saved = await db(["GET", key]);
    if (saved) {
        remember(subUrl, saved);
        return saved;
    }

    if (!underLimit()) throw Object.assign(new Error("Too many requests"), { status: 429 });

    const { data: srtContent } = await axios.get(subUrl, {
        timeout: 10000,
        maxContentLength: 1024 * 1024,
        responseType: "text",
        beforeRedirect: (options) => {
            if (!isAllowed(options.href)) throw new Error("Redirect not allowed");
        }
    });

    // חותמות הזמן נשמרות בצד, ורק הטקסט נשלח לתרגום
    const blocks = [];
    for (const block of srtContent.trim().split(/\r?\n\r?\n/)) {
        const lines = block.split(/\r?\n/);
        if (lines.length >= 3) {
            blocks.push({ i: blocks.length, index: lines[0], time: lines[1], text: lines.slice(2).join(" | ") });
        }
    }

    // קבוצות של 400 שורות, עד 3 במקביל
    const ai = new GoogleGenAI({ apiKey });
    const translated = new Map();
    const chunks = [];
    for (let i = 0; i < blocks.length; i += 400) chunks.push(blocks.slice(i, i + 400));
    for (let i = 0; i < chunks.length; i += 3) {
        await Promise.all(chunks.slice(i, i + 3).map(c => translateChunk(ai, c, translated)));
    }

    // שורה שלא תורגמה מוצגת באנגלית
    const srt = blocks.map(b =>
        `${b.index}\n${b.time}\n${(translated.get(b.i) || b.text).replace(/\s*\|\s*/g, "\n")}`
    ).join("\n\n");

    // שומרים רק תרגום מלא, כדי שתרגום חלקי ינוסה שוב בפעם הבאה
    if (blocks.length > 0 && blocks.every(b => translated.has(b.i))) {
        remember(subUrl, srt);
        await db(["SET", key, srt]);
    }
    return srt;
}

app.get("/translate", async (req, res) => {
    try {
        const subUrl = req.query.url;
        if (!subUrl) return res.status(400).send("Missing URL");
        if (!isAllowed(subUrl)) return res.status(403).send("URL not allowed");

        let srt = cache.get(subUrl);
        if (!srt) {
            const apiKey = process.env.GEMINI_API_KEY;
            if (!apiKey) return res.status(500).send("Missing GEMINI_API_KEY");

            // פרקים שונים מתורגמים במקביל. אותו קובץ מתורגם רק פעם אחת
            if (!inFlight.has(subUrl)) {
                inFlight.set(subUrl, translateFile(subUrl, apiKey).finally(() => inFlight.delete(subUrl)));
            }
            srt = await inFlight.get(subUrl);
        }

        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.send(srt);
    } catch (error) {
        console.error("Translation error:", error.message);
        res.status(error.status === 429 ? 429 : 500).send("Error translating subtitles");
    }
});

const port = process.env.PORT || 7000;
app.listen(port, () => {
    console.log(`Addon v2.3 running on port ${port}`);
});

import express from "express";
import path from "path";
import fs from "fs/promises";
import { createReadStream } from "fs";
import os from "os";
import url from "url";

const app = express();
const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

app.use(express.json({ limit: "50mb" }));
app.use(express.static(path.join(__dirname, "public")));

const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"];
const VIDEO_EXTS = [".mp4"]; // requirement: mp4 (case-insensitive)

/** Utility: normalize & validate a path pair lives inside dir (basic containment check) */
function safeJoin(dir, file) {
  const absDir = path.resolve(dir);
  const abs = path.resolve(absDir, file);
  if (!abs.startsWith(absDir + path.sep) && abs !== absDir) {
    throw new Error("Path traversal attempt");
  }
  return abs;
}

function stripExt(name) {
  const i = name.lastIndexOf(".");
  return i === -1 ? name : name.slice(0, i);
}

async function resolveCaptionPath(dir, mediaName) {
  const base = stripExt(mediaName);
  const expected = path.join(dir, base + ".txt");
  try {
    await fs.access(expected);
    return { path: expected, exists: true };
  } catch (_) {
    // Search case-insensitively for any variant like .TXT
    try {
      const entries = await fs.readdir(dir);
      const target = entries.find(e => e.toLowerCase() === (base + ".txt").toLowerCase());
      if (target) return { path: path.join(dir, target), exists: true };
    } catch (_) {}
    return { path: expected, exists: false };
  }
}

function matchesExt(name, set) {
  const lower = name.toLowerCase();
  return set.some(ext => lower.endsWith(ext));
}

/* --- Folder navigation helpers --- */
app.get("/api/home", (_req, res) => {
  res.json({ home: os.homedir() });
});

app.get("/api/nav", async (req, res) => {
  const qPath = req.query.path || os.homedir();
  try {
    const dir = path.resolve(String(qPath));
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return res.status(400).json({ error: "Not a directory" });

    const entries = await fs.readdir(dir, { withFileTypes: true });
    const dirs = entries
      .filter(d => d.isDirectory())
      .map(d => ({ name: d.name, path: path.join(dir, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    const parent = path.dirname(dir);
    res.json({ path: dir, parent: dir !== parent ? parent : null, dirs });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

/* --- List media in folder --- */
app.get("/api/list", async (req, res) => {
  const dir = path.resolve(String(req.query.dir || ""));
  const mode = String(req.query.mode || "images"); // "images" | "videos"
  const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
  const pageSize = Math.max(1, Math.min(200, parseInt(String(req.query.pageSize || "24"), 10)));

  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return res.status(400).json({ error: "Invalid directory" });

    const exts = mode === "videos" ? VIDEO_EXTS : IMAGE_EXTS;
    const all = (await fs.readdir(dir, { withFileTypes: true }))
      .filter(d => d.isFile() && matchesExt(d.name, exts))
      .map(d => d.name)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

    const total = all.length;
    const start = (page - 1) * pageSize;
    const items = all.slice(start, start + pageSize).map(name => ({ name }));
    res.json({ dir, mode, page, pageSize, total, items });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

/* --- Serve media bytes (image/video) --- */
app.get("/api/media", async (req, res) => {
  const dir = path.resolve(String(req.query.dir || ""));
  const name = String(req.query.name || "");
  try {
    const filePath = safeJoin(dir, name);
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return res.status(404).end();

    // Use streams; set basic headers
    res.setHeader("Content-Length", stat.size);
    // Content-Type will be inferred by browser; optional to set
    createReadStream(filePath).pipe(res);
  } catch (e) {
    res.status(404).end();
  }
});

/* --- Read caption --- */
app.get("/api/caption", async (req, res) => {
  const dir = path.resolve(String(req.query.dir || ""));
  const name = String(req.query.name || "");
  try {
    const { path: cpath, exists } = await resolveCaptionPath(dir, name);
    if (!exists) return res.json({ exists: false, content: "" });
    const content = await fs.readFile(cpath, "utf8");
    res.json({ exists: true, content });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

/* --- Save one caption (creates .txt if missing) --- */
app.post("/api/caption", async (req, res) => {
  const { dir, name, content } = req.body || {};
  try {
    const absDir = path.resolve(String(dir || ""));
    const mediaName = String(name || "");
    safeJoin(absDir, mediaName); // validate pairing

    const base = stripExt(mediaName);
    const target = path.join(absDir, base + ".txt"); // we always write lowercase .txt
    await fs.writeFile(target, String(content ?? ""), "utf8");
    res.json({ ok: true, path: target });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

/* --- Save all --- */
app.post("/api/saveAll", async (req, res) => {
  const { dir, items } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: "items[] required" });
  const absDir = path.resolve(String(dir || ""));
  try {
    await Promise.all(items.map(async it => {
      const mediaName = String(it.name || "");
      safeJoin(absDir, mediaName);
      const base = stripExt(mediaName);
      const target = path.join(absDir, base + ".txt");
      await fs.writeFile(target, String(it.content ?? ""), "utf8");
    }));
    res.json({ ok: true, count: items.length });
  } catch (e) {
    res.status(400).json({ error: String(e.message || e) });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Caption Pair Helper running at http://localhost:${PORT}`);
});

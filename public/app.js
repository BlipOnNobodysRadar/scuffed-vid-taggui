const grid = document.getElementById("grid");
const rowTpl = document.getElementById("rowTpl");
const saveAllBtn = document.getElementById("saveAll");
const dirtyCountEl = document.getElementById("dirtyCount");
const modeEls = [...document.querySelectorAll('input[name="mode"]')];
const playAllBtn = document.getElementById("playAll");
const pauseAllBtn = document.getElementById("pauseAll");

const prevPageBtn = document.getElementById("prevPage");
const nextPageBtn = document.getElementById("nextPage");
const pageInfo = document.getElementById("pageInfo");
const pageSizeSel = document.getElementById("pageSize");

const openFolderBtn = document.getElementById("openFolder");
const pickNativeBtn = document.getElementById("pickNative");
const currentPathEl = document.getElementById("currentPath");
const modeBadge = document.getElementById("modeBadge");

// Folder dialog bits (server backend)
const folderDlg = document.getElementById("folderDlg");
const dirList = document.getElementById("dirList");
const navPath = document.getElementById("navPath");
const goParentBtn = document.getElementById("goParent");
const chooseHereBtn = document.getElementById("chooseHere");

const IMAGE_EXTS = [".png",".jpg",".jpeg",".webp",".gif",".bmp",".tif",".tiff",".avif"];
const VIDEO_EXTS = [".mp4"];

let state = {
  backend: "server",     // "server" | "native"
  dir: null,             // server: absolute path; native: directory handle
  mode: "images",
  page: 1,
  pageSize: parseInt(pageSizeSel.value, 10),
  total: 0,
  items: [],             // { name, textarea, dirty, … }
  native: { handles: [], // for native backend: [{name, handle, url?}]
           },
};

function extOf(name) { const l = name.toLowerCase(); return l.slice(l.lastIndexOf(".")); }
function stripExt(name){ const i = name.lastIndexOf("."); return i<0?name:name.slice(0,i); }

function setBadge() {
  if (!modeBadge) return;
  modeBadge.textContent = state.backend === "native" ? "Native FS" : "Server FS";
  modeBadge.className = "badge " + (state.backend === "native" ? "native" : "server");
}

function setButtonsForMode() {
  const isVideo = state.mode === "videos";
  playAllBtn.disabled = !isVideo;
  pauseAllBtn.disabled = !isVideo;
}

function setDirtyCount() {
  const dirty = state.items.filter(it => it.dirty).length;
  dirtyCountEl.textContent = dirty ? `${dirty} unsaved` : "";
  saveAllBtn.disabled = dirty === 0;
}

function selectMode(val) { state.mode = val; setButtonsForMode(); state.page = 1; loadPage(); }
modeEls.forEach(r => r.addEventListener("change", e => selectMode(e.target.value)));
pageSizeSel.addEventListener("change", () => { state.pageSize = parseInt(pageSizeSel.value,10); state.page=1; loadPage(); });

prevPageBtn.addEventListener("click", () => { if (state.page>1){ state.page--; loadPage(); }});
nextPageBtn.addEventListener("click", () => {
  const maxPage = Math.max(1, Math.ceil(state.total / state.pageSize));
  if (state.page < maxPage) { state.page++; loadPage(); }
});

async function fetchJSON(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

/* -------------------- SERVER BACKEND -------------------- */
const serverBackend = {
  async initDefault() {
    const { home } = await fetchJSON("/api/home");
    return home;
  },
  async chooseFolder() {
    // in-app navigator modal
    const start = state.dir || (await this.initDefault());
    let cursor = start;
    async function refresh() {
      const data = await fetchJSON(`/api/nav?path=${encodeURIComponent(cursor)}`);
      navPath.textContent = data.path;
      dirList.innerHTML = "";
      goParentBtn.disabled = !data.parent;
      goParentBtn.onclick = async () => { if (data.parent) { cursor = data.parent; await refresh(); } };
      data.dirs.forEach(d => {
        const btn = document.createElement("button");
        btn.textContent = d.name;
        btn.onclick = async () => { cursor = d.path; await refresh(); };
        dirList.appendChild(btn);
      });
      chooseHereBtn.onclick = () => { folderDlg.close("ok"); setFolder("server", data.path); };
    }
    await refresh();
    folderDlg.showModal();
  },
  async list(dir, mode, page, pageSize) {
    const q = new URLSearchParams({ dir, mode, page: String(page), pageSize: String(pageSize) });
    return fetchJSON(`/api/list?${q.toString()}`);
  },
  mediaURL(dir, name) {
    return `/api/media?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`;
  },
  async readCaption(dir, name) {
    return fetchJSON(`/api/caption?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`);
  },
  async saveCaption(dir, name, content) {
    return fetchJSON("/api/caption", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir, name, content })
    });
  },
  async saveAll(dir, items) {
    return fetchJSON("/api/saveAll", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir, items: items.map(it => ({ name: it.name, content: it.textarea.value })) })
    });
  }
};

/* -------------------- NATIVE BACKEND -------------------- */
const nativeBackend = {
  dirHandle: null,
  map: new Map(), // name -> fileHandle
  urls: new Map(), // name -> objectURL

  supported() { return "showDirectoryPicker" in window; },

  async requestRW(handle) {
    if ((await handle.queryPermission({ mode: "readwrite" })) !== "granted") {
      const st = await handle.requestPermission({ mode: "readwrite" });
      if (st !== "granted") throw new Error("Permission denied");
    }
  },

  async chooseFolder() {
    const handle = await window.showDirectoryPicker({ id: "caption-pair-root", mode: "readwrite" });
    await this.requestRW(handle);
    this.dirHandle = handle;
    setFolder("native", handle);
  },

  async indexDir() {
    this.map.clear();
    const handles = [];
    for await (const [name, h] of this.dirHandle.entries()) {
      if (h.kind === "file") {
        this.map.set(name, h);
        handles.push({ name, handle: h });
      }
    }
    state.native.handles = handles
      .filter(({name}) => {
        const exts = state.mode === "videos" ? VIDEO_EXTS : IMAGE_EXTS;
        return exts.includes(extOf(name).toLowerCase());
      })
      .sort((a,b) => a.name.localeCompare(b.name, undefined,{sensitivity:"base"}));
  },

  async list(_dirIgnored, _mode, page, pageSize) {
    await this.indexDir();
    const total = state.native.handles.length;
    const start = (page-1)*pageSize;
    const slice = state.native.handles.slice(start, start+pageSize).map(x => ({ name: x.name }));
    return { dir: "(native)", mode: state.mode, page, pageSize, total, items: slice };
  },

  async fileURL(name) {
    // cache blob URLs to avoid reloading
    if (this.urls.has(name)) return this.urls.get(name);
    const fh = this.map.get(name);
    const file = await fh.getFile();
    const url = URL.createObjectURL(file);
    this.urls.set(name, url);
    return url;
  },

  mediaURL(_dir, name) { return this.fileURL(name); },

  async readCaption(_dir, name) {
    // try exact lower-case .txt first, then case-insensitive scan
    const base = stripExt(name);
    const tryNames = [base + ".txt"];
    // scan map for case-insensitive match if needed
    let fh = null;
    for (const cand of tryNames) {
      fh = this.map.get(cand);
      if (fh) break;
    }
    if (!fh) {
      // case-insensitive search
      const lower = (base + ".txt").toLowerCase();
      for (const [n, h] of this.map.entries()) {
        if (n.toLowerCase() === lower) { fh = h; break; }
      }
    }
    if (!fh) return { exists: false, content: "" };
    const file = await fh.getFile();
    return { exists: true, content: await file.text() };
  },

  async saveCaption(_dir, name, content) {
    const base = stripExt(name);
    const targetName = base + ".txt"; // always normalize to lower
    let fh = this.map.get(targetName);
    if (!fh) {
      fh = await this.dirHandle.getFileHandle(targetName, { create: true });
      this.map.set(targetName, fh);
    }
    const ws = await fh.createWritable();
    await ws.write(content ?? "");
    await ws.close();
    return { ok: true };
  },

  async saveAll(_dir, items) {
    await Promise.all(items.map(it => this.saveCaption(null, it.name, it.textarea.value)));
    return { ok: true, count: items.length };
  }
};

/* -------------------- UI glue -------------------- */
function setFolder(backend, dirOrHandle) {
  state.backend = backend;
  state.dir = dirOrHandle;
  currentPathEl.textContent = backend === "native" ? "[Native] " : "" ;
  if (backend === "native") {
    // display name if available
    try { currentPathEl.textContent = `[Native] ${state.dir.name ?? ""}`; } catch {}
  } else {
    currentPathEl.textContent = dirOrHandle;
  }
  state.page = 1;
  setBadge();
  loadPage();
}

async function loadPage() {
  if (!state.dir) return;
  grid.innerHTML = "";
  pageInfo.textContent = "Loading…";
  state.items = [];

  const backend = state.backend === "native" ? nativeBackend : serverBackend;
  const list = await backend.list(state.dir, state.mode, state.page, state.pageSize);
  state.total = list.total;

  const startN = list.total ? ((state.page-1)*state.pageSize+1) : 0;
  const endN = Math.min(state.page*state.pageSize, list.total);
  pageInfo.textContent = `${startN}–${endN} of ${list.total}`;

  for (const item of list.items) {
    const row = rowTpl.content.cloneNode(true);
    const mediaEl = row.querySelector(".media");
    const capBox = row.querySelector("textarea");
    const status = row.querySelector(".status");
    const saveBtn = row.querySelector(".saveBtn");

    // media
    if (state.mode === "images") {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = item.name;
      const src = await backend.mediaURL(state.dir, item.name);
      img.src = src;
      mediaEl.appendChild(img);
    } else {
      const vid = document.createElement("video");
      vid.controls = true; vid.preload = "metadata";
      const src = await backend.mediaURL(state.dir, item.name);
      vid.src = src;
      mediaEl.appendChild(vid);
    }

    // caption
    try {
      const { content } = await backend.readCaption(state.dir, item.name);
      capBox.value = content || "";
    } catch { capBox.value = ""; }

    const entry = { name: item.name, textarea: capBox, dirty: false };
    capBox.addEventListener("input", () => {
      entry.dirty = true;
      capBox.classList.add("dirty");
      status.textContent = "Unsaved…";
      setDirtyCount();
    });

    async function saveOne() {
      await backend.saveCaption(state.dir, entry.name, capBox.value);
      entry.dirty = false;
      capBox.classList.remove("dirty");
      status.textContent = "Saved";
      setDirtyCount();
    }
    saveBtn.addEventListener("click", saveOne);
    capBox.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveOne().catch(()=>{}); }
    });

    grid.appendChild(row);
    state.items.push(entry);
  }

  setDirtyCount();
}

saveAllBtn.addEventListener("click", async () => {
  const dirty = state.items.filter(it => it.dirty);
  if (!dirty.length) return;
  const backend = state.backend === "native" ? nativeBackend : serverBackend;
  await backend.saveAll(state.dir, dirty);
  dirty.forEach(it => { it.dirty = false; it.textarea.classList.remove("dirty"); });
  document.querySelectorAll(".row .status").forEach(s => { if (s.textContent.startsWith("Unsaved")) s.textContent = "Saved"; });
  setDirtyCount();
});

playAllBtn.addEventListener("click", () => { document.querySelectorAll("video").forEach(v => { try { v.play(); } catch {} }); });
pauseAllBtn.addEventListener("click", () => { document.querySelectorAll("video").forEach(v => { try { v.pause(); } catch {} }); });

openFolderBtn.addEventListener("click", () => serverBackend.chooseFolder());

// Enable/disable OS picker button depending on support
if ("showDirectoryPicker" in window) {
  pickNativeBtn.disabled = false;
  pickNativeBtn.title = "Open a real OS folder (Chromium/Edge/Brave).";
  pickNativeBtn.addEventListener("click", () => nativeBackend.chooseFolder());
} else {
  pickNativeBtn.disabled = true;
  pickNativeBtn.title = "Your browser doesn’t support OS folder access. Use Chrome/Brave/Edge or Electron.";
}

(async function bootstrap() {
  setButtonsForMode();
  setBadge();
  // Default to server backend at HOME (so it works everywhere)
  const home = await serverBackend.initDefault();
  setFolder("server", home);
})();

"use client";

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { ArrowDown, ArrowUp, ArrowUpRight, Check, CheckCircle2, CloudUpload, FileVideo2, Layers3, Loader2, Plus, Star, StopCircle, X } from "lucide-react";

type QueueItem = {
  key: string; file: File; title: string; artist: string; category: string;
  progress: number; received: number;
  state: "queued" | "uploading" | "draft" | "published" | "failed" | "paused";
  error?: string; slug?: string; uploadId?: string; finalizing?: boolean; previewUrl?: string;
};
type StorageInfo = { ready: boolean; reason?: string; freeBytes?: number; maxFileBytes: number };
type Props = { onPublished: () => Promise<void> | void; openLinks: () => void; onBusyChange?: (busy: boolean) => void };
const CHUNK=4*1024*1024;
const MAX_BATCH = 10;
const MAX_FILE_BYTES = 500 * 1024 * 1024;
const STORAGE_RESERVE = 96 * 1024 * 1024;
const CATEGORIES = ["Viral", "Culture", "Interviews", "Lifestyle", "Sports", "Music"];

function humanSize(bytes: number) {
  return bytes >= 1024 * 1024 * 1024 ? (bytes / 1024 / 1024 / 1024).toFixed(1) + " GB" : (bytes / 1024 / 1024).toFixed(1) + " MB";
}
function getTitle(name: string) {
  const title = name.replace(/\.(mp4|webm)$/i, "").replace(/[_]+/g, " ").replace(/\s*[-–]\s*/g, " — ").trim();
  return title.length >= 3 ? title.slice(0, 170) : "Nuevo video viral";
}
function fileIdentity(file: File) { return [file.name, file.size, file.lastModified].join(":"); }
class UploadError extends Error {
  constructor(message: string, readonly status = 0) { super(message); }
}
async function jsonResponse(response: Response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new UploadError(body.error || "The request could not be completed. Please retry.", response.status);
  return body;
}

// Capture a real frame locally so ten originals never need server transcoding.
async function thumbnailFromFile(file: File): Promise<Blob | null> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.preload = "auto"; video.muted = true; video.playsInline = true;
  try {
    const ready = await new Promise<boolean>(resolve => {
      let settled = false;
      const finish = (ok: boolean) => { if (settled) return; settled = true; resolve(ok); };
      const timeout = window.setTimeout(() => finish(false), 8000);
      const cleanup = () => window.clearTimeout(timeout);
      video.onloadedmetadata = () => {
        if (!video.videoWidth || !video.videoHeight) { cleanup(); finish(false); return; }
        try { video.currentTime = Math.min(2, Math.max(.12, video.duration * .08 || .12)); }
        catch { cleanup(); finish(false); }
      };
      video.onseeked = () => { cleanup(); finish(true); };
      video.onerror = () => { cleanup(); finish(false); };
      video.src = url;
    });
    if (!ready) return null;
    const scale = Math.min(1280 / video.videoWidth, 720 / video.videoHeight, 1);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", .87));
  } catch { return null; }
  finally { video.removeAttribute("src"); video.load(); URL.revokeObjectURL(url); }
}

export function AdminQuickUpload({ onPublished, openLinks, onBusyChange }: Props) {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [artist, setArtist] = useState("");
  const [category, setCategory] = useState("Viral");
  const [featuredKey, setFeaturedKey] = useState<string | null>(null);
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [phase, setPhase] = useState<"idle" | "uploading" | "publishing">("idle");
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [publicationPending, setPublicationPending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stopped = useRef(false);
  const busyRef = useRef(false);
  const publicationPendingRef = useRef(false);
  const mounted = useRef(true);
  const queueRef = useRef<QueueItem[]>([]);
  const thumbnails = useRef(new Map<string, Promise<Blob | null>>());
  const previewUrls = useRef(new Map<string, string>());
  const publishAttempt = useRef<{ slugs: string[]; featuredSlug: string | null } | null>(null);
  const busy = phase !== "idle";
  const allPublished = queue.length > 0 && queue.every(item => item.state === "published");
  const locked = busy || publicationPending || allPublished;

  // Keep the ref current synchronously: a batch must include every newly saved slug.
  function changeQueue(change: (items: QueueItem[]) => QueueItem[]) {
    queueRef.current = change(queueRef.current);
    setQueue(queueRef.current);
  }
  function update(key: string, patch: Partial<QueueItem>) {
    changeQueue(items => items.map(item => item.key === key ? { ...item, ...patch } : item));
  }
  function markPublicationPending(value: boolean) {
    publicationPendingRef.current = value;
    setPublicationPending(value);
  }
  const refreshStorage = useCallback(async (): Promise<StorageInfo> => {
    try {
      const info: StorageInfo = await jsonResponse(await fetch("/api/admin/uploads", { cache: "no-store" }));
      if (mounted.current) setStorage(info);
      return info;
    } catch (cause) {
      const info: StorageInfo = { ready: false, reason: cause instanceof Error ? cause.message : "Upload availability could not be checked.", maxFileBytes: MAX_FILE_BYTES };
      if (mounted.current) setStorage(info);
      return info;
    }
  }, []);
  useEffect(() => { void refreshStorage(); }, [refreshStorage]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopped.current = true;
      abortRef.current?.abort();
      for (const url of previewUrls.current.values()) URL.revokeObjectURL(url);
      previewUrls.current.clear();
    };
  }, []);
  useEffect(() => { onBusyChange?.(busy || publicationPending); }, [busy, publicationPending, onBusyChange]);
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => {
      if (!busyRef.current && !publicationPendingRef.current) return;
      event.preventDefault(); event.returnValue = "";
    };
    const protectNavigation = (event: MouseEvent) => {
      if ((!busyRef.current && !publicationPendingRef.current) || !(event.target instanceof Element)) return;
      const link = event.target.closest("a");
      if (!link || link.target === "_blank") return;
      event.preventDefault(); event.stopPropagation();
      setNotice(publicationPendingRef.current ? "Publication has not been confirmed. Retry publication before leaving this page." : "Your batch is still processing. Keep this page open, or stop the upload first.");
    };
    window.addEventListener("beforeunload", protect);
    document.addEventListener("click", protectNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", protect);
      document.removeEventListener("click", protectNavigation, true);
    };
  }, []);

  function releasePreview(key: string) {
    const url = previewUrls.current.get(key);
    if (url) URL.revokeObjectURL(url);
    previewUrls.current.delete(key); thumbnails.current.delete(key);
  }
  function addFiles(files: File[]) {
    if (locked) return;
    setNotice(""); setError("");
    const seen = new Set(queueRef.current.map(item => fileIdentity(item.file)));
    const next: QueueItem[] = [];
    let rejected = 0, duplicates = 0, overflow = 0;
    for (const file of files) {
      if (!/\.(mp4|webm)$/i.test(file.name) || file.size < 12 || file.size > (storage?.maxFileBytes || MAX_FILE_BYTES)) { rejected++; continue; }
      const identity = fileIdentity(file);
      if (seen.has(identity)) { duplicates++; continue; }
      seen.add(identity);
      if (queueRef.current.length + next.length >= MAX_BATCH) { overflow++; continue; }
      next.push({ key: crypto.randomUUID(), file, title: getTitle(file.name), artist, category, progress: 0, received: 0, state: "queued" });
    }
    changeQueue(items => [...items, ...next]);
    for (const item of next) {
      const preview = thumbnailFromFile(item.file);
      thumbnails.current.set(item.key, preview);
      void preview.then(blob => {
        if (!blob || !mounted.current || !queueRef.current.some(row => row.key === item.key)) return;
        const url = URL.createObjectURL(blob);
        previewUrls.current.set(item.key, url);
        update(item.key, { previewUrl: url });
      });
    }
    const notes = [rejected ? `${rejected} file(s) skipped: choose MP4 or WebM, up to ${humanSize(storage?.maxFileBytes || MAX_FILE_BYTES)} each.` : "",
      duplicates ? `${duplicates} duplicate selection(s) skipped.` : "",
      overflow ? `${overflow} extra file(s) skipped. Each batch holds up to 10 videos.` : ""].filter(Boolean);
    if (notes.length) setNotice(notes.join(" "));
  }
  function choose(event: ChangeEvent<HTMLInputElement>) { addFiles(Array.from(event.target.files || [])); event.target.value = ""; }
  function dropped(event: DragEvent<HTMLDivElement>) { event.preventDefault(); setDragging(false); addFiles(Array.from(event.dataTransfer.files)); }
  function move(key: string, direction: -1 | 1) {
    if (locked) return;
    const index = queueRef.current.findIndex(item => item.key === key), next = index + direction;
    if (index < 0 || next < 0 || next >= queueRef.current.length) return;
    changeQueue(items => { const copy = [...items]; [copy[index], copy[next]] = [copy[next], copy[index]]; return copy; });
    setNotice(`Moved video to position ${next + 1}. This is its order on the site.`);
  }
  function remove(key: string) {
    if (locked) return;
    const item = queueRef.current.find(row => row.key === key);
    changeQueue(items => items.filter(row => row.key !== key));
    releasePreview(key);
    if (featuredKey === key) setFeaturedKey(null);
    if (item?.uploadId && !item.slug && !item.finalizing) void fetch("/api/admin/uploads/" + item.uploadId, { method: "DELETE" }).catch(() => {});
    if (item?.slug) setNotice("Removed from this batch. The saved draft is still in Videos & Feature.");
  }
  function newBatch() {
    if (busy || publicationPending) return;
    const hasDrafts = queueRef.current.some(item => item.state !== "published" && (item.slug || item.finalizing));
    for (const item of queueRef.current) {
      releasePreview(item.key);
      if (item.uploadId && !item.slug && !item.finalizing) void fetch("/api/admin/uploads/" + item.uploadId, { method: "DELETE" }).catch(() => {});
    }
    changeQueue(() => []); setFeaturedKey(null); setNotice(hasDrafts ? "Your saved drafts are still available in Videos & Feature." : ""); setError(""); publishAttempt.current = null;
  }
  function applyDefaults() {
    changeQueue(items => items.map(item => item.uploadId || item.slug ? item : { ...item, artist, category }));
    setNotice("Creator and category applied to videos that have not started uploading.");
  }
  async function putChunk(url: string, chunk: Blob, signal: AbortSignal) {
    return jsonResponse(await fetch(url, { method: "PUT", body: chunk, headers: { "Content-Type": "application/octet-stream" }, signal }));
  }
  async function uploadOne(original: QueueItem) {
    let item = queueRef.current.find(row => row.key === original.key)!;
    if (item.slug) return;
    update(item.key, { state: "uploading", error: "" });
    let id = item.uploadId, offset = item.received;
    const signal = abortRef.current!.signal;
    if (id) {
      const response = await fetch("/api/admin/uploads/" + id, { cache: "no-store", signal });
      if (response.status === 404 || response.status === 410) {
        id = undefined; offset = 0;
        item = { ...item, uploadId: undefined, received: 0, progress: 0, finalizing: false };
        update(item.key, { uploadId: undefined, received: 0, progress: 0, finalizing: false });
      } else {
        const saved = await jsonResponse(response);
        if (saved.completed && saved.slug) { update(item.key, { state: "draft", progress: 100, received: item.file.size, slug: saved.slug }); return; }
        offset = Number(saved.received);
        if (offset < item.file.size) {
          item = { ...item, finalizing: false };
          update(item.key, { finalizing: false });
        }
      }
    }
    if (!id) {
      const init = await jsonResponse(await fetch("/api/admin/uploads", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal,
        body: JSON.stringify({ filename: item.file.name, type: item.file.type || "application/octet-stream", size: item.file.size })
      }));
      id = String(init.id); offset = 0;
      update(item.key, { uploadId: id, received: 0 });
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > item.file.size) throw new Error("The saved upload position is invalid. Please retry.");
    let retries = 0;
    while (!item.finalizing && offset < item.file.size) {
      if (stopped.current) throw new Error("Upload paused. Retry to continue from the last saved part.");
      const chunk = item.file.slice(offset, Math.min(offset + CHUNK, item.file.size));
      try {
        const outcome = await putChunk("/api/admin/uploads/" + id + "?offset=" + offset, chunk, signal);
        const received = Number(outcome.received);
        if (!Number.isSafeInteger(received) || received <= offset || received > item.file.size) throw new Error("The upload could not confirm its progress.");
        offset = received; retries = 0;
        update(item.key, { received: offset, progress: Math.min(99, Math.round(offset / item.file.size * 100)) });
      } catch (cause) {
        if (stopped.current) throw cause;
        const saved = await fetch("/api/admin/uploads/" + id, { cache: "no-store", signal }).then(jsonResponse).catch(() => null);
        if (saved?.ok && Number.isSafeInteger(saved.received) && saved.received >= 0 && saved.received <= item.file.size) {
          offset = saved.received; update(item.key, { received: offset, progress: Math.min(99, Math.round(offset / item.file.size * 100)) });
        }
        if (++retries >= 3 || (cause instanceof UploadError && [401, 403, 415].includes(cause.status))) throw cause;
      }
    }
    if (stopped.current) throw new Error("Upload paused. Retry to finish saving the video.");
    item = queueRef.current.find(row => row.key === original.key)!;
    if (!item.finalizing) {
      const thumbnail = await (thumbnails.current.get(item.key) || thumbnailFromFile(item.file));
      if (stopped.current) throw new Error("Upload paused. Retry to finish saving the video.");
      if (thumbnail && thumbnail.size <= 2 * 1024 * 1024) await putChunk("/api/admin/uploads/" + id + "/poster", thumbnail, signal).catch(() => null);
    }
    update(item.key, { finalizing: true });
    const result = await jsonResponse(await fetch("/api/admin/uploads/" + id + "/complete", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ title: item.title.trim(), artist: item.artist.trim(), category: item.category, status: "draft", featured: false, description: "" })
    }));
    if (!result.video?.slug) throw new Error("The video was uploaded, but saving could not be confirmed. Retry to confirm it.");
    update(item.key, { state: "draft", progress: 100, received: item.file.size, slug: result.video.slug, error: "" });
  }
  async function run(publish: boolean) {
    if (busyRef.current || !queueRef.current.length || allPublished) return;
    if (queueRef.current.some(item => item.title.trim().length < 3)) { setError("Give every video a title with at least 3 characters."); return; }
    busyRef.current = true; stopped.current = false; setPhase("uploading"); setNotice(""); setError("");
    abortRef.current = new AbortController();
    try {
      const remaining = queueRef.current.filter(item => !item.slug);
      if (remaining.length) {
        const info = await refreshStorage();
        if (!info.ready) throw new Error("File uploads are unavailable right now. Check upload availability and retry.");
        const needed = remaining.reduce((sum, item) => sum + Math.max(0, item.file.size - item.received), 0);
        if (info.freeBytes !== undefined && needed + STORAGE_RESERVE > info.freeBytes) throw new Error("This batch exceeds the available upload space. Choose fewer or smaller videos, or use a video link.");
        for (const item of remaining) {
          if (stopped.current) break;
          try { await uploadOne(item); }
          catch (cause) {
            update(item.key, { state: stopped.current ? "paused" : "failed", error: stopped.current ? "Paused. Retry to continue this upload." : cause instanceof Error ? cause.message : "Upload failed. Retry this batch." });
            if (stopped.current) break;
          }
        }
      }
      const saved = queueRef.current.filter(item => item.slug);
      if (stopped.current) { setNotice(`${saved.length} of ${queueRef.current.length} saved as drafts. Retry when you are ready.`); return; }
      if (saved.length !== queueRef.current.length) { setError("The batch is not published yet. Retry to finish the failed uploads; saved videos will not upload again."); return; }
      if (!publish) { setNotice(`${saved.length} video${saved.length === 1 ? "" : "s"} saved as drafts. You can arrange them and publish this batch when ready.`); return; }
      setPhase("publishing");
      const attempt = publishAttempt.current || { slugs: saved.map(item => item.slug!), featuredSlug: saved.find(item => item.key === featuredKey)?.slug || null };
      publishAttempt.current = attempt;
      markPublicationPending(true);
      try {
        await jsonResponse(await fetch("/api/admin/videos/batch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(attempt) }));
      } catch (cause) {
        if (cause instanceof UploadError && cause.status >= 400 && cause.status < 500) { markPublicationPending(false); publishAttempt.current = null; }
        throw cause;
      }
      changeQueue(items => items.map(item => ({ ...item, state: "published", progress: 100, error: "" })));
      markPublicationPending(false); publishAttempt.current = null;
      setNotice(`${saved.length} video${saved.length === 1 ? "" : "s"} published in the order shown. Your newest videos are now at the front of the Viral feed.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The batch could not be completed. Please retry.");
    } finally {
      busyRef.current = false; setPhase("idle"); abortRef.current = null;
      if (!publicationPendingRef.current) await onPublished();
      void refreshStorage();
    }
  }
  function stop() { stopped.current = true; abortRef.current?.abort(); setNotice("Pausing the batch. Completed videos remain safely saved as drafts."); }

  const savedCount = queue.filter(item => !!item.slug).length;
  const totalBytes = queue.reduce((sum, item) => sum + item.file.size, 0);
  const uploadedBytes = queue.reduce((sum, item) => sum + item.received, 0);
  const overallProgress = totalBytes ? Math.min(100, Math.round(uploadedBytes / totalBytes * 100)) : 0;
  const needsUpload = queue.some(item => !item.slug);
  const invalidTitle = queue.some(item => item.title.trim().length < 3);
  const canRun = !busy && !allPublished && queue.length > 0 && !invalidTitle && (!needsUpload || !!storage?.ready);
  const primaryText = publicationPending ? "RETRY PUBLICATION" : savedCount === queue.length && queue.length ? `PUBLISH ${queue.length} VIDEO${queue.length === 1 ? "" : "S"}` : `${queue.some(item => item.state === "failed" || item.state === "paused") ? "RETRY" : "UPLOAD"} & PUBLISH BATCH`;

  return <section className="viral-upload-panel viral-bulk-panel" aria-label="Bulk Viral upload" aria-busy={busy}>
    <div className="viral-upload-title">
      <div><span className="admin-kicker">BAJO MUNDO VIRAL · PUBLISHING STUDIO</span><h2>YOUR NEXT <span>DROP.</span></h2><p>Choose your videos, arrange the lineup, and publish them together. The order you see here is the order viewers see.</p></div>
      <div className="bulk-page-badge"><Layers3 size={25}/><strong>10</strong><span>VIDEOS PER PAGE</span></div>
    </div>
    <ol className="bulk-steps" aria-label="Publishing steps">
      <li className={queue.length ? "is-complete" : "is-active"}><span>{queue.length ? <Check size={15}/> : "01"}</span><div><strong>SELECT VIDEOS</strong><small>One batch, up to ten</small></div></li>
      <li className={queue.length && !busy && !allPublished ? "is-active" : ""}><span>02</span><div><strong>REVIEW & ARRANGE</strong><small>Your titles. Your order.</small></div></li>
      <li className={allPublished ? "is-complete" : busy ? "is-active" : ""}><span>{allPublished ? <Check size={15}/> : "03"}</span><div><strong>PUBLISH TOGETHER</strong><small>Newest batch appears first</small></div></li>
    </ol>
    {storage && !storage.ready && <div className="upload-storage-warning" role="alert"><strong>UPLOADS ARE NOT AVAILABLE YET</strong><p>Check upload availability again, or publish a video link.</p><div><button type="button" className="button button-outline" disabled={busy} onClick={() => void refreshStorage()}>CHECK AGAIN</button><button type="button" className="button button-outline" disabled={busy || publicationPending} onClick={openLinks}>ADD VIDEO LINK <ArrowUpRight size={15}/></button></div></div>}
    {!storage && <p className="upload-storage-info"><Loader2 size={14} className="spin"/> Checking upload availability…</p>}
    {!allPublished && <div className={"viral-dropzone" + (dragging && !locked ? " is-dragging" : "") + (locked ? " is-locked" : "")} onDragOver={event => { event.preventDefault(); if (!locked) setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={dropped}>
      <div className="bulk-drop-icon"><CloudUpload size={32}/></div><strong>{queue.length ? "ADD TO YOUR LINEUP" : "DROP YOUR NEXT 10 VIDEOS HERE"}</strong><span>MP4 or WebM · Up to {humanSize(storage?.maxFileBytes || MAX_FILE_BYTES)} each · Automatic thumbnails</span>
      <input ref={fileInput} type="file" accept=".mp4,.webm,video/mp4,video/webm" multiple aria-label="Select video files" onChange={choose} disabled={locked || queue.length >= MAX_BATCH}/>
      <button type="button" className="button button-accent" onClick={() => fileInput.current?.click()} disabled={locked || queue.length >= MAX_BATCH}><Plus size={17}/> {queue.length >= MAX_BATCH ? "BATCH FULL — 10 SELECTED" : "CHOOSE VIDEOS"}</button>
      {storage?.ready && <small>{humanSize(storage.freeBytes || 0)} available for uploads</small>}
    </div>}
    {queue.length > 0 && <>
      <div className="bulk-lineup-head"><div><span className="admin-kicker">YOUR LINEUP</span><h3>{String(queue.length).padStart(2, "0")} <span>/ 10 VIDEOS</span></h3><p>#1 appears first. Use the arrows to arrange your batch.</p></div><div className="bulk-lineup-tools"><span className="bulk-size">{humanSize(totalBytes)} TOTAL</span>{!allPublished && <button type="button" disabled={busy || publicationPending} onClick={newBatch}>CLEAR SELECTION</button>}</div></div>
      <div className="bulk-lineup-strip" aria-hidden="true">{Array.from({ length: 10 }, (_, index) => <span key={index} className={queue[index] ? "is-filled" : ""}>{String(index + 1).padStart(2, "0")}</span>)}</div>
      {!allPublished && <details className="bulk-defaults"><summary>Apply one creator or category to this batch</summary><div className="viral-quick-settings"><label>CREATOR / SOURCE<input placeholder="Optional creator name" value={artist} maxLength={100} disabled={locked} onChange={event => setArtist(event.target.value)}/></label><label>CATEGORY<select value={category} disabled={locked} onChange={event => setCategory(event.target.value)}>{CATEGORIES.map(value => <option key={value}>{value}</option>)}</select></label><button type="button" className="button button-outline" disabled={locked || !queue.some(item => !item.uploadId && !item.slug)} onClick={applyDefaults}>APPLY TO UNSAVED VIDEOS</button></div></details>}
      <ol className="viral-upload-queue" aria-label="Videos in publication order">
        {queue.map((item, index) => <li key={item.key} className={"viral-upload-item is-" + item.state}>
          <div className="bulk-video-preview">{item.previewUrl ? <img src={item.previewUrl} alt=""/> : <FileVideo2 size={30}/>}<span className="bulk-position">{String(index + 1).padStart(2, "0")}</span>{item.state === "published" && <span className="bulk-live-pill"><CheckCircle2 size={12}/> LIVE</span>}</div>
          <div className="viral-upload-item-body">
            <label htmlFor={"title-" + item.key}>VIDEO TITLE<input id={"title-" + item.key} value={item.title} disabled={locked || !!item.uploadId || !!item.slug} onChange={event => update(item.key, { title: event.target.value.slice(0, 170) })} maxLength={170} minLength={3} aria-invalid={item.title.trim().length < 3}/></label>
            <div className="bulk-video-fields"><label htmlFor={"creator-" + item.key}>CREATOR / SOURCE<input id={"creator-" + item.key} value={item.artist} placeholder="Optional" disabled={locked || !!item.uploadId || !!item.slug} maxLength={100} onChange={event => update(item.key, { artist: event.target.value })}/></label><label htmlFor={"category-" + item.key}>CATEGORY<select id={"category-" + item.key} value={item.category} disabled={locked || !!item.uploadId || !!item.slug} onChange={event => update(item.key, { category: event.target.value })}>{CATEGORIES.map(value => <option key={value}>{value}</option>)}</select></label></div>
            <div className="viral-upload-item-meta"><span title={item.file.name}>{item.file.name}</span><span>{humanSize(item.file.size)}</span><span className="bulk-item-state">{item.state === "draft" ? "DRAFT SAVED" : item.state === "uploading" ? `UPLOADING ${item.progress}%` : item.state === "queued" ? "READY" : item.state.toUpperCase()}</span></div>
            {(item.state === "uploading" || item.state === "paused" || item.state === "failed") && <progress max={100} value={item.progress} aria-label={"Upload progress: " + item.title}/>}
            {item.error && <small role="alert">{item.error}</small>}
            {item.title.trim().length < 3 && <small>Enter at least 3 characters for the title.</small>}
            {item.slug && item.state === "published" && <a href={"/watch/" + item.slug} target="_blank" rel="noreferrer">VIEW VIDEO <ArrowUpRight size={13}/></a>}
          </div>
          <div className="viral-upload-item-options">
            <div className="bulk-order-buttons"><button type="button" aria-label={`Move video ${index + 1} up`} title="Move up" disabled={locked || index === 0} onClick={() => move(item.key, -1)}><ArrowUp size={17}/></button><button type="button" aria-label={`Move video ${index + 1} down`} title="Move down" disabled={locked || index === queue.length - 1} onClick={() => move(item.key, 1)}><ArrowDown size={17}/></button></div>
            <button type="button" className={"bulk-feature-button" + (featuredKey === item.key ? " is-selected" : "")} aria-pressed={featuredKey === item.key} aria-label={`Feature ${item.title}`} disabled={locked} onClick={() => setFeaturedKey(featuredKey === item.key ? null : item.key)}><Star size={15} fill={featuredKey === item.key ? "currentColor" : "none"}/> {featuredKey === item.key ? "FEATURED" : "FEATURE"}</button>
            <button type="button" className="bulk-remove-button" aria-label={"Remove " + item.title + " from this batch"} disabled={locked} onClick={() => remove(item.key)}><X size={15}/> REMOVE</button>
          </div>
        </li>)}
      </ol>
      {(busy || savedCount > 0) && <div className="bulk-progress"><div><strong>{phase === "publishing" ? "PUBLISHING YOUR LINEUP" : allPublished ? "YOUR BATCH IS LIVE" : `${savedCount} OF ${queue.length} VIDEOS SAVED`}</strong><span>{overallProgress}% uploaded</span></div><progress max={100} value={overallProgress} aria-label="Overall batch upload progress"/><p>{phase === "publishing" ? "Confirming the whole batch in your chosen order…" : busy ? "Keep this page open. Your videos go live together after the full batch is ready." : allPublished ? "The next batch will move these videos to the following pages automatically." : "Saved drafts stay private until you publish the batch."}</p></div>}
      <div className="bulk-publish-bar"><div><strong>{allPublished ? "READY FOR THE NEXT DROP." : "READY TO GO LIVE?"}</strong><p>{allPublished ? "Your latest lineup is published." : "Up to 10 videos per page. Older videos stay available on page 2, 3, and onward."}</p></div><div className="viral-upload-actions">
        {allPublished ? <><a className="button button-outline" href="/#discover" target="_blank" rel="noreferrer">VIEW VIRAL PAGE <ArrowUpRight size={16}/></a><button type="button" className="button button-accent" onClick={newBatch}><Plus size={17}/> START NEXT BATCH</button></> : <>
          {!busy && (needsUpload ? <button type="button" className="button button-outline" disabled={!canRun || publicationPending} onClick={() => void run(false)}>SAVE AS DRAFTS</button> : <button type="button" className="button button-outline" disabled={publicationPending} onClick={newBatch}>START NEW BATCH</button>)}
          <button type="button" className="button button-accent" disabled={!canRun} onClick={() => void run(true)}>{busy ? <Loader2 size={17} className="spin"/> : <CloudUpload size={17}/>} {phase === "publishing" ? "PUBLISHING..." : busy ? "UPLOADING..." : primaryText}</button>
          {phase === "uploading" && <button type="button" className="button button-outline" onClick={stop}><StopCircle size={16}/> STOP UPLOAD</button>}
        </>}
      </div></div>
    </>}
    {publicationPending && !busy && <p className="bulk-pending-note">Publication has not been confirmed. Retry publication with this same lineup; your saved videos will not upload again.</p>}
    {error && <p className="bulk-error" role="alert">{error}</p>}
    {notice && <p role="status" className="viral-upload-notice">{allPublished && <CheckCircle2 size={18}/>} {notice}</p>}
    <div className="bulk-footer"><p>Automatic thumbnails · Private drafts · Publish in your chosen order</p><button type="button" disabled={busy || publicationPending} onClick={openLinks}>ADD A VIDEO LINK <ArrowUpRight size={14}/></button></div>
  </section>;
}

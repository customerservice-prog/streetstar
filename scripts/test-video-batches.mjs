import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import pg from "pg";

// This test creates synthetic records. Refuse every non-local target, even if
// someone accidentally supplies a production URL while verifying a deployment.
const base = process.env.SMOKE_BASE_URL || "http://127.0.0.1:3000";
const databaseUrl = process.env.DATABASE_URL;
const adminPassword = process.env.ADMIN_PASSWORD;
const localHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
assert.ok(localHosts.has(new URL(base).hostname), "Batch integration tests require a local app");
assert.ok(databaseUrl && localHosts.has(new URL(databaseUrl).hostname), "Batch integration tests require a local test database");
assert.ok(adminPassword, "ADMIN_PASSWORD is required");

const db = new pg.Client({ connectionString: databaseUrl });
const prefix = "batch-test-" + randomBytes(6).toString("hex");
const origin = new URL(base).origin;
let adminCookie = "";
const pendingUploadIds = [];

async function request(path, method = "GET", body, authenticated = true, requestOrigin = origin) {
  const response = await fetch(base + path, {
    method,
    headers: {
      Origin: requestOrigin,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(authenticated && adminCookie ? { Cookie: adminCookie } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { response, data: await response.json().catch(() => ({})) };
}

async function createVideo(number, status = "draft") {
  const result = await request("/api/admin/videos", "POST", {
    title: `${prefix} video ${number}`,
    category: "Viral",
    videoUrl: "https://example.invalid/test.mp4",
    posterUrl: "https://example.invalid/poster.jpg",
    status
  });
  assert.equal(result.response.status, 201, "Admin video must be created");
  return result.data.video;
}

async function rows(slugs) {
  return (await db.query(
    "SELECT id,slug,status,featured,created_at,published_at,publication_batch_key FROM videos WHERE slug=ANY($1::text[]) ORDER BY COALESCE(published_at,created_at) DESC,id DESC",
    [slugs]
  )).rows;
}

function times(records) {
  return records.map(row => ({ slug: row.slug, created: row.created_at.toISOString(), published: row.published_at?.toISOString() ?? null }));
}

await db.connect();
try {
  const login = await request("/api/admin/login", "POST", { password: adminPassword }, false);
  assert.equal(login.response.status, 200, "Admin login succeeds");
  adminCookie = login.response.headers.get("set-cookie")?.split(";")[0] || "";
  assert.ok(adminCookie.startsWith("streetstar_session="));

  assert.equal((await request("/api/admin/videos/batch", "POST", { slugs: ["example"] }, false)).response.status, 401);
  assert.equal((await request("/api/admin/videos/batch", "POST", { slugs: ["example"] }, true, "https://untrusted.invalid")).response.status, 403);
  for (const payload of [
    { slugs: [] },
    { slugs: ["same", "same"] },
    { slugs: Array.from({ length: 11 }, (_, n) => "video-" + n) },
    { slugs: ["one"], featuredSlug: "two" }
  ]) assert.equal((await request("/api/admin/videos/batch", "POST", payload)).response.status, 400);

  const first = await Promise.all(Array.from({ length: 10 }, (_, n) => createVideo(n + 1)));
  const firstSlugs = first.map(video => video.slug).reverse();
  const originalDrafts = await rows(firstSlugs);
  assert.ok(originalDrafts.every(row => row.status === "draft" && row.published_at === null));

  const missing = await request("/api/admin/videos/batch", "POST", { slugs: [firstSlugs[0], prefix + "-missing"] });
  assert.equal(missing.response.status, 409);
  assert.ok((await rows(firstSlugs)).every(row => row.status === "draft"), "A missing member leaves every existing draft unpublished");

  const firstPayload = { slugs: firstSlugs, featuredSlug: firstSlugs[3] };
  const published = await request("/api/admin/videos/batch", "POST", firstPayload);
  assert.equal(published.response.status, 200);
  assert.equal(published.data.count, 10);
  assert.equal(published.data.replayed, false);
  const firstPublished = await rows(firstSlugs);
  assert.deepEqual(firstPublished.map(row => row.slug), firstSlugs, "The owner's list determines display order");
  assert.ok(firstPublished.every(row => row.status === "published" && row.published_at));
  assert.deepEqual(firstPublished.filter(row => row.featured).map(row => row.slug), [firstSlugs[3]]);
  for (const row of firstPublished) {
    assert.equal(row.created_at.toISOString(), originalDrafts.find(draft => draft.slug === row.slug).created_at.toISOString(), "Publishing preserves upload time");
  }
  for (let n = 1; n < firstPublished.length; n++) {
    assert.equal(firstPublished[n - 1].published_at - firstPublished[n].published_at, 1, "Batch entries remain one millisecond apart");
  }

  const replay = await request("/api/admin/videos/batch", "POST", firstPayload);
  assert.equal(replay.response.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.deepEqual(times(await rows(firstSlugs)), times(firstPublished), "Replay changes no timestamps");
  assert.equal((await request("/api/admin/videos/batch", "POST", { slugs: [...firstSlugs].reverse() })).response.status, 409, "Existing published videos cannot be silently reordered");

  const second = await Promise.all(Array.from({ length: 10 }, (_, n) => createVideo(n + 11)));
  const secondSlugs = second.map(video => video.slug);
  const mixed = await request("/api/admin/videos/batch", "POST", { slugs: [firstSlugs[0], secondSlugs[0]] });
  assert.equal(mixed.response.status, 409);
  assert.equal((await rows([secondSlugs[0]]))[0].status, "draft", "A conflicting mixed request publishes nothing");
  const secondPayload = { slugs: secondSlugs, featuredSlug: null };
  const simultaneous = await Promise.all([
    request("/api/admin/videos/batch", "POST", secondPayload),
    request("/api/admin/videos/batch", "POST", secondPayload)
  ]);
  assert.ok(simultaneous.every(result => result.response.status === 200));
  assert.deepEqual(simultaneous.map(result => result.data.replayed).sort(), [false, true], "Simultaneous retries publish only once");
  assert.deepEqual((await rows([...firstSlugs, ...secondSlugs])).map(row => row.slug), [...secondSlugs, ...firstSlugs], "A new group of 10 pushes the previous group back as a unit");

  const changedFeature = second[0];
  const featureBefore = times(await rows(secondSlugs));
  assert.equal((await request("/api/admin/videos", "PATCH", { id: changedFeature.id, featured: true })).response.status, 200);
  assert.deepEqual(times(await rows(secondSlugs)), featureBefore, "Featuring an existing clip does not resurface it");
  await request("/api/admin/videos/batch", "POST", firstPayload);
  assert.equal((await rows([changedFeature.slug]))[0].featured, true, "An old successful batch retry cannot steal the newer feature");

  const one = await createVideo(21);
  assert.equal((await request("/api/admin/videos/batch", "POST", { slugs: [one.slug] })).response.status, 200, "Partial batches are supported");
  const single = await createVideo(22, "published");
  assert.ok((await rows([single.slug]))[0].published_at, "Normal immediate publishing sets its publication time");
  const originalCreated = (await rows([one.slug]))[0].created_at.toISOString();
  assert.equal((await request("/api/admin/videos", "PATCH", { id: one.id, status: "draft" })).response.status, 200);
  const unpublished = (await rows([one.slug]))[0];
  assert.equal(unpublished.published_at, null);
  assert.equal(unpublished.publication_batch_key, null);
  assert.equal((await request("/api/admin/videos", "PATCH", { id: one.id, status: "published" })).response.status, 200);
  const republished = (await rows([one.slug]))[0];
  assert.ok(republished.published_at);
  assert.equal(republished.created_at.toISOString(), originalCreated);

  // A lost completion response can be recovered even after the pending transfer
  // record is gone. No persistent media volume is needed for this receipt test.
  const uploadId = randomUUID();
  const recoveredSlug = prefix + "-recovered-upload";
  await db.query(
    "INSERT INTO videos(slug,title,category,video_url,status,source_upload_id) VALUES($1,$2,'Viral',$3,'draft',$4)",
    [recoveredSlug, "Recovered test upload", "/api/media/" + recoveredSlug + ".mp4", uploadId]
  );
  const completionBody = { title: "Retry a completed upload", category: "Viral", status: "draft" };
  for (let n = 0; n < 2; n++) {
    const complete = await request(`/api/admin/uploads/${uploadId}/complete`, "POST", completionBody);
    assert.equal(complete.response.status, 200);
    assert.equal(complete.data.replayed, true);
    assert.equal(complete.data.video.slug, recoveredSlug);
  }
  const resumed = await request(`/api/admin/uploads/${uploadId}`);
  assert.equal(resumed.response.status, 200);
  assert.equal(resumed.data.completed, true);
  assert.equal(resumed.data.slug, recoveredSlug);
  const expiredUploadId = randomUUID();
  pendingUploadIds.push(expiredUploadId, uploadId);
  await db.query(
    "INSERT INTO viral_media_uploads(id,filename,extension,size_bytes,received_bytes,created_at) VALUES($1,'expired-test.mp4','mp4',12,4,NOW()-INTERVAL '25 hours'),($2,'completed-test.mp4','mp4',12,12,NOW()-INTERVAL '25 hours')",
    [expiredUploadId, uploadId]
  );
  const expired = await request(`/api/admin/uploads/${expiredUploadId}`);
  assert.equal(expired.response.status, 410, "An expired incomplete upload tells the browser to start a fresh transfer");
  const completedDespiteExpiry = await request(`/api/admin/uploads/${uploadId}`);
  assert.equal(completedDespiteExpiry.response.status, 200, "A durable completion receipt takes precedence over an expired transfer");
  assert.equal(completedDespiteExpiry.data.completed, true);
  assert.equal(completedDespiteExpiry.data.slug, recoveredSlug);
  await request(`/api/admin/uploads/${uploadId}`, "DELETE");
  assert.equal((await rows([recoveredSlug])).length, 1, "Cancelling a finished upload cannot delete its completed video");
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM videos WHERE source_upload_id=$1", [uploadId])).rows[0].count), 1);

  const legacySlug = prefix + "-legacy";
  await db.query(
    "INSERT INTO videos(slug,title,video_url,status,created_at) VALUES($1,'Legacy clip','https://example.invalid/legacy.mp4','published','2025-01-01T12:00:00Z')",
    [legacySlug]
  );
  const schema = await fs.readFile(new URL("../database/schema.sql", import.meta.url), "utf8");
  await db.query(schema);
  await db.query(schema);
  const legacy = (await rows([legacySlug]))[0];
  assert.equal(legacy.published_at.toISOString(), legacy.created_at.toISOString(), "Idempotent migration retains the original ordering of existing clips");

  console.log("Batch publication integration passed: order, rollover, atomic rejection, concurrent replay, publication timestamps and completion recovery.");
} finally {
  if (pendingUploadIds.length) await db.query("DELETE FROM viral_media_uploads WHERE id=ANY($1::uuid[])", [pendingUploadIds]);
  await db.query("DELETE FROM videos WHERE slug LIKE $1", [prefix + "%"]);
  await db.end();
}

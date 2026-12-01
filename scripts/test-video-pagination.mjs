import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";

const base = process.env.SMOKE_BASE_URL || "http://127.0.0.1:3000";
const connectionString = process.env.DATABASE_URL;
for (const value of [base, connectionString]) {
  if (!value || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname)) {
    throw new Error("Pagination fixtures may only run against an isolated local app and database.");
  }
}
const pool = new pg.Pool({ connectionString });
const prefix = "pagination-" + randomBytes(5).toString("hex");
const initial = [];

async function add(index, { draft = false, newer = false } = {}) {
  const slug = `${prefix}-${String(index).padStart(2, "0")}`;
  const date = new Date(Date.UTC(2026, newer ? 8 : 7, 1, 0, index)).toISOString();
  await pool.query(
    `INSERT INTO videos(slug,title,artist,category,video_url,status,created_at,published_at)
     VALUES($1,$2,'Pagination test',$3,'https://example.test/test.mp4',$4,$5,$6)`,
    [slug, slug, index < 16 ? "Viral" : "Sports", draft ? "draft" : "published", date, draft ? null : date]
  );
  return slug;
}

async function page(number, extra = {}) {
  const query = new URLSearchParams({ q: prefix, page: String(number), ...extra });
  const response = await fetch(base + "/?" + query);
  assert.equal(response.status, 200);
  const html = await response.text();
  const grid = html.split('class="video-grid v3-video-grid"')[1]?.split('<nav class="viral-pagination"')[0] || "";
  const slugs = [...grid.matchAll(/href="\/watch\/([a-z0-9-]+)"/g)].map(match => match[1]);
  return { html, slugs: [...new Set(slugs)] };
}

try {
  for (let i = 0; i < 21; i++) initial.push(await add(i));
  await add(99, { draft: true, newer: true });
  const expected = [...initial].reverse();
  const one = await page(1), two = await page(2), three = await page(3);
  assert.deepEqual(one.slugs, expected.slice(0, 10));
  assert.deepEqual(two.slugs, expected.slice(10, 20));
  assert.deepEqual(three.slugs, expected.slice(20));
  assert.equal(new Set([...one.slugs, ...two.slugs, ...three.slugs]).size, 21);
  assert.ok(!one.html.includes('href="/watch/' + prefix + '-99"'), "Draft must not be public");
  assert.ok(two.html.includes('aria-current="page"'), "Current page must be accessible");
  assert.ok(two.html.includes("10<!-- --> videos por página") || two.html.includes("10 videos por página"));
  assert.ok(two.html.includes("q=" + prefix + "&amp;page=3#discover"), "Next link keeps the active search");

  const category = await page(2, { category: "Viral" });
  assert.deepEqual(category.slugs, initial.slice(0, 6).reverse());
  assert.ok(category.html.includes("category=Viral&amp;q=" + prefix), "Pagination keeps category and query");
  assert.deepEqual((await page(1, { sort: "az" })).slugs, initial.slice(0, 10));
  assert.deepEqual((await page(2, { sort: "az" })).slugs, initial.slice(10, 20));
  for (const invalid of ["-1", "0", "1.5", "2bad", "NaN"]) {
    assert.deepEqual((await page(invalid)).slugs, one.slugs, "Invalid page defaults safely: " + invalid);
  }
  assert.deepEqual((await page(99999)).slugs, three.slugs, "Oversized page clamps to last page");
  const added = [];
  for (let i = 21; i < 31; i++) added.push(await add(i, { newer: true }));
  assert.deepEqual((await page(1)).slugs, added.reverse(), "New ten appear on page 1");
  assert.deepEqual((await page(2)).slugs, one.slugs, "Previous first ten move to page 2");
  assert.deepEqual((await page(3)).slugs, two.slugs, "Previous second ten move to page 3");
  assert.deepEqual((await page(4)).slugs, three.slugs);
  const oldWatch = await fetch(base + "/watch/" + initial[0]);
  assert.equal(oldWatch.status, 200, "Older watch links stay available");
  console.log("Video pagination passed: 10/10/1, batch rollover, drafts, ordering, search/category/sort, page validation and old watch links.");
} finally {
  await pool.query("DELETE FROM videos WHERE slug LIKE $1", [prefix + "-%"]);
  await pool.end();
}

import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isAdmin } from "@/lib/auth";
import { sameOrigin } from "@/lib/community";
import { database } from "@/lib/db";

export const runtime = "nodejs";

const slugSchema = z.string().min(1).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const batchSchema = z.object({
  slugs: z.array(slugSchema).min(1).max(10).refine(slugs => new Set(slugs).size === slugs.length),
  featuredSlug: slugSchema.nullable().optional()
}).strict().refine(data => !data.featuredSlug || data.slugs.includes(data.featuredSlug));

type BatchVideo = {
  slug: string;
  status: "draft" | "published";
  publication_batch_key: string | null;
};

export async function POST(req: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!sameOrigin(req)) return NextResponse.json({ error: "Invalid request origin." }, { status: 403 });
  const parsed = batchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({
    error: "Choose 1 to 10 different saved videos in order. The featured video must be in this batch."
  }, { status: 400 });

  const { slugs } = parsed.data;
  const featuredSlug = parsed.data.featuredSlug ?? null;
  const batchKey = createHash("sha256").update(JSON.stringify({ slugs, featuredSlug })).digest("hex");
  const client = await database().connect().catch(() => null);
  if (!client) return NextResponse.json({ error: "Database unavailable. Your saved drafts are safe." }, { status: 503 });

  try {
    await client.query("BEGIN");
    // One lock coordinates batch, single-video publication and featured changes.
    // Lock before looking up rows so simultaneous retries observe the first commit.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('streetstar:video-publication'))");
    const result = await client.query<BatchVideo>(
      "SELECT slug,status,publication_batch_key FROM videos WHERE slug=ANY($1::text[]) ORDER BY id FOR UPDATE",
      [slugs]
    );
    if (result.rows.length !== slugs.length) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "A saved video could not be found. No videos were published." }, { status: 409 });
    }

    // Replaying the identical successful request must not resurface older videos
    // or overwrite a featured selection made later by the owner.
    if (result.rows.every(video => video.status === "published" && video.publication_batch_key === batchKey)) {
      await client.query("COMMIT");
      return NextResponse.json({ ok: true, slugs, count: slugs.length, replayed: true });
    }
    if (result.rows.some(video => video.status !== "draft")) {
      await client.query("ROLLBACK");
      return NextResponse.json({
        error: "This batch contains a video that was already published or changed. No videos were reordered."
      }, { status: 409 });
    }

    if (featuredSlug) await client.query("UPDATE videos SET featured=FALSE WHERE featured=TRUE");
    // Keep the entire batch ahead of earlier publications, even when consecutive
    // requests finish only milliseconds apart. Item 1 is the newest within it.
    const timestamp = await client.query<{ published_at: string }>(
      `SELECT GREATEST(clock_timestamp(),
        COALESCE(MAX(COALESCE(published_at,created_at)) + INTERVAL '10 milliseconds',clock_timestamp()))::text AS published_at
       FROM videos WHERE status='published'`
    );
    await client.query(
      `UPDATE videos AS video SET status='published',
         published_at=$2::timestamptz - (ordered.position-1) * INTERVAL '1 millisecond',
         publication_batch_key=$3, featured=COALESCE(video.slug=$4::text,FALSE)
       FROM unnest($1::text[]) WITH ORDINALITY AS ordered(slug,position)
       WHERE video.slug=ordered.slug`,
      [slugs, timestamp.rows[0].published_at, batchKey, featuredSlug]
    );
    await client.query("COMMIT");
    return NextResponse.json({ ok: true, slugs, count: slugs.length, replayed: false });
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    return NextResponse.json({ error: "Could not publish this batch. Your saved drafts are safe; retry publishing." }, { status: 503 });
  } finally {
    client.release();
  }
}

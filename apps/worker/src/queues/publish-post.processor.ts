import { InjectQueue, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Logger } from "@nestjs/common";
import type { Job, Queue } from "bullmq";
import { MetaApiError, MetaClient, TokenCrypto } from "@scm/meta";
import { QUEUE_NAMES } from "./queue-names";
import { PrismaService } from "../prisma.service";
import { JobRecorder } from "../job-recorder.service";
import { META_CLIENT, TOKEN_CRYPTO } from "../meta.factory";

export interface PublishPostJobData {
  postId: string;
  postPageId: string;
  workspaceId: string;
}

/**
 * Publishes one post to one Facebook page via Meta Graph API.
 * - text        -> POST /{page}/feed {message[, link]}
 * - photo       -> POST /{page}/photos {url, caption, published=true}
 * - multi_photo -> unpublished /photos per image -> /feed with attached_media[i]
 * Idempotent: an already-published post_page is skipped (safe BullMQ retry).
 */
@Processor(QUEUE_NAMES.publishPost)
export class PublishPostProcessor extends WorkerHost {
  private readonly logger = new Logger(PublishPostProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly recorder: JobRecorder,
    @Inject(META_CLIENT) private readonly meta: MetaClient,
    @Inject(TOKEN_CRYPTO) private readonly crypto: TokenCrypto,
    @InjectQueue(QUEUE_NAMES.publishComment) private readonly commentQueue: Queue,
  ) {
    super();
  }

  async process(job: Job<PublishPostJobData>): Promise<void> {
    const { postPageId, workspaceId } = job.data;
    const { job: scheduledJob, attemptNo } = await this.recorder.attemptStart(job.id);

    const pp = await this.prisma.postPage.findUnique({
      where: { id: postPageId },
      include: {
        socialPage: true,
        post: { include: { media: { include: { mediaAsset: true }, orderBy: { position: "asc" } } } },
      },
    });
    if (!pp || pp.post.workspaceId !== workspaceId) {
      this.logger.warn(`postPage ${postPageId} gone or wrong workspace — dropping job`);
      return;
    }
    if (pp.status === "published") {
      await this.enqueueFirstComment(pp, pp.fbPostId!, (pp.photoIds as Record<string, string> | null) ?? {});
      this.logger.log(`postPage ${postPageId} already published — idempotent skip`);
      await this.recorder.attemptSuccess(scheduledJob?.id, attemptNo, { skipped: true });
      return;
    }

    try {
      const tokenRow = await this.prisma.socialToken.findFirst({
        where: { socialPageId: pp.socialPageId, kind: "page", isValid: true },
        orderBy: { createdAt: "desc" },
      });
      if (!tokenRow) throw new Error("No valid page token — reconnect the Facebook account");
      const pageToken = this.crypto.decrypt(tokenRow.tokenEncrypted);
      const pageId = pp.socialPage.pageId;
      const message = pp.bodyOverride ?? pp.post.body;

      let metaResponse: object;
      let fbPostId: string;
      const photoIds: Record<string, string> = {};
      switch (pp.post.kind) {
        case "text": {
          const params: Record<string, string> = { message };
          if (pp.post.linkUrl) params.link = pp.post.linkUrl;
          const r = await this.meta.createFeedPost(pageId, pageToken, params);
          fbPostId = r.id;
          metaResponse = r as object;
          break;
        }
        case "photo": {
          const pm0 = pp.post.media[0];
          const media = pm0?.mediaAsset;
          if (!media) throw new Error("photo post has no media attached");
          const r = await this.meta.uploadPhoto(pageId, pageToken, media.url, true, pm0?.caption || message);
          fbPostId = r.post_id ?? r.id;
          photoIds[media.id] = r.id;
          metaResponse = r as object;
          break;
        }
        case "multi_photo": {
          const fbids: string[] = [];
          for (const pm of pp.post.media) {
            const up = await this.meta.uploadPhoto(pageId, pageToken, pm.mediaAsset.url, false, pm.caption ?? undefined);
            fbids.push(up.id);
            photoIds[pm.mediaAssetId] = up.id;
          }
          const params: Record<string, string> = { message };
          fbids.forEach((id, i) => {
            params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id });
          });
          const r = await this.meta.createFeedPost(pageId, pageToken, params);
          fbPostId = r.id;
          metaResponse = { post: r, uploadedPhotos: fbids };
          break;
        }
        case "album": {
          // Preferred: one feed post with all photos attached (same collage look as
          // multi_photo — FB documents no hard cap; our 10 was self-imposed).
          // Resume: photoIds on postPage tracks already-uploaded unpublished photos.
          const prior = (pp.photoIds as Record<string, string> | null) ?? {};
          Object.assign(photoIds, prior);
          if (!prior._feedFailed) {
            try {
              const fbids: string[] = [];
              let i = 0;
              for (const pm of pp.post.media) {
                if (photoIds[pm.mediaAssetId]) { fbids.push(photoIds[pm.mediaAssetId]!); continue; }
                const up = await this.meta.uploadPhoto(pageId, pageToken, pm.mediaAsset.url, false, pm.caption ?? undefined);
                fbids.push(up.id);
                photoIds[pm.mediaAssetId] = up.id;
                await this.prisma.postPage.update({
                  where: { id: pp.id },
                  data: { photoIds },
                });
                if (++i % 20 === 0) this.logger.log(`album post: ${i} photos staged`);
                await new Promise((r) => setTimeout(r, 400)); // space out uploads to stay under FB rate limits
              }
              const params: Record<string, string> = { message };
              fbids.forEach((id, idx) => {
                params[`attached_media[${idx}]`] = JSON.stringify({ media_fbid: id });
              });
              const r = await this.meta.createFeedPost(pageId, pageToken, params);
              fbPostId = r.id;
              metaResponse = { post: r, uploadedPhotos: fbids.length };
              break;
            } catch (e) {
              this.logger.warn(`attached_media post with ${pp.post.media.length} photos failed — falling back to album upload: ${e instanceof Error ? e.message : e}`);
              await this.prisma.postPage.update({
                where: { id: pp.id },
                data: { photoIds: { ...photoIds, _feedFailed: "1" } },
              });
            }
          }

          // Fallback: upload into an existing (or new) page album.
          let albumId = prior._album;
          if (!albumId) {
            const title = (message.split("\n")[0] ?? "").trim().slice(0, 100) || "Album";
            try {
              const album = await this.meta.createAlbum(pageId, pageToken, { name: title, message });
              albumId = album.id;
              this.logger.log(`album ${albumId} created on page ${pageId} — uploading ${pp.post.media.length} photos`);
            } catch (e) {
              // Apps can't always create albums (#3). Fall back to the page's existing
              // timeline/mobile album — uploading into an existing album is allowed.
              if (!(e instanceof MetaApiError) || e.fbCode !== 3) throw e;
              const albums = await this.meta.listAlbums(pageId, pageToken);
              const target =
                albums.find((a) => a.type === "wall") ??
                albums.find((a) => a.type === "mobile") ??
                albums.find((a) => /timeline|mobile/i.test(a.name ?? "")) ??
                albums[0];
              if (!target) throw e;
              albumId = target.id;
              this.logger.log(`album create denied (#3) — falling back to existing album ${albumId} (${target.name ?? target.type}) on page ${pageId}`);
            }
          }
          let i = 0;
          for (const pm of pp.post.media) {
            if (prior[`_album_${pm.mediaAssetId}`]) continue; // already in the album on a previous attempt
            const up = await this.meta.uploadPhotoToAlbum(albumId, pageToken, pm.mediaAsset.url, pm.caption ?? undefined);
            photoIds[pm.mediaAssetId] = up.id;
            await this.prisma.postPage.update({
              where: { id: pp.id },
              data: { photoIds: { ...photoIds, _album: albumId, [`_album_${pm.mediaAssetId}`]: "1" } },
            });
            if (++i % 20 === 0) this.logger.log(`album ${albumId}: ${i}/${pp.post.media.length} photos uploaded`);
            await new Promise((r) => setTimeout(r, 400));
          }
          fbPostId = albumId; // album is commentable: /{album-id}/comments
          metaResponse = { albumId, photoCount: pp.post.media.length };
          break;
        }
        default:
          throw new Error(`unknown post kind '${pp.post.kind}'`);
      }

      await this.prisma.$transaction([
        this.prisma.postPage.update({
          where: { id: pp.id },
          data: {
            status: "published",
            fbPostId,
            photoIds,
            publishedAt: new Date(),
            attemptCount: { increment: 1 },
          },
        }),
        this.prisma.socialPage.update({
          where: { id: pp.socialPageId },
          data: { tokenStatus: "valid" },
        }),
      ]);
      await this.recomputePostStatus(pp.postId);
      this.logger.log(`published post ${pp.postId} -> page ${pageId} as ${fbPostId}`);
      // Enqueue outside the publish catch so a queue outage cannot mark an already-live post as failed.
      await this.enqueueFirstComment(pp, fbPostId, photoIds);
      await this.recorder.attemptSuccess(scheduledJob?.id, attemptNo, metaResponse);
    } catch (e) {
      const published = await this.prisma.postPage.findUnique({ where: { id: pp.id }, select: { status: true } });
      if (published?.status === "published") throw e;
      const err = this.describeError(e);
      const final = !err.retriable || (job.attemptsMade ?? 0) + 1 >= (job.opts.attempts ?? 3);
      await this.prisma.postPage.update({
        where: { id: pp.id },
        data: {
          status: final ? "failed" : "queued",
          lastError: err as object,
          attemptCount: { increment: 1 },
        },
      });
      if (final) {
        await this.recomputePostStatus(pp.postId);
        await this.recorder.notify(
          workspaceId,
          "post.failed",
          "Post failed on a page",
          `${pp.socialPage.name}: ${err.message}`,
          { postId: pp.postId, page: pp.socialPage.name },
        );
      }
      await this.recorder.attemptFailure(scheduledJob?.id, attemptNo, err, final);
      if (!final) throw e; // retriable: let BullMQ run the retry policy
    }
  }

  /** Post status = aggregate of its page results. */
  private async recomputePostStatus(postId: string) {
    const pages = await this.prisma.postPage.findMany({ where: { postId } });
    const statuses = pages.map((p) => p.status);
    let status: "publishing" | "published" | "partial" | "failed" = "publishing";
    if (statuses.every((s) => s === "published")) status = "published";
    else if (statuses.every((s) => s === "failed" || s === "skipped")) status = "failed";
    else if (statuses.some((s) => s === "published" || s === "failed" || s === "skipped")) status = "partial";
    const done = status === "published" || status === "failed" || status === "partial";
    await this.prisma.post.update({
      where: { id: postId },
      data: { status, ...(status === "published" && { publishedAt: new Date() }), ...(done && status === "failed" ? {} : {}) },
    });
  }

  /**
   * First-comments flow: after a post lands on a page, queue every configured
   * comment against its selected photo or the page's new fbPostId (FB allows 1 image per comment —
   * multi-image = multi comments). Idempotent via fc-{postPageId}-{i} keys.
   */
  private async enqueueFirstComment(
    pp: { id: string; postId: string; socialPageId: string; post: { workspaceId: string; createdBy: string; firstComments: unknown; commentDelaySec: number | null } },
    fbPostId: string,
    photoIds: Record<string, string>,
  ) {
    const items = Array.isArray(pp.post.firstComments)
      ? (pp.post.firstComments as { body?: string | null; mediaId?: string | null; targetMediaId?: string | null }[])
      : [];
    for (const [i, c] of items.entries()) {
      if (!c.body && !c.mediaId) continue;
      const targetId = c.targetMediaId ? photoIds[c.targetMediaId] : fbPostId;
      if (!targetId) throw new Error(`Missing Facebook photo ID for product photo ${c.targetMediaId}`);
      const idem = `fc-${pp.id}-${i}`;
      const existing = await this.prisma.comment.findFirst({
        where: { workspaceId: pp.post.workspaceId, idempotencyKey: idem },
      });
      if (existing && existing.status !== "queued") continue;
      const comment = existing ?? await this.prisma.comment.create({
        data: {
          workspaceId: pp.post.workspaceId,
          socialPageId: pp.socialPageId,
          postId: pp.postId,
          fbTargetId: targetId,
          body: c.body ?? null,
          mediaAssetId: c.mediaId ?? null,
          idempotencyKey: idem,
          status: "queued",
          createdBy: pp.post.createdBy,
        },
      });
      await this.commentQueue.add(
        "publish",
        { commentId: comment.id, workspaceId: pp.post.workspaceId },
        {
          jobId: `cm-${comment.id}`,
          delay: Math.max(0, (pp.post.commentDelaySec ?? 0) * 1000) * i,
          attempts: 3,
          backoff: { type: "exponential", delay: 15_000 },
          removeOnComplete: 100,
          removeOnFail: 500,
        },
      );
      this.logger.log(`queued first-comment ${comment.id} on ${targetId} (delay ${Math.max(0, (pp.post.commentDelaySec ?? 0) * 1000) * i}ms)`);
    }
  }

  private describeError(e: unknown): { message: string; code?: number; subcode?: number; retriable: boolean } {
    if (e instanceof MetaApiError) {
      // Meta code 32 = page token invalid, 190 = token expired, 368 = temporarily blocked
      const retriable = e.status >= 500 || e.fbCode === 2 || e.fbCode === 4 || e.fbCode === 17;
      return { message: e.message, ...(e.fbCode !== undefined && { code: e.fbCode }), ...(e.fbSubcode !== undefined && { subcode: e.fbSubcode }), retriable };
    }
    return { message: e instanceof Error ? e.message : String(e), retriable: true };
  }
}

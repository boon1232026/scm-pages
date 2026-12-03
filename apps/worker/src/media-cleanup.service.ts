import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "./prisma.service";
import { S3Service } from "./s3.service";

const PENDING_COMMENT_STATUSES = ["queued", "scheduled", "publishing"] as const;
const ACTIVE_POST_STATUSES = ["draft", "queued", "scheduled", "publishing"] as const;
const PENDING_PAGE_STATUSES = ["queued", "publishing"] as const;
const BATCH = 500;
const CONCURRENCY = 8;

/**
 * Media lifecycle: originals are only needed while a post/comment is pending
 * (Meta fetches the file at publish time). Once everything referencing an
 * asset is done, the original can go — the thumbnail + DB row stay forever.
 *
 * Eligibility:
 *  - status ready, thumbnail exists, original not yet purged, not deleted
 *  - no pending Comment / Post / PostPage references it
 *  - age > TTL: used assets MEDIA_ORIGINAL_USED_TTL_DAYS (default 30),
 *    never-used library uploads MEDIA_ORIGINAL_UNUSED_TTL_DAYS (default 90)
 *
 * Runs once at worker boot (catches up after deploys) then every
 * MEDIA_CLEANUP_INTERVAL_HOURS (default 6).
 */
@Injectable()
export class MediaCleanupService implements OnModuleInit {
  private readonly logger = new Logger(MediaCleanupService.name);
  private readonly usedTtlDays: number;
  private readonly unusedTtlDays: number;
  private readonly intervalHours: number;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    config: ConfigService,
  ) {
    this.usedTtlDays = Number(config.get("MEDIA_ORIGINAL_USED_TTL_DAYS") ?? 30);
    this.unusedTtlDays = Number(config.get("MEDIA_ORIGINAL_UNUSED_TTL_DAYS") ?? 90);
    this.intervalHours = Number(config.get("MEDIA_CLEANUP_INTERVAL_HOURS") ?? 6);
  }

  onModuleInit() {
    void this.run();
    setInterval(() => void this.run(), this.intervalHours * 3600_000).unref();
  }

  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const usedCutoff = new Date(Date.now() - this.usedTtlDays * 86400_000);
      const unusedCutoff = new Date(Date.now() - this.unusedTtlDays * 86400_000);
      let purged = 0;
      let scanned = 0;

      for (;;) {
        const batch = await this.prisma.mediaAsset.findMany({
          where: {
            status: "ready",
            thumbnailUrl: { not: null },
            originalPurgedAt: null,
            deletedAt: null,
            AND: [
              {
                OR: [
                  {
                    createdAt: { lt: usedCutoff },
                    comments: { some: {} },
                    postMedia: { some: {} },
                  },
                  { createdAt: { lt: unusedCutoff } },
                ],
              },
              { comments: { none: { status: { in: [...PENDING_COMMENT_STATUSES] } } } },
              {
                postMedia: {
                  none: {
                    OR: [
                      { post: { status: { in: [...ACTIVE_POST_STATUSES] } } },
                      { post: { pages: { some: { status: { in: [...PENDING_PAGE_STATUSES] } } } } },
                    ],
                  },
                },
              },
            ],
          },
          select: { id: true, storageKey: true },
          take: BATCH,
        });
        if (!batch.length) break;
        scanned += batch.length;

        for (let i = 0; i < batch.length; i += CONCURRENCY) {
          await Promise.all(
            batch.slice(i, i + CONCURRENCY).map(async (m) => {
              try {
                await this.s3.remove(m.storageKey);
                await this.prisma.mediaAsset.update({
                  where: { id: m.id },
                  data: { originalPurgedAt: new Date() },
                });
                purged++;
              } catch (e) {
                this.logger.warn(`purge failed for media ${m.id}: ${e}`);
              }
            }),
          );
        }
        if (batch.length < BATCH) break;
      }

      if (purged || scanned) {
        this.logger.log(`media cleanup: scanned ${scanned}, purged ${purged} original(s)`);
      }
    } catch (e) {
      this.logger.error(`media cleanup failed: ${e}`);
    } finally {
      this.running = false;
    }
  }
}

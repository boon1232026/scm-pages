import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "./prisma.service";
import { S3Service } from "./s3.service";

const BATCH = 500;
const CONCURRENCY = 4;

function eligibleForPurge(usedCutoff: Date, unusedCutoff: Date): Prisma.MediaAssetWhereInput {
  const unfinishedPage = {
    OR: [
      { status: { not: "published" as const } },
      { publishedAt: null },
      { publishedAt: { gte: usedCutoff } },
    ],
  };
  return {
    status: "ready",
    thumbnailUrl: { not: null },
    originalPurgedAt: null,
    deletedAt: null,
    OR: [
      {
        createdAt: { lt: usedCutoff },
        OR: [{ comments: { some: {} } }, { postMedia: { some: {} } }],
        comments: {
          none: {
            OR: [
              { status: { not: "published" } },
              { publishedAt: null },
              { publishedAt: { gte: usedCutoff } },
            ],
          },
        },
        postMedia: {
          none: {
            post: {
              OR: [
                { status: { not: "published" } },
                { publishedAt: null },
                { publishedAt: { gte: usedCutoff } },
                { pages: { none: {} } },
                { pages: { some: unfinishedPage } },
              ],
            },
          },
        },
      },
      {
        createdAt: { lt: unusedCutoff },
        comments: { none: {} },
        postMedia: { none: {} },
      },
    ],
  };
}

/**
 * Media lifecycle: originals are only needed while a post/comment is pending
 * (Meta fetches the file at publish time). Once everything referencing an
 * asset is done, the original can go — the thumbnail + DB row stay forever.
 *
 * Eligibility:
 *  - status ready, thumbnail exists, original not yet purged, not deleted
 *  - every referenced Comment / Post / PostPage was published before cutoff
 *  - age > TTL: used assets MEDIA_ORIGINAL_USED_TTL_DAYS (default 1),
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
    this.usedTtlDays = Number(config.get("MEDIA_ORIGINAL_USED_TTL_DAYS") ?? 1);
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
      const eligibility = eligibleForPurge(usedCutoff, unusedCutoff);
      let purged = 0;
      let scanned = 0;

      for (;;) {
        const batch = await this.prisma.mediaAsset.findMany({
          where: eligibility,
          select: { id: true, storageKey: true },
          take: BATCH,
        });
        if (!batch.length) break;
        scanned += batch.length;
        const beforeBatch = purged;

        for (let i = 0; i < batch.length; i += CONCURRENCY) {
          await Promise.all(
            batch.slice(i, i + CONCURRENCY).map(async (m) => {
              try {
                const stillEligible = await this.prisma.mediaAsset.findFirst({
                  where: { AND: [eligibility, { id: m.id }] },
                  select: { id: true },
                });
                if (!stillEligible) return;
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
        if (batch.length < BATCH || purged === beforeBatch) break;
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

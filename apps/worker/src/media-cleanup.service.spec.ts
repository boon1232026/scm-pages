import { describe, expect, it, vi } from "vitest";
import { MediaCleanupService } from "./media-cleanup.service";

function setup(stillEligible = true) {
  const prisma = {
    mediaAsset: {
      findMany: vi.fn(async (_args?: unknown) => [{ id: "media-1", storageKey: "original.jpg" }]),
      findFirst: vi.fn(async () => stillEligible ? { id: "media-1" } : null),
      update: vi.fn(async () => ({})),
    },
  };
  const s3 = { remove: vi.fn(async () => undefined) };
  const service = new MediaCleanupService(
    prisma as never, s3 as never,
    { get: () => undefined } as never,
  );
  return { service, prisma, s3 };
}

describe("media original cleanup", () => {
  it("requires every referenced job to have been published for 24 hours", async () => {
    const { service, prisma, s3 } = setup(false);
    await service.run();

    const where = prisma.mediaAsset.findMany.mock.calls[0]![0] as never as {
      where: { OR: Record<string, any>[] };
    };
    const used = where.where.OR[0]!;
    const unused = where.where.OR[1]!;
    expect(Date.now() - used.createdAt.lt.getTime()).toBeGreaterThanOrEqual(86400_000);
    expect(used.comments.none.OR).toEqual(expect.arrayContaining([
      { status: { not: "published" } },
      { publishedAt: null },
      { publishedAt: { gte: used.createdAt.lt } },
    ]));
    expect(used.postMedia.none.post.OR).toEqual(expect.arrayContaining([
      { status: { not: "published" } },
      { pages: { none: {} } },
      { pages: { some: { OR: expect.arrayContaining([{ status: { not: "published" } }]) } } },
    ]));
    expect(unused.comments).toEqual({ none: {} });
    expect(unused.postMedia).toEqual({ none: {} });
    expect(s3.remove).not.toHaveBeenCalled();
  });

  it("rechecks before removing an original if a new job was queued", async () => {
    const { service, prisma, s3 } = setup(false);
    await service.run();
    expect(prisma.mediaAsset.findFirst).toHaveBeenCalledOnce();
    expect(s3.remove).not.toHaveBeenCalled();
    expect(prisma.mediaAsset.update).not.toHaveBeenCalled();
  });

  it("marks the original purged only after storage confirms deletion", async () => {
    const { service, prisma, s3 } = setup();
    s3.remove.mockRejectedValueOnce(new Error("storage offline"));
    await service.run();
    expect(prisma.mediaAsset.update).not.toHaveBeenCalled();
  });

  it("deletes the original but leaves the thumbnail metadata untouched", async () => {
    const { service, prisma, s3 } = setup();
    await service.run();
    expect(s3.remove).toHaveBeenCalledWith("original.jpg");
    expect(prisma.mediaAsset.update).toHaveBeenCalledWith({
      where: { id: "media-1" },
      data: { originalPurgedAt: expect.any(Date) },
    });
    expect(s3.remove.mock.invocationCallOrder[0]).toBeLessThan(prisma.mediaAsset.update.mock.invocationCallOrder[0]!);
  });
});

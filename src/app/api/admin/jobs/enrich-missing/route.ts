import { getDatabase } from "@/db";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { queueMissingEnrichment } from "@/lib/catalog-jobs";

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  const { db } = getDatabase();
  const queued = await queueMissingEnrichment(db);
  return adminJson({ queued });
}

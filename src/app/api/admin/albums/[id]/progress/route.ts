import { z } from "zod";

import { getDatabase } from "@/db";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { updateVinylTrackProgress } from "@/lib/vinyl";

const progressInput = z.strictObject({
  trackIds: z.array(z.string().refine(isRecordId, "Invalid track ID.")).min(1).max(200),
  completed: z.boolean(),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return adminJson({ error: "Invalid album ID." }, 400);

  const body = await readCmsInput(request, progressInput);
  if (!body.ok) return body.response;

  return cmsResponse(async () => {
    const { db } = getDatabase();
    const progress = await updateVinylTrackProgress(db, id, body.data);
    return { progress };
  });
}

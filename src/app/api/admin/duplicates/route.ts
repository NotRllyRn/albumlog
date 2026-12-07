import { applyDuplicateAction, duplicateActionInput, getDuplicateReview } from "@/lib/admin-duplicates";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";

export async function GET(request: Request) {
  const blocked = await guardCms(request);
  return blocked ?? cmsResponse(getDuplicateReview);
}

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;
  const input = await readCmsInput(request, duplicateActionInput);
  if (!input.ok) return input.response;
  return cmsResponse(() => applyDuplicateAction(input.data));
}

import type { ZodType } from "zod";

import { adminJson, readBoundedJson, requireAdminApi, requireJsonContentType, requireSameOrigin } from "@/lib/auth";

export const invalidId = (kind: string) => adminJson({ error: `Invalid ${kind} ID.` }, 400);
export type IdContext = { params: Promise<{ id: string }> };

export async function guardCms(request: Request, mode: "read" | "json" | "write" = "read") {
  return (await requireAdminApi()) ??
    requireSameOrigin(request, mode === "read") ??
    (mode === "json" ? requireJsonContentType(request) : null);
}

export async function readCmsInput<T>(request: Request, schema: ZodType<T>) {
  const body = await readBoundedJson(request, 512 * 1024);
  if (!body.ok) return body;

  const result = schema.safeParse(body.data);
  if (result.success) return { ok: true as const, data: result.data };

  const issue = result.error.issues[0];
  const field = issue.path.join(".");
  return {
    ok: false as const,
    response: adminJson({ error: field ? `${field}: ${issue.message}` : issue.message }, 400),
  };
}

export class CmsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export async function cmsResponse<T>(action: () => Promise<T>, status = 200) {
  try {
    return adminJson(await action(), status);
  } catch (error) {
    if (error instanceof CmsError) return adminJson({ error: error.message }, error.status);
    const cause = error instanceof Error ? error.cause ?? error : error;
    if (cause && typeof cause === "object" && "code" in cause && cause.code === "23505") {
      return adminJson({ error: "A record already uses that slug or provider ID." }, 409);
    }
    throw error;
  }
}

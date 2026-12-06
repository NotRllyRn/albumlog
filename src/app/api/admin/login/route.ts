import {
  adminJson,
  createAdminSession,
  maxPasswordBytes,
  readBoundedJson,
  requireJsonContentType,
  requireSameOrigin,
  reserveLoginAttempt,
  verifyAdminPassword,
} from "@/lib/auth";

export async function POST(request: Request) {
  const blocked = requireSameOrigin(request) ?? requireJsonContentType(request);
  if (blocked) return blocked;

  const attempt = reserveLoginAttempt(request.headers);
  if ("retryAfter" in attempt) {
    return adminJson({ error: "Too many attempts. Try again later." }, 429, {
      "Retry-After": String(attempt.retryAfter),
    });
  }

  const parsed = await readBoundedJson(request);
  if (!parsed.ok) {
    attempt.release();
    return parsed.response;
  }

  const body = parsed.data;
  const password = body && typeof body === "object" && "password" in body ? body.password : null;
  if (typeof password !== "string" || !password || Buffer.byteLength(password) > maxPasswordBytes) {
    attempt.release();
    return adminJson({ error: "Enter a password." }, 400);
  }

  if (!(await verifyAdminPassword(password))) {
    return adminJson({ error: "Incorrect password." }, 401);
  }

  attempt.release();
  await createAdminSession();
  return adminJson({ authenticated: true });
}

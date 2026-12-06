import Link from "next/link";
import { redirect } from "next/navigation";

import { AdminBrand } from "@/components/admin/admin-brand";
import { LoginForm } from "@/components/admin/login-form";
import { safeAdminPath } from "@/lib/admin-path";
import { getAdminSession } from "@/lib/auth";

export default async function AdminLogin({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const { next } = await searchParams;
  const nextPath = safeAdminPath(typeof next === "string" ? next : undefined);
  if (await getAdminSession()) redirect(nextPath);

  return (
    <main className="grid min-h-dvh place-items-center px-5 py-12">
      <div className="w-full max-w-sm">
        <div className="rounded-xl border border-border bg-card p-7 sm:p-9">
          <AdminBrand />
          <h1 className="admin-display mt-8 text-5xl leading-none">Admin sign in</h1>
          <LoginForm nextPath={nextPath} />
        </div>
        <Link href="/" className="mt-4 inline-flex min-h-11 items-center text-muted-foreground hover:text-foreground">
          Back to public site
        </Link>
      </div>
    </main>
  );
}

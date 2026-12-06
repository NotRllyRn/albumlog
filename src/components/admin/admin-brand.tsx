import Link from "next/link";

export function AdminBrand() {
  return (
    <Link href="/admin" className="inline-flex min-h-11 items-center gap-2.5">
      <span aria-hidden className="grid size-6 place-items-center rounded-full bg-foreground">
        <span className="size-2 rounded-full bg-primary" />
      </span>
      <span className="admin-display text-[1.8rem] leading-none">albumlog</span>
    </Link>
  );
}

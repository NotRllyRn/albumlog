export const adminPathHeader = "x-albumlog-admin-path";

export function safeAdminPath(next: string | null | undefined): string {
  if (!next || /[\\\u0000-\u0020\u007f]/.test(next) || !/^\/admin(?:[/?#]|$)/.test(next)) {
    return "/admin";
  }

  const url = new URL(next, "https://albumlog.invalid");
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).replace(/\/+$/, "");
  } catch {
    return "/admin";
  }
  return path === "/admin" || (path.startsWith("/admin/") && path !== "/admin/login")
    ? url.pathname + url.search + url.hash
    : "/admin";
}

export function adminLoginPath(next: string): string {
  return `/admin/login?next=${encodeURIComponent(safeAdminPath(next))}`;
}

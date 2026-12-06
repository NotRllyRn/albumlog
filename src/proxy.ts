import { NextResponse, type NextRequest } from "next/server";

import { adminPathHeader } from "@/lib/admin-path";

export function proxy(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(adminPathHeader, request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  matcher: "/admin/:path*",
};

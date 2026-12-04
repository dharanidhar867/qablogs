import { convexAuthNextjsProxy, nextjsProxyRedirect } from "@/lib/convexAuth";

// Next.js 16 `proxy.ts`. Refreshes the Convex Auth session before it expires and redirects:
// signed-out users away from the portal/admin, signed-in users away from sign-in/sign-up.
// Staff checks happen in Convex, which is the source of truth.
const AUTH_PAGES = new Set(["/sign-in", "/sign-up"]);
const isProtected = (path: string) => /^\/(dashboard|sites|admin)(\/|$)/.test(path);

export default convexAuthNextjsProxy(async (request, { isAuthenticated }) => {
  const path = request.nextUrl.pathname;
  if (AUTH_PAGES.has(path) && (await isAuthenticated())) {
    return nextjsProxyRedirect(request, "/dashboard");
  }
  if (isProtected(path) && !(await isAuthenticated())) {
    return nextjsProxyRedirect(request, "/sign-in");
  }
});

export const config = {
  // Keep the /auth route handlers and static assets out of the proxy.
  matcher: ["/((?!auth(?:/|$)|_next/static|_next/image|favicon.ico).*)"],
};

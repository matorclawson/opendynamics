// One registry drives navigation, breadcrumbs, the search palette and which paths the server answers with the app.
const DOC = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const route = (path: string, page: string, nav: string, crumbs: ([string, string] | [null])[]) => ({ path, page, nav, crumbs, pattern: new RegExp(`^${path.replace(":documentId", `(${DOC})`)}$`) });

export const ROUTES = [
  route("/login/callback", "page-login", "activity", [["Sign in", "/login/callback"]]),
  route("/devices", "page-devices", "settings", [["Devices", "/devices"]]),
  route("/devices/add", "page-pair", "settings", [["Devices", "/devices"],["Add device", "/devices/add"]]),
  route("/login/reset", "page-login", "activity", [["Reset sign-in", "/login/reset"]]),
  route("/activity", "page-activity", "activity", [["Activity", "/activity"]]),
  route("/inbox", "page-inbox", "inbox", [["Inbox", "/inbox"]]),
  route("/inbox/:documentId", "page-inbox", "inbox", [["Inbox", "/inbox"], [null]]),
  route("/bank", "page-bank", "bank", [["Bank", "/bank"]]),
  route("/bank/import", "page-bank", "bank", [["Bank", "/bank"], ["Import", "/bank/import"]]),
  route("/reports/expenses", "page-expenses", "reports", [["Reports", "/reports"], ["Expenses", "/reports/expenses"]]),
  route("/reports/trial-balance", "page-tb", "reports", [["Reports", "/reports"], ["Trial balance", "/reports/trial-balance"]]),
  route("/settings/about", "page-settings", "settings", [["Settings", "/settings/about"], ["About", "/settings/about"]]),
  route("/settings/security", "page-security", "settings", [["Settings", "/settings/about"], ["Security", "/settings/security"]]),
  route("/settings/updates", "page-updates", "settings", [["Settings", "/settings/about"], ["Updates", "/settings/updates"]]),
];
export const REDIRECTS: Record<string, string | undefined> = { "/": "/activity", "/login": "/activity", "/settings": "/settings/about", "/reports": "/reports/expenses" };

/** Where an address that is not itself a page leads, or undefined. An old `?tab=` bookmark names its section. */
export function redirect(pathname: string, search = "") {
  if (pathname === "/settings") {
    const section = `/settings/${new URLSearchParams(search).get("tab")}`;
    if (ROUTES.some((r) => r.path === section)) return section;
  }
  return REDIRECTS[pathname];
}

export function matchRoute(pathname: string) {
  const path = REDIRECTS[pathname] ?? pathname;
  for (const r of ROUTES) {
    const m = r.pattern.exec(path);
    if (m) return { ...r, pathname: path, documentId: m[1] ?? null };
  }
  return null;
}

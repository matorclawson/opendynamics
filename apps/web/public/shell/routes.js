// One registry drives navigation, breadcrumbs, the search palette and which paths the server answers with the app.
const DOC = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const route = (path, page, nav, crumbs) => ({ path, page, nav, crumbs, pattern: new RegExp(`^${path.replace(":documentId", `(${DOC})`)}$`) });

export const ROUTES = [
  route("/activity", "page-activity", "activity", [["Activity", "/activity"]]),
  route("/inbox", "page-inbox", "inbox", [["Inbox", "/inbox"]]),
  route("/inbox/:documentId", "page-inbox", "inbox", [["Inbox", "/inbox"], [null]]),
  route("/bank", "page-bank", "bank", [["Bank", "/bank"]]),
  route("/bank/import", "page-bank", "bank", [["Bank", "/bank"], ["Import", "/bank/import"]]),
  route("/reports/expenses", "page-expenses", "reports", [["Reports", "/reports"], ["Expenses", "/reports/expenses"]]),
  route("/reports/trial-balance", "page-tb", "reports", [["Reports", "/reports"], ["Trial balance", "/reports/trial-balance"]]),
  route("/settings/about", "page-settings", "settings", [["Settings", "/settings/about"], ["About", "/settings/about"]]),
];
export const REDIRECTS = { "/": "/activity", "/settings": "/settings/about", "/reports": "/reports/expenses" };

export function matchRoute(pathname) {
  const path = REDIRECTS[pathname] ?? pathname;
  for (const r of ROUTES) {
    const m = r.pattern.exec(path);
    if (m) return { ...r, pathname: path, documentId: m[1] ?? null };
  }
  return null;
}

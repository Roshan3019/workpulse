/**
 * Which sidebar item is lit for the current path.
 *
 * Segment-aware, not prefix: `pathname.startsWith("/app/team")` also matched
 * "/app/teams", so opening Teams lit up People as well. A page is active for
 * its exact path or for anything *under* it — never for a sibling whose name
 * merely starts the same way. Kept as a pure function so the rule is testable
 * without rendering the shell.
 */
export function isNavActive(pathname: string, href: string): boolean {
  if (href === "/app") return pathname === "/app";
  return pathname === href || pathname.startsWith(`${href}/`);
}

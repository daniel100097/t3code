import { IssueTrackerKind } from "@t3tools/contracts/issue";

export const YOUTRACK_KIND = IssueTrackerKind.make("youtrack");
export const YOUTRACK_HOST = "youtrack";

/**
 * `<site>/issue/JT-1`, `<site>/issues/JT-1` or `<site>/projects/JT/issues/JT-1`, title or not. Any
 * host may be a YouTrack server, so a site has one path segment at most: git hosts' links have more.
 */
export function parseYouTrackIssueUrl(url: URL) {
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    return null;
  }
  const [, mount, scope, number] =
    /^((?:\/[^/]+)?)(?:\/projects\/\w+)?\/issues?\/(\w+)-([1-9]\d*)(?:\/[^/]*)?$/u.exec(
      url.pathname,
    ) ?? [];
  return scope === undefined
    ? null
    : {
        host: YOUTRACK_HOST,
        workspace: `${url.host}${mount}`,
        scope,
        key: `${scope}-${number}`,
      };
}

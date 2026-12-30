import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts/issue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { mayContainStandaloneIssueLink, resolveIssueLinkTarget } from "./issueLinks.ts";

const project = (id: string, repository: string, origin?: string) =>
  ({
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("env"),
    repositoryIdentity: {
      canonicalKey: `github.com/${repository}`,
      provider: SourceControlProviderKind.make("github"),
      displayName: repository,
      owner: repository.split("/")[0],
      name: repository.split("/")[1],
      ...(origin ? { origin: { canonicalKey: `github.com/${origin}`, displayName: origin } } : {}),
    },
  }) as never;

describe("resolveIssueLinkTarget", () => {
  const projects = [project("p1", "acme/api"), project("p2", "acme/web")];

  it.each([
    {
      name: "reads an issue through the project bound to its repository",
      url: "https://github.com/acme/web/issues/7",
      expected: { projectId: "p2", scope: "acme/web", key: "7" },
    },
    {
      name: "lends a project on the same host to a repository no project is bound to",
      url: "https://github.com/other/repo/issues/9",
      expected: { projectId: "p1", scope: "other/repo", key: "9" },
    },
  ])("$name", ({ url, expected }) => {
    const target = resolveIssueLinkTarget({ url, projects });
    expect(target?.ref).toMatchObject({ tracker: "github", host: "github.com", ...expected });
  });

  it("keeps YouTrack links within the connected site, port and context path", () => {
    const tracker = IssueTrackerKind.make("youtrack");
    const workspace = "tickets.test:8443/Team";
    const site = `https://${workspace}`;
    const cloud = "acme.youtrack.cloud";
    const accountId = IssueTrackerAccountId.make("second");
    const connection = {
      tracker,
      displayName: "YouTrack",
      host: "youtrack",
      fields: { site: `https://${cloud}` },
      scopeNoun: "project",
      credential: { label: "Permanent token", helpUrl: null },
      connected: true,
      account: "julius",
      detail: null,
      workspace: cloud,
      scopes: [{ key: "WEB", name: "Cloud website" }],
    };
    const resolve = (url: string) =>
      resolveIssueLinkTarget({
        url,
        projects,
        trackers: {
          trackers: [connection],
          accounts: [
            {
              ...connection,
              accountId,
              fields: { site },
              workspace,
              scopes: [{ key: "WEB", name: "Web platform" }],
            },
          ],
          bindings: { [ProjectId.make("p1")]: { tracker, scope: "WEB" } },
          accountBindings: { [ProjectId.make("p2")]: { tracker, accountId, scope: "WEB" } },
        },
      });
    const ref = { tracker, projectId: "p2", host: "youtrack", scope: "WEB", key: "WEB-7" };
    expect(resolve(`https://${cloud}/issue/WEB-7`)).toMatchObject({
      ref: { ...ref, projectId: "p1" },
      scopeName: "Cloud website",
    });
    expect(resolve(`${site}/issue/WEB-7/fix-it?tab=comments`)).toMatchObject({
      ref,
      scopeName: "Web platform",
    });
    expect(resolve(`${site}/issue/OPS-1`)).toMatchObject({
      ref: { projectId: "p2", scope: "OPS" },
      scopeName: undefined,
    });
    expect(resolve(`${site}/projects/WEB/issues/WEB-7`)?.ref).toEqual(ref);
    expect(resolve("https://tickets.test:8443/team/issue/WEB-7")).toBeNull();
    expect(resolve("https://tickets.test/Team/issue/WEB-7")).toBeNull();
    expect(resolve("https://other.youtrack.cloud/issue/WEB-7")).toBeNull();
    expect(resolve(`http://${workspace}/issue/WEB-7`)).toBeNull();
    expect(resolve(`https://user@${workspace}/issue/WEB-7`)).toBeNull();
  });

  it("reads a Linear link through the project bound to its team, else any bound to Linear", () => {
    const trackers = {
      trackers: [
        {
          tracker: IssueTrackerKind.make("linear"),
          displayName: "Linear",
          host: "linear.app",
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
          connected: true,
          account: "julius",
          detail: null,
          workspace: "acme",
          scopes: [],
        },
      ],
      bindings: {
        [ProjectId.make("p1")]: { tracker: IssueTrackerKind.make("linear"), scope: "API" },
        [ProjectId.make("p2")]: {
          tracker: IssueTrackerKind.make("linear"),
          scope: "WEB",
          additionalScopes: ["DOCS"],
        },
      },
    };
    const resolve = (url: string) => resolveIssueLinkTarget({ url, projects, trackers });
    expect(resolve("https://linear.app/acme/issue/WEB-17/fix-it")?.ref).toEqual({
      projectId: "p2",
      tracker: "linear",
      host: "linear.app",
      scope: "WEB",
      key: "WEB-17",
    });
    expect(resolve("https://linear.app/acme/issue/DOCS-4")?.ref).toMatchObject({
      projectId: "p2",
      scope: "DOCS",
    });
    expect(resolve("https://linear.app/acme/issue/OPS-3")?.ref).toMatchObject({
      projectId: "p1",
      scope: "OPS",
      key: "OPS-3",
    });
    expect(resolve("https://linear.app.evil.example/acme/issue/WEB-17")).toBeNull();
    // Team keys repeat across workspaces; only the connected one's links are its issues.
    expect(resolve("https://linear.app/othercorp/issue/WEB-17")).toBeNull();
    expect(
      resolveIssueLinkTarget({ url: "https://linear.app/acme/issue/WEB-17", projects }),
    ).toBeNull();

    // A second account reaches its own workspace, through only the projects bound with it.
    const accountId = IssueTrackerAccountId.make("second");
    const [p1, p2] = [ProjectId.make("p1"), ProjectId.make("p2")];
    const both = (url: string) =>
      resolveIssueLinkTarget({
        url,
        projects,
        trackers: {
          ...trackers,
          accounts: [{ ...trackers.trackers[0]!, accountId, workspace: "othercorp" }],
          bindings: { [p1]: trackers.bindings[p1]! },
          accountBindings: { [p2]: { ...trackers.bindings[p2]!, accountId } },
        },
      })?.ref.projectId;
    expect([
      both("https://linear.app/othercorp/issue/WEB-17"),
      both("https://linear.app/acme/issue/WEB-17"),
    ]).toEqual(["p2", "p1"]);
  });

  it.each([
    "https://github.com.evil.example/acme/web/issues/7",
    "https://github.com/acme/web/pull/7",
  ])("leaves %s an ordinary link", (url) => {
    expect(resolveIssueLinkTarget({ url, projects })).toBeNull();
  });
});

describe("mayContainStandaloneIssueLink", () => {
  it.each([
    ["https://acme.youtrack.cloud/issue/ENG-2", true],
    ["[issue](https://tickets.test/youtrack/projects/ENG/issues/ENG-2)", true],
    ["[issue](https://linear.app/acme/issue/WEB-17)", true],
    ["[issue](https://github.com/acme/web/issues/7)", false],
  ])("classifies %s as %s", (text, expected) => {
    expect(mayContainStandaloneIssueLink(text)).toBe(expected);
  });
});

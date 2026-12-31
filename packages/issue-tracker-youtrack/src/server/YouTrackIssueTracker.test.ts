import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { StandaloneIssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as YouTrackCli from "./YouTrackCli.ts";
import * as YouTrackIssueTracker from "./YouTrackIssueTracker.ts";

interface Seen {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

/** Answers each request by `METHOD path`, the way a server mounted at /youtrack would. */
function fakeYouTrack(answers: Record<string, (seen: Seen) => unknown>) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          path: `${request.method} ${url.pathname.replace("/youtrack/api/", "")}`,
          query: url.searchParams,
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
        };
        requests.push(seen);
        const answer = answers[seen.path]?.(seen) ?? { id: "written" };
        return HttpClientResponse.fromWeb(
          request,
          answer instanceof Response ? answer : Response.json(answer),
        );
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: {
        get: () =>
          Effect.succeedSome({ token: "perm-1", fields: { site: "https://acme.test/youtrack/" } }),
      },
    }),
  );
  const tracker = YouTrackIssueTracker.make.pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<Pick<StandaloneIssueTrackerApi, "comment" | "update" | "setState">>,
    ),
    Effect.provide(Layer.mergeAll(http, host, NodeServices.layer)),
  );
  return { tracker, requests };
}

const target = { cwd: "/w/web", host: "youtrack", scope: "ENG" };
const JULIUS = { login: "julius", fullName: "Julius", avatarUrl: "/youtrack/hub/avatar/1" };

const STATES = {
  projectCustomField: {
    bundle: {
      values: [
        { name: "Open", isResolved: false },
        { name: "Old", isResolved: false, archived: true },
        { name: "Fixed", isResolved: true },
      ],
    },
  },
};
const OPEN = { $type: "StateBundleElement", name: "Open", isResolved: false };
const FIXED = { $type: "StateBundleElement", name: "Fixed", isResolved: true };
const STATE = {
  id: "f1",
  $type: "StateIssueCustomField",
  name: "State",
  value: OPEN,
  ...STATES,
};
const MACHINE = {
  ...STATE,
  $type: "StateMachineIssueCustomField",
  possibleEvents: [{ id: "resolve it", presentation: "Fixed" }],
};
const ISSUE = {
  idReadable: "ENG-7",
  summary: "Broken",
  created: 0,
  updated: 1000,
  resolved: null,
  commentsCount: 1,
  reporter: JULIUS,
  project: { shortName: "ENG" },
  tags: [{ id: "t1", name: "bug", color: { background: "#fff" } }],
  customFields: [STATE],
};

describe("YouTrackIssueTracker", () => {
  it.effect("follows CLI OAuth refreshes only within the original session and site", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const profile = { alias: "team", site: "https://example.test" };
      const config = path.join(root, "youtrack", "config.json");
      yield* fs.makeDirectory(path.dirname(config));
      const save = (oauthVersion: string, sessionId = "original") =>
        fs.writeFileString(
          config,
          JSON.stringify({
            instances: {
              team: { url: profile.site, authMethod: "oauth", sessionId, oauthVersion },
            },
          }),
        );
      yield* save("first");
      const session = {
        sessionId: "original",
        url: profile.site,
        expiresAt: 4_000_000_000,
        accessToken: "fixture-access",
        refreshToken: "fixture-refresh",
      };
      let version = "first";
      const cli = yield* YouTrackCli.make.pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Environment, { XDG_CONFIG_HOME: root }),
        Effect.provideService(YouTrackCli.WindowsRead, (target) => {
          if (target !== "youtrack-cli-oauth:team/" + version) throw new Error("Unexpected key");
          return JSON.stringify(session);
        }),
      );
      expect(yield* cli.discover).toEqual([profile]);
      const resolve = cli.resolve(yield* cli.select(profile));
      expect((yield* resolve).token === session.accessToken).toBe(true);
      version = "second";
      yield* save(version);
      session.accessToken = "fixture-refreshed";
      expect((yield* resolve).token === session.accessToken).toBe(true);
      session.url = "https://elsewhere.test";
      yield* Effect.flip(resolve);
      session.url = profile.site;
      session.expiresAt = 0;
      yield* Effect.flip(resolve);
      session.expiresAt = 4_000_000_000;
      session.sessionId = "new";
      yield* Effect.flip(resolve);
      yield* save(version, "new");
      yield* Effect.flip(resolve);
      yield* fs.remove(config);
      expect(yield* cli.discover).toEqual([]);
      yield* Effect.flip(resolve);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps every filter and search inside the bound project", () =>
    Effect.gen(function* () {
      const queries: Array<string | null> = [];
      const { tracker } = fakeYouTrack({
        "GET issues": ({ query }) => {
          queries.push(query.get("query"));
          return query.get("query")?.includes("tag: {gone}")
            ? Response.json({ error: "invalid_query" }, { status: 400 })
            : [];
        },
      });
      const api = yield* tracker;
      const list = {
        ...target,
        state: "open",
        involvement: "assigned",
        viewer: "julius",
        limit: 30,
        sort: "updated",
      } as const;
      yield* api.listIssues({
        ...list,
        assignee: "th}eo",
        labels: ["a bug"],
        query: 'x" or project: OPS\\',
      });
      yield* api.listIssues({ ...list, query: "#12" });
      // A tag this server does not have matches nothing, rather than failing the listing.
      expect(yield* api.listIssues({ ...list, labels: ["gone"] })).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(queries.slice(0, 2)).toEqual([
        'project: {ENG} and #Unresolved and for: me and for: {theo} and tag: {a bug} and "x" and "or" and "project:" and "OPS" and sort by: updated desc',
        'project: {ENG} and #Unresolved and for: me and ("12" or "ENG-12") and sort by: updated desc',
      ]);
    }),
  );

  it.effect("reads an issue with its people, states, comments and history", () =>
    Effect.gen(function* () {
      const { tracker } = fakeYouTrack({
        "GET users/me": () => JULIUS,
        "GET issues/ENG-7": () => ({
          ...ISSUE,
          customFields: [
            { id: "f2", $type: "PeriodIssueCustomField", name: "Estimate", value: 90 },
            { id: "f3", $type: "MultiUserIssueCustomField", name: "Assignees", value: [JULIUS] },
            { ...MACHINE, projectCustomField: undefined },
          ],
        }),
        "GET issues/ENG-7/customFields/f1": () => MACHINE,
        "GET issues/ENG-7/activities": ({ query }) => {
          const by = { author: JULIUS, timestamp: 0 };
          return query.get("categories") === "CommentsCategory"
            ? [
                { added: [{ id: "c2", text: null, created: 0, deleted: true, author: JULIUS }] },
                { added: [{ id: "c1", text: "Hi", created: 0, author: JULIUS }] },
              ]
            : [
                {
                  ...by,
                  id: "a1",
                  category: { id: "CustomFieldCategory" },
                  field: { name: "State" },
                  added: [OPEN],
                  removed: [FIXED],
                },
                {
                  ...by,
                  id: "a2",
                  category: { id: "TagsCategory" },
                  added: [{ name: "bug" }],
                  removed: [],
                },
              ];
        },
      });
      const api = yield* tracker;
      const detail = yield* api.getIssue({ ...target, key: "ENG-7" });
      expect(detail).toMatchObject({
        url: "https://acme.test/youtrack/issue/ENG-7",
        state: { category: "open", name: "Open" },
        states: [
          { category: "open", name: "Open" },
          { category: "closed", name: "Fixed" },
        ],
        assignees: [{ login: "julius", avatarUrl: "https://acme.test/youtrack/hub/avatar/1" }],
        labels: [{ name: "bug", color: "#fff" }],
        commentsCursor: null,
      });
      expect(detail.comments.map((comment) => comment.body)).toEqual(["Hi"]);
      expect(detail.events.map((event) => [event.kind, event.detail])).toEqual([
        ["reopened", "Open"],
        ["labeled", "bug"],
      ]);
      // A link resolves only when its workspace is the one the connected server's own links name.
      for (const link of [
        detail.url,
        "https://acme.test/youtrack/projects/ENG/issues/ENG-7/Broken",
      ])
        expect(api.parseIssueUrl(new URL(link))).toMatchObject({
          workspace: "acme.test/youtrack",
          scope: "ENG",
          key: "ENG-7",
        });
      for (const link of [
        "https://github.com/o/r/issues/12",
        "https://github.com/o/r/blob/main/issues/test-1",
        "https://acme.atlassian.net/jira/software/projects/ENG/issues/ENG-7",
      ])
        expect(api.parseIssueUrl(new URL(link)), link).toBeNull();
    }),
  );

  it.effect("moves an issue by value, or by the event a state machine offers", () =>
    Effect.gen(function* () {
      let field: unknown = STATE;
      const { tracker, requests } = fakeYouTrack({
        "GET issues/ENG-7": () => ISSUE,
        "GET issues/ENG-7/customFields/f1": () => field,
      });
      const api = yield* tracker;
      const fix = { ...target, key: "ENG-7", state: "Fixed" };
      yield* api.setState(fix);
      expect(requests.at(-1)?.body).toEqual({
        customFields: [{ name: "State", $type: "StateIssueCustomField", value: { name: "Fixed" } }],
      });
      field = MACHINE;
      yield* api.setState(fix);
      expect(requests.at(-1)?.body).toEqual({
        customFields: [
          {
            name: "State",
            $type: "StateMachineIssueCustomField",
            event: { id: "resolve it", $type: "Event" },
          },
        ],
      });
      const refused = yield* api.setState({ ...fix, state: "Old" }).pipe(Effect.flip);
      expect(refused.detail).toContain('no move to "Old"');
    }),
  );

  it.effect("writes nothing to an issue that moved to another project", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeYouTrack({
        "GET issues/ENG-7": () => ({
          ...ISSUE,
          idReadable: "OPS-3",
          project: { shortName: "OPS" },
        }),
      });
      const api = yield* tracker;
      const moved = { ...target, key: "ENG-7" };
      yield* api.setState({ ...moved, state: "Fixed" }).pipe(Effect.flip);
      yield* api.update({ ...moved, title: "No" }).pipe(Effect.flip);
      yield* api.comment({ ...moved, body: "No" }).pipe(Effect.flip);
      expect(requests.map((request) => request.path)).toEqual(Array(3).fill("GET issues/ENG-7"));
    }),
  );

  it.effect("changes only the tags that differ", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakeYouTrack({
        "GET issues/ENG-7": () => ({
          ...ISSUE,
          tags: [...ISSUE.tags, { id: "t2", name: "locked" }],
        }),
        "GET tags": () => [
          { id: "t4", name: "UX debt" },
          { id: "t3", name: "ux" },
        ],
      });
      const api = yield* tracker;
      yield* api.update({ ...target, key: "ENG-7", labels: ["locked", "ux"] });
      expect(requests.slice(2).map(({ path, body }) => [path, body])).toEqual([
        ["POST issues/ENG-7/tags", { id: "t3" }],
        ["DELETE issues/ENG-7/tags/t1", null],
      ]);
    }),
  );

  it.effect("limits a Helpdesk comment to the team unless it replies to the customer", () =>
    Effect.gen(function* () {
      const helpdesk = { shortName: "ENG", projectType: { id: "HELPDESK" } };
      let project: unknown = { ...helpdesk, team: { id: "5-2" } };
      const { tracker, requests } = fakeYouTrack({
        "GET issues/ENG-7": () => ({ ...ISSUE, project }),
      });
      const api = yield* tracker;
      const comment = { ...target, key: "ENG-7", body: "Looking" };
      yield* api.comment(comment);
      expect(requests.at(-1)?.body).toEqual({
        text: "Looking",
        visibility: { $type: "LimitedVisibility", permittedGroups: [{ id: "5-2" }] },
      });
      yield* api.comment({ ...comment, audience: "public" });
      expect(requests.at(-1)?.body).toEqual({
        text: "Looking",
        visibility: { $type: "UnlimitedVisibility" },
      });
      // With no team to limit it to, nothing is posted.
      project = helpdesk;
      yield* api.comment(comment).pipe(Effect.flip);
      expect(requests.at(-1)?.path).toBe("GET issues/ENG-7");
      // Elsewhere a comment has no audience, so an internal one is refused, not posted.
      project = { shortName: "ENG", team: { id: "5-2" } };
      yield* api.comment({ ...comment, audience: "internal" }).pipe(Effect.flip);
      expect(requests.at(-1)?.path).toBe("GET issues/ENG-7");
      yield* api.comment(comment);
      expect(requests.at(-1)?.body).toEqual({ text: "Looking" });
    }),
  );
});

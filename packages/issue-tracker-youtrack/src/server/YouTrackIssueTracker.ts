/**
 * YouTrack, Cloud or Server, as an issue tracker over its REST API. A scope is a project's short
 * name (`JT`) and a label is a tag. State and assignee are custom fields each project defines.
 * YouTrack writes its refusals for people, so they pass through.
 */
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type {
  IssueActor,
  IssueCapabilities,
  IssueEvent,
  IssueState,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as YouTrackCli from "./YouTrackCli.ts";

const KIND = YouTrackCli.kind;
const REQUEST_TIMEOUT = "30 seconds";
const COMMENTS_PAGE = 50;
const EVENTS_PAGE = 100;
/** YouTrack returns 42 entries unless told otherwise. */
const EVERY = 1000;

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: KIND,
  displayName: "YouTrack",
  // Every YouTrack server; the one this server reads is part of the saved credential.
  host: "youtrack",
  scopeNoun: "project",
  credential: {
    label: "Permanent token",
    helpUrl: "https://www.jetbrains.com/help/youtrack/cloud/manage-permanent-token.html",
    fields: [{ key: "site", label: "Site", placeholder: "https://yourteam.youtrack.cloud" }],
  },
};

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
  internalComments: true,
};

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Flag = Schema.optional(Schema.NullOr(Schema.Boolean));

/** A user, or one value of a custom field. */
const Entity = Schema.Struct({
  $type: Text,
  name: Text,
  login: Text,
  fullName: Text,
  avatarUrl: Text,
  isResolved: Flag,
});
const FieldValue = Schema.Union([
  Schema.Array(Entity),
  Entity,
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
]);

const CustomField = Schema.Struct({
  id: Schema.String,
  $type: Schema.String,
  name: Schema.String,
  value: Schema.optional(FieldValue),
  possibleEvents: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ id: Schema.String, presentation: Schema.String }))),
  ),
  projectCustomField: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        bundle: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              values: Schema.optional(
                Schema.Array(
                  Schema.Struct({ name: Schema.String, isResolved: Flag, archived: Flag }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  ),
});
type CustomField = typeof CustomField.Type;

const Tag = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.Struct({ background: Text }))),
});

const Project = Schema.Struct({
  shortName: Schema.String,
  projectType: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
  team: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
});

const Issue = Schema.Struct({
  idReadable: Schema.String,
  summary: Schema.String,
  description: Text,
  created: Schema.Number,
  updated: Schema.Number,
  resolved: Schema.NullOr(Schema.Number),
  commentsCount: Schema.Number,
  reporter: Schema.NullOr(Entity),
  project: Project,
  tags: Schema.Array(Tag),
  customFields: Schema.Array(CustomField),
});
type Issue = typeof Issue.Type;

const CommentActivity = Schema.Struct({
  added: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Text,
      created: Schema.Number,
      deleted: Flag,
      author: Schema.NullOr(Entity),
      visibility: Schema.optional(Schema.NullOr(Schema.Struct({ $type: Schema.String }))),
    }),
  ),
});

const Activity = Schema.Struct({
  id: Schema.String,
  timestamp: Schema.Number,
  author: Schema.NullOr(Entity),
  category: Schema.Struct({ id: Schema.String }),
  field: Schema.optional(Schema.NullOr(Schema.Struct({ name: Text }))),
  added: Schema.optional(FieldValue),
  removed: Schema.optional(FieldValue),
});
type Activity = typeof Activity.Type;

const USER_FIELDS = "login,fullName,avatarUrl";
const TAG_FIELDS = "id,name,color(background)";
const FIELD_FIELDS = `id,name,value(name,${USER_FIELDS})`;
const ISSUE_FIELDS = `idReadable,summary,created,updated,resolved,commentsCount,reporter(${USER_FIELDS}),tags(${TAG_FIELDS}),project(shortName,projectType(id),team(id)),customFields(${FIELD_FIELDS})`;

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Text,
      error_description: Text,
      error_children: Schema.optional(Schema.Array(Schema.Struct({ error: Text }))),
    }),
  ),
);

const fail = (operation: string, reason: IssueTrackerError["reason"], detail: string) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
  });

interface Site {
  /** Where the server is mounted, which a self-hosted one may do below a path. */
  readonly base: string;
  readonly token: string;
}

const toSite = (operation: string, credential: IssueTrackerCredential) => {
  const written = credential.fields["site"]?.trim() ?? "";
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//iu.test(written) ? written : `https://${written}`);
  return url?.protocol === "https:" || url?.protocol === "http:"
    ? Effect.succeed<Site>({
        base: `${url.origin}${url.pathname.replace(/\/+$/u, "")}`,
        token: credential.token,
      })
    : Effect.fail(
        fail(
          operation,
          "unauthenticated",
          "Enter the YouTrack site as https://yourteam.youtrack.cloud.",
        ),
      );
};

/**
 * `<site>/issue/JT-1`, `<site>/issues/JT-1` or `<site>/projects/JT/issues/JT-1`, title or not. Any
 * host may be a YouTrack server, so a site has one path segment at most: git hosts' links have more.
 */
function parseYouTrackIssueUrl(url: URL) {
  const [, mount, scope, number] =
    /^((?:\/[^/]+)?)(?:\/projects\/\w+)?\/issues?\/(\w+)-([1-9]\d*)(?:\/[^/]*)?$/u.exec(
      url.pathname,
    ) ?? [];
  return scope === undefined
    ? null
    : {
        host: DESCRIPTOR.host,
        workspace: `${url.host}${mount}`,
        scope,
        key: `${scope}-${number}`,
      };
}

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const valuesOf = (value: typeof FieldValue.Type | undefined) =>
  Arr.ensure(value).filter((entry) => typeof entry === "object" && entry !== null);

const isAssignee = (name: string | null | undefined) => /^assignees?$/iu.test(name ?? "");

/** A project may have both `Assignee` and `Assignees`; reads and writes must pick the same one. */
const assigneeField = (fields: ReadonlyArray<CustomField>) =>
  fields.find((field) => field.name === "Assignee") ??
  fields.find((field) => isAssignee(field.name));

/** A state machine can drive any field, so only its value says whether it is a state. */
const stateField = (fields: ReadonlyArray<CustomField>) => {
  const states = fields.filter(
    (field) =>
      field.$type === "StateIssueCustomField" ||
      valuesOf(field.value).some((value) => value.$type === "StateBundleElement"),
  );
  return states.find((field) => field.name === "State") ?? states[0];
};

/** Every state of the project, or only those the state machine reaches from where it stands. */
function toStates(field: CustomField): IssueState[] {
  const values = field.projectCustomField?.bundle?.values ?? [];
  const names =
    field.$type === "StateMachineIssueCustomField"
      ? [
          ...valuesOf(field.value).flatMap((value) => value.name ?? []),
          ...(field.possibleEvents ?? []).map((event) => event.presentation),
        ]
      : values.filter((value) => value.archived !== true).map((value) => value.name);
  return [...new Set(names)].map((name) => ({
    name,
    category: values.find((value) => value.name === name)?.isResolved ? "closed" : "open",
  }));
}

const toActor = (base: string, user: typeof Entity.Type | null | undefined): IssueActor | null =>
  user?.login
    ? {
        login: user.login,
        name: user.fullName ?? null,
        // The bundled Hub serves avatars by a path on the same server.
        avatarUrl: user.avatarUrl ? (URL.parse(user.avatarUrl, base)?.href ?? null) : null,
      }
    : null;

const isHelpdesk = (issue: Issue) => issue.project.projectType?.id === "HELPDESK";

const toLabel = (tag: typeof Tag.Type) => ({
  name: tag.name,
  color: tag.color?.background ?? null,
});

function toSummary(base: string, issue: Issue): TrackerIssueSummary {
  const closed = issue.resolved !== null;
  return {
    key: issue.idReadable,
    displayKey: issue.idReadable,
    title: issue.summary,
    url: `${base}/issue/${issue.idReadable}`,
    author: toActor(base, issue.reporter),
    state: {
      category: closed ? "closed" : "open",
      name:
        valuesOf(stateField(issue.customFields)?.value)[0]?.name ?? (closed ? "Resolved" : "Open"),
    },
    createdAt: iso(issue.created),
    updatedAt: iso(issue.updated),
    closedAt: issue.resolved === null ? null : iso(issue.resolved),
    assignees: valuesOf(assigneeField(issue.customFields)?.value).flatMap(
      (user) => toActor(base, user) ?? [],
    ),
    labels: issue.tags.map(toLabel),
    commentCount: issue.commentsCount,
  };
}

function toEvents(base: string, activity: Activity): IssueEvent[] {
  const event = (kind: IssueEvent["kind"], detail: string | null | undefined, index = 0) => ({
    id: `${activity.id}:${kind}${index}`,
    kind,
    actor: toActor(base, activity.author),
    createdAt: iso(activity.timestamp),
    detail: detail?.trim() || null,
  });
  if (activity.category.id === "SummaryCategory") {
    return typeof activity.added === "string" ? [event("renamed", activity.added)] : [];
  }
  const added = valuesOf(activity.added);
  const removed = valuesOf(activity.removed);
  const tags = activity.category.id === "TagsCategory";
  if (tags || isAssignee(activity.field?.name)) {
    return [
      ...removed.map((value, index) =>
        event(tags ? "unlabeled" : "unassigned", value.login ?? value.name, index),
      ),
      ...added.map((value, index) =>
        event(tags ? "labeled" : "assigned", value.login ?? value.name, index),
      ),
    ];
  }
  const to = added.find((value) => value.$type === "StateBundleElement");
  if (to === undefined) return [];
  const wasResolved = removed.some((value) => value.isResolved === true);
  const kind =
    wasResolved === (to.isResolved === true)
      ? "state-changed"
      : wasResolved
        ? "reopened"
        : "closed";
  return [event(kind, to.name)];
}

const INVOLVEMENT = {
  all: [],
  assigned: ["for: me"],
  authored: ["by: me"],
  mentioned: ["mentions: me"],
};

const quoted = (text: string) => `"${text.replace(/["\\]/gu, " ")}"`;
const braced = (name: string) => `{${name.replace(/[{}]/gu, "")}}`;

/** Each word is quoted so none of it reads as YouTrack's query syntax. */
function textClauses(scope: string, query: string): string[] {
  const number = /^#?([1-9]\d*)$/u.exec(query.trim())?.[1];
  if (number !== undefined) return [`(${quoted(number)} or ${quoted(`${scope}-${number}`)})`];
  return query
    .split(/[\s"\\]+/u)
    .filter((word) => word.length > 0)
    .map(quoted);
}

/** Needs the platform HttpClient, and the server's `IssueTrackerHost` for the site and token. */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const cli = yield* YouTrackCli.make;

  const storedSite = (operation: string) =>
    host.credentials.get(KIND, cli).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "YouTrack is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) => toSite(operation, credential)),
    );

  const refusal = Effect.fn("YouTrackIssueTracker.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
    token: string,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const said = Option.getOrUndefined(decodeRefusal(body));
    // Queries are built here, so one YouTrack cannot parse names something it does not have.
    const unknownName = said?.error === "invalid_query";
    const detail =
      (unknownName ? said.error_children?.[0]?.error : undefined) ?? said?.error_description;
    if (response.status === 401) {
      return yield* fail(operation, "unauthenticated", "YouTrack rejected the credential.");
    }
    return yield* fail(
      operation,
      response.status === 429
        ? "rate-limited"
        : response.status === 404 || unknownName
          ? "not-found"
          : "failed",
      detail?.trim().replaceAll(token, "[redacted]") ||
        `YouTrack returned HTTP ${response.status}. Check the site address.`,
    );
  });

  const send = Effect.fn("YouTrackIssueTracker.send")(function* <S extends Schema.Top>(
    site: Site,
    operation: string,
    schema: S,
    path: string,
    query: Readonly<Record<string, string | number>>,
    body?: unknown,
    method: "GET" | "POST" | "DELETE" = "GET",
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    const request = HttpClientRequest.make(method)(`${site.base}/api/${path}`, {
      urlParams: query,
    }).pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(site.token));
    // HTTP and decoding errors can retain the authorized request or response body.
    const unreachable = () =>
      fail(operation, "failed", "YouTrack could not be reached. Check the site address.");
    return yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)),
        )
        .pipe(Effect.mapError(unreachable));
      if (response.status < 200 || response.status >= 300) {
        return yield* refusal(operation, response, site.token);
      }
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError(() =>
          fail(
            operation,
            "failed",
            "YouTrack returned an unexpected body. Check the site address.",
          ),
        ),
      );
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable() : error)),
      // A followed redirect turns a write into a read, which would look like it was saved.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );
  });

  const issuePath = (key: string) => `issues/${encodeURIComponent(key.trim())}`;

  const write = (
    site: Site,
    operation: string,
    path: string,
    body: unknown,
    method: "POST" | "DELETE" = "POST",
  ) => send(site, operation, Schema.Unknown, path, {}, body, method);

  const readIssue = (site: Site, operation: string, key: string) =>
    send(site, operation, Issue, issuePath(key), { fields: `${ISSUE_FIELDS},description` });

  /** The issue a write names. One that moved away still answers to its old key, so ask where it is. */
  const readBoundIssue = (
    site: Site,
    operation: string,
    { scope, key }: { readonly scope: string; readonly key: string },
  ) =>
    readIssue(site, operation, key).pipe(
      Effect.filterOrFail(
        (issue) => issue.project.shortName.toLowerCase() === scope.trim().toLowerCase(),
        () => fail(operation, "failed", `${key} does not belong to YouTrack project ${scope}.`),
      ),
    );

  /** Every field's options together can be megabytes, so only the state's are read. */
  const readState = (site: Site, operation: string, issue: Issue) => {
    const field = stateField(issue.customFields);
    return field === undefined
      ? Effect.undefined
      : send(
          site,
          operation,
          CustomField,
          `${issuePath(issue.idReadable)}/customFields/${field.id}`,
          {
            fields: `${FIELD_FIELDS},possibleEvents(id,presentation),projectCustomField(bundle(values(name,isResolved,archived)))`,
          },
        );
  };

  const findTags = (site: Site, operation: string, names: ReadonlyArray<string>) =>
    Effect.forEach(names, (name) =>
      send(site, operation, Schema.Array(Tag), "tags", {
        query: name,
        fields: TAG_FIELDS,
        $top: EVERY,
      }).pipe(
        Effect.flatMap((tags) => {
          const tag = tags.find((candidate) => candidate.name === name);
          return tag === undefined
            ? Effect.fail(fail(operation, "failed", `YouTrack has no "${name}" tag you can use.`))
            : Effect.succeed({ id: tag.id });
        }),
      ),
    );

  const assign = (
    operation: string,
    { name, $type }: Pick<CustomField, "name" | "$type">,
    logins: ReadonlyArray<string>,
  ) => {
    const users = logins.map((login) => ({ login }));
    const many = $type === "MultiUserIssueCustomField";
    return users.length > 1 && !many
      ? Effect.fail(fail(operation, "failed", "This YouTrack issue has one assignee at most."))
      : Effect.succeed({ name, $type, value: many ? users : (users[0] ?? null) });
  };

  /** Newest first. The comments resource only reads oldest first, so this reads their history. */
  const readComments = (site: Site, operation: string, key: string, skip: number) =>
    send(site, operation, Schema.Array(CommentActivity), `${issuePath(key)}/activities`, {
      categories: "CommentsCategory",
      reverse: "true",
      $skip: skip,
      $top: COMMENTS_PAGE,
      fields: `added(id,text,created,deleted,visibility,author(${USER_FIELDS}))`,
    }).pipe(
      Effect.map((page) => ({
        comments: page
          .flatMap((activity) => activity.added)
          .filter((comment) => comment.deleted !== true)
          .map((comment) => ({
            id: comment.id,
            author: toActor(site.base, comment.author),
            body: comment.text ?? "",
            createdAt: iso(comment.created),
            url: `${site.base}/issue/${key}#focus=Comments-${comment.id}.0-0`,
            ...(comment.visibility?.$type === "LimitedVisibility" ? { internal: true } : {}),
          })),
        nextCursor: page.length === COMMENTS_PAGE ? String(skip + COMMENTS_PAGE) : null,
      })),
    );

  const readMe = (site: Site, operation: string) =>
    send(site, operation, Entity, "users/me", { fields: USER_FIELDS });

  const api: StandaloneIssueTrackerApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    standalone: DESCRIPTOR,
    cli,
    parseIssueUrl: parseYouTrackIssueUrl,

    probeCredential: Effect.fn("YouTrackIssueTracker.probeCredential")(function* (credential) {
      const site = yield* toSite("probeCredential", credential);
      const [me, projects] = yield* Effect.all(
        [
          readMe(site, "probeCredential"),
          send(
            site,
            "probeCredential",
            Schema.Array(
              Schema.Struct({ shortName: Schema.String, name: Schema.String, archived: Flag }),
            ),
            "admin/projects",
            { fields: "shortName,name,archived", $top: EVERY },
          ),
        ],
        { concurrency: 2 },
      );
      return {
        account: me.fullName?.trim() || me.login?.trim() || "YouTrack",
        workspace: site.base.replace(/^https?:\/\//u, ""),
        scopes: projects
          .filter((project) => project.archived !== true)
          .map((project) => ({ key: project.shortName, name: project.name })),
      };
    }),

    getViewer: () =>
      storedSite("getViewer").pipe(
        Effect.flatMap((site) => readMe(site, "getViewer")),
        Effect.map((me) => me.login ?? ""),
      ),

    listIssues: Effect.fn("YouTrackIssueTracker.listIssues")(function* (input) {
      const site = yield* storedSite("listIssues");
      const skip = Number(input.cursor ?? 0);
      const named = [
        ...(input.assignee === undefined ? [] : [`for: ${braced(input.assignee)}`]),
        ...(input.labels ?? []).map((label) => `tag: ${braced(label)}`),
      ];
      const query = [
        `project: ${braced(input.scope)}`,
        ...(input.state === "all" ? [] : [input.state === "closed" ? "#Resolved" : "#Unresolved"]),
        ...INVOLVEMENT[input.involvement],
        ...named,
        ...textClauses(input.scope, input.query ?? ""),
        `sort by: ${input.sort} desc`,
      ].join(" and ");
      const issues = yield* send(site, "listIssues", Schema.Array(Issue), "issues", {
        query,
        fields: ISSUE_FIELDS,
        $skip: skip,
        $top: input.limit,
      }).pipe(
        // YouTrack refuses a query over a tag or person it does not know; nothing carries either.
        Effect.catchIf(
          (error) => error.reason === "not-found" && named.length > 0,
          () => Effect.succeed([]),
        ),
      );
      return {
        items: issues.map((issue) => toSummary(site.base, issue)),
        nextCursor: issues.length === input.limit ? String(skip + input.limit) : null,
      };
    }),

    getIssue: Effect.fn("YouTrackIssueTracker.getIssue")(function* ({ key, brief }) {
      const site = yield* storedSite("getIssue");
      const [issue, page, activities, me] = yield* Effect.all(
        [
          readIssue(site, "getIssue", key),
          readComments(site, "getIssue", key, 0),
          brief === true
            ? Effect.succeed([])
            : send(site, "getIssue", Schema.Array(Activity), `${issuePath(key)}/activities`, {
                categories: "CustomFieldCategory,SummaryCategory,TagsCategory",
                reverse: "true",
                $top: EVENTS_PAGE,
                fields: `id,timestamp,category(id),field(name),author(${USER_FIELDS}),added(name,login,isResolved),removed(name,login,isResolved)`,
              }),
          brief === true
            ? Effect.succeed(null)
            : readMe(site, "getIssue").pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: 4 },
      );
      const state = yield* readState(site, "getIssue", issue);
      return {
        ...toSummary(site.base, issue),
        body: issue.description ?? "",
        viewer: me?.login ?? null,
        // YouTrack does not say what an account may do here; it refuses the write instead.
        viewerPermissions: {
          setState: state !== undefined,
          comment: true,
          edit: true,
          labels: true,
          assignees: assigneeField(issue.customFields) !== undefined,
        },
        states: state === undefined ? [] : toStates(state),
        comments: page.comments,
        commentsCursor: page.nextCursor,
        ...(isHelpdesk(issue) ? { commentAudiences: true } : {}),
        events: activities.flatMap((activity) => toEvents(site.base, activity)),
        linkedPullRequests: [],
      };
    }),

    getComments: ({ key, cursor }) =>
      storedSite("getComments").pipe(
        Effect.flatMap((site) => readComments(site, "getComments", key, Number(cursor))),
      ),

    create: Effect.fn("YouTrackIssueTracker.create")(function* (input) {
      const site = yield* storedSite("create");
      const created = yield* send(
        site,
        "create",
        Schema.Struct({ idReadable: Schema.String }),
        "issues",
        { fields: "idReadable" },
        {
          project: { shortName: input.scope },
          summary: input.title,
          description: input.body,
          tags: yield* findTags(site, "create", input.labels),
          ...(input.assignees.length === 0
            ? {}
            : {
                customFields: [
                  yield* assign(
                    "create",
                    { name: "Assignee", $type: "SingleUserIssueCustomField" },
                    input.assignees,
                  ),
                ],
              }),
        },
        "POST",
      );
      const key = created.idReadable;
      return { key, displayKey: key, url: `${site.base}/issue/${key}` };
    }),

    comment: Effect.fn("YouTrackIssueTracker.comment")(function* (input) {
      const site = yield* storedSite("comment");
      const issue = yield* readBoundIssue(site, "comment", input);
      const helpdesk = isHelpdesk(issue);
      // A Helpdesk comment is a reply the customer sees unless limited to the project's team.
      const internal = input.audience === "internal" || (helpdesk && input.audience !== "public");
      const { team } = issue.project;
      if (internal && !(helpdesk && team)) {
        return yield* fail(
          "comment",
          "failed",
          `${input.key} is not in a Helpdesk project with a team, so it has no internal notes.`,
        );
      }
      yield* write(site, "comment", `${issuePath(issue.idReadable)}/comments`, {
        text: input.body,
        // Left out, YouTrack limits an agent's comment and shows anyone else's to the customer.
        ...(helpdesk
          ? {
              visibility: internal
                ? { $type: "LimitedVisibility", permittedGroups: [team] }
                : { $type: "UnlimitedVisibility" },
            }
          : {}),
      });
    }),

    update: Effect.fn("YouTrackIssueTracker.update")(function* (input) {
      const site = yield* storedSite("update");
      const issue = yield* readBoundIssue(site, "update", input);
      const path = issuePath(issue.idReadable);
      const labels = input.labels ?? issue.tags.map((tag) => tag.name);
      const added = yield* findTags(
        site,
        "update",
        labels.filter((name) => !issue.tags.some((tag) => tag.name === name)),
      );
      const assignee = assigneeField(issue.customFields);
      if (input.assignees !== undefined && assignee === undefined) {
        return yield* fail("update", "failed", "This YouTrack project has no assignee field.");
      }
      const changes = {
        ...(input.title === undefined ? {} : { summary: input.title }),
        ...(input.body === undefined ? {} : { description: input.body }),
        ...(input.assignees === undefined || assignee === undefined
          ? {}
          : { customFields: [yield* assign("update", assignee, input.assignees)] }),
      };
      if (Object.keys(changes).length > 0) yield* write(site, "update", path, changes);
      // Sending the whole list is refused when it holds a tag this account may see but not use.
      yield* Effect.forEach(added, (tag) => write(site, "update", `${path}/tags`, tag));
      yield* Effect.forEach(
        issue.tags.filter((tag) => !labels.includes(tag.name)),
        (tag) => write(site, "update", `${path}/tags/${tag.id}`, undefined, "DELETE"),
      );
    }),

    setState: Effect.fn("YouTrackIssueTracker.setState")(function* (input) {
      const site = yield* storedSite("setState");
      const issue = yield* readBoundIssue(site, "setState", input);
      const field = yield* readState(site, "setState", issue);
      if (field === undefined || !toStates(field).some((state) => state.name === input.state)) {
        return yield* fail(
          "setState",
          "failed",
          `This issue's workflow has no move to "${input.state}".`,
        );
      }
      if (valuesOf(field.value)[0]?.name === input.state) return;
      const event = field.possibleEvents?.find((move) => move.presentation === input.state);
      yield* write(site, "setState", issuePath(issue.idReadable), {
        customFields: [
          {
            name: field.name,
            $type: field.$type,
            ...(event === undefined
              ? { value: { name: input.state } }
              : { event: { id: event.id, $type: "Event" } }),
          },
        ],
      });
    }),

    listCandidates: Effect.fn("YouTrackIssueTracker.listCandidates")(function* ({ scope }) {
      const site = yield* storedSite("listCandidates");
      const [tags, project] = yield* Effect.all(
        [
          send(site, "listCandidates", Schema.Array(Tag), "tags", {
            fields: TAG_FIELDS,
            $top: EVERY,
          }),
          // Only an admin may read the assignee field's own list, which is the team by default.
          send(
            site,
            "listCandidates",
            Schema.Struct({
              team: Schema.optional(Schema.NullOr(Schema.Struct({ users: Schema.Array(Entity) }))),
            }),
            `admin/projects/${encodeURIComponent(scope)}`,
            { fields: `team(users(${USER_FIELDS}))` },
          ),
        ],
        { concurrency: 2 },
      );
      return {
        labels: tags.map((tag) => ({ ...toLabel(tag), description: null })),
        assignees: (project.team?.users ?? []).flatMap((user) => {
          const actor = toActor(site.base, user);
          return actor === null ? [] : [{ ...actor, id: actor.login }];
        }),
        truncated: tags.length === EVERY,
      };
    }),
  };
  return api;
});

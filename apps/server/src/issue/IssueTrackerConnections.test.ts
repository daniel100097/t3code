import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as YouTrackCli from "@t3tools/issue-tracker-youtrack/server/cli";
import * as YouTrackIssueTracker from "@t3tools/issue-tracker-youtrack/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const LINEAR = IssueTrackerKind.make("linear");

const unexpectedTrackerCall = (method: string) => () =>
  Effect.die(new Error(`Unexpected call to StandaloneIssueTrackerApi.${method}`));

const readSecrets = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const entries = yield* fileSystem.readDirectory(config.secretsDir);
  const decoder = new TextDecoder();
  const pairs = yield* Effect.forEach(
    entries.filter((entry) => entry.endsWith(".bin")).toSorted(),
    (entry) =>
      fileSystem
        .readFile(path.join(config.secretsDir, entry))
        .pipe(Effect.map((bytes) => [entry.slice(0, -4), decoder.decode(bytes)] as const)),
  );
  return Object.fromEntries(pairs);
});

describe("IssueTrackerConnections", () => {
  it.effect("uses only the selected CLI profile's bound site and stores only its reference", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const site = "https://example.test/youtrack";
      const profile = { alias: "work", site };
      const second = { alias: "other", site: "https://other.test" };
      const config = path.join(root, "youtrack", "config.json");
      yield* fs.makeDirectory(path.dirname(config));
      const writeConfig = (url: string) =>
        fs.writeFileString(
          config,
          JSON.stringify({
            currentInstance: second.alias,
            instances: {
              work: { url },
              other: { url: second.site },
              file: { url: site, token: "fixture-file" },
              unsafe: { url: "http://example.test" },
              invalid: { url: "https://user:pass@example.test" },
            },
          }),
        );
      yield* writeConfig(site + "/");
      let binding = site;
      let reads = 0;
      let requests = 0;
      let expected = "fixture-first";
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          requests++;
          const other = request.url.startsWith(second.site + "/api/");
          expect(other || request.url.startsWith(site + "/api/")).toBe(true);
          const token = other ? "fixture-other" : expected;
          expect(request.headers.authorization === "Bearer " + token).toBe(true);
          return HttpClientResponse.fromWeb(
            request,
            Response.json(request.url.endsWith("/users/me") ? { login: "test-user" } : []),
          );
        }),
      );
      const registry = Layer.effect(
        IssueTrackerRegistry.IssueTrackerRegistry,
        YouTrackIssueTracker.make.pipe(
          Effect.map((api) => IssueTrackerRegistry.fromTrackers([api])),
        ),
      ).pipe(
        Layer.provide(IssueTrackerHostLive.layer),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      );
      const layer = IssueTrackerConnections.layer.pipe(
        Layer.provideMerge(registry),
        Layer.provideMerge(IssueTrackerBindings.layer),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(
          Layer.merge(
            SqlitePersistence.layerMemory,
            ServerConfig.layerTest(root, { prefix: "t3-cli-" }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
        const tracker = YouTrackCli.kind;
        expect((yield* connections.list).trackers[0]?.cliProfiles).toBeUndefined();
        expect((yield* connections.listForSettings).trackers[0]?.cliProfiles).toEqual([
          profile,
          second,
        ]);
        expect(reads).toBe(0);
        yield* Effect.flip(
          connections.connect({ tracker, token: profile, fields: { site: second.site } }),
        );
        yield* Effect.flip(
          connections.connect({ tracker, token: { ...profile, site: second.site } }),
        );
        expect(reads).toBe(0);
        binding = second.site;
        yield* Effect.flip(connections.connect({ tracker, token: profile }));
        expect(requests).toBe(0);
        binding = site;
        const result = yield* connections.connect({ tracker, token: profile });
        expect(result.account).toBe("test-user");
        expect(JSON.stringify(result).includes(expected)).toBe(false);
        expect(Object.values(yield* readSecrets)).toEqual([
          JSON.stringify({ cliProfile: profile }),
        ]);
        expect((yield* connections.listForSettings).trackers[0]?.cliProfiles).toEqual([second]);
        const { accountId } = yield* connections.connect({
          tracker,
          token: second,
          addAccount: true,
        });
        expect(accountId).toBeDefined();
        const both = yield* connections.listForSettings;
        expect(both.trackers[0]?.cliProfiles).toBeUndefined();
        expect(both.accounts?.[0]?.cliProfile).toEqual(second);
        yield* connections.connect({ tracker, accountId, token: null });
        const [api] = yield* (yield* IssueTrackerRegistry.IssueTrackerRegistry).standalone;
        const viewer = api!.getViewer({ cwd: root, host: "youtrack" });
        expected = "fixture-renewed";
        expect(yield* viewer).toBe("test-user");
        const before = requests;
        binding = "https://example.test/elsewhere";
        yield* Effect.flip(viewer);
        binding = site;
        yield* writeConfig(second.site);
        yield* Effect.flip(viewer);
        expect(requests).toBe(before);
        const beforeDisconnect = reads;
        yield* connections.connect({ tracker, token: null });
        expect(yield* readSecrets).toEqual({});
        expect(reads).toBe(beforeDisconnect);
        expected = "fixture-manual";
        yield* connections.connect({ tracker, token: expected, fields: { site } });
        expect(yield* viewer).toBe("test-user");
        expect(reads).toBe(beforeDisconnect);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Environment, { XDG_CONFIG_HOME: root }),
        Effect.provideService(YouTrackCli.WindowsRead, (target) => {
          reads++;
          if (target === "youtrack-cli-url:other") return second.site;
          if (target === "youtrack-cli:other") return "fixture-other";
          if (target === "youtrack-cli-url:work") return binding;
          if (target === "youtrack-cli:work") return expected;
          throw new Error("Unexpected test profile");
        }),
      );
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("keeps each account's key and bindings apart, and no key past its account", () => {
    let probing = Deferred.makeUnsafe<void>();
    let released = Deferred.makeUnsafe<void>();
    const tracker: StandaloneIssueTrackerApi = {
      kind: LINEAR,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: true,
        events: true,
        search: true,
      },
      standalone: {
        tracker: LINEAR,
        displayName: "Linear",
        host: "linear.app",
        scopeNoun: "team",
        credential: { label: "API key", helpUrl: null },
      },
      getViewer: unexpectedTrackerCall("getViewer"),
      listIssues: unexpectedTrackerCall("listIssues"),
      getIssue: unexpectedTrackerCall("getIssue"),
      getComments: unexpectedTrackerCall("getComments"),
      parseIssueUrl: () => null,
      probeCredential: ({ token }) =>
        token === "bad"
          ? Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "viewer",
                reason: "unauthenticated",
                detail: "Linear refused the key.",
              }),
            )
          : Effect.as(
              token === "slow"
                ? Effect.andThen(Deferred.succeed(probing, undefined), Deferred.await(released))
                : Effect.void,
              { account: `user-${token}`, scopes: [] },
            ),
    };
    const configLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-issue-tracker-connections-test-",
    });
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          configLayer,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker]),
          ),
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* Effect.flip(
        connections.connect({
          tracker: LINEAR,
          token: { alias: "work", site: "https://example.test" },
        }),
      );
      expect(yield* readSecrets).toEqual({});
      yield* connections.connect({ tracker: LINEAR, token: "work" });
      const { accountId } = yield* connections.connect({
        tracker: LINEAR,
        token: "home",
        addAccount: true,
      });

      // The first account keeps the name it was saved under before accounts existed.
      expect(yield* readSecrets).toEqual({
        "issue-tracker-bGluZWFy-token": "work",
        [`issue-tracker-bGluZWFy-account-${accountId}-token`]: "home",
      });
      yield* connections.bindProject({
        projectId: "work" as ProjectId,
        binding: { tracker: LINEAR, scope: "ENG" },
      });
      yield* connections.bindProject({
        projectId: "home" as ProjectId,
        binding: { tracker: LINEAR, accountId, scope: "ENG" },
      });
      // Older clients read `bindings` as the first account's, so the second one's are apart.
      expect(yield* connections.list).toMatchObject({
        accounts: [{ accountId, account: "user-home" }],
        bindings: { work: { tracker: LINEAR, scope: "ENG" } },
        accountBindings: { home: { tracker: LINEAR, accountId, scope: "ENG" } },
      });
      // An older client offers the added account's project as unbound; its unbind leaves it.
      yield* connections.bindProject({ projectId: "home" as ProjectId, binding: null });
      expect((yield* connections.list).accountBindings).toHaveProperty("home");
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "bad", addAccount: true }));
      expect(
        yield* Effect.flip(
          connections.connect({ tracker: LINEAR, token: "home", addAccount: true }),
        ),
      ).toMatchObject({ detail: "This credential is already connected as another account." });
      expect(Object.keys(yield* readSecrets)).toHaveLength(2);

      // A removal does not wait on a replacement key's probe, and the replacement then finds its
      // account gone instead of storing a key for it.
      const replacing = yield* connections
        .connect({ tracker: LINEAR, accountId, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, accountId, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacing))).toMatchObject({
        detail: "This account is not saved on the server.",
      });
      expect(Object.keys(yield* readSecrets)).toEqual(["issue-tracker-bGluZWFy-token"]);
      const after = yield* connections.list;
      expect([after.accounts, after.accountBindings]).toEqual([[], {}]);
      expect(
        yield* Effect.flip(
          connections.bindProject({
            projectId: "home" as ProjectId,
            binding: { tracker: LINEAR, accountId, scope: "ENG" },
          }),
        ),
      ).toMatchObject({ detail: "This account is not saved on the server." });

      // Disconnecting the first account during a replacement probe rejects the stale write,
      // and a failed binding clear restores the removed credential.
      probing = Deferred.makeUnsafe<void>();
      released = Deferred.makeUnsafe<void>();
      const replacingPrimary = yield* connections
        .connect({ tracker: LINEAR, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacingPrimary))).toMatchObject({
        detail: "This account was disconnected while checking the credential.",
      });
      expect(yield* readSecrets).toEqual({});

      yield* connections.connect({ tracker: LINEAR, token: "work" });
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_bindings`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: null }));
      expect(yield* readSecrets).toEqual({ "issue-tracker-bGluZWFy-token": "work" });

      // An account that cannot be saved takes its new key with it.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_accounts`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "home", addAccount: true }));
      expect(Object.keys(yield* readSecrets)).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });
});

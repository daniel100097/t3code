import * as NodeModule from "node:module";

import { IssueTrackerCliProfile, IssueTrackerKind } from "@t3tools/contracts/issue";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  IssueTrackerError,
  type IssueTrackerCli,
  type IssueTrackerCliReference,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const kind = IssueTrackerKind.make("youtrack");

const decodeConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ instances: Schema.Record(Schema.String, Schema.Unknown) })),
);
const decodeInstance = Schema.decodeUnknownOption(
  Schema.Struct({
    url: Schema.String,
    token: Schema.optional(Schema.String),
    refreshToken: Schema.optional(Schema.String),
    authMethod: Schema.optional(Schema.String),
    oauthVersion: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
  }),
);
const decodeSession = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      url: Schema.String,
      sessionId: Schema.String,
      accessToken: Schema.String,
      expiresAt: Schema.Number,
    }),
  ),
);

function siteOf(value: string) {
  if (!/^https:\/\//iu.test(value) || /[\s\\?#]/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return null;
  return url.href.replace(/\/+$/u, "");
}

const unavailable = () =>
  new IssueTrackerError({
    tracker: kind,
    operation: "readCredential",
    reason: "unauthenticated",
    detail:
      "Check the YouTrack CLI sign-in on this server, then reconnect or use a permanent token.",
  });

const requireForKoffi = NodeModule.createRequire(import.meta.url);

// go-keyring stores UTF-8 bytes in a generic credential named service:username.
function windowsReader() {
  const koffi = requireForKoffi("koffi") as typeof import("koffi");
  const advapi = koffi.load("advapi32.dll");
  const read = advapi.func("int __stdcall CredReadW(str16, uint32, uint32, _Out_ void **)");
  const free = advapi.func("void __stdcall CredFree(void *)");
  const credential = koffi.struct({
    flags: "uint32",
    type: "uint32",
    target: "void *",
    comment: "void *",
    lastWrittenLow: "uint32",
    lastWrittenHigh: "uint32",
    size: "uint32",
    blob: "void *",
  });
  return (target: string) => {
    const out = [null];
    if (!read(target, 1, 0, out)) throw new Error("Credential unavailable");
    try {
      const { size, blob } = koffi.decode(out[0], credential) as { size: number; blob: bigint };
      return Buffer.from(koffi.decode(blob, "uint8", size) as Uint8Array).toString("utf8");
    } finally {
      free(out[0]);
    }
  };
}

let readWindows: ReturnType<typeof windowsReader> | undefined;

export const WindowsRead = Context.Reference<(target: string) => string>(
  "t3/YouTrackCli/WindowsRead",
  {
    defaultValue: () => (target) => {
      readWindows ??= windowsReader();
      return readWindows(target);
    },
  },
);

const isProfile = Schema.is(IssueTrackerCliProfile);

function parseProfiles(text: string) {
  const config = decodeConfig(text);
  if (Option.isNone(config)) return [];
  return Object.entries(config.value.instances).flatMap(([alias, raw]) => {
    const instance = Option.getOrUndefined(decodeInstance(raw));
    if (!instance || instance.token || instance.refreshToken || /[\p{C}/]/u.test(alias)) return [];
    const site = siteOf(instance.url);
    if (!site || !isProfile({ alias, site })) return [];
    const { sessionId, oauthVersion } = instance;
    if (instance.authMethod === "oauth") {
      if (!sessionId || !oauthVersion || !/^[a-zA-Z0-9]+$/u.test(oauthVersion)) return [];
    } else if (instance.authMethod || oauthVersion || sessionId) return [];
    return [{ profile: { alias, site }, sessionId, oauthVersion }];
  });
}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const windows = yield* WindowsRead;
  const env = yield* HostProcess.Environment;
  const xdg = env.XDG_CONFIG_HOME;
  const root =
    xdg && path.isAbsolute(xdg) ? xdg : path.join(yield* HostProcess.HomeDirectory, ".config");

  // "instance list" contacts every site and can rewrite OAuth sessions. Discovery is offline.
  const instances =
    env.YOUTRACK_DISABLE_KEYRING || !["win32", "darwin", "linux"].includes(platform)
      ? Effect.succeed([])
      : fs.readFileString(path.join(root, "youtrack", "config.json")).pipe(
          Effect.map(parseProfiles),
          Effect.orElseSucceed(() => []),
        );

  const run = (file: string, args: string[]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(file, args, { stdin: "ignore", stderr: "ignore" }),
        );
        const value = yield* Stream.mkString(Stream.decodeText(child.stdout));
        if ((yield* child.exitCode) !== 0) return yield* unavailable();
        return value.trim();
      }),
    ).pipe(Effect.timeout("3 seconds"), Effect.mapError(unavailable));

  const read = (service: string, account: string) => {
    if (platform === "win32") {
      return Effect.try({ try: () => windows(`${service}:${account}`), catch: unavailable });
    }
    if (platform === "darwin") {
      return run("/usr/bin/security", [
        "find-generic-password",
        "-s",
        service,
        "-a",
        account,
        "-w",
      ]).pipe(
        Effect.map((value) => {
          const encoded = /^go-keyring-(base64|encoded):(.+)$/u.exec(value);
          return encoded
            ? Buffer.from(encoded[2]!, encoded[1] === "base64" ? "base64" : "hex").toString("utf8")
            : value;
        }),
      );
    }
    return run("/usr/bin/secret-tool", ["lookup", "service", service, "username", account]);
  };

  const lookup = (selected: IssueTrackerCliProfile) =>
    instances.pipe(
      Effect.map((entries) =>
        entries.find(
          ({ profile }) => profile.alias === selected.alias && profile.site === selected.site,
        ),
      ),
      Effect.filterOrFail((entry) => entry !== undefined, unavailable),
    );

  const resolve = Effect.fn("YouTrackCli.resolve")(function* ({
    cliProfile,
    sessionId,
  }: IssueTrackerCliReference) {
    const entry = yield* lookup(cliProfile);
    const { alias, site } = entry.profile;
    if (entry.sessionId !== sessionId) return yield* unavailable();
    if (entry.oauthVersion) {
      const raw = yield* read("youtrack-cli-oauth", `${alias}/${entry.oauthVersion}`);
      const session = Option.getOrUndefined(decodeSession(raw));
      if (
        !session ||
        session.sessionId !== sessionId ||
        siteOf(session.url) !== site ||
        !session.accessToken
      )
        return yield* unavailable();
      if (session.expiresAt * 1000 <= (yield* Clock.currentTimeMillis)) {
        return yield* new IssueTrackerError({
          tracker: kind,
          operation: "readCredential",
          reason: "unauthenticated",
          detail:
            "The YouTrack CLI access token expired. Check this profile with youtrack auth status on the server, then reconnect.",
        });
      }
      return { token: session.accessToken, fields: { site } };
    }
    // A missing binding is unsafe too. Never trust the editable config as a fallback.
    const bound = read("youtrack-cli-url", alias).pipe(
      Effect.map((value) => siteOf(value) === site),
    );
    if (!(yield* bound)) return yield* unavailable();
    const token = yield* read("youtrack-cli", alias);
    if (!token || !(yield* bound)) return yield* unavailable();
    return { token, fields: { site } };
  });

  return {
    discover: instances.pipe(Effect.map((entries) => entries.map(({ profile }) => profile))),
    select: (selected: IssueTrackerCliProfile) =>
      lookup(selected).pipe(
        Effect.map(({ profile, sessionId }) => ({ cliProfile: profile, sessionId })),
      ),
    resolve,
  } satisfies IssueTrackerCli;
});

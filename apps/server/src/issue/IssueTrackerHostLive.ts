/**
 * The server's `IssueTrackerHost`: standalone tracker credentials out of the secret store, one
 * per tracker account. The first account's name is stable across releases so a saved key
 * survives upgrades.
 *
 * @module issue/IssueTrackerHostLive
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  IssueTrackerCliReference,
  type IssueTrackerCli,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export function issueTrackerSecretName(
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId | null = null,
): string {
  const kind = Buffer.from(tracker, "utf8").toString("base64url");
  return accountId === null
    ? `issue-tracker-${kind}-token`
    : `issue-tracker-${kind}-account-${accountId}-token`;
}

export type SavedCredential = IssueTrackerCredential | IssueTrackerCliReference;
const cliReference = Schema.fromJsonString(IssueTrackerCliReference);
const decodeCli = Schema.decodeUnknownOption(cliReference);
const encodeCli = Schema.encodeSync(cliReference);

export function resolveCredential(
  tracker: IssueTrackerKind,
  credential: SavedCredential,
  cli: IssueTrackerCli | undefined,
): Effect.Effect<IssueTrackerCredential, IssueTrackerError> {
  if (!("cliProfile" in credential)) return Effect.succeed(credential);
  if (cli) return cli.resolve(credential);
  return Effect.fail(
    new IssueTrackerError({
      tracker,
      operation: "readCredential",
      reason: "unauthenticated",
      detail: "This tracker cannot use the saved CLI profile.",
    }),
  );
}

const StoredCredential = Schema.fromJsonString(
  Schema.Struct({ token: Schema.String, fields: Schema.Record(Schema.String, Schema.String) }),
);
const decodeStored = Schema.decodeUnknownOption(StoredCredential);
const encodeStored = Schema.encodeSync(StoredCredential);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * A key alone is stored as itself, which is how Linear's was saved before trackers had fields;
 * one with fields is stored as JSON, which no API key reads as.
 */
export function encodeIssueTrackerCredential(credential: SavedCredential): Uint8Array {
  if ("cliProfile" in credential) return encoder.encode(encodeCli(credential));
  return encoder.encode(
    Object.keys(credential.fields).length === 0 ? credential.token : encodeStored(credential),
  );
}

export function decodeIssueTrackerCredential(bytes: Uint8Array): SavedCredential {
  const text = decoder.decode(bytes);
  if (text.startsWith("{")) {
    const cli = decodeCli(text);
    if (Option.isSome(cli)) return cli.value;
  }
  return Option.getOrElse(decodeStored(text), () => ({ token: text, fields: {} }));
}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return IssueTrackerHost.IssueTrackerHost.of({
    credentials: {
      get: (tracker, cli) =>
        Effect.flatMap(IssueTrackerHost.IssueTrackerAccount, (accountId) =>
          secrets.get(issueTrackerSecretName(tracker, accountId)),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new IssueTrackerError({
                tracker,
                operation: "readCredential",
                reason: "failed",
                detail: "The stored credential could not be read.",
                cause,
              }),
          ),
          Effect.flatMap((stored) =>
            Option.isNone(stored)
              ? Effect.succeedNone
              : resolveCredential(tracker, decodeIssueTrackerCredential(stored.value), cli).pipe(
                  Effect.asSome,
                ),
          ),
        ),
    },
  });
});

export const layer = Layer.effect(IssueTrackerHost.IssueTrackerHost, make);

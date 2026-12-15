/** A capture origin that is a filesystem path: a working directory, as standalone sessions file
 * them (POSIX, a Windows drive, or a leading backslash: UNC or a rooted Windows path). Anything else
 * (a host's per-user `scope`, `legacy`) is an opaque label. */
export const isPathScope = (scope: string): boolean => /^(?:\/|\\|[A-Za-z]:[\\/])/u.test(scope);

/** How an origin is shown to a model: a path as itself, an opaque host label as `host`, so a host's
 * account id never reaches a model or its provider. `legacy` stays `legacy`. */
export const originLabel = (scope: string): string => isPathScope(scope) || scope === "legacy" ? scope : "host";

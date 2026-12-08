/** A refused command, explained in a fixed sentence written here, in this codebase. Shown verbatim
 * (display still redacts), so it must never wrap a caught exception, provider text or user input:
 * those stay behind the generic message, because their text is not ours to vouch for. */
export class CommandError extends Error {}
